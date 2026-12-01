import { budgetFor, minimumStepPercent, recheckMs, reservePercent } from "./budget.ts";
import type { Snapshot } from "./budget.ts";
import { inspectQuota } from "./probe.ts";
import { costs } from "./task-plan.ts";

export const workEfforts = ["low", "medium", "high"] as const;
export const workStatuses = ["continue", "short", "checkpoint", "unavailable"] as const;
export type WorkEffort = typeof workEfforts[number];
export type WorkStatus = typeof workStatuses[number];

const guidance: Record<WorkStatus, string> = {
  continue: "完成一个可独立验收的步骤，保留产物和接续点；进入下一项耗时工作前重新检查额度。",
  short: "把下一步缩短为一个可随时收尾的低成本动作；没有这种动作就保存检查点并暂停。",
  checkpoint: "结束可安全收尾的操作，保存已有产物和检查点，然后暂停。恢复前重新检查。",
  unavailable: "额度未确认。保留已有进度并暂停耗时工作；简短回复和安全收尾仍可完成。",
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

export function evaluateQuotaPolicy(snapshot: Snapshot, effort: WorkEffort, now = Date.now())
{
  const budget = budgetFor(snapshot, { windowsMinutes: [300, 10_080] }, null, now);
  const { remaining, nextCheck, reason } = budget;
  if (budget.band === "stop") return policyResult("checkpoint", remaining, reason, nextCheck, snapshot);
  if (budget.band === "unknown" || remaining === null) return policyResult("unavailable", remaining, reason, nextCheck, snapshot);
  if (remaining < minimumStepPercent)
  {
    return policyResult("checkpoint", remaining, "当前余量不足以完成一个短步骤并预留收尾空间", nextCheck, snapshot);
  }
  if (budget.band === "short" || remaining < costs[effort] + reservePercent)
  {
    return policyResult("short", remaining, "当前额度仅适合低成本动作", nextCheck, snapshot);
  }
  return policyResult("continue", remaining, reason, nextCheck, snapshot);
}

export async function readQuotaPolicy(effort: WorkEffort = "low", { cwd = process.cwd(), timeoutMs = 15_000 } = {})
{
  const signal = AbortSignal.timeout(timeoutMs);
  try
  {
    const { account, snapshot } = await inspectQuota({
      cwd,
      signal,
      runtimeTimeoutMs: timeoutMs,
    });
    if (account.type !== "chatgpt")
    {
      return policyResult("unavailable", null, "额度需要连接已登录 ChatGPT 的 Codex", Date.now() + recheckMs, null);
    }
    if (snapshot) return evaluateQuotaPolicy(snapshot, effort);
  }
  catch
  {
    const reason = signal.aborted ? "读取实时额度超时" : "当前无法确认实时额度";
    return policyResult("unavailable", null, reason, Date.now() + recheckMs, null);
  }
  return policyResult("unavailable", null, "当前没有可用的额度快照", Date.now() + recheckMs, null);
}
