import { lstatSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { budgetFor, recheckMs } from "./budget.ts";
import type { Snapshot } from "./budget.ts";
import { ConfirmedQuotaLimitError, inspectQuota, QuotaAccountChangeError } from "./probe.ts";
import { recordResearchEvent } from "./research-events.ts";
import { defaultQuotaSettings, readQuotaSettings } from "./settings.ts";
import type { QuotaSettings } from "./settings.ts";
import { stateDirectory } from "./state.ts";
import { costs } from "./task-plan.ts";

export const workEfforts = ["low", "medium", "high"] as const;
export const workStatuses = ["continue", "short", "checkpoint", "unavailable", "rate_limited", "disabled"] as const;
export type WorkEffort = typeof workEfforts[number];
export type WorkStatus = typeof workStatuses[number];

const guidance: Record<WorkStatus, string> =
{
  continue: "按正常流程继续，优先完成交付物。仅在仍有大量工作且到达 recheckAt 后择安全边界复查。",
  short: "余量偏紧，可拆分成能独立验收的步骤并继续工作。仍有大量工作时按 recheckAt 复查。",
  checkpoint: "安全收尾，保存实际进度一次，汇报已完成事项、验证结果、接续步骤及检查点 ID 后暂停。恢复时核对产物与额度。",
  unavailable: "额度暂未确认，正常继续。仍有大量工作时按 recheckAt 复查。",
  rate_limited: "服务端已限制用量。保存实际进度一次并暂停，汇报已完成事项、验证结果、接续步骤及检查点 ID。恢复时核对产物与额度。",
  disabled: "按任务原有流程继续，跳过自动额度检查。",
};

function policyResult(status: WorkStatus, remainingPercent: number | null, reason: string, recheck: number,
  snapshot: Snapshot | null, resetAt?: number)
{
  return {
    status,
    remainingPercent,
    observedAt: snapshot?.observedAt ?? null,
    recheckAt: new Date(recheck).toISOString(),
    resumeAfter: resetAt === undefined ? null : new Date(resetAt).toISOString(),
    reason,
    guidance: guidance[status],
    snapshot,
  };
}

const normalRecheckMs = 180_000;
const failureBackoffMs = 180_000;
const healthyCacheMs = 45_000;

function unknownPolicy(now: number, reason: string)
{
  return policyResult("unavailable", null, reason, now + failureBackoffMs, null);
}

function inactivePolicy(now: number, reason = "额度感知已关闭")
{
  return policyResult("disabled", null, reason, now + normalRecheckMs, null);
}

export function evaluateQuotaPolicy(snapshot: Snapshot, effort: WorkEffort, now = Date.now(), settings: QuotaSettings = defaultQuotaSettings)
{
  if (!settings.enabled) return inactivePolicy(now);
  const budget = budgetFor(snapshot, { windowsMinutes: [300, 10_080] }, null, now, settings);
  const { remaining, spendable, nextCheck, reason, resetAt } = budget;
  if (budget.band === "stop")
  {
    return policyResult(budget.stopReason === "service" ? "rate_limited" : "checkpoint", remaining, reason, nextCheck, snapshot, resetAt);
  }
  if (budget.band === "unknown" || remaining === null || spendable === undefined)
  {
    return unknownPolicy(now, reason);
  }
  if (budget.band === "short" || spendable < costs[effort])
  {
    return policyResult("short", remaining, "当前额度仅适合低成本动作", now + normalRecheckMs, snapshot);
  }
  return policyResult("continue", remaining, reason, now + normalRecheckMs, snapshot);
}

type PolicyResult = ReturnType<typeof evaluateQuotaPolicy>;
type Observation = { snapshot: Snapshot; fileProfile: boolean; at: number } | { reason: string; limited: boolean; at: number };
type Profile = { path: string; stamp: string };
type CacheRecord = { result: PolicyResult; until: number };
type ReadPath = "live" | "cache" | "cooldown" | "coalesced";
const pending = new Map<string, Promise<Observation>>();
const cache = new Map<string, CacheRecord>();

function fileStamp(path: string)
{
  const file = lstatSync(path, { bigint: true, throwIfNoEntry: false });
  if (file && !file.isFile()) throw new Error("无法核对额度读取范围。");
  return file && [file.dev, file.ino, file.size, file.mtimeNs, file.ctimeNs].join(":");
}

function fileProfile(cwd: string): Profile | undefined
{
  try
  {
    if (process.env.OPENAI_IDENTITY_TOKEN_FILE || process.env.OPENAI_IDENTITY_TOKEN) return undefined;
    const path = realpathSync(process.env.CODEX_HOME || join(homedir(), ".codex"));
    const auth = fileStamp(join(path, "auth.json"));
    if (!auth) return undefined;
    const files = [auth, fileStamp(join(path, "config.toml")), fileStamp(join(path, "requirements.toml"))];
    for (let project = cwd; ; project = dirname(project))
    {
      files.push(fileStamp(join(project, ".codex", "config.toml")));
      if (dirname(project) === project) break;
    }
    return { path, stamp: JSON.stringify(files) };
  }
  catch
  {
    return undefined;
  }
}

async function observeQuota(cwd: string, timeoutMs: number, profile?: Profile): Promise<Observation>
{
  const signal = AbortSignal.timeout(timeoutMs);
  try
  {
    const { account, snapshot, identityConfirmed, fileProfile } = await inspectQuota({
      cwd, signal, runtimeTimeoutMs: timeoutMs,
    }, 0, profile?.path);
    const at = Date.now();
    if (account.type !== "chatgpt") return { reason: "额度需要连接已登录 ChatGPT 的 Codex", limited: false, at };
    if (snapshot && identityConfirmed) return { snapshot, fileProfile: fileProfile === true, at };
    if (snapshot) return { reason: "当前额度缺少可核对的账户标识", limited: false, at };
    return { reason: "当前没有可用的额度快照", limited: false, at };
  }
  catch (error)
  {
    if (error instanceof ConfirmedQuotaLimitError)
    {
      return { reason: error.message, limited: true, at: Date.now() };
    }
    const reason = signal.aborted ? "额度读取超时"
      : error instanceof QuotaAccountChangeError ? error.message
      : "当前无法确认实时额度";
    return { reason, limited: false, at: Date.now() };
  }
}

function cacheResult(source: string, result: PolicyResult, until: number)
{
  cache.delete(source);
  cache.set(source, { result, until });
  if (cache.size > 16) cache.delete(cache.keys().next().value!);
}

async function readDecision(effort: WorkEffort, cwd: string, timeoutMs: number, directory: string, force: boolean, bypass: boolean)
{
  const started = performance.now();
  const finish = (result: PolicyResult, path?: ReadPath) =>
  {
    if (path)
    {
      const outcome = result.status === "unavailable" ? "unavailable" : result.status === "rate_limited" ? "rate_limited" : "ok";
      recordResearchEvent(directory, { type: "quota_read", path, outcome, elapsedMs: Math.round(performance.now() - started) });
    }
    recordResearchEvent(directory, { type: "quota_decision", status: result.status, effort });
    return result;
  };
  if (bypass) return finish(inactivePolicy(Date.now(), "当前任务已绕过额度监管"));
  try
  {
    const settings = readQuotaSettings(directory);
    const now = Date.now();
    if (!settings.enabled)
    {
      cache.clear();
      return finish(inactivePolicy(now));
    }
    const profile = fileProfile(cwd);
    const source = JSON.stringify([cwd, directory, process.env.QUOTA_CODEX_BIN, process.env.PATH,
      profile?.path ?? process.env.CODEX_HOME, profile?.stamp]);
    const cached = cache.get(source);
    if (!force && cached && now < cached.until)
    {
      if (!cached.result.snapshot) return finish(cached.result, "cooldown");
      const result = evaluateQuotaPolicy(cached.result.snapshot, effort, now, settings);
      if (result.status === "continue" || result.status === "short")
      {
        return finish({ ...result, recheckAt: cached.result.recheckAt }, "cache");
      }
    }
    let request = pending.get(source);
    const readPath = request ? "coalesced" : "live";
    if (!request)
    {
      request = observeQuota(cwd, timeoutMs, profile).finally(() => pending.delete(source));
      pending.set(source, request);
    }
    const observation = await request;
    const checkedAt = observation.at;
    const latest = readQuotaSettings(directory);
    if (!latest.enabled)
    {
      cache.delete(source);
      return finish(inactivePolicy(checkedAt), readPath);
    }
    const currentProfile = fileProfile(cwd);
    if (profile?.path !== currentProfile?.path || profile?.stamp !== currentProfile?.stamp)
    {
      cache.delete(source);
      return finish(unknownPolicy(checkedAt, "额度读取期间登录范围已变化"), readPath);
    }
    cache.delete(source);
    if ("limited" in observation && observation.limited)
    {
      return finish({ ...policyResult("rate_limited", null, observation.reason, checkedAt + recheckMs, null),
        observedAt: new Date(observation.at).toISOString() }, readPath);
    }
    const baseline = "snapshot" in observation
      ? evaluateQuotaPolicy(observation.snapshot, "low", checkedAt, latest)
      : unknownPolicy(checkedAt, observation.reason);
    if (baseline.status === "unavailable")
    {
      cacheResult(source, baseline, checkedAt + failureBackoffMs);
    }
    else if (baseline.status === "continue" && "snapshot" in observation && observation.fileProfile && profile)
    {
      cacheResult(source, baseline, checkedAt + healthyCacheMs);
    }
    const decision = baseline.snapshot && effort !== "low"
      ? evaluateQuotaPolicy(baseline.snapshot, effort, checkedAt, latest) : baseline;
    return finish(decision, readPath);
  }
  catch
  {
    cache.clear();
    return finish(unknownPolicy(Date.now(), "当前无法读取额度设置"));
  }
}

export async function readQuotaPolicy(effort: WorkEffort = "low",
  { cwd = process.cwd(), timeoutMs = 7000, directory = stateDirectory(), force = false, bypass = false }:
  { cwd?: string; timeoutMs?: number; directory?: string; force?: boolean; bypass?: boolean } = {})
{
  return readDecision(effort, resolve(cwd), timeoutMs, directory, force, bypass);
}
