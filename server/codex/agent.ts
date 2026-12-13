import { EventEmitter } from "node:events";
import { existsSync } from "node:fs";
import { readdir, realpath } from "node:fs/promises";
import path from "node:path";
import { agentEnvironment, type AgentDriver, type AgentPolicy, type AgentPrompt, type AgentStatus, type AgentTurn, type FeedTurn, type TurnOptions, type UsageView } from "../agent/driver.js";
import type { AgentModel } from "../types.js";
import { CodexAppServerClient, type CodexClientOptions } from "./client.js";
import { codexFeedTurns, type CodexTurnRecord } from "./history.js";
import { CodexTurn } from "./turn.js";
import { emptyCodexUsage, mergeCodexRateLimits, type CodexRateLimits } from "./usage.js";

export type CodexClientFactory = (binary: string, options: CodexClientOptions) => CodexAppServerClient;
/** `codexHome` is the service's own `CODEX_HOME`: its login, threads, and an empty configuration with no trusted projects. */
export type CodexPolicy = AgentPolicy & { codexHome: string };
type CodexModel = { id: string; model: string; displayName?: string; description?: string; hidden?: boolean; isDefault?: boolean; supportedReasoningEfforts?: Array<{ reasoningEffort: string; description?: string }> };

/** Notifications nothing in the workspace uses; the child does not send them at all. */
const optOutNotifications = ["turn/moderationMetadata", "rawResponseItem/completed", "rawResponse/completed", "item/reasoning/textDelta", "item/reasoning/summaryTextDelta", "item/reasoning/summaryPartAdded", "remoteControl/status/changed", "thread/settings/updated", "thread/status/changed", "skills/changed", "fs/changed", "mcpServer/startupStatus/updated", "item/autoApprovalReview/started", "item/autoApprovalReview/completed"];
/**
 * Codex features that would widen what a turn can reach, outlive it, or approve without the user: ChatGPT apps and
 * plugins (MCP tools), hooks, browser and computer use, sub-agents, the auto-review approver, background terminals,
 * goals, memories, and image generation. Passed to every child, the counterpart of Claude Code's isolation options.
 */
const disabledFeatures = ["apps", "plugins", "remote_plugin", "plugin_sharing", "hooks", "browser_use", "browser_use_external", "computer_use", "in_app_browser", "multi_agent", "guardian_approval", "unified_exec", "goals", "memories", "image_generation", "skill_mcp_dependency_install", "tool_suggest"];
const isolationArgs = disabledFeatures.flatMap(feature => ["-c", `features.${feature}=false`]);
const readerIdleMs = 60_000;
const maxHistoryTurns = 5_000;

/**
 * Server-side Codex transport over `codex app-server --stdio`. Each turn runs its own child, like a Claude turn, so
 * nothing it started outlives the turn; a shared reader child (closed when idle) serves models, usage, and history.
 * Every turn uses the `untrusted` approval policy with approvals reviewed by the user (never Codex's auto-reviewer),
 * and, unless the operator turned confinement off, a `chotu` permission profile equivalent to Claude Code's sandbox.
 */
export class CodexAgentClient extends EventEmitter implements AgentDriver {
  readonly provider = "codex" as const;
  readonly displayName = "Codex";
  private currentUsage: UsageView = emptyCodexUsage();
  private discovery: { at: number; models: AgentModel[] } | null = null;
  private discovering: Promise<AgentModel[]> | null = null;
  private lastError: string | null = null;
  private turns = new Set<CodexTurn>();
  private reader: CodexAppServerClient | null = null;
  private readerTimer: NodeJS.Timeout | null = null;

  constructor(private policy: CodexPolicy, private binary = "codex", private createClient: CodexClientFactory = (command, options) => new CodexAppServerClient(command, options)) { super(); }

  get status(): AgentStatus { return this.discovery ? "ready" : this.lastError ? "unavailable" : "starting"; }
  get activeRuns(): number { return this.turns.size; }
  get usage(): UsageView { return this.currentUsage; }

  async models(force = false): Promise<AgentModel[]> {
    if (!force && this.discovery && Date.now() - this.discovery.at < 30 * 60_000) return this.discovery.models;
    this.discovering ??= this.discover().finally(() => { this.discovering = null; });
    return this.discovering;
  }

