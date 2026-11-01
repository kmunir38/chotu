import type { SDKRateLimitInfo } from "@anthropic-ai/claude-agent-sdk";

export type UsageWindow = { usedPercent: number; remainingPercent: number; resetsAt: number | null; status: string | null };
/** Claude plan usage as reported by Claude Code's `rate_limit_event`. It is only known after Claude has made a request. */
export type UsageView = {
  provider: "claude";
  fiveHour: UsageWindow | null;
  weekly: UsageWindow | null;
  status: SDKRateLimitInfo["status"] | null;
  rateLimitReached: boolean;
  limitType: string | null;
  resetsAt: number | null;
  updatedAt: string | null;
};

type UnifiedWindow = { utilization?: number; resetsAt?: number; status?: string };
type RateLimitWithWindows = SDKRateLimitInfo & { unifiedWindows?: { five_hour?: UnifiedWindow; seven_day?: UnifiedWindow } };

export function emptyUsage(): UsageView {
  return { provider: "claude", fiveHour: null, weekly: null, status: null, rateLimitReached: false, limitType: null, resetsAt: null, updatedAt: null };
}

/** Utilization is a 0–1 fraction; windows are identified by name, never by position. */
export function mergeRateLimit(previous: UsageView, info: RateLimitWithWindows, at = new Date()): UsageView {
  const window = (value: UnifiedWindow | undefined, fallback: UsageWindow | null): UsageWindow | null => {
    if (!value || typeof value.utilization !== "number" || !Number.isFinite(value.utilization)) return fallback;
    const usedPercent = Math.min(100, Math.max(0, Math.round(value.utilization * 1000) / 10));
    return { usedPercent, remainingPercent: Math.max(0, Math.round((100 - usedPercent) * 10) / 10), resetsAt: finiteSeconds(value.resetsAt), status: value.status ?? null };
  };
  const single = info.rateLimitType && typeof info.utilization === "number" ? { utilization: info.utilization, resetsAt: info.resetsAt, status: info.status } : undefined;
  return {
    provider: "claude",
    fiveHour: window(info.unifiedWindows?.five_hour ?? (info.rateLimitType === "five_hour" ? single : undefined), previous.fiveHour),
    weekly: window(info.unifiedWindows?.seven_day ?? (info.rateLimitType === "seven_day" ? single : undefined), previous.weekly),
    status: info.status,
    rateLimitReached: info.status === "rejected",
    limitType: info.rateLimitType ?? null,
    resetsAt: finiteSeconds(info.resetsAt),
    updatedAt: at.toISOString(),
  };
}

function finiteSeconds(value: unknown): number | null { return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : null; }
