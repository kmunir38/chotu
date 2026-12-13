import { readFile, stat } from "node:fs/promises";
import type { CanUseTool, PermissionResult, PermissionUpdate, SDKMessage, SDKRateLimitInfo, SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import type { AgentPrompt, AgentTurn, PermissionRequest, TurnEvent, TurnOptions, UsageView } from "../agent/driver.js";
import type { AgentRun } from "./agent.js";
import { resultText, toolItem } from "./history.js";

const inlineImageTypes = new Set(["image/png", "image/jpeg", "image/webp"]);
const maxInlineImageBytes = 3_750_000;

/** One Claude Code turn: maps SDK messages onto provider-neutral turn events and tracks steered prompts until Claude consumes them. */
export class ClaudeTurn implements AgentTurn {
  private interruptRequested = false;
  /** Prompt UUIDs sent into this run that Claude has not yet reported consuming. */
  private pendingPrompts: Set<string>;
  private streamMessageId: string | null = null;
  private texts = new Map<string, string>();
  private tools = new Map<string, { name: string; input: unknown }>();
  private resolvedModel: string | null = null;
  private contextTokens: number | null = null;
  private closed = false;

  constructor(readonly sessionId: string, private turnId: string, private run: AgentRun, private onRateLimit: (info: SDKRateLimitInfo) => UsageView, private onClose: () => void) {
    this.pendingPrompts = new Set([turnId]);
  }

  get events(): AsyncIterable<TurnEvent> { return this.translateAll(); }

  async steer(prompt: AgentPrompt): Promise<void> {
    this.pendingPrompts.add(prompt.uuid);
    // `next` folds the message into the running turn between tool rounds.
    this.run.send({ ...(await userMessage(prompt)), priority: "next" });
  }

  async interrupt(): Promise<void> { this.interruptRequested = true; await this.run.interrupt(); }

  close(): void { if (this.closed) return; this.closed = true; this.onClose(); }

  private async *translateAll(): AsyncGenerator<TurnEvent> {
    for await (const message of this.run.messages) yield* this.translate(message);
  }

  private translate(message: SDKMessage): TurnEvent[] {
    const events: TurnEvent[] = [];
    const feed = (method: string, params: Record<string, unknown>) => events.push({ type: "feed", method, params });
    if (message.type === "rate_limit_event") return [{ type: "usage", usage: this.onRateLimit(message.rate_limit_info) }];
    if (message.type === "system") {
      if (message.subtype === "init") this.resolvedModel = message.model;
      if (message.subtype === "compact_boundary") events.push({ type: "compacted", itemId: message.uuid });
      if (message.subtype === "api_retry") feed("agent/notice", { key: `retry-${this.turnId}`, text: `Claude's API request is being retried (attempt ${message.attempt} of ${message.max_retries}).` });
      return events;
    }
    if ("parent_tool_use_id" in message && message.parent_tool_use_id) return events;
    if (message.type === "stream_event") {
      const event = message.event as { type: string; message?: { id?: string }; delta?: { type?: string; text?: string } };
      if (event.type === "message_start") this.streamMessageId = event.message?.id ?? null;
      if (event.type === "content_block_delta" && event.delta?.type === "text_delta" && event.delta.text && this.streamMessageId) {
        const itemId = `${this.streamMessageId}:text`;
        this.texts.set(itemId, (this.texts.get(itemId) ?? "") + event.delta.text);
        feed("item/agentMessage/delta", { itemId, delta: event.delta.text });
      }
      return events;
    }
    if (message.type === "assistant") {
      const blocks = Array.isArray(message.message.content) ? message.message.content as Array<{ type: string; text?: string; id?: string; name?: string; input?: unknown }> : [];
      const usage = message.message.usage as { input_tokens?: number; cache_creation_input_tokens?: number; cache_read_input_tokens?: number; output_tokens?: number } | undefined;
      if (usage) this.contextTokens = finiteNonNegative(usage.input_tokens) + finiteNonNegative(usage.cache_creation_input_tokens) + finiteNonNegative(usage.cache_read_input_tokens) + finiteNonNegative(usage.output_tokens);
      if (message.error) feed("error", { error: { message: assistantError(message.error) } });
      for (const block of blocks) {
        if (block.type === "text" && block.text) {
          const itemId = `${message.message.id}:text`;
          const completed = `${this.texts.get(`${itemId}#done`) ?? ""}${block.text}`;
          this.texts.set(`${itemId}#done`, completed);
          this.texts.set(itemId, completed);
          feed("item/completed", { item: { type: "agentMessage", id: itemId, text: completed } });
        } else if (block.type === "tool_use" && block.id && block.name) {
          this.tools.set(block.id, { name: block.name, input: block.input });
          feed("item/started", { item: toolItem(block.id, block.name, block.input, "inProgress") });
        }
      }
      return events;
    }
    if (message.type === "user") {
      const blocks = Array.isArray(message.message.content) ? message.message.content as Array<{ type: string; tool_use_id?: string; content?: unknown; is_error?: boolean }> : [];
      for (const block of blocks) {
        if (block.type !== "tool_result" || !block.tool_use_id) continue;
        const call = this.tools.get(block.tool_use_id);
        if (!call) continue;
        const status = block.is_error ? "failed" : "completed";
        feed("item/completed", { item: toolItem(block.tool_use_id, call.name, call.input, status, resultText(block.content).slice(0, 100_000)) });
        const args = (call.input ?? {}) as Record<string, unknown>;
        if (call.name === "Bash") events.push({ type: "progress", kind: "command", status, detail: typeof args.command === "string" ? args.command : null });
        if (["Edit", "Write", "NotebookEdit"].includes(call.name) && status === "completed") events.push({ type: "progress", kind: "files", status, detail: String(args.file_path ?? args.notebook_path ?? "file") });
        if (call.name === "TodoWrite") events.push({ type: "progress", kind: "plan", status, detail: JSON.stringify(args.todos ?? []) });
      }
      return events;
    }
    if (message.type === "result") {
      const consumed = message.user_message_uuids ?? (message.user_message_uuid ? [message.user_message_uuid] : null);
      // A CLI that does not echo prompt UUIDs cannot be reconciled; rely on queued_turn_count alone.
      if (!consumed) this.pendingPrompts.clear();
      else for (const uuid of consumed) this.pendingPrompts.delete(uuid);
      const window = contextWindow(message.modelUsage, this.resolvedModel);
      if (this.contextTokens && window) events.push({ type: "context", usedTokens: this.contextTokens, windowTokens: window });
      const errorText = message.subtype === "success" ? (message.is_error ? message.result : null) : message.errors.filter(item => !item.startsWith("[ede_diagnostic]")).join("\n") || `Claude stopped: ${message.subtype}`;
      if (errorText && /prompt is too long|context (?:window|limit)/i.test(errorText)) events.push({ type: "contextExceeded", detail: errorText });
      if (message.subtype === "success" && !message.is_error && message.result) events.push({ type: "summary", text: message.result });
      // More prompts are waiting (a steer that arrived after the last tool round): Claude runs them before the turn ends.
      if ((message.queued_turn_count ?? 0) > 0 || (this.pendingPrompts.size > 0 && !this.interruptRequested && message.subtype === "success")) return events;
      events.push({ type: "finished", ok: message.subtype === "success" && !message.is_error, error: errorText });
    }
    return events;
  }
}

/** Builds the SDK prompt; PNG, JPEG, and WebP attachments small enough are also sent as native image input. */
export async function userMessage(prompt: AgentPrompt): Promise<SDKUserMessage> {
  const content: Array<Record<string, unknown>> = [{ type: "text", text: prompt.text }];
  for (const attachment of prompt.attachments) {
    if (!inlineImageTypes.has(attachment.mimeType)) continue;
    const info = await stat(attachment.storedPath);
    if (info.size <= maxInlineImageBytes) content.push({ type: "image", source: { type: "base64", media_type: attachment.mimeType, data: (await readFile(attachment.storedPath)).toString("base64") } });
  }
  return { type: "user", message: { role: "user", content } as unknown as SDKUserMessage["message"], parent_tool_use_id: null, uuid: prompt.uuid as SDKUserMessage["uuid"] };
}

/** Routes Claude Code's permission callback through the workspace's provider-neutral approval flow. */
export function permissionCallback(requestPermission: TurnOptions["requestPermission"]): CanUseTool {
  return async (toolName, input, options) => {
    const sessionUpdates = options.suppressAlwaysAllowRule ? [] : sessionScoped(options.suggestions ?? []);
    const request: PermissionRequest = {
      toolName, input, title: options.title, displayName: options.displayName, description: options.description, reason: options.decisionReason, blockedPath: options.blockedPath,
      sessionGrants: sessionUpdates.flatMap(update => update.type === "addRules" ? update.rules.map(rule => rule.ruleContent ? `${rule.toolName}(${rule.ruleContent})` : rule.toolName) : []),
      requestId: options.requestId ?? options.toolUseID, signal: options.signal,
    };
    const decision = await requestPermission(request);
    if (decision.behavior === "deny") return { behavior: "deny", message: decision.message, ...(decision.interrupt ? { interrupt: true } : {}) } satisfies PermissionResult;
    return { behavior: "allow", updatedInput: decision.input ?? input, ...(decision.forSession ? { updatedPermissions: sessionUpdates } : {}) } satisfies PermissionResult;
  };
}

/** "Allow for this conversation" may add allow rules for the session only; it never changes the permission mode, grants directories, or writes settings files. */
function sessionScoped(suggestions: PermissionUpdate[]): PermissionUpdate[] {
  return suggestions.flatMap((update): PermissionUpdate[] => {
    if (update.type === "addRules" && update.behavior === "allow") return [{ ...update, destination: "session" }];
    return [];
  });
}

function assistantError(error: string): string {
  const messages: Record<string, string> = {
    authentication_failed: "Claude authentication failed for the service account. Sign in to Claude on the server.",
    oauth_org_not_allowed: "This Claude account's organization does not allow this use.",
    billing_error: "Claude reported a billing problem for this account.",
    rate_limit: "Claude's usage limit was reached. Try again after the limit resets.",
    overloaded: "Claude is temporarily overloaded.",
    max_output_tokens: "Claude reached its maximum output length.",
  };
  return messages[error] ?? `Claude reported an error: ${error}`;
}

function contextWindow(usage: Record<string, { contextWindow?: number }> | undefined, model: string | null): number | null {
  const entries = Object.entries(usage ?? {});
  const preferred = entries.find(([name]) => model && name === model)?.[1]?.contextWindow;
  return finitePositive(preferred) ?? entries.reduce<number | null>((largest, [, value]) => Math.max(largest ?? 0, finitePositive(value.contextWindow) ?? 0) || largest, null);
}

function finiteNonNegative(value: unknown): number { return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : 0; }
function finitePositive(value: unknown): number | null { return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : null; }
