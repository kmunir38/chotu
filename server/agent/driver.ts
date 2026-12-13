import { createHash } from "node:crypto";
import type { EventEmitter } from "node:events";
import type { AgentModel, AgentProvider } from "../types.js";

/** Feed items use the vocabulary the browser renders (agentMessage, commandExecution, fileChange, plan, dynamicToolCall, userMessage, ...). */
export type FeedItem = Record<string, unknown> & { type: string; id: string };
export type FeedTurn = { id: string; status: string; items: FeedItem[] };

export type AgentStatus = "starting" | "ready" | "unavailable";
/**
 * Confinement shared by every provider. `protectedPaths` are never readable by tools; `uploadRoot` is hidden from
 * sandboxed commands except the conversation's own upload directory; `bashSandbox: "off"` drops command confinement
 * (approvals still apply), except for restricted turns, which are always sandboxed.
 */
export type AgentPolicy = { bashSandbox: "required" | "off"; allowedDomains: string[]; protectedPaths: string[]; uploadRoot: string };

/** Application secrets and configuration that no agent child process may inherit. */
export const strippedEnvironment = ["SESSION_SECRET", "APP_ENCRYPTION_KEY", "APP_PASSWORD", "APP_PASSWORD_HASH", "PROJECTS_JSON", "DATABASE_PATH", "UPLOAD_DIR", "ALLOWED_PROJECT_ROOTS", "PROJECT_MEMORY_DIR", "LEGACY_CODEX_HISTORY_DIR", "AGENT_PROVIDER", "CLAUDE_BINARY", "CLAUDE_BASH_SANDBOX", "CLAUDE_COMMAND_APPROVAL", "CLAUDE_HOST_ACCESS", "CLAUDE_ALLOWED_DOMAINS", "CLAUDE_MAX_CONCURRENT_TURNS", "CODEX_BINARY", "CODEX_HOME_DIR", "PROJECT_ACCOUNT_USERNAME", "PROJECT_ACCOUNT_PASSWORD", "PROJECT_ACCOUNT_PASSWORD_HASH", "PROJECT_ACCOUNT_PROJECT", "PROJECT_ACCOUNT_MODEL", "PROJECT_ACCOUNT_EFFORT"];

/** A copy of this process's environment without application secrets, for an agent child. */
export function agentEnvironment(): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = { ...process.env };
  for (const key of strippedEnvironment) delete env[key];
  return env;
}
export type AttachmentInput = { id: string; originalName: string; mimeType: string; storedPath: string };

export type UsageWindow = { usedPercent: number; remainingPercent: number; resetsAt: number | null; status: string | null };
/** Plan usage as the active provider reports it. Each provider fills only its own windows; nothing is shown until it reports. */
export type UsageView = {
  provider: AgentProvider;
  fiveHour: UsageWindow | null;
  weekly: UsageWindow | null;
  status: string | null;
  rateLimitReached: boolean;
  limitType: string | null;
  resetsAt: number | null;
  updatedAt: string | null;
};

/** One user prompt. `uuid` is derived from the client operation ID so a lost response can be reconciled against the provider's history. */
export type AgentPrompt = { uuid: string; text: string; attachments: AttachmentInput[] };

/**
 * A tool permission request in the workspace's tool vocabulary: Claude Code's tool names and input shapes
 * (Bash `command`, Edit/Write `file_path`, AskUserQuestion `questions`, ...). Other providers map onto it so
 * the approval policy, confinement checks, and browser cards stay provider-neutral.
 */
export type PermissionRequest = {
  toolName: string;
  input: Record<string, unknown>;
  title?: string;
  displayName?: string;
  description?: string;
  reason?: string;
  blockedPath?: string;
  /** Rules that "Allow for this conversation" would add for the session only. Empty when the provider offers none. */
  sessionGrants: string[];
  requestId: string;
  signal: AbortSignal;
};
export type PermissionDecision =
  | { behavior: "allow"; input?: Record<string, unknown>; forSession?: boolean }
  | { behavior: "deny"; message: string; interrupt?: boolean };

