import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { performance } from "node:perf_hooks";
import { AppServer, AppServerError } from "../../src/app-server.ts";
import { resolveCodexRuntime } from "../../src/codex-version.ts";
import { summarizeRateLimits } from "../../src/quota.ts";

function classifyError(error)
{
  const message = error instanceof Error ? error.message : "";
  return {
    status: "failure",
    kind: error instanceof AppServerError ? "json-rpc" : "runtime",
    explicitBudgetLimit: error instanceof AppServerError && error.rateLimited,
    timeout: /timed?\s*out|超时/i.test(message),
    jsonRpcCode: message.match(/\bJSON-RPC (-?\d+)\b/)?.[1] ?? null,
    httpStatus: message.match(/\bHTTP (401|403|407|429|500|502|503|504)\b/)?.[1] ?? null,
  };
}

function usageBand(remainingPercent)
{
  if (remainingPercent === null) return null;
  if (remainingPercent === 0) return "0%";
  if (remainingPercent <= 1) return "(0%, 1%]";
  if (remainingPercent <= 8) return "(1%, 8%]";
  if (remainingPercent <= 20) return "(8%, 20%]";
  return "(20%, 100%]";
}

function summarizeWindows(snapshot)
{
  const observedAt = Date.parse(snapshot.observedAt);
  const windows = snapshot.buckets.flatMap(bucket => [bucket.primary, bucket.secondary]);
  return {
    ordinaryUsageAllowed: snapshot.ordinaryUsageAllowed,
    bucketCount: snapshot.buckets.length,
    codexBucketPresent: snapshot.buckets.some(bucket => bucket.limitId === "codex"),
    budgetFlagsPresent: snapshot.buckets.some(bucket => Boolean(bucket.spendControlReached || bucket.rateLimitReachedType)),
    absentWindowFields: windows.filter(window => window === null).length,
    buckets: snapshot.buckets.map(bucket => ({
      category: bucket.limitId === "codex" ? "codex" : "additional",
      windows: [bucket.primary, bucket.secondary].filter(Boolean).map(window => ({
        minutes: window.windowDurationMins,
        usageBand: usageBand(window.remainingPercent),
        resetAvailable: window.resetsAt !== null,
        resetInFuture: window.resetsAt === null ? null : Date.parse(window.resetsAt) > observedAt,
      })),
    })),
  };
}

function fingerprint(path)
{
  return createHash("sha256").update(readFileSync(new URL(path, import.meta.url))).digest("hex");
}

const evidence = {
  schemaVersion: 1,
  environment: { os: process.platform, architecture: process.arch, node: process.version },
  startedAt: new Date().toISOString(),
  source: "local-codex-app-server-stdio",
  requested: [],
  gitCommit: execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim(),
  sourceSha256: {
    runner: fingerprint("./readQuota.mjs"),
    appServer: fingerprint("../../src/app-server.ts"),
    quotaSummary: fingerprint("../../src/quota.ts"),
    codexRuntime: fingerprint("../../src/codex-version.ts"),
  },
  threadCreates: 0,
  modelTurns: 0,
};
let server;
let step = "resolve-runtime";
try
{
  const runtime = resolveCodexRuntime();
  evidence.codexVersion = runtime.version;
  step = "initialize";
  const signal = AbortSignal.timeout(12_000);
  const started = performance.now();
  server = await AppServer.connect({
    cwd: process.cwd(), signal, command: { binary: runtime.binary, args: ["app-server", "--listen", "stdio://"] },
  });
  evidence.initializeMs = Math.round(performance.now() - started);
  step = "account/read";
  evidence.requested.push(step);
  const accountStart = performance.now();
  const { account } = await server.request("account/read", { refreshToken: false });
  evidence.account = {
    mode: account?.type === "chatgpt" ? "chatgpt" : account ? "other" : "none",
    subscriptionClassAvailable: account?.type === "chatgpt" && typeof account.planType === "string",
    durationMs: Math.round(performance.now() - accountStart),
  };
  if (account?.type === "chatgpt")
  {
    step = "account/rateLimits/read";
    evidence.requested.push(step);
    const quotaStart = performance.now();
    const response = await server.request("account/rateLimits/read", { excludeResetCreditDetails: true });
    evidence.quota = {
      status: "success",
      durationMs: Math.round(performance.now() - quotaStart),
      ...summarizeWindows(summarizeRateLimits(response)),
    };
  }
  else
  {
    evidence.quota = { status: "skipped", reason: "requires-chatgpt-authentication" };
  }
}
catch (error)
{
  evidence.failure = { step, ...classifyError(error) };
  process.exitCode = 1;
}
finally
{
  if (server)
  {
    try
    {
      await server.close();
      evidence.processClosed = true;
    }
    catch
    {
      evidence.processClosed = false;
      process.exitCode = 1;
    }
  }
  process.stdout.write(`${JSON.stringify(evidence, null, 2)}\n`);
}
