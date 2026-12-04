import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { budgetFor, chooseStep } from "../src/budget.ts";
import { renderPlist } from "../src/launch-agent.ts";
import { renderReport } from "../src/report.ts";
import { repository } from "../src/repository.ts";
import { patchQuotaSettings } from "../src/settings.ts";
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
  const settings = (mode = "normal", short = 40, weekly = 90, user: string | null = "original-user", shortResetSeconds?: number,
    workspace = "original-workspace") =>
    writeFileSync(join(dir, "settings.json"), JSON.stringify({ mode, short, weekly, user, shortResetSeconds, workspace }));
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
  const advanceToDue = () =>
  {
    const state = new State(stateDir, true);
    try
    {
      now = Math.max(now, state.get(task.id)!.next);
    }
    finally
    {
      state.close();
    }
  };
  return { root, repo, dir, stateDir, git, options, task, settings, calls, count, tick, runCli, advanceToDue,
    forward: (ms: number) => { now += ms; } };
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
  assert.equal(s.count("account/rateLimits/read"), 2);
  assert.equal(s.count("account/read"), 2);
});

test("25 to 7 percent triggers one steer, one interrupt and preserves both accepted and partial work", async t => {
  const s = setup(t);
  await s.tick();
  s.settings("drop", 25, 90, "original-user", 120);
  const second = await s.tick();
  assert.equal(second?.phase, "waiting_quota");
  assert.deepEqual(second?.checks.map(check => check.accepted), [true, false]);
  assert.equal(second?.budget?.remaining, 7);
  assert.equal(s.count("turn/steer"), 1);
  assert.equal(s.count("turn/interrupt"), 1);
  assert.equal(s.git("show", `${second?.checks[1]?.ref}:two.txt`), "partial\n");
  assert.match(renderReport(second!), /已验收 1\/2/);
  assert.equal(await s.tick(), undefined);
  assert.ok(second!.next >= s.options.now() + 120_000);
  s.forward(35_000);
  assert.equal(await s.tick(), undefined);
  assert.equal(s.count("account/rateLimits/read"), 2);
  assert.equal(s.count("turn/start"), 2);
  s.forward(second!.next - s.options.now());
  s.settings("normal", 70, 55);
  const [complete, duplicate] = await Promise.all([s.tick(), s.tick()]);
  assert.equal(complete?.phase, "complete");
  assert.equal(duplicate, undefined);
  assert.equal(s.count("turn/start"), 3);
  assert.deepEqual(complete?.checks.map(check => [check.step, check.accepted]), [["one", true], ["two", false], ["two", true]]);
  assert.equal(new Set(complete?.checks.map(check => check.attempt)).size, 3);
  assert.equal(new Set(s.calls().filter(call => call.method === "turn/start").map(call => call.thread)).size, 1);
});

test("the scheduler uses each configured cutoff and honors the pause switch", async t =>
{
  const s = setup(t);
  patchQuotaSettings({ fiveHourPercent: 3, sevenDayPercent: 2 }, s.stateDir);
  s.settings("normal", 7, 90);
  assert.equal((await s.tick())?.phase, "ready");
  s.settings("normal", 90, 2);
  assert.match((await s.tick())?.reason ?? "", /达到暂停阈值/);
  assert.equal(s.count("turn/start"), 1);
  s.runCli("resume", s.task.id);
  s.advanceToDue();
  s.settings("normal", 3, 90);
  assert.equal((await s.tick())?.phase, "waiting_quota");
  assert.equal(s.count("turn/start"), 1);
  const callsBeforeDisabled = s.count("account/rateLimits/read");
  patchQuotaSettings({ enabled: false }, s.stateDir);
  assert.equal((await s.tick())?.phase, "complete");
  assert.equal(s.count("turn/start"), 2);
  assert.equal(s.count("account/rateLimits/read"), callsBeforeDisabled);
});

test("a short budget dispatches a bounded step even when its estimated cost exceeds the margin", async t =>
{
  const steps = plan.steps.map(step => ({ ...step, cost: "medium" as const }));
  const s = setup(t, { ...plan, steps });
  s.settings("normal", 9);
  const done = await s.tick();
  assert.equal(done?.phase, "ready");
  assert.equal(done?.budget?.band, "short");
  assert.equal(done?.checks[0]?.accepted, true);
  assert.equal(s.count("turn/steer"), 0);
  assert.equal(s.count("turn/interrupt"), 0);
});

