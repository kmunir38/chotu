export type Project = {
  id: string;
  slug: string;
  displayName: string;
  rootPath: string;
  repositoryUrl: string | null;
  defaultBranch: string | null;
  projectType: string;
  enabled: boolean;
  createdAt: string;
  updatedAt: string;
};

export type AgentProvider = "claude" | "codex";

export type Conversation = {
  id: string;
  projectId: string;
  /** `codex` conversations predate the Claude migration and are read-only. */
  provider: AgentProvider;
  codexThreadId: string | null;
  /** Owned by the project account: every turn runs confined to the project on the locked model. */
  restricted: boolean;
  title: string;
  model: string | null;
  reasoningEffort: string | null;
  activeTurnId: string | null;
  status: string;
  predecessorConversationId: string | null;
  successorConversationId: string | null;
  handoffId: string | null;
  memoryRevision: number;
  contextUsedTokens: number | null;
  contextWindowTokens: number | null;
  contextState: "unknown" | "healthy" | "approaching" | "compacted" | "exceeded";
  compactedAt: string | null;
  createdAt: string;
  updatedAt: string;
};

/** A model returned by Claude's initialization response. `default` effort lets Claude choose. */
export type AgentModel = {
  id: string;
  model: string;
  displayName: string;
  description: string;
  resolvedModel: string | null;
  supportedReasoningEfforts: Array<{ reasoningEffort: string; description: string }>;
  defaultReasoningEffort: string;
  isDefault: boolean;
};

export type JsonObject = Record<string, unknown>;
