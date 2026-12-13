/** `projectScope` is set for the project account: one project and a model it cannot change. */
export type Session = { authenticated: boolean; username: string; csrfToken: string; fullyAuthenticated: boolean; totpEnabled: boolean; projectScope: { projectId: string | null; model: string; effort: string } | null };
export type Project = { id: string; slug: string; displayName: string; rootPath: string; projectType: string; defaultBranch: string | null };
export type AgentProvider = "claude" | "codex";
/** `readOnly`: the conversation ran on a provider that is not active, or on Codex before the Claude migration. */
export type Conversation = { id: string; projectId: string; provider: AgentProvider; readOnly: boolean; codexThreadId: string | null; title: string; model: string | null; reasoningEffort: string | null; activeTurnId: string | null; status: string; predecessorConversationId: string | null; successorConversationId: string | null; handoffId: string | null; memoryRevision: number; contextUsedTokens: number | null; contextWindowTokens: number | null; contextState: "unknown" | "healthy" | "approaching" | "compacted" | "exceeded"; compactedAt: string | null; createdAt: string; updatedAt: string };
export type Model = { id: string; model: string; displayName: string; description: string; resolvedModel?: string | null; supportedReasoningEfforts: Array<{ reasoningEffort: string; description: string }>; defaultReasoningEffort: string; isDefault: boolean };
export type QuotaWindow = { usedPercent: number; remainingPercent: number; resetsAt: number | null; status: string | null } | null;
/** Plan usage as the active provider reports it; null windows mean it has not reported them yet. */
export type Quota = { provider: AgentProvider; updatedAt: string | null; fiveHour: QuotaWindow; weekly: QuotaWindow; status: "allowed" | "allowed_warning" | "rejected" | null; rateLimitReached: boolean; limitType: string | null; resetsAt: number | null };
export type Approval = { id: string; conversationId: string; method: string; params: Record<string, unknown>; status: string; createdAt: string };
export type Attachment = { id: string; conversationId: string; originalName: string; mimeType: string; byteSize: number; sha256: string; contentUrl: string; createdAt?: string };
export type ProjectKnowledge = { projectId: string; revision: number; updatedAt: string; files: Array<{ path: string; content: string }> };
export type QueuedMessage = { id: string; conversationId: string; operationId: string; text: string; attachmentCount: number; status: "queued" | "starting" | "failed" | string; turnId: string | null; attemptCount: number; error: string | null; createdAt: string; updatedAt: string };

let csrfToken = "";
export function setCsrf(token: string) { csrfToken = token; }

export async function api<T>(url: string, options: RequestInit = {}): Promise<T> {
  const headers = new Headers(options.headers);
  if (options.body && !(options.body instanceof Blob) && !headers.has("content-type")) headers.set("content-type", "application/json");
  if (options.method && !["GET", "HEAD"].includes(options.method.toUpperCase()) && csrfToken) headers.set("x-csrf-token", csrfToken);
  const response = await fetch(url, { ...options, headers, credentials: "same-origin" });
  if (!response.ok) {
    if (response.status === 401 && !url.startsWith("/api/auth/")) window.dispatchEvent(new Event("crw:session-expired"));
    const body = await response.json().catch(() => ({ error: response.statusText })) as { error?: string; code?: string };
    const error = new Error(body.error ?? "Request failed") as Error & { status?: number; code?: string };
    error.status = response.status; error.code = body.code; throw error;
  }
  if (response.status === 204) return undefined as T;
  return response.json() as Promise<T>;
}
