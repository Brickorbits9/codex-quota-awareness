import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:net";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

const cli = fileURLToPath(new URL("../src/mcp-cli.ts", import.meta.url));
const fixture = fileURLToPath(new URL("./fixtures/scheduler-codex.mjs", import.meta.url));
const quotaTool = "read_codex_quota";
const budgetTool = "check_work_budget";
const saveTool = "save_work_checkpoint";
const loadTool = "load_work_checkpoint";
const toolNames = [budgetTool, loadTool, quotaTool, saveTool].sort();

async function makeFixture(t: TestContext, mode = "fixture")
{
  const cwd = await mkdtemp(join(tmpdir(), "quota-mcp-fixture-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const settings = join(cwd, "settings.json");
  const update = (short: number, weekly: number) => writeFile(settings, JSON.stringify({ mode, short, weekly }));
  const env = { QUOTA_CODEX_BIN: fixture, QUOTA_FIXTURE_DIR: cwd, QUOTA_STATE_DIR: join(cwd, "state") };
  await update(45, 81);
  return { cwd, env, update };
}

async function connectStdio(t: TestContext, cwd: string, env: Record<string, string>, args = [cli, "stdio"])
{
  const client = new Client({ name: "quota-smoke", version: "1" });
  const transport = new StdioClientTransport({ command: process.execPath, args, cwd, env });
  t.after(() => client.close());
  await client.connect(transport);
  return client;
}

async function callTool(client: Client, name: string, args: Record<string, unknown> = {})
{
  const result = await client.callTool({ name, arguments: args });
  assert.notEqual(result.isError, true, JSON.stringify(result));
  assert.doesNotMatch(JSON.stringify(result), /fixture-usage|original-user|accountId|userId/);
  assert.ok("structuredContent" in result);
  const value = result.structuredContent;
  assert.ok(value && typeof value === "object" && !Array.isArray(value));
  return value as Record<string, unknown>;
}

async function readQuota(client: Client)
{
  const snapshot = await callTool(client, quotaTool) as {
    scope: string;
    source: string;
    observedAt: string;
    ordinaryUsageAllowed: boolean;
    buckets: {
      limitId: string;
      primary: { windowDurationMins: number; remainingPercent: number };
      secondary: { windowDurationMins: number; remainingPercent: number };
    }[];
  };
  assert.equal(snapshot.scope, "codex");
  assert.equal(snapshot.source, "account/rateLimits/read");
  assert.equal(snapshot.ordinaryUsageAllowed, true);
  assert.ok(Math.abs(Date.now() - Date.parse(snapshot.observedAt)) < 10_000);
  assert.equal(snapshot.buckets.length, 1);
  const [bucket] = snapshot.buckets;
  assert.equal(bucket.limitId, "codex");
  assert.equal(bucket.primary.windowDurationMins, 300);
  assert.equal(bucket.secondary.windowDurationMins, 10_080);
  return [bucket.primary.remainingPercent, bucket.secondary.remainingPercent];
}

test("an MCP stdio client discovers the workflow tools and refreshes the legacy quota view", async t =>
{
  const { cwd, env, update } = await makeFixture(t);
  const client = await connectStdio(t, cwd, env);

  const { tools } = await client.listTools();
  assert.deepEqual(tools.map(item => item.name).sort(), toolNames);
  assert.equal(tools.find(item => item.name === budgetTool)?.annotations?.readOnlyHint, true);
  assert.equal(tools.find(item => item.name === quotaTool)?.annotations?.readOnlyHint, true);
  assert.equal(tools.find(item => item.name === loadTool)?.annotations?.readOnlyHint, true);
  assert.equal(tools.find(item => item.name === saveTool)?.annotations?.readOnlyHint, false);
  assert.deepEqual(await readQuota(client), [45, 81]);
  await update(38, 72);
  assert.deepEqual(await readQuota(client), [38, 72]);

  const calls = await readFile(join(cwd, "calls.jsonl"), "utf8");
  assert.equal(calls.match(/account\/rateLimits\/read/g)?.length, 2);
  assert.doesNotMatch(calls, /thread\/start|turn\/start/);
});

test("work budget refreshes and limits new work by cost and the tighter quota window", async t =>
{
  const { cwd, env, update } = await makeFixture(t);
  const client = await connectStdio(t, cwd, env);

  const initial = await callTool(client, budgetTool, { effort: "medium" });
  assert.equal(initial.status, "continue");
  assert.equal(initial.remainingPercent, 45);
  assert.ok(typeof initial.observedAt === "string");
  assert.ok(Math.abs(Date.now() - Date.parse(initial.observedAt)) < 10_000);
  assert.ok(!("snapshot" in initial));

  for (const [remaining, effort, status] of [
    [23, "high", "continue"],
    [12, "medium", "short"],
    [13, "medium", "continue"],
    [8, "high", "short"],
    [6, "low", "short"],
  ] as const) {
    await update(remaining, 81);
    const decision = await callTool(client, budgetTool, { effort });
    assert.equal(decision.status, status);
    assert.equal(decision.remainingPercent, remaining);
  }

  await update(45, 5);
  const depleted = await callTool(client, budgetTool, { effort: "low" });
  assert.equal(depleted.status, "checkpoint");
  assert.equal(depleted.remainingPercent, 5);
  assert.ok(typeof depleted.recheckAt === "string");
  assert.ok(Date.parse(depleted.recheckAt) > Date.now());
  assert.ok(depleted.reason);
  assert.ok(depleted.guidance);

  const calls = await readFile(join(cwd, "calls.jsonl"), "utf8");
  assert.equal(calls.match(/account\/rateLimits\/read/g)?.length, 7);
  assert.doesNotMatch(calls, /thread\/start|turn\/start/);
});

test("a quota reply slower than the old Work deadline still produces a decision", async t =>
{
  const { cwd, env, update } = await makeFixture(t, "slow-budget");
  await update(8, 81);
  const client = await connectStdio(t, cwd, env);
  const decision = await callTool(client, budgetTool, { effort: "low" });
  assert.equal(decision.status, "short");
  assert.equal(decision.remainingPercent, 8);
});

test("an App Server outage returns an unavailable budget without invented quota", async t =>
{
  const { cwd, env } = await makeFixture(t, "network");
  const client = await connectStdio(t, cwd, env, [cli]);

  const budget = await callTool(client, budgetTool, { effort: "high" });
  assert.equal(budget.status, "unavailable");
  assert.equal(budget.remainingPercent, null);
  assert.ok(budget.reason);
  assert.ok(budget.guidance);

  const result = await client.callTool({ name: quotaTool, arguments: {} });
  assert.equal(result.isError, true);
  assert.doesNotMatch(JSON.stringify(result), /remainingPercent|fixture-usage|original-user/);
});

test("checkpoint state survives a new MCP process and an unknown checkpoint ID reveals no state", async t =>
{
  const { cwd, env } = await makeFixture(t, "network");
  const first = await connectStdio(t, cwd, env);
  const checkpoint = {
    goal: "完成资料核对",
    completed: ["读取要求", "核对目录"],
    nextStep: "重新检查缺失条目",
    artifacts: ["核对记录.md"],
    verification: "现有条目已通过复核",
  };
  const saved = await callTool(first, saveTool, checkpoint);
  assert.ok(typeof saved.checkpointId === "string");
  assert.ok(typeof saved.savedAt === "string");
  assert.ok(Math.abs(Date.now() - Date.parse(saved.savedAt)) < 10_000);
  await first.close();

  const second = await connectStdio(t, cwd, env);
  const restored = await callTool(second, loadTool, { checkpointId: saved.checkpointId });
  assert.equal(restored.checkpointId, saved.checkpointId);
  assert.equal(restored.savedAt, saved.savedAt);
  for (const [key, value] of Object.entries(checkpoint))
  {
    assert.deepEqual(restored[key], value);
  }

  const lastCharacter = saved.checkpointId.at(-1);
  const guessedId = saved.checkpointId.slice(0, -1) + (lastCharacter === "0" ? "1" : "0");
  const missing = await second.callTool({ name: loadTool, arguments: { checkpointId: guessedId } });
  assert.equal(missing.isError, true);
  assert.doesNotMatch(JSON.stringify(missing), /完成资料核对|核对记录/);
  await assert.rejects(readFile(join(cwd, "calls.jsonl")), { code: "ENOENT" });
});

test("invalid effort and checkpoint fields are rejected before reading quota or storing a checkpoint", async t =>
{
  const { cwd, env } = await makeFixture(t);
  const client = await connectStdio(t, cwd, env);
  const inputs = [
    { name: budgetTool, arguments: { effort: "extreme" } },
    { name: saveTool, arguments: { goal: "", completed: [], nextStep: "继续核对" } },
    { name: saveTool, arguments: { goal: "核对资料", completed: [], nextStep: "x".repeat(8192) } },
    { name: loadTool, arguments: { checkpointId: "../settings.json" } },
  ];
  for (const input of inputs)
  {
    assert.equal((await client.callTool(input)).isError, true);
  }
  await assert.rejects(readFile(join(cwd, "calls.jsonl")), { code: "ENOENT" });
  await assert.rejects(readdir(env.QUOTA_STATE_DIR), { code: "ENOENT" });
});

async function reservePort()
{
  const listener = createServer().listen(0, "127.0.0.1");
  await once(listener, "listening");
  const address = listener.address();
  assert.ok(address && typeof address === "object");
  const closed = once(listener, "close");
  listener.close();
  await closed;
  return String(address.port);
}

test("Streamable HTTP rejects missing or incorrect credentials and returns quota to an authorized MCP client", { timeout: 20_000 }, async t =>
{
  const { cwd, env } = await makeFixture(t);
  const token = "quota-test-token-for-streamable-http";
  const port = await reservePort();
  const child = spawn(process.execPath, [cli, "http"], {
    cwd,
    env: { ...process.env, ...env, QUOTA_MCP_HTTP_PORT: port, QUOTA_MCP_HTTP_TOKEN: token },
    stdio: ["ignore", "ignore", "pipe"],
  });
  const exited = once(child, "exit");
  let stderr = "";
  child.stderr.setEncoding("utf8").on("data", chunk =>
  {
    stderr = (stderr + chunk).slice(-4096);
  });
  t.after(async () =>
  {
    child.kill();
    await exited;
  });

  const url = new URL(`http://127.0.0.1:${port}/mcp`);
  const request = {
    method: "POST",
    headers: { Accept: "application/json, text/event-stream", "Content-Type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
  };
  let response;
  for (let count = 0; count < 40; count++)
  {
    response = await fetch(url, { ...request, signal: AbortSignal.timeout(500) }).catch(() => undefined);
    if (response || child.exitCode !== null) break;
    await delay(50);
  }
  assert.equal(response?.status, 401, stderr || "The MCP HTTP server did not challenge the request");
  assert.equal((await fetch(url, {
    ...request,
    headers: { ...request.headers, Authorization: "Bearer wrong-token" },
    signal: AbortSignal.timeout(500),
  })).status, 401);
  await assert.rejects(readFile(join(cwd, "calls.jsonl")), { code: "ENOENT" });

  const client = new Client({ name: "quota-smoke", version: "1" });
  const transport = new StreamableHTTPClientTransport(url, {
    requestInit: { headers: { Authorization: `Bearer ${token}` } },
  });
  t.after(() => client.close());
  await client.connect(transport);
  assert.deepEqual((await client.listTools()).tools.map(item => item.name).sort(), toolNames);
  const budget = await callTool(client, budgetTool, { effort: "medium" });
  assert.equal(budget.status, "continue");
  assert.equal(budget.remainingPercent, 45);
});
