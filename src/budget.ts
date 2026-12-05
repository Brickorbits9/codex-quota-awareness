import { hasExplicitQuotaRefusal } from "./quota.ts";
import type { summarizeRateLimits } from "./quota.ts";
import { defaultQuotaSettings } from "./settings.ts";
import type { QuotaSettings } from "./settings.ts";
import { costs } from "./task-plan.ts";
import type { Step, TaskPlan } from "./task-plan.ts";

export type Snapshot = ReturnType<typeof summarizeRateLimits>;
export type Budget = {
  band: "normal" | "short" | "stop" | "unknown";
  remaining: number | null;
  reason: string;
  nextCheck: number;
  spendable?: number;
  automatic?: boolean;
  stopReason?: "service" | "threshold";
  resetAt?: number;
};
export const reservePercent = defaultQuotaSettings.fiveHourPercent;
const threshold = 20;
export const recheckMs = 30_000;
const freshnessMs = 60_000;

function pauseThreshold(minutes: number | null, settings: QuotaSettings): number
{
  if (minutes === 300) return settings.fiveHourPercent;
  if (minutes === 10_080) return settings.sevenDayPercent;
  return reservePercent;
}

export function budgetFor(snapshot: Snapshot | null, plan: Pick<TaskPlan, "limitId" | "windowsMinutes">, model: string | null,
  now: number, settings: QuotaSettings = defaultQuotaSettings): Budget
{
  const nextCheck = now + recheckMs;
  const unknown = (reason: string): Budget => ({ band: "unknown", remaining: null, reason, nextCheck });
  const disabled: Budget = { band: "normal", remaining: null, automatic: false, reason: "额度感知已关闭", nextCheck };
  if (!settings.enabled) return disabled;
  if (!snapshot) return unknown("当前无法读取额度");
  const age = now - Date.parse(snapshot.observedAt);
  if (!Number.isFinite(age) || age < -5000 || age > freshnessMs)
  {
    return unknown("额度快照已过期");
  }
  if (snapshot.ordinaryUsageAllowed === false)
  {
    return { band: "stop", remaining: null, stopReason: "service", reason: "服务端拒绝普通额度用量", nextCheck };
  }
  const ids = new Set(["codex", ...(plan.limitId ? [plan.limitId] : [])]);
  const buckets = snapshot.buckets.filter(bucket => ids.has(bucket.limitId ?? "") ||
    (model !== null && bucket.normalModelSlug === model));
  if (buckets.some(hasExplicitQuotaRefusal))
  {
    return { band: "stop", remaining: null, stopReason: "service", reason: "服务端报告额度或支出限制", nextCheck };
  }
  if (snapshot.ordinaryUsageAllowed !== true) return unknown("服务端未确认普通额度可用");
  const windows = buckets.flatMap(bucket => [bucket.primary, bucket.secondary]).filter(window => window !== null);
  const observed = windows.flatMap(window =>
  {
    const { remainingPercent: left, windowDurationMins: minutes } = window;
    const reset = Date.parse(window.resetsAt ?? "");
    if (left === null || !Number.isInteger(left) || left < 0 || left > 100 ||
        minutes === null || !Number.isInteger(minutes) || minutes <= 0 || !Number.isFinite(reset) || reset <= now)
    {
      return [];
    }
    return [{ left, minutes, reset, spendable: left - pauseThreshold(minutes, settings) }];
  });
  const depleted = observed.filter(window => window.spendable <= 0);
  if (depleted.length)
  {
    const resetAt = Math.max(...depleted.map(window => window.reset));
    const remaining = Math.min(...observed.map(window => window.left));
    const spendable = Math.min(...depleted.map(window => window.spendable));
    return { band: "stop", remaining, spendable, resetAt, stopReason: "threshold", nextCheck: resetAt + 1000,
      reason: "窗口余量达到暂停阈值" };
  }
  if ([...ids].some(id => !buckets.some(bucket => bucket.limitId === id))) return unknown("额度计量桶缺失");
  if (buckets.some(bucket => !bucket.primary && !bucket.secondary) ||
      plan.windowsMinutes.some(minutes => !observed.some(window => window.minutes === minutes)))
  {
    return unknown("配置要求的有效额度窗口数据不全");
  }
  if (observed.length === 0 || observed.length !== windows.length) return unknown("窗口余量或重置时间不可用，需要补查");
  const remaining = Math.min(...observed.map(window => window.left));
  const spendable = Math.min(...observed.map(window => window.spendable));
  return { band: remaining <= threshold ? "short" : "normal", remaining, spendable, nextCheck, reason: "额度快照已确认" };
}

export function chooseStep(plan: TaskPlan, completed: readonly string[], budget: Budget, partial?: string): Step | undefined
{
  if (budget.band === "stop") return undefined;
  const ready = plan.steps.filter(step => (!partial || step.id === partial) &&
    !completed.includes(step.id) && step.dependsOn.every(dep => completed.includes(dep)));
  const byPriority = (a: Step, b: Step) => b.priority - a.priority || costs[a.cost] - costs[b.cost];
  const byCost = (a: Step, b: Step) => costs[a.cost] - costs[b.cost] || b.priority - a.priority;
  if (budget.automatic === false) return ready.sort(byPriority)[0];
  if (budget.band === "normal" && budget.spendable !== undefined)
  {
    const available = budget.spendable;
    const affordable = ready.filter(step => costs[step.cost] <= available).sort(byPriority)[0];
    if (affordable) return affordable;
  }
  return ready.sort(byCost)[0];
}
