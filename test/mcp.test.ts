import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:net";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { evaluateQuotaPolicy, readQuotaPolicy } from "../src/quota-policy.ts";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

const cli = fileURLToPath(new URL("../src/mcp-cli.ts", import.meta.url));
const fixture = fileURLToPath(new URL("./fixtures/scheduler-codex.mjs", import.meta.url));
const quotaTool = "read_codex_quota";
const budgetTool = "check_work_budget";
const saveTool = "save_work_checkpoint";
const loadTool = "load_work_checkpoint";
const settingsTool = "open_quota_settings";
const updateSettingsTool = "update_quota_settings";
const nativeReadTool = "read_native_quota_settings";
const nativeUpdateTool = "update_native_quota_settings";
const panelTools = [settingsTool, updateSettingsTool, "read_quota_settings"];
const nativeTools = [...panelTools, nativeReadTool, nativeUpdateTool].sort();
const toolNames = [budgetTool, loadTool, quotaTool, saveTool, ...nativeTools].sort();

async function makeFixture(t: TestContext, mode = "fixture")
{
  const cwd = await mkdtemp(join(tmpdir(), "quota-mcp-fixture-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const settings = join(cwd, "settings.json");
  const update = (short: number, weekly: number) => writeFile(settings, JSON.stringify({ mode, short, weekly }));
  const profile = join(cwd, "profile");
  await mkdir(profile);
  await writeFile(join(profile, "auth.json"), "fixture metadata only");
  const env = { QUOTA_CODEX_BIN: fixture, QUOTA_FIXTURE_DIR: cwd, QUOTA_STATE_DIR: join(cwd, "state"), CODEX_HOME: profile };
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

  const logo = await readFile(new URL("../plugins/quota-awareness/assets/logo.png", import.meta.url));
  assert.deepEqual(client.getServerVersion()?.icons, [{
    src: `data:image/png;base64,${logo.toString("base64")}`,
    mimeType: "image/png",
    sizes: ["512x512"],
  }]);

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

test("work budget caches healthy reads and requests a checkpoint on a forced fresh read", async t =>
{
  const { cwd, env, update } = await makeFixture(t);
  const client = await connectStdio(t, cwd, env);

  const initial = await callTool(client, budgetTool, { effort: "medium" });
  assert.equal(initial.status, "continue");
  assert.equal(initial.remainingPercent, 45);
  assert.ok(typeof initial.observedAt === "string");
  assert.ok(Math.abs(Date.now() - Date.parse(initial.observedAt)) < 10_000);
  assert.ok(!("snapshot" in initial));

  await update(15, 81);
  const cached = await callTool(client, budgetTool, { effort: "medium" });
  assert.equal(cached.remainingPercent, 45);
  const reduced = await callTool(client, budgetTool, { effort: "low", force: true });
  assert.equal(reduced.status, "short");
  assert.equal(reduced.remainingPercent, 15);
  assert.equal(reduced.resumeAfter, null);
  assert.equal(Date.parse(String(reduced.recheckAt)) - Date.parse(String(reduced.observedAt)) >= 179_000, true);

  await update(45, 8);
  const depleted = await callTool(client, budgetTool, { effort: "low", force: true });
  assert.equal(depleted.status, "checkpoint");
  assert.equal(depleted.remainingPercent, 8);
  assert.ok(typeof depleted.recheckAt === "string");
  assert.ok(Date.parse(depleted.recheckAt) > Date.now());
  assert.ok(depleted.reason);
  assert.ok(depleted.guidance);
  assert.ok(Date.parse(String(depleted.resumeAfter)) > Date.now());
  await update(53, 81);
  assert.equal((await callTool(client, budgetTool, { effort: "low" })).status, "continue");

  const calls = await readFile(join(cwd, "calls.jsonl"), "utf8");
  assert.equal(calls.match(/account\/rateLimits\/read/g)?.length, 4);
  assert.doesNotMatch(calls, /thread\/start|turn\/start/);
});

test("simultaneous budget checks share one read and keep their individual effort decisions", async t =>
{
  const { cwd, env, update } = await makeFixture(t);
  await update(23, 81);
  const client = await connectStdio(t, cwd, env);
  const [low, high] = await Promise.all([
    callTool(client, budgetTool, { effort: "low" }),
    callTool(client, budgetTool, { effort: "high" }),
  ]);
  assert.equal(low.status, "continue");
  assert.equal(high.status, "short");
  assert.equal(low.recheckAt, high.recheckAt);
  const calls = await readFile(join(cwd, "calls.jsonl"), "utf8");
  assert.equal(calls.match(/account\/rateLimits\/read/g)?.length, 1);
  await assert.rejects(readdir(env.QUOTA_STATE_DIR), { code: "ENOENT" });
});

test("the settings panel saves independent pause thresholds and disables automatic quota checks", async t =>
{
  const { cwd, env, update } = await makeFixture(t);
  const client = await connectStdio(t, cwd, env);
  const { tools } = await client.listTools();
  const descriptor = tools.find(tool => tool.name === settingsTool);
  assert.equal(descriptor?.annotations?.readOnlyHint, true);
  const uri = "ui://quota-awareness/settings-v1.html";
  assert.deepEqual(descriptor?._meta?.ui, { resourceUri: uri });
  assert.deepEqual(descriptor?._meta?.["openai/ui"], { entrypoints: [{ type: "global" }, { type: "thread" }] });
  assert.deepEqual(tools.find(tool => tool.name === updateSettingsTool)?._meta?.ui, { visibility: ["app"] });
  const { contents: [panel] } = await client.readResource({ uri });
  assert.equal(panel.mimeType, "text/html;profile=mcp-app");
  assert.ok("text" in panel);
  assert.match(panel.text, /暂停任务阈值/);
  assert.match(panel.text, /src="data:image\/png;base64,/);
  assert.deepEqual(await callTool(client, settingsTool), { enabled: true, fiveHourPercent: 8, sevenDayPercent: 8, autoResume: true });

  await callTool(client, updateSettingsTool, { fiveHourPercent: 3, sevenDayPercent: 2 });
  await update(4, 3);
  assert.equal((await callTool(client, budgetTool, { effort: "low" })).status, "short");
  for (const [fiveHour, sevenDay] of [[3, 70], [70, 2]])
  {
    await update(fiveHour, sevenDay);
    const budget = await callTool(client, budgetTool, { effort: "low" });
    assert.equal(budget.status, "checkpoint");
    assert.match(String(budget.guidance), /汇报已完成事项.*检查点 ID/);
  }
  assert.equal((await client.callTool({ name: updateSettingsTool, arguments: { fiveHourPercent: 101 } })).isError, true);
  await callTool(client, updateSettingsTool, { enabled: false });
  const before = await readFile(join(cwd, "calls.jsonl"), "utf8");
  const inactive = await callTool(client, budgetTool, { effort: "high" });
  assert.equal(inactive.status, "disabled");
  assert.equal(inactive.remainingPercent, null);
  assert.equal(await readFile(join(cwd, "calls.jsonl"), "utf8"), before);
  assert.deepEqual(await readQuota(client), [70, 2]);
  await client.close();

  const resumed = await connectStdio(t, cwd, env);
  assert.deepEqual(await callTool(resumed, settingsTool), { enabled: false, fiveHourPercent: 3, sevenDayPercent: 2, autoResume: true });
  await callTool(resumed, updateSettingsTool, { enabled: true });
  assert.equal((await callTool(resumed, budgetTool, { effort: "low" })).status, "checkpoint");
});

test("the bundled desktop server connects native entrypoints and settings to the same stored fields", async t =>
{
  const { cwd, env } = await makeFixture(t);
  const legacy = await connectStdio(t, cwd, env, [cli, "stdio-compat"]);
  const savedValues = { enabled: false, fiveHourPercent: 3, sevenDayPercent: 75, autoResume: false };
  await callTool(legacy, updateSettingsTool, savedValues);
  assert.equal(legacy.getServerCapabilities()?.experimental?.["openai/settings"], undefined);

  const desktop = await connectStdio(t, cwd, env, [cli, "desktop-settings"]);
  const capability = { readTool: nativeReadTool, updateTool: nativeUpdateTool };
  assert.deepEqual(desktop.getServerCapabilities()?.experimental?.["openai/settings"], capability);
  assert.equal(desktop.getServerVersion()?.version, "0.8.0-rc.2");
  const { tools } = await desktop.listTools();
  assert.deepEqual(tools.map(tool => tool.name).sort(), nativeTools);
  const launcher = tools.find(tool => tool.name === settingsTool);
  assert.deepEqual(launcher?._meta?.ui, { resourceUri: "ui://quota-awareness/settings-v1.html", visibility: ["app"] });
  assert.deepEqual(launcher?._meta?.["openai/ui"], { entrypoints: [{ type: "global" }, { type: "thread" }] });
  assert.deepEqual(await callTool(desktop, settingsTool), savedValues);
  const nativeResult = await desktop.callTool({ name: nativeReadTool, arguments: {}, _meta: { "openai/locale": "en-US" } });
  assert.notEqual(nativeResult.isError, true, JSON.stringify(nativeResult));
  assert.deepEqual(nativeResult.content, []);
  const nativeSettings = nativeResult.structuredContent as {
    values: unknown;
    schema: { properties: Record<string, unknown> };
    layout: { items: unknown[] }[];
  };
  assert.deepEqual(nativeSettings.values, savedValues);
  assert.deepEqual(nativeSettings.schema.properties.fiveHourPercent, {
    type: "integer", minimum: 0, maximum: 100, multipleOf: 1, title: "5-hour pause threshold (%)",
  });
  assert.deepEqual(nativeSettings.layout[0].items.at(-1), { kind: "tool", tool: settingsTool });
  for (const set of [{}, { enabled: 1 }, { fiveHourPercent: 0.5 }, { fiveHourPercent: 101 }, { extra: 1 }])
  {
    assert.equal((await desktop.callTool({ name: nativeUpdateTool, arguments: { set } })).isError, true);
  }
  await Promise.all([
    callTool(desktop, nativeUpdateTool, { set: { fiveHourPercent: 0 } }),
    callTool(legacy, updateSettingsTool, { sevenDayPercent: 100 }),
  ]);
  assert.deepEqual(await callTool(legacy, settingsTool), { enabled: false, fiveHourPercent: 0, sevenDayPercent: 100, autoResume: false });
  await assert.rejects(readFile(join(cwd, "calls.jsonl")), { code: "ENOENT" });
});

test("an App Server outage allows work to continue without invented quota", async t =>
{
  const { cwd, env } = await makeFixture(t, "network");
  const client = await connectStdio(t, cwd, env, [cli]);

  const budget = await callTool(client, budgetTool, { effort: "high" });
  assert.equal(budget.status, "unavailable");
  assert.equal(budget.remainingPercent, null);
  assert.ok(budget.reason);
  assert.match(String(budget.guidance), /正常继续/);
  const callsBefore = await readFile(join(cwd, "calls.jsonl"), "utf8");
  assert.equal(callsBefore.match(/account\/rateLimits\/read/g)?.length, 1);
  const cooled = await callTool(client, budgetTool, { effort: "low" });
  assert.equal(cooled.recheckAt, budget.recheckAt);
  assert.equal(cooled.resumeAfter, null);
  await assert.rejects(readdir(env.QUOTA_STATE_DIR), { code: "ENOENT" });
  assert.equal(await readFile(join(cwd, "calls.jsonl"), "utf8").catch(() => ""), callsBefore);

  const result = await client.callTool({ name: quotaTool, arguments: {} });
  assert.equal(result.isError, true);
  assert.doesNotMatch(JSON.stringify(result), /remainingPercent|fixture-usage|original-user/);
});

test("a confirmed server refusal can pause with no guessed reset time", async t =>
{
  const { cwd, env } = await makeFixture(t, "quota-read-limit");
  const client = await connectStdio(t, cwd, env);
  const budget = await callTool(client, budgetTool, { effort: "high" });
  assert.equal(budget.status, "rate_limited");
  assert.equal(budget.remainingPercent, null);
  assert.equal(budget.resumeAfter, null);
  assert.match(String(budget.reason), /服务端报告额度限制/);
  assert.ok(Math.abs(Date.now() - Date.parse(String(budget.observedAt))) < 10_000);
});

test("missing usage permission and old refusal snapshots continue without a checkpoint", async t =>
{
  const now = Date.now();
  const stale = evaluateQuotaPolicy({
    source: "account/rateLimits/read",
    observedAt: new Date(now - 61_000).toISOString(),
    ordinaryUsageAllowed: false,
    buckets: [],
  }, "high", now);
  assert.equal(stale.status, "unavailable");
  assert.equal(stale.resumeAfter, null);

  const { cwd, env } = await makeFixture(t, "unknown");
  const client = await connectStdio(t, cwd, env);
  const budget = await callTool(client, budgetTool, { effort: "high" });
  assert.equal(budget.status, "unavailable");
  assert.equal(budget.remainingPercent, null);
  assert.equal(budget.resumeAfter, null);
});

test("normal cache expires after 45 seconds and failed reads cool down for 180 seconds", async t =>
{
  const { cwd, env, update } = await makeFixture(t);
  for (const [name, value] of Object.entries(env))
  {
    const previous = process.env[name];
    process.env[name] = value;
    t.after(() =>
    {
      if (previous === undefined) delete process.env[name];
      else process.env[name] = previous;
    });
  }
  const now = Date.now();
  t.mock.timers.enable({ apis: ["Date"], now });
  assert.equal((await readQuotaPolicy("low", { cwd })).remainingPercent, 45);
  await update(38, 81);
  t.mock.timers.setTime(now + 44_999);
  assert.equal((await readQuotaPolicy("low", { cwd })).remainingPercent, 45);
  t.mock.timers.setTime(now + 45_000);
  assert.equal((await readQuotaPolicy("low", { cwd })).remainingPercent, 38);

  const failedAt = now + 50_000;
  t.mock.timers.setTime(failedAt);
  await writeFile(join(cwd, "settings.json"), JSON.stringify({ mode: "network", short: 38, weekly: 81 }));
  assert.equal((await readQuotaPolicy("low", { cwd, force: true })).remainingPercent, null);
  await update(51, 81);
  t.mock.timers.setTime(failedAt + 179_999);
  assert.equal((await readQuotaPolicy("low", { cwd })).remainingPercent, null);
  t.mock.timers.setTime(failedAt + 180_000);
  assert.equal((await readQuotaPolicy("low", { cwd })).remainingPercent, 51);
  const calls = await readFile(join(cwd, "calls.jsonl"), "utf8");
  assert.equal(calls.match(/account\/rateLimits\/read/g)?.length, 4);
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
  assert.deepEqual(await callTool(second, saveTool, checkpoint), saved);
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