/** Provider-neutral turn events. `feed` events go to the browser unchanged (after sanitizing); the rest update workspace state. */
export type TurnEvent =
  | { type: "feed"; method: string; params: Record<string, unknown> }
  | { type: "usage"; usage: UsageView }
  | { type: "progress"; kind: "command" | "files" | "plan"; status: "completed" | "failed"; detail: string | null }
  | { type: "compacted"; itemId: string }
  | { type: "context"; usedTokens: number; windowTokens: number }
  | { type: "contextExceeded"; detail: string }
  | { type: "summary"; text: string }
  | { type: "finished"; ok: boolean; error: string | null };

export type TurnOptions = {
  cwd: string;
  /** The conversation's existing provider session or thread, if any. */
  sessionId: string | null;
  model: string;
  effort: string | null;
  instructions: string;
  /** Session-scoped allow rules the user granted earlier in this conversation. */
  allowRules: string[];
  /** The conversation's own upload directory; sandboxed commands may read it. */
  attachmentReadDir: string | null;
  /** Restricted (project account) turns: commands are always sandboxed and these paths are unreadable by every tool. */
  confinement?: { denyPaths: string[] };
  requestPermission: (request: PermissionRequest) => Promise<PermissionDecision>;
};

export interface AgentTurn {
  /** The provider's session or thread ID, stored on the conversation for resume, history, and reconciliation. */
  readonly sessionId: string;
  /** Ends after a `finished` event, or early if the provider stops; the workspace treats an early end as a failure. */
  readonly events: AsyncIterable<TurnEvent>;
  /** Folds a prompt into the running turn. */
  steer(prompt: AgentPrompt): Promise<void>;
  interrupt(): Promise<void>;
  /** Releases the provider process. Safe to call more than once. */
  close(): void;
}

/** One coding-agent provider. The workspace owns conversations, approvals, policy, and memory; a driver owns only the agent protocol. */
export interface AgentDriver extends EventEmitter {
  readonly provider: AgentProvider;
  readonly displayName: string;
  readonly status: AgentStatus;
  readonly activeRuns: number;
  readonly usage: UsageView;
  models(force?: boolean): Promise<AgentModel[]>;
  /** Starts a turn with its first prompt. A missing or unknown `sessionId` starts a new session. */
  startTurn(options: TurnOptions, prompt: AgentPrompt): Promise<AgentTurn>;
  hasPrompt(sessionId: string, cwd: string, uuid: string): Promise<boolean>;
  /** `steerUuids` are prompts that were folded into a running turn rather than starting one. */
  history(sessionId: string, cwd: string, steerUuids: ReadonlySet<string>): Promise<FeedTurn[]>;
  stop(): void;
}

/** A stable RFC 4122-shaped UUID derived from a client operation ID, so a lost response can be reconciled against the transcript. */
export function operationUuid(operationId: string): string {
  const hex = createHash("sha256").update(`crw-message:${operationId}`).digest("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-5${hex.slice(13, 16)}-${((parseInt(hex[16]!, 16) & 0x3) | 0x8).toString(16)}${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

/** An async queue for streaming input or events across a callback boundary. */
export class Channel<T> implements AsyncIterable<T> {
  private items: T[] = [];
  private wake: (() => void) | null = null;
  private ended = false;
  get closed(): boolean { return this.ended; }
  push(item: T): void { if (this.ended) throw new Error("Channel is closed"); this.items.push(item); this.wake?.(); }
  end(): void { this.ended = true; this.wake?.(); }
  async *[Symbol.asyncIterator](): AsyncIterator<T> {
    while (true) {
      if (this.items.length) { yield this.items.shift()!; continue; }
      if (this.ended) return;
      await new Promise<void>(resolve => { this.wake = resolve; });
      this.wake = null;
    }
  }
}
