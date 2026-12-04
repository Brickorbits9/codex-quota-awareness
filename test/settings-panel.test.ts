import assert from "node:assert/strict";
import { access, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { serveSettingsPanel } from "../src/settings-panel.ts";
import type { QuotaSettings } from "../src/settings.ts";

function settingsRequest(url: string, change?: Partial<QuotaSettings>)
{
  const panel = new URL(url);
  return fetch(new URL("/settings", panel), {
    method: change ? "PATCH" : "GET",
    headers: {
      Authorization: `Bearer ${panel.hash.slice(1)}`,
      Origin: panel.origin,
      "Content-Type": "application/json",
    },
    body: change ? JSON.stringify(change) : undefined,
    signal: AbortSignal.timeout(10_000),
  });
}

test("open browser panels and a separate Desktop MCP process preserve concurrent edits and recover them on restart", async t =>
{
  const root = await mkdtemp(join(tmpdir(), "quota-settings-panel-"));
  const directory = join(root, "state");
  const cli = fileURLToPath(new URL("../src/mcp-cli.ts", import.meta.url));
  const fixture = fileURLToPath(new URL("./fixtures/scheduler-codex.mjs", import.meta.url));
  await writeFile(join(root, "settings.json"), JSON.stringify({ mode: "normal", short: 45, weekly: 81 }));
  const first = await serveSettingsPanel(directory);
  const second = await serveSettingsPanel(directory);
  const clients: Client[] = [];
  t.after(async () =>
  {
    await Promise.all(clients.map(client => client.close()));
    await Promise.all([first.server, second.server].map(server =>
      new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()))));
    await rm(root, { recursive: true, force: true });
  });

  async function connect()
  {
    const client = new Client({ name: "quota-settings-test", version: "1" });
    clients.push(client);
    await client.connect(new StdioClientTransport({
      command: process.execPath,
      args: [cli, "desktop-settings"],
      env: { QUOTA_STATE_DIR: directory, QUOTA_CODEX_BIN: fixture, QUOTA_FIXTURE_DIR: root },
    }));
    return client;
  }

  const browserDefaults = await settingsRequest(first.url);
  assert.equal(browserDefaults.status, 200);
  assert.deepEqual(await browserDefaults.json(), { enabled: true, fiveHourPercent: 8, sevenDayPercent: 8, autoResume: true });
  const client = await connect();
  const nativeDefaults = await client.callTool({ name: "read_native_quota_settings" });
  assert.notEqual(nativeDefaults.isError, true);
  assert.partialDeepStrictEqual(nativeDefaults.structuredContent, { values: { enabled: true, fiveHourPercent: 8, sevenDayPercent: 8, autoResume: true } });
  await assert.rejects(access(directory), { code: "ENOENT" });

  const [fiveHour, nativeUpdate, enabled] = await Promise.all([
    settingsRequest(first.url, { fiveHourPercent: 0 }),
    client.callTool({ name: "update_native_quota_settings", arguments: { set: { sevenDayPercent: 100, autoResume: false } } }),
    settingsRequest(second.url, { enabled: false }),
  ]);
  assert.equal(fiveHour.status, 200);
  assert.equal(enabled.status, 200);
  assert.notEqual(nativeUpdate.isError, true);
  assert.equal((await settingsRequest(second.url, { fiveHourPercent: 101 })).status, 422);

  const expected = { enabled: false, fiveHourPercent: 0, sevenDayPercent: 100, autoResume: false };
  for (const panel of [first, second])
  {
    const result = await settingsRequest(panel.url);
    assert.equal(result.status, 200);
    assert.deepEqual(await result.json(), expected);
  }
  await client.close();
  const restarted = await connect();
  const restored = await restarted.callTool({ name: "read_native_quota_settings" });
  assert.notEqual(restored.isError, true);
  assert.partialDeepStrictEqual(restored.structuredContent, { values: expected });
  await assert.rejects(access(join(root, "calls.jsonl")), { code: "ENOENT" });
});
