import { budgetFor, recheckMs } from "./budget.ts";
import type { Snapshot } from "./budget.ts";
import { inspectQuota } from "./probe.ts";
import { defaultQuotaSettings, readQuotaSettings } from "./settings.ts";
import type { QuotaSettings } from "./settings.ts";
import { costs } from "./task-plan.ts";

export const workEfforts = ["low", "medium", "high"] as const;
export const workStatuses = ["continue", "short", "checkpoint", "unavailable"] as const;
export type WorkEffort = typeof workEfforts[number];
export type WorkStatus = typeof workStatuses[number];

const guidance: Record<WorkStatus, string> = {
  continue: "按正常流程继续，优先完成交付物。仅在仍有大量工作且到达 recheckAt 后择安全边界复查。",
  short: "余量偏紧，优先做能验收的工作，必要时拆分步骤；此建议不构成暂停条件，不自动保存检查点。",
  checkpoint: "结束可安全收尾的操作，保存已有产物和检查点，汇报已完成事项、验证情况和接续点，附上检查点 ID 后暂停。恢复前重新检查。",
  unavailable: "额度未确认，不代表不足。正常继续，不因读取失败保存检查点或暂停。稍后再查。",
};

function policyResult(status: WorkStatus, remainingPercent: number | null, reason: string, recheck: number, snapshot: Snapshot | null)
{
  return {
    status,
    remainingPercent,
    observedAt: snapshot?.observedAt ?? null,
    recheckAt: new Date(recheck).toISOString(),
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
  return { ...policyResult("continue", null, "额度感知已关闭", now + recheckMs, null),
    guidance: "额度感知已关闭。按任务原有流程继续。再次启用后恢复额度检查。" };
}

export function evaluateQuotaPolicy(snapshot: Snapshot, effort: WorkEffort, now = Date.now(), settings: QuotaSettings = defaultQuotaSettings)
{
  if (!settings.enabled) return inactivePolicy(now);
  const age = now - Date.parse(snapshot.observedAt);
  if (!Number.isFinite(age) || age < -5000 || age > 60_000) return unknownPolicy(now, "额度快照已过期");
  const budget = budgetFor(snapshot, { windowsMinutes: [300, 10_080] }, null, now, settings);
  const { remaining, spendable, nextCheck, reason } = budget;
  if (budget.band === "stop") return policyResult("checkpoint", remaining, reason, nextCheck, snapshot);
  if (budget.band === "unknown" || remaining === null || spendable === undefined)
  {
    return unknownPolicy(now, reason);
  }
  if (budget.band === "short" || spendable < costs[effort])
  {
    return policyResult("short", remaining, "当前额度仅适合低成本动作", nextCheck, snapshot);
  }
  return policyResult("continue", remaining, reason, now + normalRecheckMs, snapshot);
}

// Only cache healthy observations and failed reads. Never reuse a cached stop decision.
type PolicyResult = ReturnType<typeof evaluateQuotaPolicy>;
let cached: { key: string; result: PolicyResult; until: number } | undefined;

export async function readQuotaPolicy(effort: WorkEffort = "low", { cwd = process.cwd(), timeoutMs = 7000, directory, force = false }:
  { cwd?: string; timeoutMs?: number; directory?: string; force?: boolean } = {})
{
  try
  {
    const settings = readQuotaSettings(directory);
    if (!settings.enabled) { cached = undefined; return inactivePolicy(Date.now()); }
    const key = JSON.stringify([cwd, directory, process.env.QUOTA_STATE_DIR, process.env.QUOTA_CODEX_BIN, settings]);
    const now = Date.now();
    if (!force && cached?.key === key && now < cached.until)
    {
      if (!cached.result.snapshot) return cached.result;
      const result = evaluateQuotaPolicy(cached.result.snapshot, effort, now, settings);
      if (result.status === "continue" && result.remainingPercent !== null)
        return { ...result, recheckAt: cached.result.recheckAt };
    }
    let result: PolicyResult;
    try
    {
      const { account, snapshot } = await inspectQuota({
        cwd, signal: AbortSignal.timeout(timeoutMs), runtimeTimeoutMs: timeoutMs,
      });
      const latest = readQuotaSettings(directory);
      if (JSON.stringify(latest) !== JSON.stringify(settings))
      {
        cached = undefined;
        return latest.enabled ? (snapshot && account.type === "chatgpt"
          ? evaluateQuotaPolicy(snapshot, effort, Date.now(), latest)
          : unknownPolicy(Date.now(), "额度未确认")) : inactivePolicy(Date.now());
      }
      result = account.type !== "chatgpt"
        ? unknownPolicy(Date.now(), "额度需要连接已登录 ChatGPT 的 Codex")
        : snapshot ? evaluateQuotaPolicy(snapshot, effort, Date.now(), latest)
          : unknownPolicy(Date.now(), "当前没有可用的额度快照");
    }
    catch
    {
      result = unknownPolicy(Date.now(), "当前无法确认实时额度");
    }
    cached = result.status === "continue" ? { key, result,
      until: Date.now() + (result.snapshot ? healthyCacheMs : failureBackoffMs) } : undefined;
    return result;
  }
  catch
  {
    cached = undefined;
    return unknownPolicy(Date.now(), "当前无法读取额度设置");
  }
}
