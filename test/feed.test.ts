import { expect, it } from "vitest";
import { mapItem, mergeHistory, updateFeed, type Feed } from "../src/feed.js";

it("replaces an optimistic message with canonical history without duplicates", () => {
  const current: Feed[] = [{ key: "sending", kind: "user", text: "Hello", turnId: "turn", optimistic: true }];
  const result = mergeHistory(current, [{ id: "turn", items: [{ id: "user", type: "userMessage", content: [{ text: "Hello" }] }] }]);
  expect(result).toHaveLength(1); expect(result[0]?.key).toBe("h-user");
});
it("does not roll back deltas that arrive while history is loading", () => {
  const current = updateFeed([], { method: "item/agentMessage/delta", params: { itemId: "agent", turnId: "turn", delta: "Hello world" } });
  expect(mergeHistory(current, [{ id: "turn", status: "inProgress", items: [{ id: "agent", type: "agentMessage", text: "Hello" }] }])[0]?.text).toBe("Hello world");
});
it("replaces diff snapshots instead of concatenating repeated diffs", () => {
  const event = { method: "turn/diff/updated", params: { turnId: "turn", diff: "+change" } };
  expect(updateFeed(updateFeed([], event), event)[0]?.text).toBe("+change");
});
it("retains a turn failure in history and clears the running indicator", () => {
  const current: Feed[] = [{ key: "command", kind: "command", text: "", turnId: "turn", status: "inProgress" }];
  expect(updateFeed(current, { method: "turn/completed", params: { turn: { id: "turn", status: "failed", error: { message: "Unavailable" } } } })).toMatchObject([{ status: "failed" }, { text: "Unavailable" }]);
  expect(mergeHistory([], [{ id: "turn", items: [], error: { message: "Unavailable" } }])[0]?.text).toBe("Unavailable");
});
it("renders safe attachment metadata without exposing a server path", () => {
  const item = mapItem({ id: "user", type: "userMessage", content: [
    { type: "text", text: "Review this" },
    { type: "attachment", id: "image", name: "screen.png", mimeType: "image/png", contentUrl: "/api/conversations/one/attachments/image/content" },
  ] }, "turn")!;
  expect(item.text).toBe("Review this");
  expect(item.attachments).toEqual([{ id: "image", name: "screen.png", mimeType: "image/png", contentUrl: "/api/conversations/one/attachments/image/content" }]);
  expect(JSON.stringify(item)).not.toContain("/var/");
});