test("a confirmed wait requires a fresh read and backs off when the reset arrives without one", async t =>
{
  const s = setup(t);
  s.settings("normal", 5, 90, "original-user", 40);
  const first = await s.tick();
  assert.equal(first?.phase, "waiting_quota");
  s.forward(first!.next - s.options.now());
  s.settings("network");
  const unknown = await s.tick();
  assert.equal(unknown?.phase, "waiting_quota");
  assert.equal(unknown?.budget?.band, "unknown");
  assert.match(unknown?.reason ?? "", /先前的额度限制/);
  assert.equal(unknown?.next, s.options.now() + 60_000);
  assert.equal(s.count("turn/start"), 0);
  s.settings("normal");
  s.forward(60_000);
  assert.equal((await s.tick())?.checks[0]?.accepted, true);
});

test("an older confirmed wait is preserved until a fresh read permits dispatch", async t =>
{
  const s = setup(t);
  s.settings("normal", 7);
  assert.equal((await s.tick())?.budget?.band, "stop");
  const state = new State(s.stateDir);
  state.update(s.task.id, current =>
  {
    current.quotaWait = undefined;
    current.budget!.stopReason = undefined;
    current.budget!.resetAt = undefined;
  });
  state.close();
  s.settings("network");
  s.runCli("resume", s.task.id);
  s.advanceToDue();
  const waiting = await s.tick();
  assert.equal(waiting?.phase, "waiting_quota");
  assert.equal(waiting?.quotaWait?.reason, "threshold");
  assert.equal(s.count("turn/start"), 0);
  s.settings();
  s.forward(waiting!.next - s.options.now());
  assert.equal((await s.tick())?.checks[0]?.accepted, true);
  assert.equal(s.count("turn/start"), 1);
});

test("a previous release's unknown-quota interruption can reconcile without reviving its pause", async t =>
{
  const s = setup(t);
  s.settings("disconnect");
  assert.equal((await s.tick())?.phase, "running");
  const state = new State(s.stateDir);
  state.update(s.task.id, current =>
  {
    current.attempt!.quotaPolicy = undefined;
    current.attempt!.closure = "quota";
    current.budget = { band: "unknown", remaining: null, reason: "read failed", nextCheck: s.options.now() };
  });
  state.close();
  s.settings("network");
  s.forward(6000);
  const blocked = await s.tick();
  assert.equal(blocked?.phase, "running");
  assert.equal(blocked?.checks.length, 0);
  s.settings();
  s.advanceToDue();
  const recovered = await s.tick();
  assert.equal(recovered?.phase, "ready");
  assert.equal(recovered?.checks[0]?.accepted, true);
  assert.equal(recovered?.checks.length, 1);
  assert.equal(s.count("turn/start"), 1);
});

test("recovery keeps an older partial checkpoint without reviving its subjective quota hold", async t =>
{
  const s = setup(t);
  s.settings("model-defers-disconnect");
  assert.equal((await s.tick())?.phase, "running");
  const state = new State(s.stateDir);
  state.update(s.task.id, current => { current.attempt!.quotaPolicy = undefined; });
  state.close();
  s.forward(6000);
  const deferred = await s.tick();
  assert.equal(deferred?.phase, "ready");
  assert.equal(deferred?.partial, "one");
  assert.equal(s.git("show", `${deferred?.checks[0]?.ref}:one.txt`), "partial one\n");
  assert.equal(s.count("turn/start"), 1);
  s.settings();
  const resumed = await s.tick();
  assert.equal(resumed?.checks[1]?.accepted, true);
  assert.equal(resumed?.checks[1]?.step, "one");
  assert.equal(resumed?.thread, deferred?.thread);
});

