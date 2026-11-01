import { expect, it } from "vitest";
import type { SessionMessage } from "@anthropic-ai/claude-agent-sdk";
import { operationUuid, transcriptTurns } from "../server/claude/history.js";

const entry = (type: SessionMessage["type"], uuid: string, message: unknown, parent: string | null = null): SessionMessage => ({ type, uuid, session_id: "session", message, parent_tool_use_id: parent, parent_agent_id: null });

it("derives stable UUIDs from client operation IDs", () => {
  expect(operationUuid("operation-1")).toBe(operationUuid("operation-1"));
  expect(operationUuid("operation-1")).not.toBe(operationUuid("operation-2"));
  expect(operationUuid("operation-1")).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
});

it("folds tool results into calls, joins split text blocks, and keeps steers in their turn", () => {
  const turns = transcriptTurns([
    entry("user", "prompt-1", { role: "user", content: "Run the tests" }),
    entry("assistant", "a1", { id: "msg-1", content: [{ type: "text", text: "Running " }] }),
    entry("assistant", "a2", { id: "msg-1", content: [{ type: "tool_use", id: "tool-1", name: "Bash", input: { command: "npm test" } }] }),
    entry("user", "r1", { role: "user", content: [{ type: "tool_result", tool_use_id: "tool-1", content: "ok", is_error: false }] }),
    entry("user", "steer-1", { role: "user", content: "Also lint" }),
    entry("assistant", "a3", { id: "msg-2", content: [{ type: "tool_use", id: "tool-2", name: "Edit", input: { file_path: "/p/a.ts", old_string: "a", new_string: "b" } }] }),
    entry("user", "r2", { role: "user", content: [{ type: "tool_result", tool_use_id: "tool-2", content: "denied", is_error: true }] }),
    entry("assistant", "sub", { id: "msg-sub", content: [{ type: "text", text: "subagent chatter" }] }, "tool-x"),
    entry("assistant", "a4", { id: "msg-3", content: [{ type: "text", text: "Done." }] }),
    entry("user", "interrupt", { role: "user", content: [{ type: "text", text: "[Request interrupted by user]" }] }),
    entry("user", "prompt-2", { role: "user", content: [{ type: "text", text: "Next task" }, { type: "image", source: { type: "base64", data: "AAAA" } }] }),
  ], new Set(["steer-1"]));
  expect(turns.map(turn => turn.id)).toEqual(["prompt-1", "prompt-2"]);
  const [first, second] = turns;
  expect(first!.items.map(item => item.type)).toEqual(["userMessage", "agentMessage", "commandExecution", "userMessage", "fileChange", "agentMessage"]);
  expect(first!.items[1]).toMatchObject({ id: "msg-1:text", text: "Running " });
  expect(first!.items[2]).toMatchObject({ id: "tool-1", command: "npm test", aggregatedOutput: "ok", status: "completed" });
  expect(first!.items[4]).toMatchObject({ id: "tool-2", status: "failed", changes: [{ path: "/p/a.ts", diff: "-a\n+b" }] });
  expect(JSON.stringify(turns)).not.toContain("subagent chatter");
  expect(JSON.stringify(second)).not.toContain("AAAA");
});