  async startTurn(options: TurnOptions, prompt: AgentPrompt): Promise<AgentTurn> {
    const client = this.createClient(this.binary, { args: isolationArgs, env: this.childEnvironment(), restart: false, optOutNotifications });
    client.on("stderr", (data: string) => { if (data.trim()) this.emit("stderr", data); });
    const turn: CodexTurn = new CodexTurn(client, prompt.uuid, options.requestPermission, snapshot => this.mergeUsage(snapshot), () => { this.turns.delete(turn); });
    this.turns.add(turn);
    try {
      await client.start();
      const thread = { cwd: options.cwd, model: options.model, approvalPolicy: "untrusted", approvalsReviewer: "user", developerInstructions: options.instructions, ...await this.confinement(options) };
      let threadId: string;
      if (options.sessionId) {
        const resumed = await client.request<{ thread: { id: string } }>("thread/resume", { threadId: options.sessionId, ...thread, excludeTurns: true })
          .catch(error => { throw new Error(`This conversation's Codex thread could not be resumed (${error instanceof Error ? error.message : "unknown error"}). Use Continue fresh to carry its handoff into a new conversation.`); });
        threadId = resumed.thread.id;
      } else threadId = (await client.request<{ thread: { id: string } }>("thread/start", { ...thread, ephemeral: false })).thread.id;
      await turn.begin(threadId, options, prompt);
      return turn;
    } catch (error) { turn.close(); throw error; }
  }

  stop(): void {
    for (const turn of this.turns) turn.close();
    this.turns.clear();
    this.closeReader();
  }

  async hasPrompt(sessionId: string, _cwd: string, uuid: string): Promise<boolean> {
    return (await this.threadTurns(sessionId)).some(turn => (turn.items ?? []).some(item => item.type === "userMessage" && item.clientId === uuid));
  }

  /** Codex keeps steered prompts inside their turn, so `steerUuids` needs no special handling here. */
  async history(sessionId: string): Promise<FeedTurn[]> { return codexFeedTurns(await this.threadTurns(sessionId)); }

  private async threadTurns(threadId: string): Promise<CodexTurnRecord[]> {
    return this.withReader(async client => {
      const turns: CodexTurnRecord[] = [];
      let cursor: string | null = null;
      do {
        const page: { data: CodexTurnRecord[]; nextCursor: string | null } = await client.request("thread/turns/list", { threadId, cursor, limit: 100, sortDirection: "asc", itemsView: "full" });
        turns.push(...page.data);
        cursor = page.nextCursor;
      } while (cursor && turns.length < maxHistoryTurns);
      return turns;
    });
  }

  private async discover(): Promise<AgentModel[]> {
    try {
      const models = await this.withReader(async client => {
        const account = await client.request<{ account: unknown; requiresOpenaiAuth?: boolean }>("account/read", { refreshToken: false });
        if (!account.account && account.requiresOpenaiAuth !== false) throw new Error("Codex is not signed in");
        const found: CodexModel[] = [];
        let cursor: string | null = null;
        do {
          const page: { data: CodexModel[]; nextCursor: string | null } = await client.request("model/list", { cursor, limit: 100 });
          found.push(...page.data);
          cursor = page.nextCursor;
        } while (cursor && found.length < 500);
        const limits = await client.request<{ rateLimits?: CodexRateLimits }>("account/rateLimits/read").catch(() => null);
        if (limits?.rateLimits) this.mergeUsage(limits.rateLimits);
        return found.filter(model => !model.hidden && typeof model.model === "string" && model.model).map(mapModel);
      });
      if (!models.length) throw new Error("Codex returned no models");
      this.discovery = { at: Date.now(), models };
      this.lastError = null;
      this.emit("status", { status: "ready" });
      return models;
    } catch (error) {
      this.lastError = error instanceof Error ? error.message : "Codex is unavailable";
      this.emit("status", { status: "unavailable" });
      throw new Error("Codex is unavailable. Confirm the Codex CLI is installed and signed in for the service account with CODEX_HOME set to CODEX_HOME_DIR.");
    }
  }

  private mergeUsage(snapshot: CodexRateLimits): UsageView { this.currentUsage = mergeCodexRateLimits(this.currentUsage, snapshot); return this.currentUsage; }