test("a model checkpoint marker cannot defer a newly dispatched turn", async t =>
{
  const s = setup(t);
  s.settings("untrusted-marker");
  const done = await s.tick();
  assert.equal(done?.phase, "ready");
  assert.equal(done?.checks[0]?.accepted, true);
  assert.doesNotMatch(s.calls().find(call => call.method === "turn/start")?.text ?? "", /quota-checkpoint/);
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

test("a sparse notification from an expired quota window does not block the refreshed window", async t =>
{
  const s = setup(t);
  s.options.pollMs = 250;
  s.settings("refresh-race", 25, 90, "original-user", 3);
  const running = s.tick();
  for (let retry = 0; s.count("turn/start") === 0 && retry < 100; retry++) await delay(15);
  assert.equal(s.count("turn/start"), 1);
  s.forward(10_000);
  assert.equal((await running)?.checks[0]?.accepted, true);
  assert.ok(s.count("account/rateLimits/read") > 1);
  assert.equal(s.count("turn/steer"), 0);
});

test("a low-quota notification during the final quota read blocks dispatch and allows confirmed recovery", async t => {
  const s = setup(t);
  s.settings("dispatch-race", 25, 90, "original-user", 40);
  const waiting = await s.tick();
  assert.equal(waiting?.phase, "waiting_quota");
  assert.equal(waiting?.budget?.remaining, 7);
  assert.equal(waiting?.attempt, null);
  assert.equal(s.count("turn/start"), 0);
  s.settings();
  s.forward(waiting!.next - s.options.now());
  const resumed = await s.tick();
  assert.equal(resumed?.checks[0]?.accepted, true);
  assert.equal(resumed?.thread, waiting?.thread);
  assert.equal(s.count("thread/resume"), 1);
  assert.equal(s.count("turn/start"), 1);
});

test("an account change during thread setup blocks dispatch", async t => {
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
  s.advanceToDue();
  assert.equal((await s.tick())?.phase, "needs_review");
  assert.equal(s.count("turn/start"), 1);
});

test("a sleep-sized clock jump after account verification failure requires a fresh read", async t => {
  const s = setup(t);
  s.settings("account-network");
  const failed = await s.tick();
  assert.equal(failed?.phase, "waiting_connection");
  assert.equal(s.count("account/rateLimits/read"), 0);
  assert.equal(s.count("turn/start"), 0);
  assert.equal(await s.tick(), undefined);
  s.forward(90_000);
  s.settings();
  assert.equal((await s.tick())?.checks[0]?.accepted, true);
});

test("unavailable readings continue when the account is verified", async t =>
{
  const s = setup(t);
  s.settings("network");
  const first = await s.tick();
  assert.equal(first?.phase, "ready");
  assert.equal(first?.budget?.band, "unknown");
  assert.equal(first?.checks[0]?.accepted, true);
  s.settings("unknown");
  assert.equal((await s.tick())?.phase, "complete");
  assert.equal(s.count("account/rateLimits/read"), 2);
  assert.equal(s.count("turn/steer"), 0);
  assert.equal(s.count("turn/interrupt"), 0);
});

test("active quota read failures use a cooldown without stopping the turn", async t =>
{
  const s = setup(t);
  s.settings("network-active");
  const first = await s.tick();
  assert.equal(first?.phase, "ready");
  assert.equal(first?.budget?.band, "unknown");
  assert.equal(first?.checks[0]?.accepted, true);
  assert.equal(s.count("account/rateLimits/read"), 2);
  assert.equal(s.count("turn/steer"), 0);
  assert.equal(s.count("turn/interrupt"), 0);
});

test("an explicit active service limit is observed even after the initial quota read fails", async t =>
{
  const s = setup(t);
  s.settings("network-limited");
  const stopped = await s.tick();
  assert.equal(stopped?.phase, "waiting_quota");
  assert.equal(stopped?.budget?.stopReason, "service");
  assert.equal(s.count("account/rateLimits/read"), 1);
  assert.equal(s.count("turn/steer"), 1);
  assert.equal(s.count("turn/interrupt"), 1);
});

test("an older usage-only account still requires verification before another dispatch", async t =>
{
  const s = setup(t);
  s.settings("normal", 40, 90, null);
  const first = await s.tick();
  assert.equal(first?.identity?.user, null);
  assert.ok(first?.identity?.usage);
  s.settings("quota-read-limit", 40, 90, "different-user");
  const limited = await s.tick();
  assert.deepEqual(limited?.identity, first?.identity);
  assert.equal(limited?.phase, "waiting_quota");
  s.settings("network", 40, 90, "different-user");
  s.forward(limited!.next - s.options.now());
  assert.equal((await s.tick())?.phase, "waiting_connection");
  assert.equal(s.count("turn/start"), 1);
});

test("the scheduler skips quota reads and steering on passive limits with supervision disabled", async t =>
{
  const s = setup(t);
  patchQuotaSettings({ enabled: false }, s.stateDir);
  s.settings("passive-limit");
  assert.equal((await s.tick())?.checks[0]?.accepted, true);
  s.settings("quota-read-limit");
  assert.equal((await s.tick())?.phase, "complete");
  assert.equal(s.count("account/read"), 2);
  assert.equal(s.count("account/rateLimits/read"), 0);
  assert.equal(s.count("turn/steer"), 0);
  assert.equal(s.count("turn/interrupt"), 0);
});

test("an older usage-only task can be reviewed without a quota read when supervision is disabled", async t =>
{
  const s = setup(t);
  s.settings("normal", 40, 90, null);
  const first = await s.tick();
  assert.equal(first?.identity?.user, null);
  assert.ok(first?.identity?.usage);
  patchQuotaSettings({ enabled: false }, s.stateDir);
  s.settings();
  const disabled = await s.tick();
  assert.equal(disabled?.phase, "needs_review");
  assert.deepEqual(disabled?.identity, first?.identity);
  assert.deepEqual(disabled?.checks, first?.checks);
  assert.equal(s.count("account/rateLimits/read"), 1);
  assert.equal(s.count("turn/start"), 1);
});

test("a turn rejected by the service backs off with supervision disabled and retries without quota reads", async t =>
{
  const s = setup(t);
  patchQuotaSettings({ enabled: false }, s.stateDir);
  s.settings("rejected");
  const rejected = await s.tick();
  assert.equal(rejected?.phase, "waiting_quota");
  assert.equal(rejected?.budget?.stopReason, "service");
  assert.equal(rejected?.attempt, null);
  assert.equal(rejected?.checks.length, 0);
  assert.equal(await s.tick(), undefined);
  s.settings();
  s.advanceToDue();
  assert.equal((await s.tick())?.checks[0]?.accepted, true);
  assert.equal(s.count("account/rateLimits/read"), 0);
  assert.equal(s.count("turn/start"), 2);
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
  s.advanceToDue();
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
  s.advanceToDue();
  assert.equal((await s.tick())?.checks.filter(check => check.accepted).length, 1);
});

test("overnight hours are respected and stale snapshots cannot confirm a stop", () => {
  const overnight: TaskPlan = { ...plan, hours: [{ days: [1], start: "22:00", end: "02:00" }] };
  const monday = Date.parse("2026-11-23T13:59:00.000Z");
  assert.equal(nextAllowedAt(overnight, monday), monday + 60_000);
  assert.equal(canRunAt(overnight, Date.parse("2026-11-23T17:00:00.000Z")), true);
  assert.equal(canRunAt(overnight, Date.parse("2026-11-23T18:00:00.000Z")), false);
  const budget = budgetFor({ source: "account/rateLimits/read", observedAt: new Date(monday).toISOString(),
    ordinaryUsageAllowed: false, buckets: [] }, plan, null, monday + 61_000);
  assert.equal(budget.band, "unknown");
  assert.equal(chooseStep(plan, [], budget)?.id, "one");
});

test("LaunchAgent XML quotes arguments for paths containing special characters", () => {
  const xml = renderPlist("/path/a & b", "/bin/<codex>", "/usr/bin:/bin");
  assert.match(xml, /a &amp; b/);
  assert.match(xml, /&lt;codex&gt;/);
  assert.match(xml, /<string>serve<\/string>/);
});

test("disabled auto-recovery skips reads until a manual resume and waits again if still depleted", async t =>
{
  const s = setup(t);
  patchQuotaSettings({ autoResume: false }, s.stateDir);
  s.settings("normal", 4, 90, "original-user", 30);
  const stopped = await s.tick();
  assert.equal(stopped?.phase, "waiting_quota");
  s.advanceToDue();
  assert.equal(await s.tick(), undefined);
  assert.equal(s.count("account/rateLimits/read"), 1);
  s.settings("normal", 4, 90, "original-user", 120);
  s.runCli("resume", s.task.id);
  s.advanceToDue();
  assert.equal((await s.tick())?.phase, "waiting_quota");
  s.advanceToDue();
  s.settings();
  assert.equal(await s.tick(), undefined);
  assert.equal(s.count("account/rateLimits/read"), 2);
  assert.equal(s.count("turn/start"), 0);
  s.runCli("resume", s.task.id);
  s.advanceToDue();
  assert.equal((await s.tick())?.checks[0]?.accepted, true);
  assert.equal(s.count("turn/start"), 1);
});

test("worktree changes made during thread setup are retained and stop dispatch", async t =>
{
  const s = setup(t);
  assert.equal((await s.tick())?.checks[0]?.accepted, true);
  s.settings("worktree-drift");
  const result = await s.tick();
  const file = join(s.task.worktree, "manual.txt");
  assert.equal(result?.phase, "needs_review");
  assert.equal(result?.attempt, null);
  assert.match(result!.reason, /派发前工作树已变化/);
  assert.equal(readFileSync(file, "utf8"), "change during resume\n");
  assert.equal(s.count("turn/start"), 1);
});

test("a missing prior checkpoint Git reference prevents automatic dispatch", async t =>
{
  const s = setup(t);
  const first = await s.tick();
  const check = first!.checks[0];
  s.git("update-ref", "-d", check.ref);
  const result = await s.tick();
  assert.equal(result?.phase, "needs_review");
  assert.match(result!.reason, /Git 引用丢失/);
  assert.equal(s.count("turn/start"), 1);
  assert.equal(readFileSync(join(s.task.worktree, "one.txt"), "utf8"), "one\n");
});

test("a checkpoint write failure preserves work and only reconciles the original turn", async t =>
{
  const s = setup(t);
  s.settings("hold");
  const running = s.tick();
  for (let retry = 0; s.count("turn/start") === 0 && retry < 100; retry++) await delay(15);
  assert.equal(s.count("turn/start"), 1);
  const state = new State(s.stateDir, true);
  const attempt = state.get(s.task.id)!.attempt!;
  state.close();
  const refDirectory = join(s.task.common, "refs", "quota-awareness", s.task.id);
  mkdirSync(refDirectory, { recursive: true });
  const lock = join(refDirectory, `${attempt.id}.lock`);
  writeFileSync(lock, "");
  s.runCli("pause", s.task.id);
  const failed = await running;
  assert.equal(failed?.phase, "needs_review");
  assert.equal(failed?.attempt?.id, attempt.id);
  assert.equal(failed?.checks.length, 0);
  assert.equal(readFileSync(join(s.task.worktree, "one.txt"), "utf8"), "one\n");
  rmSync(lock);
  s.runCli("resume", s.task.id);
  s.advanceToDue();
  const recovered = await s.tick();
  assert.equal(recovered?.checks.length, 1);
  assert.equal(recovered?.checks[0].attempt, attempt.id);
  assert.equal(s.count("turn/start"), 1);
});

test("the worker lock releases on forced process exit without redelivering the ambiguous attempt", { timeout: 10_000 }, async t =>
{
  const s = setup(t);
  s.settings("hold");
  const child = spawn(process.execPath, [cli, "tick", "--state-dir", s.stateDir], {
    cwd: s.repo, stdio: "ignore", env: { ...process.env, QUOTA_CODEX_BIN: fixtureBinary, QUOTA_FIXTURE_DIR: s.dir },
  });
  t.after(() => { child.kill("SIGKILL"); });
  const exit = once(child, "exit");
  const artifact = join(s.task.worktree, "one.txt");
  for (let retry = 0; !existsSync(artifact) && retry < 200; retry++) await delay(15);
  assert.equal(s.count("turn/start"), 1);
  assert.equal(readFileSync(artifact, "utf8"), "one\n");
  assert.equal(await s.tick(), undefined);
  assert.equal(child.kill("SIGKILL"), true);
  assert.deepEqual(await exit, [null, "SIGKILL"]);
  s.advanceToDue();
  assert.equal((await s.tick())?.phase, "needs_review");
  assert.equal(s.count("turn/start"), 1);
  assert.equal(readFileSync(artifact, "utf8"), "one\n");
});

test("a changed workspace blocks dispatch for the same user without a quota read", async t =>
{
  const s = setup(t);
  assert.equal((await s.tick())?.checks[0]?.accepted, true);
  patchQuotaSettings({ enabled: false }, s.stateDir);
  s.settings("normal", 40, 90, "original-user", undefined, "other-workspace");
  const result = await s.tick();
  assert.equal(result?.phase, "needs_review");
  assert.match(result!.reason, /工作区已变更/);
  assert.equal(s.count("account/rateLimits/read"), 1);
  assert.equal(s.count("turn/start"), 1);
});

test("the original attempt will not reconcile against a different usage account", async t =>
{
  const s = setup(t);
  s.settings("disconnect");
  assert.equal((await s.tick())?.phase, "running");
  s.advanceToDue();
  s.settings("different-usage");
  assert.equal((await s.tick())?.phase, "needs_review");
  assert.equal(s.count("thread/read"), 0);
  assert.equal(s.count("turn/start"), 1);
});

for (const mode of ["wrong-thread-cwd", "wrong-thread-policy"])
{
  test(`dispatch rejects incompatible effective thread scope (${mode})`, async t =>
  {
    const s = setup(t);
    s.settings(mode);
    assert.equal((await s.tick())?.phase, "needs_review");
    assert.equal(s.count("turn/start"), 0);
  });
}
