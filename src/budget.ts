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

export function budgetFor(snapshot: Snapshot, plan: Pick<TaskPlan, "limitId" | "windowsMinutes">, model: string | null,
  now: number, settings: QuotaSettings = defaultQuotaSettings): Budget
{
  const unknown = (reason: string): Budget => ({ band: "unknown", remaining: null, reason, nextCheck: now + recheckMs });
  if (snapshot.ordinaryUsageAllowed === false) {
    return { band: "stop", remaining: null, reason: "服务端拒绝普通额度用量", nextCheck: now + recheckMs };
  }
  const ids = new Set(["codex", ...(plan.limitId ? [plan.limitId] : [])]);
  const buckets = snapshot.buckets.filter(bucket => ids.has(bucket.limitId ?? "") ||
    (model !== null && bucket.normalModelSlug === model));
  if (buckets.some(bucket => bucket.spendControlReached || bucket.rateLimitReachedType)) {
    return { band: "stop", remaining: null, reason: "服务端报告额度或支出限制", nextCheck: now + recheckMs };
  }
  if (!settings.enabled)
  {
    return { band: "normal", remaining: null, automatic: false, reason: "额度感知已关闭", nextCheck: now + recheckMs };
  }
  if (snapshot.ordinaryUsageAllowed !== true) return unknown("服务端未确认普通额度可用");
  const age = now - Date.parse(snapshot.observedAt);
  if (!Number.isFinite(age) || age < -5000 || age > freshnessMs) return unknown("额度快照已过期");
  if ([...ids].some(id => !buckets.some(bucket => bucket.limitId === id))) return unknown("额度计量桶缺失");
  const windows = buckets.flatMap(bucket => [bucket.primary, bucket.secondary]).filter(window => window !== null);
  if (buckets.some(bucket => !bucket.primary && !bucket.secondary) ||
      plan.windowsMinutes.some(minutes => !windows.some(window => window.windowDurationMins === minutes))) {
    return unknown("配置要求的额度窗口数据不全");
  }
  const observed = windows.map(window => ({ left: window.remainingPercent, reset: Date.parse(window.resetsAt ?? ""),
    threshold: pauseThreshold(window.windowDurationMins, settings) }));
  if (observed.some(window => window.left === null || !Number.isFinite(window.reset) || window.reset <= now)) {
    return unknown("窗口余量或重置时间不可用，需要补查");
  }
  const remaining = Math.min(...observed.map(window => window.left as number));
  const spendable = Math.min(...observed.map(window => (window.left as number) - window.threshold));
  const band = spendable <= 0 ? "stop" : remaining <= threshold ? "short" : "normal";
  const lastReset = Math.max(...observed.filter(window => (window.left as number) <= window.threshold).map(window => window.reset));
  const nextCheck = band === "stop" ? Math.min(now + recheckMs, lastReset + 1000) : now + recheckMs;
  return { band, remaining, spendable, nextCheck, reason: band === "stop" ? "窗口余量达到暂停阈值" : "额度快照已确认" };
}

export function chooseStep(plan: TaskPlan, completed: readonly string[], budget: Budget, partial?: string): Step | undefined {
  if (budget.band !== "normal" && budget.band !== "short") return undefined;
  const ready = plan.steps.filter(step => !completed.includes(step.id) && step.dependsOn.every(dep => completed.includes(dep)));
  const available = budget.spendable ?? (budget.remaining ?? 0) - reservePercent;
  return ready.filter(step => (!partial || step.id === partial) &&
    (budget.automatic === false || (budget.band !== "short" || step.cost === "low") && available >= costs[step.cost]))
    .sort((a, b) => b.priority - a.priority || costs[a.cost] - costs[b.cost])[0];
}