  /**
   * The Codex counterpart of Claude Code's sandbox settings. Writes stay in the project (plus temporary directories),
   * credentials, application state, other conversations' uploads, and (for restricted turns) other projects are
   * unreadable, and network access is limited to the operator's allowlist. `.git` and `.codex` (project knowledge)
   * stay writable as they are for Claude: the project is marked untrusted, so Codex never loads a `.codex/config.toml`
   * or rules file a turn writes, and hooks are disabled outright. (Codex cannot re-allow a path inside a read-only one.)
   */
  private async confinement(options: TurnOptions): Promise<Record<string, unknown>> {
    const untrusted = { projects: { [options.cwd]: { trust_level: "untrusted" } } };
    if (this.policy.bashSandbox !== "required" && !options.confinement) return { sandbox: "danger-full-access", config: untrusted };
    const filesystem: Record<string, unknown> = { ":root": "read", ":tmpdir": "write", ":slash_tmp": "write" };
    const denied = [...this.policy.protectedPaths, this.policy.codexHome, ...(options.confinement?.denyPaths ?? []), ...await this.otherUploads(options.attachmentReadDir)];
    for (const entry of outermostExisting(denied)) filesystem[entry] = "deny";
    filesystem[":workspace_roots"] = { ".": "write", ".git": "write", ".codex": "write" };
    const domains = this.policy.allowedDomains;
    const network = domains.length ? { enabled: true, domains: Object.fromEntries(domains.map(domain => [domain, "allow"])) } : { enabled: false };
    return { config: { ...untrusted, default_permissions: "chotu", permissions: { chotu: { filesystem, network } }, ...(domains.length ? { features: { network_proxy: true } } : {}) } };
  }

  /**
   * Codex cannot re-allow a path inside a denied one, so instead of hiding the whole upload root and exposing the
   * conversation's own directory, every sibling on the way down to that directory is denied. Uploads created by
   * other conversations after the turn starts are not in this list until the next turn.
   */
  private async otherUploads(attachmentReadDir: string | null): Promise<string[]> {
    const root = await realpath(this.policy.uploadRoot).catch(() => this.policy.uploadRoot);
    const relative = attachmentReadDir ? path.relative(root, attachmentReadDir) : "";
    if (!attachmentReadDir || !relative || relative.startsWith("..") || path.isAbsolute(relative)) return [root];
    const denied: string[] = [];
    let current = root;
    for (const part of relative.split(path.sep)) {
      for (const name of await readdir(current).catch(() => [] as string[])) if (name !== part) denied.push(path.join(current, name));
      current = path.join(current, part);
    }
    return denied;
  }

  private childEnvironment(): NodeJS.ProcessEnv { return { ...agentEnvironment(), CODEX_HOME: this.policy.codexHome }; }

  /** Runs `work` on the shared reader child, starting it if needed and closing it after a minute without use. */
  private async withReader<T>(work: (client: CodexAppServerClient) => Promise<T>): Promise<T> {
    if (this.readerTimer) { clearTimeout(this.readerTimer); this.readerTimer = null; }
    if (!this.reader) {
      const reader = this.createClient(this.binary, { args: isolationArgs, env: this.childEnvironment(), restart: false, optOutNotifications });
      reader.on("stderr", (data: string) => { if (data.trim()) this.emit("stderr", data); });
      reader.on("status", (status: { status?: string }) => { if (status.status === "stopped" && this.reader === reader) this.reader = null; });
      this.reader = reader;
    }
    const reader = this.reader;
    try { await reader.start(); return await work(reader); }
    catch (error) { if (reader.status !== "ready") this.closeReader(); throw error; }
    finally {
      if (this.reader === reader) { this.readerTimer = setTimeout(() => this.closeReader(), readerIdleMs); this.readerTimer.unref(); }
    }
  }

  private closeReader(): void {
    if (this.readerTimer) { clearTimeout(this.readerTimer); this.readerTimer = null; }
    const reader = this.reader;
    this.reader = null;
    if (reader) void reader.stop();
  }
}

/** Existing paths only (Bubblewrap cannot mask a missing one), without any that sit inside another denied path. */
function outermostExisting(paths: string[]): string[] {
  const unique = [...new Set(paths.map(item => path.resolve(item)))].filter(item => existsSync(item));
  return unique.filter(item => !unique.some(other => other !== item && (item === other || item.startsWith(`${other}${path.sep}`))));
}

function mapModel(model: CodexModel): AgentModel {
  return {
    id: model.model, model: model.model, displayName: model.displayName || model.model, description: model.description ?? "", resolvedModel: model.model,
    supportedReasoningEfforts: [{ reasoningEffort: "default", description: "Codex chooses" }, ...(model.supportedReasoningEfforts ?? []).map(level => ({ reasoningEffort: level.reasoningEffort, description: level.description ?? "" }))],
    defaultReasoningEffort: "default", isDefault: model.isDefault === true,
  };
}
