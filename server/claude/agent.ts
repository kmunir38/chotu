import { EventEmitter } from "node:events";
import { getSessionInfo, getSessionMessages, query as sdkQuery, type CanUseTool, type ModelInfo, type Options, type Query, type SDKMessage, type SDKUserMessage, type SessionMessage, type Settings } from "@anthropic-ai/claude-agent-sdk";
import type { ClaudeBashSandbox } from "../config.js";

export type QueryFunction = (params: { prompt: AsyncIterable<SDKUserMessage>; options?: Options }) => Query;
export type AgentStatus = "starting" | "ready" | "unavailable";
/** `protectedPaths` are never readable by tools; `uploadRoot` is hidden from sandboxed commands except the conversation's own upload directory. */
export type AgentPolicy = { bashSandbox: ClaudeBashSandbox; allowedDomains: string[]; protectedPaths: string[]; uploadRoot: string };
export type RunOptions = {
  cwd: string;
  sessionId: string;
  resume: boolean;
  model: string;
  effort: string | null;
  systemPromptAppend: string;
  canUseTool: CanUseTool;
  /** Session-scoped allow rules the user granted earlier in this conversation. */
  allowRules: string[];
  /** The conversation's own upload directory; Bash may read it inside the sandbox. */
  attachmentReadDir: string | null;
  /** Restricted (project account) turns: the Bash sandbox is forced on whatever the host mode, and these paths are unreadable by every tool. */
  confinement?: { denyPaths: string[] };
};

/** Built-in tools the workspace exposes. Everything else (worktrees, schedulers, remote triggers, cross-project messaging) stays unavailable. */
export const workspaceTools = ["Bash", "Read", "Edit", "Write", "Glob", "Grep", "NotebookEdit", "TodoWrite", "WebFetch", "WebSearch", "AskUserQuestion", "Agent", "TaskStop"];
const strippedEnv = ["SESSION_SECRET", "APP_ENCRYPTION_KEY", "APP_PASSWORD", "APP_PASSWORD_HASH", "PROJECTS_JSON", "DATABASE_PATH", "UPLOAD_DIR", "ALLOWED_PROJECT_ROOTS", "PROJECT_MEMORY_DIR", "LEGACY_CODEX_HISTORY_DIR", "CLAUDE_BINARY", "CLAUDE_BASH_SANDBOX", "CLAUDE_COMMAND_APPROVAL", "CLAUDE_HOST_ACCESS", "CLAUDE_ALLOWED_DOMAINS", "CLAUDE_MAX_CONCURRENT_TURNS", "PROJECT_ACCOUNT_USERNAME", "PROJECT_ACCOUNT_PASSWORD", "PROJECT_ACCOUNT_PASSWORD_HASH", "PROJECT_ACCOUNT_PROJECT", "PROJECT_ACCOUNT_MODEL", "PROJECT_ACCOUNT_EFFORT"];

/** An async input queue for one streaming-input query. */
class InputChannel implements AsyncIterable<SDKUserMessage> {
  private items: SDKUserMessage[] = [];
  private wake: (() => void) | null = null;
  private ended = false;
  push(message: SDKUserMessage): void { if (this.ended) throw new Error("Claude input is closed"); this.items.push(message); this.wake?.(); }
  end(): void { this.ended = true; this.wake?.(); }
  async *[Symbol.asyncIterator](): AsyncIterator<SDKUserMessage> {
    while (true) {
      if (this.items.length) { yield this.items.shift()!; continue; }
      if (this.ended) return;
      await new Promise<void>(resolve => { this.wake = resolve; });
      this.wake = null;
    }
  }
}

export class AgentRun {
  private closed = false;
  constructor(private input: InputChannel, private query: Query) {}
  get messages(): AsyncIterable<SDKMessage> { return this.query; }
  send(message: SDKUserMessage): void { this.input.push(message); }
  async interrupt(): Promise<void> { await this.query.interrupt(); }
  close(): void { if (this.closed) return; this.closed = true; this.input.end(); this.query.close(); }
}

/**
 * Server-side Claude Agent SDK transport. Each turn runs one supervised Claude
 * Code child over private stdio; nothing listens on a network port and the
 * browser never receives Claude credentials or local agent state.
 */
export class ClaudeAgentClient extends EventEmitter {
  private discovery: { at: number; models: ModelInfo[]; accountReady: boolean } | null = null;
  private discovering: Promise<ModelInfo[]> | null = null;
  private lastError: string | null = null;
  private runs = new Set<AgentRun>();

  constructor(private policy: AgentPolicy, private executable?: string, private queryFn: QueryFunction = sdkQuery as QueryFunction, private sessions = { getSessionInfo, getSessionMessages }) { super(); }

