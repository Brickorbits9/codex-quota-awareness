import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { budgetFor, chooseStep, shouldCloseForQuota } from "../src/budget.ts";
import { renderPlist } from "../src/launch-agent.ts";
import { renderReport } from "../src/report.ts";
import { repository } from "../src/repository.ts";
import { State } from "../src/state.ts";
import type { Task } from "../src/state.ts";
import { canRunAt, nextAllowedAt, parsePlan } from "../src/task-plan.ts";
import type { TaskPlan } from "../src/task-plan.ts";
import { Worker } from "../src/worker.ts";

const fixture = fileURLToPath(new URL("./fixtures/scheduler-server.mjs", import.meta.url));
const fixtureBinary = fileURLToPath(new URL("./fixtures/scheduler-codex.mjs", import.meta.url));
const cli = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
const plan = parsePlan({
  goal: "Two-step checkout",
  timezone: "Asia/Shanghai",
  hours: [{ days: [1, 2, 3, 4, 5, 6, 7], start: "00:00", end: "24:00" }],
  steps: ["one", "two"].map((id, index) => ({
    id, objective: `Write ${id}.txt`, safeBoundary: "After writing a complete file",
    cost: "low", artifacts: [`${id}.txt`], dependsOn: index ? ["one"] : [],
    verify: [[process.execPath, "-e", `if (require('node:fs').readFileSync('${id}.txt','utf8') !== '${id}\\n') process.exit(1)`]],
  })),
});

function setup(t: TestContext, taskPlan = plan) {
  const root = mkdtempSync(join(tmpdir(), "codex-quota-scheduler-"));
  t.after(() => rmSync(root, { force: true, recursive: true }));
  const repo = join(root, "repo");
  const dir = join(root, "fixture");
  const stateDir = join(root, "state");
  mkdirSync(repo);
  mkdirSync(dir);
  writeFileSync(join(repo, "README.md"), "Original\n");
  const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  git("init", "-q");
  git("add", "README.md");
  git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "commit", "-qm", "base");
  let now = Date.now();
  const options = { now: () => now, command: { binary: process.execPath, args: [fixture, dir] }, pollMs: 50, graceMs: 110 };
  const settings = (mode = "normal", short = 40, weekly = 90, user = "original-user", shortResetSeconds?: number) =>
    writeFileSync(join(dir, "settings.json"), JSON.stringify({ mode, short, weekly, user, shortResetSeconds }));
  settings();
  const start = new State(stateDir);
  const task = start.create(repository(repo), taskPlan, now);
  start.close();
  const calls = () => existsSync(join(dir, "calls.jsonl")) ? readFileSync(join(dir, "calls.jsonl"), "utf8")
    .trim().split("\n").filter(Boolean).map(line => JSON.parse(line) as { method: string; thread?: string; text?: string }) : [];
  const count = (method: string) => calls().filter(call => call.method === method).length;
  const tick = async () => {
    const state = new State(stateDir);
    try { return await new Worker(state, options).tick(); } finally { state.close(); }
  };
  const runCli = (...args: string[]) => execFileSync(process.execPath, [cli, ...args, "--state-dir", stateDir], {
    cwd: repo, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, QUOTA_CODEX_BIN: fixtureBinary, QUOTA_FIXTURE_DIR: dir },
  });
  return { root, repo, dir, stateDir, git, options, task, settings, calls, count, tick, runCli, forward: (ms: number) => { now += ms; } };
}

test("two accepted steps survive separate CLI processes and keep the source checkout untouched", t => {
  const s = setup(t);
  s.runCli("tick");
  const first = JSON.parse(s.runCli("status", s.task.id, "--json")) as Task;
  assert.equal(first?.phase, "ready");
  assert.equal(first?.checks[0]?.verification[0]?.exitCode, 0);
  assert.match(s.runCli("status", s.task.id), /下一步 two/);
  assert.match(readFileSync(join(s.stateDir, "reports", `${s.task.id}.md`), "utf8"), /已验收 1\/2/);
  assert.equal(s.git("show", `${first?.checks[0]?.ref}:one.txt`), "one\n");
  assert.equal(existsSync(join(s.repo, "one.txt")), false);
  s.runCli("tick");
  const second = JSON.parse(s.runCli("status", s.task.id, "--json")) as Task;
  assert.equal(second?.phase, "complete");
  assert.equal(second?.checks.length, 2);
  assert.equal(s.count("thread/start"), 1);
  assert.equal(s.count("thread/resume"), 1);
  assert.equal(s.count("turn/start"), 2);
});

