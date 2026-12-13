import type { UsageView, UsageWindow } from "../agent/driver.js";

/** A Codex `RateLimitSnapshot` (from `account/rateLimits/read` or `account/rateLimits/updated`). `usedPercent` is 0–100; `resetsAt` is Unix seconds. */
export type CodexRateLimits = {
  primary?: CodexRateLimitWindow | null;
  secondary?: CodexRateLimitWindow | null;
  rateLimitReachedType?: string | null;
};
type CodexRateLimitWindow = { usedPercent?: number; windowDurationMins?: number | null; resetsAt?: number | null };

const fiveHourMinutes = 300;
const weekMinutes = 7 * 24 * 60;

export function emptyCodexUsage(): UsageView {
  return { provider: "codex", fiveHour: null, weekly: null, status: null, rateLimitReached: false, limitType: null, resetsAt: null, updatedAt: null };
}

/** Codex plan usage. Windows are identified by their duration, never by position; an unreported window keeps its last value. */
export function mergeCodexRateLimits(previous: UsageView, snapshot: CodexRateLimits, at = new Date()): UsageView {
  const windows = [snapshot.primary, snapshot.secondary].filter((item): item is CodexRateLimitWindow => Boolean(item));
  const window = (minutes: number, fallback: UsageWindow | null): UsageWindow | null => {
    const value = windows.find(item => item.windowDurationMins === minutes);
    if (!value || typeof value.usedPercent !== "number" || !Number.isFinite(value.usedPercent)) return fallback;
    const usedPercent = Math.min(100, Math.max(0, Math.round(value.usedPercent * 10) / 10));
    return { usedPercent, remainingPercent: Math.max(0, Math.round((100 - usedPercent) * 10) / 10), resetsAt: finiteSeconds(value.resetsAt), status: null };
  };
  const reached = Boolean(snapshot.rateLimitReachedType);
  const fiveHour = window(fiveHourMinutes, previous.fiveHour);
  const weekly = window(weekMinutes, previous.weekly);
  const resets = [fiveHour, weekly].filter(item => item && item.usedPercent >= 100).map(item => item!.resetsAt).filter((item): item is number => item !== null);
  return {
    provider: "codex",
    fiveHour,
    weekly,
    status: reached ? "rejected" : "allowed",
    rateLimitReached: reached,
    limitType: snapshot.rateLimitReachedType ?? null,
    resetsAt: reached && resets.length ? Math.min(...resets) : null,
    updatedAt: at.toISOString(),
  };
}

function finiteSeconds(value: unknown): number | null { return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : null; }
