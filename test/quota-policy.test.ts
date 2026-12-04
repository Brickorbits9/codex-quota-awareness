import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { readQuotaPolicy } from "../src/quota-policy.ts";
import { patchQuotaSettings } from "../src/settings.ts";

test("threshold changes reuse healthy observations and failure cooldowns while confirming stops with a fresh read", async t =>
{
  const cwd = await mkdtemp(join(tmpdir(), "quota-policy-settings-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const directory = join(cwd, "state");
  const environment = {
    QUOTA_CODEX_BIN: fileURLToPath(new URL("./fixtures/scheduler-codex.mjs", import.meta.url)),
    QUOTA_FIXTURE_DIR: cwd,
  };
  for (const [name, value] of Object.entries(environment))
  {
    const previous = process.env[name];
    process.env[name] = value;
    t.after(() =>
    {
      if (previous === undefined) delete process.env[name];
      else process.env[name] = previous;
    });
  }

  function fixture(mode: string, short: number)
  {
    return writeFile(join(cwd, "settings.json"), JSON.stringify({ mode, short, weekly: 81 }));
  }

  async function probeCount()
  {
    const calls = await readFile(join(cwd, "calls.jsonl"), "utf8");
    return calls.match(/account\/rateLimits\/read/g)?.length ?? 0;
  }

  await fixture("normal", 45);
  assert.equal((await readQuotaPolicy("high", { cwd, directory })).status, "continue");
  assert.equal(await probeCount(), 1);

  patchQuotaSettings({ fiveHourPercent: 42 }, directory);
  const revised = await readQuotaPolicy("high", { cwd, directory });
  assert.equal(revised.status, "short");
  assert.equal(revised.remainingPercent, 45);
  assert.equal(await probeCount(), 1);

  await fixture("normal", 70);
  patchQuotaSettings({ fiveHourPercent: 45 }, directory);
  const rechecked = await readQuotaPolicy("high", { cwd, directory });
  assert.equal(rechecked.status, "continue");
  assert.equal(rechecked.remainingPercent, 70);
  assert.equal(await probeCount(), 2);

  await fixture("network", 70);
  const unavailable = await readQuotaPolicy("high", { cwd, directory, force: true });
  assert.equal(unavailable.remainingPercent, null);
  patchQuotaSettings({ sevenDayPercent: 9 }, directory);
  await fixture("normal", 70);
  assert.deepEqual(await readQuotaPolicy("high", { cwd, directory }), unavailable);
  assert.equal(await probeCount(), 3);
});