test("25 to 7 percent triggers one steer, one interrupt and preserves both accepted and partial work", async t => {
  const s = setup(t);
  await s.tick();
  s.settings("drop", 25);
  const second = await s.tick();
  assert.equal(second?.phase, "waiting_quota");
  assert.deepEqual(second?.checks.map(check => check.accepted), [true, false]);
  assert.equal(second?.budget?.remaining, 7);
  assert.equal(s.count("turn/steer"), 1);
  assert.equal(s.count("turn/interrupt"), 1);
  assert.equal(s.git("show", `${second?.checks[1]?.ref}:two.txt`), "partial\n");
  assert.match(renderReport(second!), /已验收 1\/2/);
  assert.equal(await s.tick(), undefined);
  s.forward(35_000);
  s.settings("normal", 70, 7);
  assert.equal((await s.tick())?.phase, "waiting_quota");
  assert.equal(s.count("turn/start"), 2);
  s.forward(35_000);
  s.settings("normal", 70, 55);
  const complete = await s.tick();
  assert.equal(complete?.phase, "complete");
  assert.deepEqual(complete?.checks.map(check => [check.step, check.accepted]), [["one", true], ["two", false], ["two", true]]);
  assert.equal(new Set(s.calls().filter(call => call.method === "turn/start").map(call => call.thread)).size, 1);
});

test("short-quota grace is bounded and never overrides a hard or unknown budget", () => {
  const step = { cost: "medium" as const, shortQuotaGraceSeconds: 2 };
  assert.equal(shouldCloseForQuota({ band: "short" }, step, 2999, 1000), false);
  assert.equal(shouldCloseForQuota({ band: "short" }, step, 3000, 1000), true);
  assert.equal(shouldCloseForQuota({ band: "normal" }, step, 3400, 1000), false);
  assert.equal(shouldCloseForQuota({ band: "short" }, step, 3500, 1000), true);
  assert.equal(shouldCloseForQuota({ band: "stop" }, step, 1000, 1000), true);
  assert.equal(shouldCloseForQuota({ band: "unknown" }, step, 1000, 1000), true);
  assert.equal(shouldCloseForQuota({ band: "short" }, { cost: "medium" }, 1000, 1000), true);
  assert.throws(() => parsePlan({ ...plan, steps: [{ ...plan.steps[0], shortQuotaGraceSeconds: 31 }] }), /shortQuotaGraceSeconds/);
});

test("a configured active step completes inside the short-quota grace", async t => {
  const s = setup(t, { ...plan, steps: [plan.steps[0], { ...plan.steps[1], cost: "medium", shortQuotaGraceSeconds: 3 }] });
  await s.tick();
  s.settings("soft-drop");
  const result = await s.tick();
  assert.equal(result?.phase, "complete");
  assert.equal(result?.checks.at(-1)?.verification[0]?.exitCode, 0);
  assert.equal(s.count("turn/steer"), 0);
  assert.equal(s.count("turn/interrupt"), 0);
});

test("the same short-quota transition still closes an unconfigured step", async t => {
  const s = setup(t, { ...plan, steps: [plan.steps[0], { ...plan.steps[1], cost: "medium" }] });
  await s.tick();
  s.settings("soft-drop");
  const result = await s.tick();
  assert.equal(result?.phase, "waiting_quota");
  assert.equal(result?.checks.at(-1)?.accepted, false);
  assert.equal(s.count("turn/steer"), 1);
  assert.equal(s.count("turn/interrupt"), 1);
});

test("a hard quota drop bypasses the optional grace for an active step", async t => {
  const s = setup(t, { ...plan, steps: [plan.steps[0], { ...plan.steps[1], cost: "medium", shortQuotaGraceSeconds: 30 }] });
  await s.tick();
  s.settings("drop");
  const result = await s.tick();
  assert.equal(result?.phase, "waiting_quota");
  assert.equal(result?.checks.at(-1)?.accepted, false);
  assert.equal(s.count("turn/steer"), 1);
  assert.equal(s.count("turn/interrupt"), 1);
});

