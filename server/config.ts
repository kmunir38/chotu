import path from "node:path";

export type ClaudeBashSandbox = "required" | "off";
/** `all`: every tool call Claude Code asks about goes to the browser. `critical`: only critical ones do. */
export type ClaudeCommandApproval = "all" | "critical";
/** `full`: commands may use sudo and change the host (requires the full-access systemd drop-in). */
export type ClaudeHostAccess = "project" | "full";
/** A second sign-in limited to one project: fixed password, no authenticator, one locked model and effort. Its turns always run confined. */
/** The coding agent that runs new turns. Conversations from the other provider stay readable but read-only. */
export type AgentProviderSetting = "claude" | "codex";
export type ProjectAccount = { username: string; password?: string; passwordHash?: string; projectSlug: string; model: string; effort: string };

export type AppConfig = {
  host: string;
  port: number;
  production: boolean;
  sessionSecret: string;
  encryptionKey: string;
  adminUsername: string;
  appPassword?: string;
  appPasswordHash?: string;
  requireTotp: boolean;
  sessionTtlMs: number;
  trustProxy: number;
  databasePath: string;
  uploadDir: string;
  memoryDir?: string;
  maxUploadBytes: number;
  contextHandoffPercent?: number;
  minFreeDiskBytes?: number;
  agentProvider: AgentProviderSetting;
  claudeExecutable?: string;
  codexExecutable: string;
  /** The service's own `CODEX_HOME`, separate from the account's personal `~/.codex`. */
  codexHome: string;
  claudeBashSandbox: ClaudeBashSandbox;
  claudeCommandApproval: ClaudeCommandApproval;
  claudeHostAccess: ClaudeHostAccess;
  claudeMaxConcurrentTurns: number;
  claudeAllowedDomains: string[];
  legacyHistoryDir: string;
  allowedProjectRoots: string[];
  projectsJson: string;
  projectAccount?: ProjectAccount;
};

function positiveNumber(value: string | undefined, fallback: number): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function claudeBashSandbox(value: string | undefined): ClaudeBashSandbox {
  const mode = value?.trim() || "required";
  if (mode !== "required" && mode !== "off") throw new Error("CLAUDE_BASH_SANDBOX must be required or off");
  return mode;
}

function commandApproval(value: string | undefined): ClaudeCommandApproval {
  const mode = value?.trim() || "all";
  if (mode !== "all" && mode !== "critical") throw new Error("CLAUDE_COMMAND_APPROVAL must be all or critical");
  return mode;
}

function hostAccess(value: string | undefined): ClaudeHostAccess {
  const mode = value?.trim() || "project";
  if (mode !== "project" && mode !== "full") throw new Error("CLAUDE_HOST_ACCESS must be project or full");
  return mode;
}

