import { Channel, type AgentPrompt, type AgentTurn, type PermissionDecision, type PermissionRequest, type TurnEvent, type TurnOptions, type UsageView } from "../agent/driver.js";
import type { CodexAppServerClient, CodexNotification, CodexServerRequest } from "./client.js";
import { codexInput, unwrapShellCommand } from "./history.js";
import type { CodexRateLimits } from "./usage.js";

type Item = Record<string, unknown> & { type?: string; id?: string };
type Change = { path?: string; kind?: { type?: string }; diff?: string };

/** Streaming notifications the browser feed renders as they arrive. Their `threadId`/`turnId` are Codex's and are dropped. */
const streamedMethods = new Set(["item/agentMessage/delta", "item/commandExecution/outputDelta", "item/fileChange/patchUpdated", "item/plan/delta", "item/mcpToolCall/progress", "turn/diff/updated"]);

/**
 * One Codex turn on its own `codex app-server` child. Notifications become provider-neutral turn events; approval
 * requests become permission requests in the workspace's tool vocabulary (a shell command is `Bash`, a patch is
 * `Edit` or `Write` with every target path, a question is `AskUserQuestion`, a network host is `SandboxNetworkAccess`).
 * Requests to widen the sandbox are declined without asking: approving a command never takes it out of the sandbox.
 */
export class CodexTurn implements AgentTurn {
  sessionId = "";
  private threadId = "";
  private codexTurnId = "";
  private channel = new Channel<TurnEvent>();
  private items = new Map<string, Item>();
  /** Commands and patches that started but have not completed. Codex sends no completion for a command the sandbox blocks. */
  private open = new Map<string, Item>();
  private pendingRequests = new Map<string, AbortController>();
  private lastAgentText: string | null = null;
  private tokenUsage: { usedTokens: number; windowTokens: number } | null = null;
  private closed = false;

  constructor(private client: CodexAppServerClient, private turnId: string, private requestPermission: TurnOptions["requestPermission"], private onRateLimits: (snapshot: CodexRateLimits) => UsageView, private onClose: () => void) {
    client.on("notification", (message: CodexNotification) => { try { this.onNotification(message); } catch (error) { this.client.emit("stderr", `Codex event could not be mapped: ${error instanceof Error ? error.message : "unknown"}`); } });
    client.on("serverRequest", (request: CodexServerRequest) => void this.onServerRequest(request));
    client.on("status", (status: { status?: string }) => { if (status.status === "stopped") this.end(); });
  }

  get events(): AsyncIterable<TurnEvent> { return this.channel; }

  /** Starts the turn on an already started or resumed thread. */
  async begin(threadId: string, options: Pick<TurnOptions, "cwd" | "model" | "effort">, prompt: AgentPrompt): Promise<void> {
    this.threadId = threadId;
    this.sessionId = threadId;
    const response = await this.client.request<{ turn: { id: string } }>("turn/start", {
      threadId, clientUserMessageId: prompt.uuid, input: codexInput(prompt), cwd: options.cwd, model: options.model, ...(options.effort ? { effort: options.effort } : {}),
    });
    this.codexTurnId = response.turn.id;
  }

  async steer(prompt: AgentPrompt): Promise<void> {
    await this.client.request("turn/steer", { threadId: this.threadId, expectedTurnId: this.codexTurnId, clientUserMessageId: prompt.uuid, input: codexInput(prompt) });
  }

