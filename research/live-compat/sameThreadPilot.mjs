import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, readdirSync, rmdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { AppServer, AppServerError } from "../../src/app-server.ts";
import { resolveCodexRuntime } from "../../src/codex-version.ts";
import { summarizeRateLimits } from "../../src/quota.ts";

const safeItems = new Set(["userMessage", "agentMessage", "reasoning", "plan"]);
const controls = ["apps", "hooks", "in_app_browser", "plugins", "remote_plugin", "shell_tool", "skill_mcp_dependency_install"];
const threadPolicy = { sandbox: "read-only", approvalPolicy: "never", modelProvider: "openai" };
const evidence = {
  schemaVersion: 1,
  source: "live-codex-app-server-stdio",
  environment: { os: process.platform, architecture: process.arch, node: process.version },
  startedAt: new Date().toISOString(),
  gitCommit: execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim(),
  runnerSha256: createHash("sha256").update(readFileSync(new URL(import.meta.url))).digest("hex"),
  modelTurnRequests: 0,
  maximumModelTurnRequests: 2,
  naturalResetObserved: false,
  budgetExhaustionInduced: false,
  disabledFeatures: controls,
};
const cwd = mkdtempSync(join(tmpdir(), "quota-continuity-pilot-"));
const canary = randomBytes(9).toString("hex");
let first;
let second;
let stage = "resolve-runtime";

function requireCondition(condition, failureCode)
{
  if (!condition) throw new Error(failureCode);
}

function diagnostics(error)
{
  const message = error instanceof Error ? error.message : "";
  return {
    code: /^[a-z][a-z-]+$/.test(message) ? message : "runtime-or-protocol-error",
    explicitBudgetLimit: error instanceof AppServerError && error.rateLimited,
    jsonRpcCode: message.match(/\bJSON-RPC (-?\d+)\b/)?.[1] ?? null,
    httpStatus: message.match(/\bHTTP (401|403|407|429|500|502|503|504)\b/)?.[1] ?? null,
  };
}

function connect(runtime)
{
  return AppServer.connect({
    cwd,
    signal: AbortSignal.timeout(55_000),
    command: {
      binary: runtime.binary,
      args: ["app-server", "--listen", "stdio://", "-c", 'web_search="disabled"', "-c", "mcp_servers={}",
        ...controls.flatMap(name => ["--disable", name])],
    },
  });
}

async function verifyInitialBudget(server)
{
  const { account } = await server.request("account/read", { refreshToken: false });
  requireCondition(account?.type === "chatgpt", "chatgpt-authentication-required");
  const raw = await server.request("account/rateLimits/read", { excludeResetCreditDetails: true });
  const snapshot = summarizeRateLimits(raw);
  const codex = snapshot.buckets.find(bucket => bucket.limitId === "codex");
  const windows = [codex?.primary, codex?.secondary];
  const clock = Date.parse(snapshot.observedAt);
  const requiredWindows = [300, 10_080];
  requireCondition(snapshot.ordinaryUsageAllowed === true && codex && !codex.spendControlReached && !codex.rateLimitReachedType,
    "budget-authorization-unavailable");
  requireCondition(requiredWindows.every(minutes => windows.some(window => window?.windowDurationMins === minutes &&
    window.remainingPercent !== null && window.remainingPercent > 20 && Date.parse(window.resetsAt ?? "") > clock)),
  "budget-window-insufficient-or-unavailable");
  return { authMode: "chatgpt", minutes: requiredWindows, bothAboveTwentyPercent: true };
}

async function runTurn(server, threadId, input)
{
  requireCondition(evidence.modelTurnRequests < evidence.maximumModelTurnRequests, "model-turn-cap-reached");
  const started = performance.now();
  const early = new Map();
  let turnId;
  let deliver;
  const completion = new Promise(resolve => { deliver = resolve; });
  const stop = server.subscribe(event =>
  {
    if (event.method !== "turn/completed" || event.params.threadId !== threadId) return;
    const { turn } = event.params;
    if (turn.id === turnId) deliver(turn);
    if (!turnId) early.set(turn.id, turn);
  });
  try
  {
    evidence.modelTurnRequests++;
    const { turn } = await server.request("turn/start", {
      threadId,
      input: [{ type: "text", text: input, text_elements: [] }],
      effort: "low",
      approvalPolicy: "never",
      sandboxPolicy: { type: "readOnly", networkAccess: false },
    });
    turnId = turn.id;
    const final = early.get(turnId) ?? await server.waitFor(completion, 28_000, () => new Error("model-turn-timeout"));
    return { id: turnId, status: final.status, durationMs: Math.round(performance.now() - started),
      explicitBudgetLimit: ["usageLimitExceeded", "rateLimitExceeded"].includes(final.error?.codexErrorInfo) };
  }
  finally
  {
    stop();
  }
}

async function readHistory(server, threadId)
{
  const { data } = await server.request("thread/turns/list", { threadId, limit: 2, sortDirection: "desc", itemsView: "full" });
  return data;
}