function domainList(value: string | undefined): string[] {
  const domains = (value ?? "").split(",").map(item => item.trim().toLowerCase()).filter(Boolean);
  for (const domain of domains) if (!/^(?:\*\.)?[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/.test(domain)) throw new Error("CLAUDE_ALLOWED_DOMAINS must be a comma-separated list of host names");
  return domains;
}

function agentProvider(value: string | undefined): AgentProviderSetting {
  const provider = (value ?? "claude").trim().toLowerCase() || "claude";
  if (provider !== "claude" && provider !== "codex") throw new Error("AGENT_PROVIDER must be claude or codex");
  return provider;
}

/** Without explicit settings, a Claude project account uses Opus at maximum effort and a Codex one uses Codex's default model and effort. */
function projectAccount(env: NodeJS.ProcessEnv, adminUsername: string, provider: AgentProviderSetting): ProjectAccount | undefined {
  const username = env.PROJECT_ACCOUNT_USERNAME?.trim();
  if (!username) return undefined;
  const password = env.PROJECT_ACCOUNT_PASSWORD || undefined;
  const passwordHash = env.PROJECT_ACCOUNT_PASSWORD_HASH || undefined;
  const projectSlug = env.PROJECT_ACCOUNT_PROJECT?.trim() ?? "";
  if (username === adminUsername || username.length > 120) throw new Error("PROJECT_ACCOUNT_USERNAME must differ from ADMIN_USERNAME and be at most 120 characters");
  if (!passwordHash && (!password || password.length < 16)) throw new Error("Set PROJECT_ACCOUNT_PASSWORD_HASH, or a PROJECT_ACCOUNT_PASSWORD of at least 16 characters");
  if (passwordHash && !passwordHash.startsWith("scrypt$")) throw new Error("PROJECT_ACCOUNT_PASSWORD_HASH has an unsupported format; generate it with npm run auth:hash");
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(projectSlug)) throw new Error("PROJECT_ACCOUNT_PROJECT must be a project slug");
  return { username, password, passwordHash, projectSlug, model: env.PROJECT_ACCOUNT_MODEL?.trim() || (provider === "claude" ? "opus" : ""), effort: env.PROJECT_ACCOUNT_EFFORT?.trim() || (provider === "claude" ? "max" : "default") };
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const sessionSecret = env.SESSION_SECRET ?? "";
  const encryptionKey = env.APP_ENCRYPTION_KEY ?? "";
  const host = env.HOST ?? "127.0.0.1";
  if (host !== "127.0.0.1") throw new Error("HOST must be 127.0.0.1; expose the application only through the reverse proxy");
  const maxUploadBytes = Math.min(positiveNumber(env.MAX_UPLOAD_BYTES, 100 * 1024 * 1024), 100 * 1024 * 1024);
  if (sessionSecret.length < 32) throw new Error("SESSION_SECRET must be at least 32 characters");
  if (encryptionKey.length < 32) throw new Error("APP_ENCRYPTION_KEY must be at least 32 characters");

  const roots = (env.ALLOWED_PROJECT_ROOTS ?? "/srv/codex/projects")
    .split(",")
    .map((root) => root.trim())
    .filter(Boolean)
    .map((root) => path.resolve(root));
  if (roots.length === 0) throw new Error("At least one ALLOWED_PROJECT_ROOTS entry is required");

  const databasePath = path.resolve(env.DATABASE_PATH ?? "./data/codex-remote.sqlite");
  const claudeExecutable = env.CLAUDE_BINARY?.trim() ? path.resolve(env.CLAUDE_BINARY.trim()) : undefined;
  const codexBinary = env.CODEX_BINARY?.trim() || "codex";
  const adminUsername = env.ADMIN_USERNAME?.trim() || "admin";
  const provider = agentProvider(env.AGENT_PROVIDER);

  return {
    host,
    port: positiveNumber(env.PORT, 4310),
    production: env.NODE_ENV === "production",
    sessionSecret,
    encryptionKey,
    adminUsername,
    appPassword: env.APP_PASSWORD || undefined,
    appPasswordHash: env.APP_PASSWORD_HASH || undefined,
    requireTotp: env.REQUIRE_TOTP !== "false",
    sessionTtlMs: positiveNumber(env.SESSION_TTL_HOURS, 12) * 60 * 60 * 1000,
    trustProxy: positiveNumber(env.TRUST_PROXY, 1),
    databasePath,
    uploadDir: path.resolve(env.UPLOAD_DIR ?? "./data/uploads"),
    memoryDir: path.resolve(env.PROJECT_MEMORY_DIR ?? "./data/project-memory"),
    maxUploadBytes,
    contextHandoffPercent: Math.min(95, Math.max(50, positiveNumber(env.CONTEXT_HANDOFF_PERCENT, 80))),
    minFreeDiskBytes: positiveNumber(env.MIN_FREE_DISK_BYTES, 512 * 1024 * 1024),
    agentProvider: provider,
    claudeExecutable,
    // A bare name is looked up on PATH; anything with a slash is resolved like CLAUDE_BINARY.
    codexExecutable: codexBinary.includes("/") ? path.resolve(codexBinary) : codexBinary,
    codexHome: path.resolve(env.CODEX_HOME_DIR ?? path.join(path.dirname(databasePath), "codex-home")),
    claudeBashSandbox: claudeBashSandbox(env.CLAUDE_BASH_SANDBOX),
    claudeCommandApproval: commandApproval(env.CLAUDE_COMMAND_APPROVAL),
    claudeHostAccess: hostAccess(env.CLAUDE_HOST_ACCESS),
    claudeMaxConcurrentTurns: Math.min(4, Math.floor(positiveNumber(env.CLAUDE_MAX_CONCURRENT_TURNS, 1))),
    claudeAllowedDomains: domainList(env.CLAUDE_ALLOWED_DOMAINS),
    legacyHistoryDir: path.resolve(env.LEGACY_CODEX_HISTORY_DIR ?? path.join(path.dirname(databasePath), "codex-history")),
    allowedProjectRoots: roots,
    projectsJson: env.PROJECTS_JSON ?? "[]",
    projectAccount: projectAccount(env, adminUsername, provider),
  };
}