  async interrupt(): Promise<void> { await this.client.request("turn/interrupt", { threadId: this.threadId, turnId: this.codexTurnId }, 15_000); }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    for (const controller of this.pendingRequests.values()) controller.abort();
    this.pendingRequests.clear();
    this.end();
    void this.client.stop();
    this.onClose();
  }

  private end(): void { if (!this.channel.closed) this.channel.end(); }
  private push(event: TurnEvent): void { if (!this.channel.closed) this.channel.push(event); }
  private feed(method: string, params: Record<string, unknown>): void { this.push({ type: "feed", method, params }); }

  private onNotification(message: CodexNotification): void {
    const params = message.params ?? {};
    if (this.threadId && typeof params.threadId === "string" && params.threadId !== this.threadId) return;
    if (message.method === "item/started" || message.method === "item/completed") {
      const item = params.item as Item | undefined;
      if (!item?.type || typeof item.id !== "string" || item.type === "userMessage" || item.type === "hookPrompt") return;
      if (item.type === "fileChange") this.items.set(item.id, item);
      if (item.type === "commandExecution" || item.type === "fileChange") { if (message.method === "item/started") this.open.set(item.id, item); else this.open.delete(item.id); }
      if (item.type === "contextCompaction") { if (message.method === "item/completed") this.push({ type: "compacted", itemId: item.id }); return; }
      this.feed(message.method, { item });
      if (message.method === "item/completed") this.progress(item);
      return;
    }
    if (streamedMethods.has(message.method)) {
      const { threadId: _thread, turnId: _turn, ...rest } = params;
      this.feed(message.method, rest);
      return;
    }
    if (message.method === "account/rateLimits/updated" && params.rateLimits) { this.push({ type: "usage", usage: this.onRateLimits(params.rateLimits as CodexRateLimits) }); return; }
    if (message.method === "thread/tokenUsage/updated") {
      const usage = params.tokenUsage as { last?: { totalTokens?: number }; modelContextWindow?: number | null } | undefined;
      const used = usage?.last?.totalTokens, window = usage?.modelContextWindow;
      if (typeof used === "number" && used > 0 && typeof window === "number" && window > 0) this.tokenUsage = { usedTokens: used, windowTokens: window };
      return;
    }
    if (message.method === "error") {
      const error = params.error as { message?: string } | undefined;
      const text = error?.message?.slice(0, 2_000) || "Codex reported an error.";
      if (params.willRetry) this.feed("agent/notice", { key: `retry-${this.turnId}`, text: `Codex is retrying: ${text}` });
      else this.feed("error", { error: { message: text } });
      return;
    }
    if (message.method === "serverRequest/resolved") { this.pendingRequests.get(String(params.requestId))?.abort(); return; }
    if (message.method === "turn/completed") this.complete(params.turn as { status?: string; error?: { message?: string; codexErrorInfo?: unknown } | null } | undefined);
  }

  private progress(item: Item): void {
    const status = item.status === "completed" ? "completed" : "failed";
    if (item.type === "agentMessage" && typeof item.text === "string" && item.text.trim()) this.lastAgentText = item.text;
    if (item.type === "commandExecution") this.push({ type: "progress", kind: "command", status, detail: typeof item.command === "string" ? unwrapShellCommand(item.command) : null });
    if (item.type === "fileChange" && status === "completed") this.push({ type: "progress", kind: "files", status, detail: changePaths(item).join(", ") || "file" });
    if (item.type === "plan") this.push({ type: "progress", kind: "plan", status: "completed", detail: typeof item.text === "string" ? item.text : null });
  }

  private complete(turn: { status?: string; error?: { message?: string; codexErrorInfo?: unknown } | null } | undefined): void {
    const error = turn?.error ?? null;
    for (const item of this.open.values()) {
      const failed = { ...item, status: "failed" };
      this.feed("item/completed", { item: failed });
      this.progress(failed);
    }
    this.open.clear();
    if (this.tokenUsage) this.push({ type: "context", ...this.tokenUsage });
    if (error && (error.codexErrorInfo === "contextWindowExceeded" || /context window|context length|too long/i.test(error.message ?? ""))) this.push({ type: "contextExceeded", detail: error.message ?? "Codex reached its context window." });
    if (turn?.status === "completed" && this.lastAgentText) this.push({ type: "summary", text: this.lastAgentText });
    const ok = turn?.status === "completed";
    const failure = ok ? null : error?.message || (turn?.status === "interrupted" ? "Codex interrupted the turn." : "Codex stopped before the turn completed.");
    this.push({ type: "finished", ok, error: failure });
    this.end();
  }

  private async onServerRequest(request: CodexServerRequest): Promise<void> {
    const params = request.params ?? {};
    try {
      switch (request.method) {
        case "item/commandExecution/requestApproval": {
          const decision = await this.ask(request, commandPermission(params));
          this.client.respond(request.id, { decision: decision.behavior === "allow" ? "accept" : decision.interrupt ? "cancel" : "decline" });
          return;
        }
        case "item/fileChange/requestApproval": {
          const decision = await this.ask(request, filePermission(params, this.items.get(String(params.itemId))));
          this.client.respond(request.id, { decision: decision.behavior === "allow" ? "accept" : decision.interrupt ? "cancel" : "decline" });
          return;
        }
        case "item/tool/requestUserInput": {
          const questions = Array.isArray(params.questions) ? params.questions as Array<{ id?: string; header?: string; question?: string; options?: Array<{ label?: string; description?: string }> | null }> : [];
          const decision = await this.ask(request, { toolName: "AskUserQuestion", input: { questions: questions.map(question => ({ question: question.question ?? "", header: question.header ?? "", multiSelect: false, options: (question.options ?? []).map(option => ({ label: option.label ?? "", description: option.description ?? "" })) })) } });
          const answers = decision.behavior === "allow" ? (decision.input?.answers ?? {}) as Record<string, string> : {};
          this.client.respond(request.id, { answers: Object.fromEntries(questions.flatMap(question => typeof question.id === "string" && answers[question.question ?? ""] ? [[question.id, { answers: [answers[question.question ?? ""]] }]] : [])) });
          return;
        }
        case "item/permissions/requestApproval":
          // Equivalent to Claude Code's `allowUnsandboxedCommands: false`: the sandbox is never widened from a turn.
          this.client.respond(request.id, { permissions: {}, scope: "turn" });
          this.feed("agent/notice", { key: `permissions-${String(request.id)}`, text: "Codex asked for wider sandbox permissions. Chotu keeps the operator's sandbox, so the request was declined." });
          return;
        case "mcpServer/elicitation/request":
          this.client.respond(request.id, { action: "decline", content: null, _meta: null });
          return;
        case "applyPatchApproval":
        case "execCommandApproval":
          this.client.respond(request.id, { decision: { denied: { rejection: "Chotu reviews approvals through the v2 protocol only." } } });
          return;
        default:
          this.client.respondError(request.id, -32601, `Chotu does not support ${request.method}`);
      }
    } catch (error) {
      try { this.client.respondError(request.id, -32603, error instanceof Error ? error.message.slice(0, 500) : "Request failed"); } catch { /* The child already exited. */ }
    }
  }

  private async ask(request: CodexServerRequest, permission: Pick<PermissionRequest, "toolName" | "input" | "description">): Promise<PermissionDecision> {
    if (this.closed) return { behavior: "deny", message: "This turn has ended.", interrupt: true };
    const key = String(request.id);
    const controller = new AbortController();
    this.pendingRequests.set(key, controller);
    try { return await this.requestPermission({ ...permission, sessionGrants: [], requestId: key, signal: controller.signal }); }
    finally { this.pendingRequests.delete(key); }
  }
}