function validateTurn(history, turnId, expected)
{
  const turn = history.find(record => record.id === turnId);
  const itemTypes = Object.fromEntries([...new Set((turn?.items ?? []).map(item => item.type))].sort().map(type =>
    [type, turn.items.filter(item => item.type === type).length]));
  const userMessages = turn?.items.filter(item => item.type === "userMessage") ?? [];
  return {
    found: Boolean(turn),
    status: turn?.status ?? null,
    matchesExpected: (turn?.items.filter(item => item.type === "agentMessage").at(-1)?.text ?? "").trim() === expected,
    noToolOrSideEffectItems: Object.keys(itemTypes).every(type => safeItems.has(type)),
    userMessageCount: userMessages.length,
    canaryPresentInUserInput: userMessages.some(item => item.content.some(content =>
      content.type === "text" && content.text.includes(canary))),
    itemTypes,
  };
}

try
{
  const runtime = resolveCodexRuntime();
  evidence.codexVersion = runtime.version;
  stage = "connect-first-process";
  first = await connect(runtime);
  stage = "authorize-pilot-budget";
  evidence.initialBudget = await verifyInitialBudget(first);
  stage = "start-persistent-isolated-thread";
  const { thread, model } = await first.request("thread/start", { ...threadPolicy, cwd, ephemeral: false });
  evidence.model = /^[a-zA-Z0-9._-]{1,60}$/.test(model) ? model : "unreported";
  stage = "first-model-turn";
  const initial = await runTurn(first, thread.id,
    "This local test requires a text-only reply. Do not call tools. Remember this independent test canary for the next turn. " +
    `Reply with exactly INITIAL_CANARY ${canary}`);
  evidence.firstTurn = { status: initial.status, durationMs: initial.durationMs, explicitBudgetLimit: initial.explicitBudgetLimit };
  requireCondition(initial.status === "completed", "first-turn-not-completed");
  evidence.firstTurn.history = validateTurn(await readHistory(first, thread.id), initial.id, `INITIAL_CANARY ${canary}`);
  requireCondition(evidence.firstTurn.history.matchesExpected && evidence.firstTurn.history.noToolOrSideEffectItems,
    "first-turn-validation-failed");
  stage = "stop-first-app-server";
  await first.close();
  first = undefined;
  evidence.firstProcessClosed = true;
  stage = "resume-in-new-app-server";
  second = await connect(runtime);
  const resumed = await second.request("thread/resume", { ...threadPolicy, cwd, threadId: thread.id, excludeTurns: true });
  evidence.threadIdMatches = resumed.thread.id === thread.id;
  evidence.modelMatchesAfterResume = resumed.model === model;
  const persisted = await readHistory(second, thread.id);
  evidence.persistedInitialHistory = validateTurn(persisted, initial.id, `INITIAL_CANARY ${canary}`);
  requireCondition(evidence.threadIdMatches && evidence.modelMatchesAfterResume && evidence.persistedInitialHistory.matchesExpected,
    "history-or-identity-after-resume-failed");
  stage = "second-model-turn";
  const continuation = await runTurn(second, thread.id, "Do not call tools. In this text-only continuation test, " +
    "recall the test canary from the last turn. Reply with exactly RESUMED_CANARY, a space, then that canary.");
  evidence.secondTurn = { status: continuation.status, durationMs: continuation.durationMs,
    explicitBudgetLimit: continuation.explicitBudgetLimit };
  requireCondition(continuation.status === "completed", "second-turn-not-completed");
  const finalHistory = await readHistory(second, thread.id);
  evidence.secondTurn.history = validateTurn(finalHistory, continuation.id, `RESUMED_CANARY ${canary}`);
  evidence.twoTurnsPersistedInOrder = finalHistory[0]?.id === continuation.id && finalHistory[1]?.id === initial.id;
  requireCondition(evidence.twoTurnsPersistedInOrder && evidence.secondTurn.history.matchesExpected &&
    evidence.secondTurn.history.noToolOrSideEffectItems && !evidence.secondTurn.history.canaryPresentInUserInput,
  "continuation-validation-failed");
  evidence.result = "passed";
}
catch (error)
{
  evidence.result = "failed";
  evidence.failure = { stage, ...diagnostics(error) };
  process.exitCode = 1;
}
finally
{
  const closed = await Promise.allSettled([first?.close(), second?.close()]);
  evidence.activeAppServersClosed = closed.every(result => result.status === "fulfilled");
  evidence.emptyIsolatedWorkspaceAfterExperiment = readdirSync(cwd).length === 0;
  if (evidence.emptyIsolatedWorkspaceAfterExperiment) rmdirSync(cwd);
  if (!evidence.activeAppServersClosed || !evidence.emptyIsolatedWorkspaceAfterExperiment) process.exitCode = 1;
  process.stdout.write(`${JSON.stringify(evidence, null, 2)}\n`);
}
