import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { State } from "../src/state.ts";
import { parsePlan } from "../src/task-plan.ts";

const cli = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
const fixture = fileURLToPath(new URL("./fixtures/scheduler-codex.mjs", import.meta.url));

function setup(t: TestContext)
{
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), "quota-hook-test-")));
  const directory = join(cwd, "state");
  const cachePath = join(tmpdir(), `codex-quota-awareness-hooks-${process.getuid?.() ?? "local"}`, "observations.sqlite");
  const sessionId = randomUUID();
  const key = createHash("sha256").update(JSON.stringify([directory, cwd, sessionId])).digest("hex");
  t.after(() =>
  {
    if (existsSync(cachePath))
    {
      const cache = new DatabaseSync(cachePath);
      try
      {
        cache.prepare("DELETE FROM observations WHERE session = ?").run(key);
      }
      finally
      {
        cache.close();
      }
    }
    rmSync(cwd, { recursive: true, force: true });
  });
  const quota = (short: number, mode = "normal") =>
    writeFileSync(join(cwd, "settings.json"), JSON.stringify({ mode, short, weekly: 82 }));
  const run = (event: string, input: Record<string, unknown> = {}) => execFileSync(process.execPath, [
    cli, "hook-context", "--state-dir", directory,
  ], {
    cwd,
    input: JSON.stringify({ cwd, session_id: sessionId, turn_id: "turn-one", hook_event_name: event, ...input }),
    env: { ...process.env, QUOTA_CODEX_BIN: fixture, QUOTA_FIXTURE_DIR: cwd },
    encoding: "utf8",
    stdio: ["pipe", "pipe", "pipe"],
  }).trim();
  const calls = () => existsSync(join(cwd, "calls.jsonl")) ? readFileSync(join(cwd, "calls.jsonl"), "utf8") : "";
  function ageObservation()
  {
    const cache = new DatabaseSync(cachePath);
    try
    {
      assert.equal(cache.prepare("UPDATE observations SET checked = ? WHERE session = ?").run(Date.now() - 60_000, key).changes, 1);
    }
    finally
    {
      cache.close();
    }
  }
  return { cwd, directory, sessionId, quota, run, calls, ageObservation };
}

test("an interactive prompt reads quota, a later tool can observe falling quota, and intervening calls are throttled", t =>
{
  const s = setup(t);
  s.quota(65);
  const initial = JSON.parse(s.run("UserPromptSubmit", { prompt: "prompt-content-is-private" })).hookSpecificOutput;
  assert.equal(initial.hookEventName, "UserPromptSubmit");
  assert.match(initial.additionalContext, /当前额度策略 continue/);
  assert.match(initial.additionalContext, /闲聊和简短答疑照常/);
  assert.match(initial.additionalContext, /剩余 65%，观察时间 \d{4}-/);
  assert.doesNotMatch(initial.additionalContext, /prompt-content-is-private/);
  assert.equal(s.run("PreToolUse", { tool_input: { command: "npm run build" } }), "");
  s.quota(1);
  assert.equal(s.run("PostToolUse"), "");
  assert.equal(s.calls().match(/account\/rateLimits\/read/g)?.length, 1);

  s.ageObservation();
  assert.equal(s.run("PostToolUse", { turn_id: "old-turn" }), "");
  const update = JSON.parse(s.run("PostToolUse")).hookSpecificOutput;
  assert.equal(update.hookEventName, "PostToolUse");
  assert.match(update.additionalContext, /当前额度策略 checkpoint，剩余 1%，观察时间 \d{4}-/);
  assert.match(update.additionalContext, /save_work_checkpoint/);
  assert.equal(s.calls().match(/account\/rateLimits\/read/g)?.length, 2);
  assert.doesNotMatch(s.calls(), /prompt-content-is-private|turn\/start/);
});

test("unavailable quota preserves ordinary requests without a hook block", t =>
{
  const s = setup(t);
  s.quota(0, "network");
  const output = JSON.parse(s.run("UserPromptSubmit"));
  assert.equal(output.decision, undefined);
  assert.equal(output.continue, undefined);
  assert.match(output.hookSpecificOutput.additionalContext, /当前额度策略 unavailable/);
});

test("the deadline hook keeps the existing managed worker decisions without a separate quota read", t =>
{
  const s = setup(t);
  const plan = parsePlan(JSON.parse(readFileSync(new URL("../examples/two-step.json", import.meta.url), "utf8")));
  const state = new State(s.directory);
  let worktree: string;
  try
  {
    const task = state.create({ path: s.cwd, common: s.cwd, base: "fixture" }, plan);
    worktree = task.worktree;
    mkdirSync(worktree, { recursive: true });
    state.update(task.id, active =>
    {
      active.phase = "closing";
      active.thread = s.sessionId;
      active.attempt = { id: "attempt", step: plan.steps[0].id, turnId: "turn-one", verifyStarted: false };
    });
  }
  finally
  {
    state.close();
  }
  const initial = JSON.parse(s.run("UserPromptSubmit", { cwd: worktree })).hookSpecificOutput;
  assert.match(initial.additionalContext, /受额度调度。当前步骤/);
  const blocked = JSON.parse(s.run("PreToolUse", { cwd: worktree, tool_input: { command: "npm ci" } }));
  assert.equal(blocked.hookSpecificOutput.permissionDecision, "deny");
  assert.equal(s.run("PostToolUse", { cwd: worktree }), "");
  assert.equal(s.calls(), "");
});
