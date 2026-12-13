import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { getSessionInfo, getSessionMessages, query as sdkQuery, type CanUseTool, type ModelInfo, type Options, type Query, type SDKMessage, type SDKRateLimitInfo, type SDKUserMessage, type SessionMessage, type Settings } from "@anthropic-ai/claude-agent-sdk";
import { Channel, type AgentDriver, type AgentPrompt, type AgentStatus, type AgentTurn, type FeedTurn, type TurnOptions, type UsageView } from "../agent/driver.js";
import type { ClaudeBashSandbox } from "../config.js";
import type { AgentModel } from "../types.js";
import { transcriptTurns } from "./history.js";
import { ClaudeTurn, permissionCallback, userMessage } from "./turn.js";
import { emptyUsage, mergeRateLimit } from "./usage.js";

export type QueryFunction = (params: { prompt: AsyncIterable<SDKUserMessage>; options?: Options }) => Query;
export type { AgentStatus } from "../agent/driver.js";
/** `protectedPaths` are never readable by tools; `uploadRoot` is hidden from sandboxed commands except the conversation's own upload directory. */
export type AgentPolicy = { bashSandbox: ClaudeBashSandbox; allowedDomains: string[]; protectedPaths: string[]; uploadRoot: string };
type RunOptions = TurnOptions & { sessionId: string; resume: boolean; canUseTool: CanUseTool };

/** Built-in tools the workspace exposes. Everything else (worktrees, schedulers, remote triggers, cross-project messaging) stays unavailable. */
export const workspaceTools = ["Bash", "Read", "Edit", "Write", "Glob", "Grep", "NotebookEdit", "TodoWrite", "WebFetch", "WebSearch", "AskUserQuestion", "Agent", "TaskStop"];
const strippedEnv = ["SESSION_SECRET", "APP_ENCRYPTION_KEY", "APP_PASSWORD", "APP_PASSWORD_HASH", "PROJECTS_JSON", "DATABASE_PATH", "UPLOAD_DIR", "ALLOWED_PROJECT_ROOTS", "PROJECT_MEMORY_DIR", "LEGACY_CODEX_HISTORY_DIR", "CLAUDE_BINARY", "CLAUDE_BASH_SANDBOX", "CLAUDE_COMMAND_APPROVAL", "CLAUDE_HOST_ACCESS", "CLAUDE_ALLOWED_DOMAINS", "CLAUDE_MAX_CONCURRENT_TURNS", "PROJECT_ACCOUNT_USERNAME", "PROJECT_ACCOUNT_PASSWORD", "PROJECT_ACCOUNT_PASSWORD_HASH", "PROJECT_ACCOUNT_PROJECT", "PROJECT_ACCOUNT_MODEL", "PROJECT_ACCOUNT_EFFORT"];

export class AgentRun {
  private closed = false;
  constructor(private input: Channel<SDKUserMessage>, private query: Query) {}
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
export class ClaudeAgentClient extends EventEmitter implements AgentDriver {
  readonly provider = "claude" as const;
  readonly displayName = "Claude";
  private currentUsage: UsageView = emptyUsage();
  private discovery: { at: number; models: ModelInfo[]; accountReady: boolean } | null = null;
  private discovering: Promise<ModelInfo[]> | null = null;
  private lastError: string | null = null;
  private runs = new Set<AgentRun>();

  constructor(private policy: AgentPolicy, private executable?: string, private queryFn: QueryFunction = sdkQuery as QueryFunction, private sessions = { getSessionInfo, getSessionMessages }) { super(); }

  get status(): AgentStatus { return this.discovery?.accountReady ? "ready" : this.lastError ? "unavailable" : "starting"; }
  get activeRuns(): number { return this.runs.size; }
  get usage(): UsageView { return this.currentUsage; }

  async models(force = false): Promise<AgentModel[]> { return (await this.modelInfo(force)).map(mapModel); }

  async startTurn(options: TurnOptions, prompt: AgentPrompt): Promise<AgentTurn> {
    const sessionId = options.sessionId ?? randomUUID();
    // A recorded session whose transcript is gone starts over under the same ID.
    const resume = Boolean(options.sessionId) && await this.sessionExists(sessionId, options.cwd).catch(() => false);
    const initial = await userMessage(prompt);
    const input = new Channel<SDKUserMessage>();
    const run = new AgentRun(input, this.queryFn({ prompt: input, options: this.runOptions({ ...options, sessionId, resume, canUseTool: permissionCallback(options.requestPermission) }) }));
    this.runs.add(run);
    const turn = new ClaudeTurn(sessionId, prompt.uuid, run, info => this.mergeUsage(info), () => this.release(run));
    try { run.send(initial); }
    catch (error) { turn.close(); throw error; }
    return turn;
  }

  stop(): void { for (const run of this.runs) run.close(); this.runs.clear(); }

  async hasPrompt(sessionId: string, cwd: string, uuid: string): Promise<boolean> { return (await this.transcript(sessionId, cwd)).some(entry => entry.type === "user" && entry.uuid === uuid); }
  async history(sessionId: string, cwd: string, steerUuids: ReadonlySet<string>): Promise<FeedTurn[]> { return transcriptTurns(await this.transcript(sessionId, cwd), steerUuids); }

  private release(run: AgentRun): void { run.close(); this.runs.delete(run); }
  private mergeUsage(info: SDKRateLimitInfo): UsageView { this.currentUsage = mergeRateLimit(this.currentUsage, info); return this.currentUsage; }
  private async sessionExists(sessionId: string, cwd: string): Promise<boolean> { return Boolean(await this.sessions.getSessionInfo(sessionId, { dir: cwd })); }
  private async transcript(sessionId: string, cwd: string): Promise<SessionMessage[]> { return this.sessions.getSessionMessages(sessionId, { dir: cwd }); }

  private async modelInfo(force: boolean): Promise<ModelInfo[]> {
    if (!force && this.discovery && Date.now() - this.discovery.at < 30 * 60_000) return this.discovery.models;
    this.discovering ??= this.discover().finally(() => { this.discovering = null; });
    return this.discovering;
  }

  private async discover(): Promise<ModelInfo[]> {
    const input = new Channel<SDKUserMessage>();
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
      systemPrompt: { type: "preset", preset: "claude_code", append: options.instructions },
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

function mapModel(model: ModelInfo): AgentModel {
  const levels = model.supportsEffort && Array.isArray(model.supportedEffortLevels) ? model.supportedEffortLevels : [];
  return {
    id: model.value, model: model.value, displayName: model.displayName || model.value, description: model.description ?? "", resolvedModel: model.resolvedModel ?? null,
    supportedReasoningEfforts: [{ reasoningEffort: "default", description: "Claude chooses" }, ...levels.map(level => ({ reasoningEffort: level, description: "" }))],
    defaultReasoningEffort: "default", isDefault: model.value === "default",
  };
}