test("a model checkpoint waits for better quota and resumes the same step and thread", async t =>
{
  const s = setup(t);
  await s.tick();
  s.settings("model-defers", 25);
  const deferred = await s.tick();
  const saved = deferred?.checks.at(-1);
  assert.equal(deferred?.phase, "waiting_quota");
  assert.equal(deferred?.partial, "two");
  assert.equal(deferred?.attempt, null);
  assert.equal(saved?.accepted, false);
  assert.deepEqual(saved?.verification, []);
  assert.equal(saved?.quotaDeferral?.remaining, 25);
  assert.equal(s.git("show", `${saved?.ref}:two.txt`), "partial\n");
  assert.equal(s.count("turn/steer"), 0);
  assert.equal(s.count("turn/interrupt"), 0);
  assert.equal(await s.tick(), undefined);

  s.forward(35_000);
  s.settings("normal", 25);
  const same = await s.tick();
  assert.equal(same?.phase, "waiting_quota");
  assert.equal(s.count("turn/start"), 2);
  assert.equal(readFileSync(join(s.task.worktree, "two.txt"), "utf8"), "partial\n");

  s.forward(35_000);
  s.settings("normal", 35);
  const done = await s.tick();
  assert.equal(done?.phase, "complete");
  assert.deepEqual(done?.checks.map(check => [check.step, check.accepted]), [["one", true], ["two", false], ["two", true]]);
  assert.equal(new Set(s.calls().filter(call => call.method === "turn/start").map(call => call.thread)).size, 1);
  assert.equal(s.count("thread/start"), 1);
});

test("a fresh allowance window lets a checkpoint resume at the same percentage", async t =>
{
  const s = setup(t);
  s.settings("model-defers", 25, 90, "original-user", 20);
  const deferred = await s.tick();
  assert.equal(deferred?.phase, "waiting_quota");
  assert.ok(deferred?.checks[0]?.quotaDeferral?.resetAt);
  s.forward(35_000);
  s.settings("normal", 25);
  const resumed = await s.tick();
  assert.equal(resumed?.checks[1]?.accepted, true);
  assert.equal(resumed?.checks[1]?.step, "one");
  assert.equal(resumed?.thread, deferred.thread);
});

test("recovery honors a persisted model checkpoint when the turn response was lost", async t =>
{
  const s = setup(t);
  s.settings("model-defers-disconnect");
  assert.equal((await s.tick())?.phase, "running");
  s.forward(6000);
  const deferred = await s.tick();
  assert.equal(deferred?.phase, "waiting_quota");
  assert.equal(deferred?.checks[0]?.quotaDeferral?.remaining, 40);
  assert.equal(s.git("show", `${deferred?.checks[0]?.ref}:one.txt`), "partial one\n");
  assert.equal(s.count("turn/start"), 1);
});

test("a checkpoint marker in commentary cannot defer a turn", async t =>
{
  const s = setup(t);
  s.settings("commentary-marker");
  const done = await s.tick();
  assert.equal(done?.phase, "ready");
  assert.equal(done?.checks[0]?.accepted, true);
});

test("a lost turn/start response is reconciled by its persisted marker with no rerun", async t => {
  const s = setup(t);
  s.settings("disconnect");
  assert.equal((await s.tick())?.phase, "running");
  s.forward(6000);
  s.settings();
  const reconciled = await s.tick();
  assert.equal(reconciled?.checks[0]?.accepted, true);
  assert.equal(s.count("turn/start"), 1);
  assert.equal((await s.tick())?.phase, "complete");
  assert.equal(s.count("turn/start"), 2);
});

test("an in-flight full quota reply cannot overwrite a newer low-quota notification", async t => {
  const s = setup(t);
  s.settings("poll-race", 25);
  const task = await s.tick();
  assert.equal(task?.phase, "waiting_quota");
  assert.equal(task?.budget?.remaining, 7);
  assert.equal(s.count("turn/steer"), 1);
  assert.equal(s.count("turn/interrupt"), 1);
});

test("a low-quota notification during the final quota read blocks dispatch and allows confirmed recovery", async t => {
  const s = setup(t);
  s.settings("dispatch-race", 25);
  const waiting = await s.tick();
  assert.equal(waiting?.phase, "waiting_quota");
  assert.equal(waiting?.budget?.remaining, 7);
  assert.equal(waiting?.attempt, null);
  assert.equal(s.count("turn/start"), 0);
  s.settings();
  s.forward(35_000);
  const resumed = await s.tick();
  assert.equal(resumed?.checks[0]?.accepted, true);
  assert.equal(resumed?.thread, waiting?.thread);
  assert.equal(s.count("thread/resume"), 1);
  assert.equal(s.count("turn/start"), 1);
});

