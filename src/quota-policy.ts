import { budgetFor, recheckMs } from "./budget.ts";
import type { Snapshot } from "./budget.ts";
import { ConfirmedQuotaLimitError, inspectQuota } from "./probe.ts";
import { defaultQuotaSettings, readQuotaSettings } from "./settings.ts";
import type { QuotaSettings } from "./settings.ts";
import { costs } from "./task-plan.ts";

export const workEfforts = ["low", "medium", "high"] as const;
export const workStatuses = ["continue", "short", "checkpoint", "unavailable"] as const;
export type WorkEffort = typeof workEfforts[number];
export type WorkStatus = typeof workStatuses[number];

const guidance: Record<WorkStatus, string> =
{
  continue: "按正常流程继续，优先完成交付物。仅在仍有大量工作且到达 recheckAt 后择安全边界复查。",
  short: "余量偏紧，可拆分成能独立验收的步骤并继续工作。仍有大量工作时按 recheckAt 复查。",
  checkpoint: "安全收尾，保存实际进度一次，汇报已完成事项、验证结果、接续步骤及检查点 ID 后暂停。恢复时核对产物与额度。",
  unavailable: "额度暂未确认，正常继续。仍有大量工作时按 recheckAt 复查。",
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
  return { ...policyResult("continue", null, reason, now + failureBackoffMs, null), guidance: guidance.unavailable };
}

function inactivePolicy(now: number)
{
  return { ...policyResult("continue", null, "额度感知已关闭", now + normalRecheckMs, null),
    guidance: "额度感知已关闭。按任务原有流程继续。" };
}

export function evaluateQuotaPolicy(snapshot: Snapshot, effort: WorkEffort, now = Date.now(), settings: QuotaSettings = defaultQuotaSettings)
{
  if (!settings.enabled) return inactivePolicy(now);
  const budget = budgetFor(snapshot, { windowsMinutes: [300, 10_080] }, null, now, settings);
  const { remaining, spendable, nextCheck, reason, resetAt } = budget;
  if (budget.band === "stop") return policyResult("checkpoint", remaining, reason, nextCheck, snapshot, resetAt);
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
type Observation = { snapshot: Snapshot; at: number } | { reason: string; limited: boolean; at: number };
const pending = new Map<string, Promise<Observation>>();
let cached: { key: string; result: PolicyResult; until: number } | undefined;

async function observeQuota(cwd: string, timeoutMs: number): Promise<Observation>
{
  try
  {
    const { account, snapshot } = await inspectQuota({
      cwd, signal: AbortSignal.timeout(timeoutMs), runtimeTimeoutMs: timeoutMs,
    });
    const at = Date.now();
    if (account.type !== "chatgpt") return { reason: "额度需要连接已登录 ChatGPT 的 Codex", limited: false, at };
    if (snapshot) return { snapshot, at };
    return { reason: "当前没有可用的额度快照", limited: false, at };
  }
  catch (error)
  {
    if (error instanceof ConfirmedQuotaLimitError)
    {
      return { reason: error.message, limited: true, at: Date.now() };
    }
    return { reason: "当前无法确认实时额度", limited: false, at: Date.now() };
  }
}

export async function readQuotaPolicy(effort: WorkEffort = "low", { cwd = process.cwd(), timeoutMs = 7000, directory, force = false }:
  { cwd?: string; timeoutMs?: number; directory?: string; force?: boolean } = {})
{
  try
  {
    const settings = readQuotaSettings(directory);
    const now = Date.now();
    if (!settings.enabled)
    {
      cached = undefined;
      return inactivePolicy(now);
    }
    const source = JSON.stringify([cwd, directory, process.env.QUOTA_STATE_DIR, process.env.QUOTA_CODEX_BIN]);
    const key = JSON.stringify([source, settings]);
    if (!force && cached?.key === key && now < cached.until)
    {
      if (!cached.result.snapshot) return cached.result;
      const result = evaluateQuotaPolicy(cached.result.snapshot, effort, now, settings);
      if (result.remainingPercent !== null && result.status !== "checkpoint")
      {
        return { ...result, recheckAt: cached.result.recheckAt };
      }
    }
    let request = pending.get(source);
    if (!request)
    {
      request = observeQuota(cwd, timeoutMs).finally(() => pending.delete(source));
      pending.set(source, request);
    }
    const observation = await request;
    const latest = readQuotaSettings(directory);
    if (!latest.enabled)
    {
      cached = undefined;
      return inactivePolicy(Date.now());
    }
    const latestKey = JSON.stringify([source, latest]);
    const { at } = observation;
    if ("limited" in observation && observation.limited)
    {
      cached = undefined;
      return { ...policyResult("checkpoint", null, observation.reason, at + recheckMs, null),
        observedAt: new Date(at).toISOString() };
    }
    const baseline = "snapshot" in observation
      ? evaluateQuotaPolicy(observation.snapshot, "low", at, latest)
      : unknownPolicy(at, observation.reason);
    cached = baseline.status === "continue"
      ? { key: latestKey, result: baseline, until: observation.at + (baseline.snapshot ? healthyCacheMs : failureBackoffMs) }
      : undefined;
    return baseline.snapshot && effort !== "low"
      ? evaluateQuotaPolicy(baseline.snapshot, effort, observation.at, latest)
      : baseline;
  }
  catch
  {
    cached = undefined;
    return unknownPolicy(Date.now(), "当前无法读取额度设置");
  }
}
