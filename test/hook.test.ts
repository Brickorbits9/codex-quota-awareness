import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { patchQuotaSettings } from "../src/settings.ts";
import { State } from "../src/state.ts";
import { parsePlan } from "../src/task-plan.ts";

const cli = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
const fixture = fileURLToPath(new URL("./fixtures/scheduler-codex.mjs", import.meta.url));

function setup(t: TestContext)
{
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), "quota-hook-test-")));
  const directory = join(cwd, "state");
  const sessionId = randomUUID();
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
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
  return { cwd, directory, sessionId, quota, run, calls };
}

test("ordinary prompts and tool hooks never read quota", t =>
{
  const s = setup(t);
  for (const [percent, mode] of [[65, "normal"], [1, "normal"], [0, "network"]] as const)
  {
    s.quota(percent, mode);
    assert.equal(s.run("UserPromptSubmit", { prompt: "prompt-content-is-private" }), "");
    assert.equal(s.run("PreToolUse", { tool_input: { command: "npm run build" } }), "");
    assert.equal(s.run("PostToolUse"), "");
  }
  assert.equal(s.calls(), "");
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
      active.phase = "running";
      active.thread = s.sessionId;
      active.attempt = { id: "attempt", step: plan.steps[0].id, turnId: "turn-one", verifyStarted: false };
    });
    state.update(task.id, active =>
    {
      active.phase = "closing";
    });
  }
  finally
  {
    state.close();
  }
  assert.equal(s.run("UserPromptSubmit"), "");
  assert.equal(s.run("UserPromptSubmit", { cwd: worktree, session_id: randomUUID() }), "");
  const initial = JSON.parse(s.run("UserPromptSubmit", { cwd: worktree })).hookSpecificOutput;
  assert.match(initial.additionalContext, /受额度调度。当前步骤/);
  const blocked = JSON.parse(s.run("PreToolUse", { cwd: worktree, tool_input: { command: "npm ci" } }));
  assert.equal(blocked.hookSpecificOutput.permissionDecision, "deny");
  assert.equal(s.run("PreToolUse", { cwd: worktree, turn_id: "later-turn", tool_input: { command: "npm ci" } }), "");
  assert.equal(s.run("PostToolUse", { cwd: worktree }), "");
  patchQuotaSettings({ enabled: false }, s.directory);
  assert.equal(s.run("UserPromptSubmit", { cwd: worktree }), "");
  assert.equal(s.run("PreToolUse", { cwd: worktree, tool_input: { command: "npm ci" } }), "");
  patchQuotaSettings({ enabled: true }, s.directory);
  assert.match(s.run("PreToolUse", { cwd: worktree, tool_input: { command: "npm ci" } }), /deny/);
  assert.equal(s.calls(), "");
});
