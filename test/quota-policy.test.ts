import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import type { GetAccountRateLimitsResponse } from "../.generated/v2/GetAccountRateLimitsResponse.ts";
import { evaluateQuotaPolicy, readQuotaPolicy } from "../src/quota-policy.ts";
import { summarizeRateLimits } from "../src/quota.ts";
import { defaultQuotaSettings, patchQuotaSettings } from "../src/settings.ts";

async function makeFixture(t: TestContext)
{
  const cwd = await mkdtemp(join(tmpdir(), "quota-policy-settings-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const directory = join(cwd, "state");
  const profile = join(cwd, "profile");
  await mkdir(profile);
  await writeFile(join(profile, "auth.json"), "fixture metadata only");
  const environment = {
    QUOTA_CODEX_BIN: fileURLToPath(new URL("./fixtures/scheduler-codex.mjs", import.meta.url)),
    QUOTA_FIXTURE_DIR: cwd,
    CODEX_HOME: profile,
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

  function fixture(mode: string, short: number, credentialStore?: string)
  {
    return writeFile(join(cwd, "settings.json"), JSON.stringify({ mode, short, weekly: 81, credentialStore }));
  }

  async function probeCount()
  {
    const calls = await readFile(join(cwd, "calls.jsonl"), "utf8").catch(error =>
    {
      if (error.code === "ENOENT") return "";
      throw error;
    });
    return calls.match(/account\/rateLimits\/read/g)?.length ?? 0;
  }
  return { cwd, directory, profile, fixture, probeCount };
}

test("threshold changes reuse healthy observations and failure cooldowns while confirming stops with a fresh read", async t =>
{
  const { cwd, directory, fixture, probeCount } = await makeFixture(t);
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

test("quota cache invalidates on auth profile replacement and skips unverified credential stores", async t =>
{
  const { cwd, directory, profile, fixture, probeCount } = await makeFixture(t);
  await fixture("normal", 45);
  assert.equal((await readQuotaPolicy("low", { cwd, directory })).remainingPercent, 45);
  await fixture("normal", 38);
  assert.equal((await readQuotaPolicy("low", { cwd, directory })).remainingPercent, 45);
  assert.equal(await probeCount(), 1);

  await writeFile(join(profile, "new-auth.json"), "replaced fixture scope");
  await rename(join(profile, "new-auth.json"), join(profile, "auth.json"));
  assert.equal((await readQuotaPolicy("low", { cwd, directory })).remainingPercent, 38);
  assert.equal(await probeCount(), 2);

  await writeFile(join(profile, "config.toml"), 'cli_auth_credentials_store = "keyring"\n');
  await fixture("normal", 60, "keyring");
  assert.equal((await readQuotaPolicy("low", { cwd, directory })).remainingPercent, 60);
  await fixture("normal", 68, "keyring");
  assert.equal((await readQuotaPolicy("low", { cwd, directory })).remainingPercent, 68);
  assert.equal(await probeCount(), 4);
});

test("disable and per-task bypass both skip automatic App Server requests", async t =>
{
  const { cwd, directory, fixture, probeCount } = await makeFixture(t);
  await fixture("normal", 1);
  assert.equal((await readQuotaPolicy("high", { cwd, directory, bypass: true, force: true })).status, "disabled");
  patchQuotaSettings({ enabled: false }, directory);
  assert.equal((await readQuotaPolicy("high", { cwd, directory, force: true })).status, "disabled");
  assert.equal(await probeCount(), 0);
});

test("timeout, vague errors and unknown identity fail open, while a typed server refusal stays distinct", async t =>
{
  const { cwd, directory, fixture, probeCount } = await makeFixture(t);
  const cases = [
    { mode: "quota-read-timeout", reason: /超时/ },
    { mode: "quota-read-spoof", reason: /无法确认/ },
    { mode: "quota-read-account-change", reason: /账户或工作区已变化/ },
    { mode: "usage-identity-missing", reason: /缺少可核对的账户标识/ },
  ];
  for (const { mode, reason } of cases)
  {
    await fixture(mode, 1);
    const decision = await readQuotaPolicy("high", { cwd, directory, force: true, timeoutMs: 1000 });
    assert.equal(decision.status, "unavailable", mode);
    assert.equal(decision.resumeAfter, null);
    assert.equal(decision.remainingPercent, null);
    assert.match(decision.reason, reason);
  }
  await fixture("quota-read-limit", 1);
  const limited = await readQuotaPolicy("high", { cwd, directory, force: true });
  assert.equal(limited.status, "rate_limited");
  assert.equal(limited.resumeAfter, null);
  assert.equal(await probeCount(), cases.length + 1);
});

test("window thresholds apply independently to valid samples and ignore invalid service values", () =>
{
  const now = Date.now();
  const threshold = { ...defaultQuotaSettings, fiveHourPercent: 8, sevenDayPercent: 5 };
  const reset = Math.floor(now / 1000) + 60;
  const shortWindow = { usedPercent: 92, windowDurationMins: 300, resetsAt: reset };
  const weeklyWindow = { usedPercent: 95, windowDurationMins: 10_080, resetsAt: reset + 1000 };
  const staleWindow = { ...shortWindow, resetsAt: Math.floor(now / 1000) - 1 };

  function evaluate(primary: unknown, secondary: unknown, flags: Record<string, unknown> = {})
  {
    const response = {
      rateLimits: { limitId: "codex", primary, secondary, ...flags },
      ordinaryUsageAllowed: true,
    };
    return evaluateQuotaPolicy(summarizeRateLimits(response as GetAccountRateLimitsResponse), "low", now, threshold);
  }

  assert.equal(evaluate(shortWindow, null).status, "checkpoint");
  assert.equal(evaluate(staleWindow, weeklyWindow).status, "checkpoint");
  assert.equal(evaluate(staleWindow, { ...weeklyWindow, usedPercent: 94 }).status, "unavailable");
  assert.equal(evaluate({ ...shortWindow, usedPercent: 92.5 }, { ...weeklyWindow, usedPercent: 70 }).status, "unavailable");
  assert.equal(evaluate({ ...shortWindow, usedPercent: 50 }, { ...weeklyWindow, usedPercent: 50 }, {
    spendControlReached: "false",
    rateLimitReachedType: "unrecognized_limit_variant",
  }).status, "continue");
  assert.equal(evaluate(shortWindow, weeklyWindow, { rateLimitReachedType: "rate_limit_reached" }).status, "rate_limited");
  assert.equal(evaluate(shortWindow, weeklyWindow).resumeAfter, new Date((reset + 1000) * 1000).toISOString());
});
