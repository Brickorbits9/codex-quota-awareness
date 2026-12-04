import type { GetAccountRateLimitsResponse } from "../.generated/v2/GetAccountRateLimitsResponse.ts";
import type { RateLimitSnapshot } from "../.generated/v2/RateLimitSnapshot.ts";
import type { RateLimitWindow } from "../.generated/v2/RateLimitWindow.ts";
import type { RateLimitReachedType } from "../.generated/v2/RateLimitReachedType.ts";

const explicitLimits = new Set<RateLimitReachedType>([
  "rate_limit_reached",
  "workspace_owner_credits_depleted",
  "workspace_member_credits_depleted",
  "workspace_owner_usage_limit_reached",
  "workspace_member_usage_limit_reached",
]);

function explicitLimit(value: unknown): RateLimitReachedType | null
{
  return explicitLimits.has(value as RateLimitReachedType) ? value as RateLimitReachedType : null;
}

export function hasExplicitQuotaRefusal(bucket: Pick<RateLimitSnapshot, "spendControlReached" | "rateLimitReachedType">): boolean
{
  return bucket.spendControlReached === true || explicitLimit(bucket.rateLimitReachedType) !== null;
}

function summarizeWindow(window: RateLimitWindow | null | undefined)
{
  if (!window || typeof window !== "object" || Array.isArray(window)) return null;
  const { usedPercent, windowDurationMins, resetsAt } = window;
  const validPercent = Number.isInteger(usedPercent) && usedPercent >= 0 && usedPercent <= 100;
  const resetMs = typeof resetsAt === "number" && Number.isSafeInteger(resetsAt) ? resetsAt * 1000 : 0;
  return {
    usedPercent: validPercent ? usedPercent : null,
    remainingPercent: validPercent ? 100 - usedPercent : null,
    windowDurationMins: typeof windowDurationMins === "number" && Number.isInteger(windowDurationMins) && windowDurationMins > 0
      ? windowDurationMins
      : null,
    resetsAt: resetMs > 0 && resetMs <= 8.64e15 ? new Date(resetMs).toISOString() : null,
  };
}

function stringOrNull(value: unknown)
{
  return typeof value === "string" ? value : null;
}

export function summarizeBucket(limitId: string | null, snapshot: RateLimitSnapshot)
{
  return {
    limitId: stringOrNull(limitId),
    limitName: stringOrNull(snapshot.limitName),
    normalModelSlug: stringOrNull(snapshot.normalModelSlug),
    planType: snapshot.planType ?? null,
    spendControlReached: typeof snapshot.spendControlReached === "boolean" ? snapshot.spendControlReached : null,
    rateLimitReachedType: explicitLimit(snapshot.rateLimitReachedType),
    primary: summarizeWindow(snapshot.primary),
    secondary: summarizeWindow(snapshot.secondary),
  };
}

export function summarizeRateLimits(response: GetAccountRateLimitsResponse)
{
  const multiple = response.rateLimitsByLimitId;
  const buckets = Object.entries(multiple && typeof multiple === "object" && !Array.isArray(multiple) ? multiple : {})
    .flatMap(([id, snapshot]) => snapshot && typeof snapshot === "object" && !Array.isArray(snapshot)
      ? [summarizeBucket(id, snapshot)] : []);
  if (buckets.length === 0 && response.rateLimits && typeof response.rateLimits === "object" && !Array.isArray(response.rateLimits))
  {
    buckets.push(summarizeBucket(response.rateLimits.limitId ?? null, response.rateLimits));
  }
  return {
    source: "account/rateLimits/read",
    observedAt: new Date().toISOString(),
    ordinaryUsageAllowed: typeof response.ordinaryUsageAllowed === "boolean" ? response.ordinaryUsageAllowed : null,
    buckets,
  } as const;
}
