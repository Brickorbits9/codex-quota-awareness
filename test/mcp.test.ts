import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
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
const tool = "read_codex_quota";

async function makeFixture(t: TestContext, mode = "fixture")
{
  const cwd = await mkdtemp(join(tmpdir(), "quota-mcp-fixture-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const settings = join(cwd, "settings.json");
  const update = (short: number, weekly: number) => writeFile(settings, JSON.stringify({ mode, short, weekly }));
  const env = { QUOTA_CODEX_BIN: fixture, QUOTA_FIXTURE_DIR: cwd };
  await update(45, 81);
  return { cwd, env, update };
}

async function readQuota(client: Client)
{
  const result = await client.callTool({ name: tool, arguments: {} });
  assert.notEqual(result.isError, true);
  assert.doesNotMatch(JSON.stringify(result), /fixture-usage|original-user|accountId|userId/);
  assert.ok("structuredContent" in result);
  const snapshot = result.structuredContent as {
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

test("an MCP stdio client discovers the read-only tool and refreshes its quota from App Server", async t =>
{
  const { cwd, env, update } = await makeFixture(t);
  const client = new Client({ name: "quota-smoke", version: "1" });
  const transport = new StdioClientTransport({ command: process.execPath, args: [cli, "stdio"], cwd, env });
  t.after(() => client.close());
  await client.connect(transport);

  const { tools } = await client.listTools();
  assert.deepEqual(tools.map(item => item.name), [tool]);
  assert.equal(tools[0].annotations?.readOnlyHint, true);
  assert.deepEqual(await readQuota(client), [45, 81]);
  await update(38, 72);
  assert.deepEqual(await readQuota(client), [38, 72]);

  const calls = await readFile(join(cwd, "calls.jsonl"), "utf8");
  assert.equal(calls.match(/account\/rateLimits\/read/g)?.length, 2);
  assert.doesNotMatch(calls, /thread\/start|turn\/start/);
});

test("an App Server outage is surfaced as a tool error without invented quota", async t =>
{
  const { cwd, env } = await makeFixture(t, "network");
  const client = new Client({ name: "quota-smoke", version: "1" });
  const transport = new StdioClientTransport({ command: process.execPath, args: [cli], cwd, env });
  t.after(() => client.close());
  await client.connect(transport);

  const result = await client.callTool({ name: tool, arguments: {} });
  assert.equal(result.isError, true);
  assert.doesNotMatch(JSON.stringify(result), /remainingPercent|fixture-usage|original-user/);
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
  assert.deepEqual((await client.listTools()).tools.map(item => item.name), [tool]);
  assert.deepEqual(await readQuota(client), [45, 81]);
});
