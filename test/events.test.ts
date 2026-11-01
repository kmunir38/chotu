import { expect, it, vi } from "vitest";
import type { Response } from "express";
import { EventHub } from "../server/services/event-hub.js";

it("does not replay old deltas on a fresh connection and stops delivering after session revocation", () => {
  const events = new EventHub(); events.publish("agent.event", { delta: "old output" });
  const res = { write: vi.fn(), end: vi.fn(), destroy: vi.fn(), writableLength: 0 };
  let authorized = true;
  const close = events.attach(res as unknown as Response, 0, () => authorized);
  expect(res.write).not.toHaveBeenCalled();
  events.publish("agent.event", { delta: "live output" }); expect(res.write).toHaveBeenCalledTimes(1);
  authorized = false; events.publish("agent.event", { delta: "private output" });
  expect(res.write).toHaveBeenCalledTimes(1); expect(res.end).toHaveBeenCalled(); close();
});
