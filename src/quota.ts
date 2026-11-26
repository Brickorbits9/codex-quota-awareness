import type { GetAccountRateLimitsResponse } from "../.generated/v2/GetAccountRateLimitsResponse.ts";
import type { RateLimitSnapshot } from "../.generated/v2/RateLimitSnapshot.ts";
import type { RateLimitWindow } from "../.generated/v2/RateLimitWindow.ts";

function summarizeWindow(window: RateLimitWindow | null | undefined) {
  if (!window) return null;
  const { usedPercent, windowDurationMins, resetsAt } = window;
  const validPercent = Number.isInteger(usedPercent) && usedPercent >= 0 && usedPercent <= 100;
  const resetMs = Number(resetsAt) * 1000;
  const validReset = Number.isSafeInteger(resetsAt) && resetMs > 0 && resetMs <= 8.64e15;
  return {
    usedPercent: validPercent ? usedPercent : null,
    remainingPercent: validPercent ? 100 - usedPercent : null,
    windowDurationMins: typeof windowDurationMins === "number" && Number.isInteger(windowDurationMins) && windowDurationMins > 0
      ? windowDurationMins
      : null,
    resetsAt: validReset ? new Date(resetMs).toISOString() : null,
  };
}

export function summarizeBucket(limitId: string | null, snapshot: RateLimitSnapshot) {
  return {
    limitId,
    limitName: snapshot.limitName ?? null,
    normalModelSlug: snapshot.normalModelSlug ?? null,
    planType: snapshot.planType ?? null,
    spendControlReached: snapshot.spendControlReached ?? null,
    rateLimitReachedType: snapshot.rateLimitReachedType ?? null,
    primary: summarizeWindow(snapshot.primary),
    secondary: summarizeWindow(snapshot.secondary),
  };
}

export function summarizeRateLimits(response: GetAccountRateLimitsResponse) {
  const buckets = Object.entries(response.rateLimitsByLimitId ?? {})
    .flatMap(([id, snapshot]) => snapshot ? [summarizeBucket(id, snapshot)] : []);
  if (buckets.length === 0 && response.rateLimits) {
    buckets.push(summarizeBucket(response.rateLimits.limitId ?? null, response.rateLimits));
  }
  return {
    source: "account/rateLimits/read",
    observedAt: new Date().toISOString(),
    ordinaryUsageAllowed: response.ordinaryUsageAllowed ?? null,
    buckets,
  } as const;
}