  get status(): AgentStatus { return this.discovery?.accountReady ? "ready" : this.lastError ? "unavailable" : "starting"; }
  get activeRuns(): number { return this.runs.size; }

  async models(force = false): Promise<ModelInfo[]> {
    if (!force && this.discovery && Date.now() - this.discovery.at < 30 * 60_000) return this.discovery.models;
    this.discovering ??= this.discover().finally(() => { this.discovering = null; });
    return this.discovering;
  }

  start(options: RunOptions): AgentRun {
    const input = new InputChannel();
    const run = new AgentRun(input, this.queryFn({ prompt: input, options: this.runOptions(options) }));
    this.runs.add(run);
    return run;
  }

  release(run: AgentRun): void { run.close(); this.runs.delete(run); }
  stop(): void { for (const run of this.runs) run.close(); this.runs.clear(); }

  async sessionExists(sessionId: string, cwd: string): Promise<boolean> { return Boolean(await this.sessions.getSessionInfo(sessionId, { dir: cwd })); }
  async transcript(sessionId: string, cwd: string): Promise<SessionMessage[]> { return this.sessions.getSessionMessages(sessionId, { dir: cwd }); }

  private async discover(): Promise<ModelInfo[]> {
    const input = new InputChannel();
    const probe = this.queryFn({ prompt: input, options: { ...this.baseOptions(), cwd: process.cwd(), persistSession: false, tools: [] } });
    const timer = setTimeout(() => probe.close(), 60_000);
    try {
      const init = await probe.initializationResult();
      const models = init.models.filter(model => typeof model.value === "string" && model.value);
      if (!models.length) throw new Error("Claude returned no models");
      this.discovery = { at: Date.now(), models, accountReady: true };
      this.lastError = null;
      this.emit("status", { status: "ready" });
      return models;
    } catch (error) {
      this.lastError = error instanceof Error ? error.message : "Claude is unavailable";
      this.emit("status", { status: "unavailable" });
      throw new Error("Claude is unavailable. Confirm the Claude CLI is installed and signed in for the service account.");
    } finally { clearTimeout(timer); input.end(); probe.close(); }
  }

  private baseOptions(): Options {
    const env: Record<string, string | undefined> = { ...process.env };
    for (const key of strippedEnv) delete env[key];
    env.CLAUDE_AGENT_SDK_CLIENT_APP = "chotu/0.2.0";
    // Turns are request/response; a background command would outlive the turn that the user approved.
    env.CLAUDE_CODE_DISABLE_BACKGROUND_TASKS = "1";
    env.DISABLE_AUTOUPDATER = "1";
    return {
      env,
      ...(this.executable ? { pathToClaudeCodeExecutable: this.executable } : {}),
      // Isolation mode: user/project settings, hooks, plugins, and .mcp.json servers cannot widen permissions.
      settingSources: [],
      strictMcpConfig: true,
      mcpServers: {},
      plugins: [],
      permissionMode: "default",
      stderr: (data: string) => { if (data.trim()) this.emit("stderr", data); },
    };
  }

  private runOptions(options: RunOptions): Options {
    const settings: Settings = {
      permissions: {
        allow: options.allowRules,
        // `//` marks an absolute path in Claude Code permission rules.
        deny: [...this.policy.protectedPaths, ...(options.confinement?.denyPaths ?? [])].flatMap(item => ["Read", "Edit"].flatMap(tool => [`${tool}(/${item})`, `${tool}(/${item}/**)`])),
        defaultMode: "default",
      },
      disableAllHooks: true,
    } as Settings;
    return {
      ...this.baseOptions(),
      cwd: options.cwd,
      ...(options.resume ? { resume: options.sessionId } : { sessionId: options.sessionId }),
      model: options.model,
      ...(options.effort ? { effort: options.effort as Options["effort"] } : {}),
      tools: workspaceTools,
      includePartialMessages: true,
      canUseTool: options.canUseTool,
      settings,
      systemPrompt: { type: "preset", preset: "claude_code", append: options.systemPromptAppend },
      ...(this.policy.bashSandbox === "required" || options.confinement ? {
        sandbox: {
          enabled: true,
          failIfUnavailable: true,
          // The sandbox confines approved commands; it never replaces the approval itself.
          autoAllowBashIfSandboxed: false,
          allowUnsandboxedCommands: false,
          filesystem: {
            allowWrite: [options.cwd],
            denyRead: [...this.policy.protectedPaths, this.policy.uploadRoot, ...(options.confinement?.denyPaths ?? [])],
            ...(options.attachmentReadDir ? { allowRead: [options.attachmentReadDir] } : {}),
          },
          network: { allowedDomains: this.policy.allowedDomains },
        },
      } : {}),
    };
  }
}