test("an account change during the final quota read blocks dispatch", async t => {
  const s = setup(t);
  s.settings("account-race");
  const task = await s.tick();
  assert.equal(task?.phase, "needs_review");
  assert.equal(task?.attempt, null);
  assert.equal(s.count("turn/start"), 0);
});

test("an unknown dispatch remains on hold, including after an explicit resume requests reconciliation", async t => {
  const s = setup(t);
  s.settings("ambiguous");
  await s.tick();
  s.forward(6000);
  s.settings();
  assert.equal((await s.tick())?.phase, "needs_review");
  s.runCli("resume", s.task.id);
  s.forward(6000);
  assert.equal((await s.tick())?.phase, "needs_review");
  assert.equal(s.count("turn/start"), 1);
});

test("a sleep-sized clock jump and network failure still require a fresh read", async t => {
  const s = setup(t);
  s.settings("network");
  const failed = await s.tick();
  assert.equal(failed?.phase, "waiting_quota");
  assert.equal(s.count("turn/start"), 0);
  assert.equal(await s.tick(), undefined);
  s.forward(90_000);
  s.settings();
  assert.equal((await s.tick())?.checks[0]?.accepted, true);
});

test("a definitive usage-limit rejection waits for quota without leaving an ambiguous intent", async t => {
  const s = setup(t);
  s.settings("rejected");
  const result = await s.tick();
  assert.equal(result?.phase, "waiting_quota");
  assert.equal(result?.attempt, null);
  assert.equal(result?.checks.length, 0);
  s.settings();
  s.forward(35_000);
  assert.equal((await s.tick())?.checks[0]?.accepted, true);
  assert.equal(s.count("thread/start"), 1);
  assert.equal(s.count("thread/resume"), 1);
});

test("manual changes are preserved and require explicit acceptance", async t => {
  const s = setup(t);
  await s.tick();
  const worktree = s.task.worktree;
  writeFileSync(join(worktree, "manual.txt"), "keep me");
  assert.equal((await s.tick())?.phase, "needs_review");
  assert.equal(readFileSync(join(worktree, "manual.txt"), "utf8"), "keep me");
  s.runCli("resume", s.task.id, "--accept-changes");
  s.forward(6000);
  assert.equal((await s.tick())?.phase, "complete");
});

test("a different account cannot resume the stored thread", async t => {
  const s = setup(t);
  await s.tick();
  s.settings("normal", 45, 45, "different-user");
  assert.equal((await s.tick())?.phase, "needs_review");
  assert.equal(s.count("turn/start"), 1);
});

test("the worker lock prevents concurrent turns and manual pause persists", async t => {
  const s = setup(t);
  s.settings("hold");
  const running = s.tick();
  for (let i = 0; s.count("turn/start") === 0 && i < 100; i++) await delay(15);
  assert.equal(s.count("turn/start"), 1);
  assert.equal(await s.tick(), undefined);
  s.runCli("pause", s.task.id);
  assert.equal((await running)?.phase, "paused");
  assert.equal(await s.tick(), undefined);
  s.settings();
  s.runCli("resume", s.task.id);
  s.forward(6000);
  assert.equal((await s.tick())?.checks.filter(check => check.accepted).length, 1);
});

test("overnight hours and stale snapshots do not authorize dispatch", () => {
  const overnight: TaskPlan = { ...plan, hours: [{ days: [1], start: "22:00", end: "02:00" }] };
  const monday = Date.parse("2026-11-23T13:59:00.000Z");
  assert.equal(nextAllowedAt(overnight, monday), monday + 60_000);
  assert.equal(canRunAt(overnight, Date.parse("2026-11-23T17:00:00.000Z")), true);
  assert.equal(canRunAt(overnight, Date.parse("2026-11-23T18:00:00.000Z")), false);
  const budget = budgetFor({ source: "account/rateLimits/read", observedAt: new Date(monday).toISOString(),
    ordinaryUsageAllowed: true, buckets: [] }, plan, null, monday + 61_000);
  assert.equal(budget.band, "unknown");
  assert.equal(chooseStep(plan, [], budget), undefined);
});

test("LaunchAgent XML quotes arguments for paths containing special characters", () => {
  const xml = renderPlist("/path/a & b", "/bin/<codex>", "/usr/bin:/bin");
  assert.match(xml, /a &amp; b/);
  assert.match(xml, /&lt;codex&gt;/);
  assert.match(xml, /<string>serve<\/string>/);
});
