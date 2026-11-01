import { createHash } from "node:crypto";
import type { SessionMessage } from "@anthropic-ai/claude-agent-sdk";

export type FeedItem = Record<string, unknown> & { type: string; id: string };
export type FeedTurn = { id: string; status: string; items: FeedItem[] };
type Block = { type?: string; id?: string; name?: string; input?: unknown; text?: string; tool_use_id?: string; content?: unknown; is_error?: boolean; source?: unknown };

/** A stable RFC 4122-shaped UUID derived from a client operation ID, so a lost response can be reconciled against the transcript. */
export function operationUuid(operationId: string): string {
  const hex = createHash("sha256").update(`crw-message:${operationId}`).digest("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-5${hex.slice(13, 16)}-${((parseInt(hex[16]!, 16) & 0x3) | 0x8).toString(16)}${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

/** Maps one Claude tool call onto the feed item vocabulary the browser already renders. */
export function toolItem(id: string, name: string, input: unknown, status: string, output?: string): FeedItem {
  const args = (input && typeof input === "object" ? input : {}) as Record<string, unknown>;
  if (name === "Bash") return { type: "commandExecution", id, command: typeof args.command === "string" ? args.command : "", aggregatedOutput: output ?? "", status };
  if (name === "Edit" || name === "Write" || name === "NotebookEdit") return { type: "fileChange", id, status, changes: [{ path: String(args.file_path ?? args.notebook_path ?? "file"), diff: changeText(name, args) }], ...(output && status === "failed" ? { error: output } : {}) };
  if (name === "TodoWrite") return { type: "plan", id, text: Array.isArray(args.todos) ? args.todos.map(todo => `${todoMark((todo as { status?: string }).status)} ${(todo as { content?: string }).content ?? ""}`).join("\n") : "" };
  return { type: "dynamicToolCall", id, tool: name, arguments: args, contentItems: output, status };
}

/** Converts a Claude session transcript into turns. Each typed prompt starts a turn unless it was a steer into the running turn; tool results are folded into their calls. */
export function transcriptTurns(messages: SessionMessage[], steerUuids: ReadonlySet<string> = new Set()): FeedTurn[] {
  const turns: FeedTurn[] = [];
  const tools = new Map<string, FeedItem & { name: string; input: unknown }>();
  const texts = new Map<string, FeedItem>();
  let current: FeedTurn | null = null;
  for (const entry of messages) {
    if (entry.parent_tool_use_id) continue;
    const message = entry.message as { id?: string; content?: unknown } | undefined;
    const content: Block[] = typeof message?.content === "string" ? [{ type: "text", text: message.content }] : Array.isArray(message?.content) ? message.content as Block[] : [];
    if (entry.type === "user") {
      const results = content.filter(block => block.type === "tool_result");
      for (const result of results) {
        const call = result.tool_use_id ? tools.get(result.tool_use_id) : undefined;
        if (call) Object.assign(call, toolItem(call.id, call.name, call.input, result.is_error ? "failed" : "completed", resultText(result.content)), { name: call.name, input: call.input });
      }
      const prompt = content.filter(block => block.type === "text" && typeof block.text === "string");
      if (results.length || !prompt.length || isSyntheticPrompt(prompt)) continue;
      const item: FeedItem = { type: "userMessage", id: entry.uuid, content: prompt.map(block => ({ type: "text", text: block.text })) };
      if (!current || !steerUuids.has(entry.uuid)) { current = { id: entry.uuid, status: "completed", items: [] }; turns.push(current); }
      current.items.push(item);
      continue;
    }
    if (entry.type !== "assistant" || !current) continue;
    for (const block of content) {
      if (block.type === "text" && block.text) {
        const key = `${message?.id ?? entry.uuid}:text`;
        const existing = texts.get(key);
        if (existing) existing.text = `${existing.text as string}${block.text}`;
        else { const item: FeedItem = { type: "agentMessage", id: key, text: block.text }; texts.set(key, item); current.items.push(item); }
      } else if (block.type === "tool_use" && block.id && block.name) {
        const item = Object.assign(toolItem(block.id, block.name, block.input, "inProgress"), { name: block.name, input: block.input });
        tools.set(block.id, item);
        current.items.push(item);
      }
    }
  }
  return turns.map(turn => ({ ...turn, items: turn.items.map(({ name: _name, input: _input, ...item }) => item as FeedItem) }));
}

export function resultText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.map(block => block && typeof block === "object" && (block as Block).type === "text" ? (block as Block).text ?? "" : (block as Block)?.type === "image" ? "[image]" : "").filter(Boolean).join("\n");
}

function isSyntheticPrompt(blocks: Block[]): boolean {
  const text = blocks.map(block => block.text ?? "").join("").trim();
  return text === "[Request interrupted by user]" || text === "[Request interrupted by user for tool use]" || text.startsWith("<command-name>") || text.startsWith("<local-command-");
}

function changeText(name: string, args: Record<string, unknown>): string {
  if (name === "Write") return prefixLines("+", String(args.content ?? ""));
  if (name === "NotebookEdit") return prefixLines("+", String(args.new_source ?? ""));
  return `${prefixLines("-", String(args.old_string ?? ""))}\n${prefixLines("+", String(args.new_string ?? ""))}`;
}
function prefixLines(prefix: string, text: string): string { return text.slice(0, 200_000).split("\n").map(line => `${prefix}${line}`).join("\n"); }
function todoMark(status?: string): string { return status === "completed" ? "[x]" : status === "in_progress" ? "[~]" : "[ ]"; }
