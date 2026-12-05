import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { inspectQuota, probeRestart } from "../src/probe.ts";
import { summarizeRateLimits } from "../src/quota.ts";
import type { GetAccountRateLimitsResponse } from "../.generated/v2/GetAccountRateLimitsResponse.ts";

const fixture = fileURLToPath(new URL("./fixtures/app-server.mjs", import.meta.url));

async function makeOptions(t: TestContext, scenario: string) {
  const cwd = await mkdtemp(join(tmpdir(), "codex-quota-fixture-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  return { cwd, command: { binary: process.execPath, args: [fixture, scenario] } };
}

test("a read preserves both window durations and excludes account identifiers", async t => {
  const result = await inspectQuota(await makeOptions(t, "read"));
  assert.ok("snapshot" in result && result.snapshot);
  assert.equal(result.snapshot.ordinaryUsageAllowed, true);
  assert.deepEqual(result.snapshot.buckets.map(({ limitId, primary, secondary }) => [
    limitId, primary?.windowDurationMins, secondary?.windowDurationMins,
  ]), [["codex", 300, 10_080]]);
  assert.equal(result.snapshot.buckets[0]?.primary?.remainingPercent, 50);
  assert.doesNotMatch(JSON.stringify(result), /private-fixture-id|private@example/);
});

test("the legacy bucket works when a multi-bucket snapshot is unavailable", () => {
  const result = summarizeRateLimits({
    rateLimits: {
      limitId: "legacy",
      primary: { usedPercent: -1, windowDurationMins: null, resetsAt: null },
      secondary: null,
    },
  } as GetAccountRateLimitsResponse);
  assert.equal(result.ordinaryUsageAllowed, null);
  assert.deepEqual(result.buckets[0]?.primary, {
    usedPercent: null, remainingPercent: null, windowDurationMins: null, resetsAt: null,
  });
  assert.equal(result.buckets[0]?.secondary, null);
});

test("watch observes a sparse notification and separately confirms a full snapshot", async t => {
  const result = await inspectQuota(await makeOptions(t, "watch"), 1);
  assert.ok("notifications" in result && result.notifications);
  assert.equal(result.notifications.count, 1);
  assert.equal(result.notifications.latestByBucket[0]?.bucket.secondary, null);
  assert.ok(result.followUp && "buckets" in result.followUp);
  assert.equal(result.followUp.buckets[0]?.secondary?.remainingPercent, 90);
});

test("a probe survives an early completion notification and resumes the same thread in a new process", async t => {
  const result = await probeRestart(await makeOptions(t, "turn"), "test-model");
  assert.equal(result.model, "test-model");
  assert.equal(result.resumedSameThread, true);
  assert.equal(result.verifiedPersistedReply, true);
  assert.equal(result.turnId, "probe-turn");
  assert.equal(result.notifications.count, 1);
});

test("an explicit account denial prevents thread and turn creation", async t => {
  await assert.rejects(probeRestart(await makeOptions(t, "blocked")), /试验回合未启动/);
});

test("a probe requires explicit quota permission even after thread creation", async t => {
  for (const scenario of ["unknown", "blocked-after-thread"]) {
    await assert.rejects(probeRestart(await makeOptions(t, scenario)), /试验回合未启动/);
  }
});

test("a depleted weekly window blocks the probe even when the short window has room", async t => {
  await assert.rejects(probeRestart(await makeOptions(t, "low")), /余量不超过 8%/);
});

test("the diagnostic probe creates no model turn when a required window is past reset", async t =>
{
  await assert.rejects(probeRestart(await makeOptions(t, "expired")), /缺少有效窗口数据.*试验回合未启动/);
});

test("disconnecting mid-request fails without starting another App Server", async t => {
  await assert.rejects(inspectQuota(await makeOptions(t, "disconnect")), /App Server 已退出/);
});