function commandPermission(params: Record<string, unknown>): Pick<PermissionRequest, "toolName" | "input" | "description"> {
  const description = typeof params.reason === "string" && params.reason ? params.reason : undefined;
  const command = typeof params.command === "string" ? unwrapShellCommand(params.command) : "";
  const network = params.networkApprovalContext as { host?: string; protocol?: string } | null | undefined;
  if (network?.host) return { toolName: "SandboxNetworkAccess", input: { host: network.host, ...(network.protocol ? { protocol: network.protocol } : {}), ...(command ? { command } : {}) }, description };
  return { toolName: "Bash", input: { command, ...(typeof params.cwd === "string" ? { cwd: params.cwd } : {}) }, description };
}

/** Every path a patch touches, plus a root it asks to write, so policy and confinement see all of them. */
function filePermission(params: Record<string, unknown>, item: Item | undefined): Pick<PermissionRequest, "toolName" | "input" | "description"> {
  const changes = Array.isArray(item?.changes) ? item.changes as Change[] : [];
  const paths = [...changePaths(item), ...(typeof params.grantRoot === "string" && params.grantRoot ? [params.grantRoot] : [])];
  const allNew = changes.length > 0 && changes.every(change => change.kind?.type === "add");
  const diff = changes.map(change => `${change.path ?? "file"}\n${change.diff ?? ""}`).join("\n").slice(0, 20_000);
  return { toolName: allNew ? "Write" : "Edit", input: { file_path: paths[0] ?? "", paths, diff }, description: typeof params.reason === "string" && params.reason ? params.reason : undefined };
}

function changePaths(item: Item | undefined): string[] {
  const changes = Array.isArray(item?.changes) ? item.changes as Change[] : [];
  return changes.map(change => change.path).filter((value): value is string => typeof value === "string" && value.length > 0);
}
