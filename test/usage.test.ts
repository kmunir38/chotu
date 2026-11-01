import { describe, expect, it } from "vitest";
import { emptyUsage, mergeRateLimit } from "../server/claude/usage.js";

describe("Claude plan usage", () => {
  it("reads named windows as fractions and never invents unreported windows", () => {
    const at = new Date("2026-10-30T12:00:00Z");
    const usage = mergeRateLimit(emptyUsage(), { status: "allowed", rateLimitType: "five_hour", resetsAt: 1793415600, unifiedWindows: { five_hour: { utilization: 0.25, resetsAt: 1793415600, status: "allowed" }, seven_day: { utilization: 0.016, resetsAt: 1793869200 } } } as never, at);
    expect(usage).toMatchObject({ provider: "claude", fiveHour: { usedPercent: 25, remainingPercent: 75, resetsAt: 1793415600 }, weekly: { usedPercent: 1.6, remainingPercent: 98.4 }, rateLimitReached: false, updatedAt: at.toISOString() });
    expect(mergeRateLimit(emptyUsage(), { status: "allowed" } as never)).toMatchObject({ fiveHour: null, weekly: null });
  });
  it("keeps the last known window when an event reports only one limit and marks rejection", () => {
    const first = mergeRateLimit(emptyUsage(), { status: "allowed", unifiedWindows: { seven_day: { utilization: 0.5, resetsAt: 10 } } } as never);
    const next = mergeRateLimit(first, { status: "rejected", rateLimitType: "five_hour", utilization: 1, resetsAt: 20 } as never);
    expect(next).toMatchObject({ fiveHour: { usedPercent: 100, remainingPercent: 0 }, weekly: { usedPercent: 50 }, rateLimitReached: true, limitType: "five_hour", resetsAt: 20 });
  });
});
