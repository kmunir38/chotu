import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent, type ReactNode } from "react";
import { api, type AgentProvider, type Approval, type Attachment, type Conversation, type Model, type Project, type ProjectKnowledge, type QueuedMessage, type Quota, type Session } from "./api";
import { ApprovalCard } from "./ApprovalCard";
import { mergeHistory, updateFeed, type Feed, type FeedAttachment } from "./feed";
import { Markdown } from "./Markdown";
import { recommendModel } from "./model-advisor";
import { NewProject } from "./NewProject";
import { resetTime } from "./format";

type PendingFile = {
  key: string;
  name: string;
  size: number;
  uploadOperationId: string;
  file?: File;
  preview?: string;
  attachmentId?: string;
  mimeType: string;
  contentUrl?: string;
};
type StoredDraft = {
  message: string;
  attachments: Array<Pick<PendingFile, "key" | "name" | "size" | "uploadOperationId" | "attachmentId" | "mimeType" | "contentUrl">>;
  sendOperationId?: string;
  sendFingerprint?: string;
};
type AuditRecord = { id: string; action: string; targetType: string | null; targetId: string | null; ip: string | null; details: unknown; createdAt: string };
type RouteState = { projectId: string; conversationId: string; archived: boolean };
type StorageStatus = { healthy: boolean; freeBytes: number | null; totalBytes: number | null; minimumFreeBytes: number };
type SpeechController = { continuous: boolean; interimResults: boolean; lang: string; start(): void; stop(): void; onresult: ((event: any) => void) | null; onerror: ((event: any) => void) | null; onend: (() => void) | null };

const initialRoute = readRoute();
const attachmentAccept = ".png,.jpg,.jpeg,.webp,.pdf,.txt,.md,.markdown,.json,.ts,.tsx,.js,.jsx,.mjs,.cjs,.py,.go,.rs,.java,.c,.h,.hpp,.css,.html,.xml,.yaml,.yml,.toml,.sh,.sql,.csv,.mp3,.wav,.m4a,.aac,.flac,.ogg,.opus,.webm,.zip";

export function Workspace({ session, logout }: { session: Session; logout: () => void }) {
  const [projects, setProjects] = useState<Project[]>([]);
  const [projectId, setProjectId] = useState(initialRoute.projectId);
  const [conversations, setConversations] = useState<Conversation[]>([]);
  const [conversationId, setConversationId] = useState(initialRoute.conversationId);
  const [archived, setArchived] = useState(initialRoute.archived);
  const [conversationSearch, setConversationSearch] = useState("");
  const [sidebarLimit, setSidebarLimit] = useState(100);
  const [conversationCursor, setConversationCursor] = useState<string | null>(null);
  const [pins, setPins] = useState<Set<string>>(() => readPins());
  const [models, setModels] = useState<Model[]>([]);
  const [model, setModel] = useState(localStorage.getItem("claude-model") ?? "");
  const [effort, setEffort] = useState(localStorage.getItem("claude-effort") ?? "");
  const [quota, setQuota] = useState<Quota | null>(null);
  const [provider, setProvider] = useState<AgentProvider>("claude");
  const [feed, setFeed] = useState<Feed[]>([]);
  const [visibleFeedCount, setVisibleFeedCount] = useState(240);
  const [approvals, setApprovals] = useState<Approval[]>([]);
  const [queuedMessages, setQueuedMessages] = useState<QueuedMessage[]>([]);
  const [message, setMessage] = useState("");
  const [files, setFiles] = useState<PendingFile[]>([]);
  const [knowledge, setKnowledge] = useState<ProjectKnowledge | null>(null);
  const [knowledgeOpen, setKnowledgeOpen] = useState(false);
  const [knowledgeFile, setKnowledgeFile] = useState("INDEX.md");
  const [attentionOpen, setAttentionOpen] = useState(false);
  const [auditRecords, setAuditRecords] = useState<AuditRecord[]>([]);
  const [auditOpen, setAuditOpen] = useState(false);
  const [newProjectOpen, setNewProjectOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [continuing, setContinuing] = useState(false);
  const [error, setError] = useState("");
  const [connected, setConnected] = useState(false);
  const [quotaBusy, setQuotaBusy] = useState(false);
  const [quotaError, setQuotaError] = useState("");
  const [storage, setStorage] = useState<StorageStatus | null>(null);
  const [historyLoading, setHistoryLoading] = useState(false);
  const [historyCursor, setHistoryCursor] = useState<string | null>(null);
  const [drawer, setDrawer] = useState(false);
  const [collapsed, setCollapsed] = useState(false);
  const [atBottom, setAtBottom] = useState(true);
  const [dictating, setDictating] = useState(false);
  const [attachmentView, setAttachmentView] = useState<FeedAttachment | null>(null);
  const [dismissedRecommendation, setDismissedRecommendation] = useState("");
  const feedRef = useRef<HTMLElement>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const recognition = useRef<SpeechController | null>(null);
  const selectionRef = useRef({ projectId, conversationId });
  const archivedRef = useRef(archived);
  const searchRef = useRef(conversationSearch);
  const draftOwner = useRef("");
  const draftCache = useRef(new Map<string, { message: string; files: PendingFile[] }>());
  selectionRef.current = { projectId, conversationId };
  archivedRef.current = archived;
  searchRef.current = conversationSearch;

  const project = projects.find(item => item.id === projectId);
  const conversation = conversations.find(item => item.id === conversationId && item.projectId === projectId);
  const selectedModel = models.find(item => item.model === model);
  const selectedApprovals = approvals.filter(item => item.conversationId === conversationId);
  const locked = session.projectScope;
  const modelRecommendation = useMemo(() => locked ? null : recommendModel(message, model, effort, models), [locked, message, model, effort, models]);
  const recommendationKey = modelRecommendation ? `${message.trim()}\u0000${modelRecommendation.model}\u0000${modelRecommendation.effort}` : "";

  const refresh = useCallback(async (id = selectionRef.current.projectId, showArchived = archivedRef.current, search = searchRef.current) => {
    if (!id) return;
    const query = new URLSearchParams({ projectId: id, limit: "100" });
    if (showArchived) query.set("archived", "true");
    if (search.trim()) query.set("search", search.trim());
    const result = await api<{ conversations: Conversation[]; nextCursor?: string | null }>(`/api/conversations?${query}`);
    if (selectionRef.current.projectId !== id) return;
    const next = [...result.conversations];
    const selected = selectionRef.current.conversationId;
    if (selected && !next.some(item => item.id === selected)) {
      try {
        const detail = await api<{ conversation: Conversation }>(`/api/conversations/${selected}`);
        if (detail.conversation.projectId === id && (showArchived ? detail.conversation.status === "archived" : detail.conversation.status !== "archived")) next.push(detail.conversation);
      } catch { /* The selected conversation may have been removed. */ }
    }
    if (selectionRef.current.projectId !== id) return;
    setConversations(next);
    setConversationCursor(result.nextCursor ?? null);
  }, []);

  const loadMoreConversations = useCallback(async () => {
    const id = selectionRef.current.projectId;
    if (!id || !conversationCursor) return;
    const query = new URLSearchParams({ projectId: id, limit: "100", cursor: conversationCursor });
    if (archivedRef.current) query.set("archived", "true");
    if (searchRef.current.trim()) query.set("search", searchRef.current.trim());
    const result = await api<{ conversations: Conversation[]; nextCursor?: string | null }>(`/api/conversations?${query}`);
    if (selectionRef.current.projectId !== id) return;
    setConversations(current => [...current, ...result.conversations.filter(item => !current.some(existing => existing.id === item.id))]);
    setConversationCursor(result.nextCursor ?? null);
    setSidebarLimit(limit => limit + 100);
  }, [conversationCursor]);

  const refreshApprovals = useCallback(async () => {
    const result = await api<{ approvals: Approval[] }>("/api/approvals");
    setApprovals(result.approvals);
  }, []);

  const refreshQueue = useCallback(async (id = selectionRef.current.conversationId) => {
    if (!id) { setQueuedMessages([]); return; }
    const result = await api<{ messages: QueuedMessage[] }>(`/api/conversations/${id}/queue`);
    if (selectionRef.current.conversationId === id) setQueuedMessages(result.messages ?? []);
  }, []);

  const loadHistory = useCallback(async (id = selectionRef.current.conversationId, cursor?: string | null) => {
    if (!id) return;
    setHistoryLoading(true);
    try {
      const result = await api<any>(`/api/conversations/${id}/history${cursor ? `?cursor=${encodeURIComponent(cursor)}` : ""}`);
      if (selectionRef.current.conversationId === id) {
        setFeed(current => mergeHistory(current, result.thread?.turns ?? []));
        setHistoryCursor(current => (cursor || current === null) ? result.nextCursor ?? null : current);
      }
    } finally {
      if (selectionRef.current.conversationId === id) setHistoryLoading(false);
    }
  }, []);

  const refreshQuota = useCallback(async (_force = false) => {
    setQuotaBusy(true);
    try {
      const result = await api<{ quota: Quota }>("/api/quota");
      setQuota(result.quota);
      setQuotaError("");
    } catch {
      setQuotaError("Usage could not refresh. Showing the last available values.");
    } finally {
      setQuotaBusy(false);
    }
  }, []);

  useEffect(() => {
    void api<{ projects: Project[] }>("/api/projects").then(result => {
      setProjects(result.projects);
      const saved = localStorage.getItem("codex-project");
      const wanted = result.projects.find(item => item.id === initialRoute.projectId)?.id ?? result.projects.find(item => item.id === saved)?.id ?? result.projects[0]?.id ?? "";
      setProjectId(wanted);
      selectionRef.current.projectId = wanted;
    }).catch(problem => setError(problem.message));
    void api<{ models: Model[]; provider?: AgentProvider }>("/api/models").then(result => {
      const active = result.provider ?? "claude";
      setProvider(active);
      setModels(result.models);
      // Model choices are remembered per provider; a model from the other provider is never sent.
      const savedModel = localStorage.getItem(`${active}-model`) ?? "", savedEffort = localStorage.getItem(`${active}-effort`) ?? "";
      const pick = result.models.find(item => item.model === savedModel) ?? result.models.find(item => item.isDefault) ?? result.models[0];
      if (pick) {
        setModel(pick.model);
        setEffort(pick.supportedReasoningEfforts.some(item => item.reasoningEffort === savedEffort) ? savedEffort : pick.defaultReasoningEffort);
      }
    }).catch(problem => setError(problem.message));
    void refreshQuota();
    void api<{ storage: StorageStatus }>("/api/system/status").then(result => setStorage(result.storage)).catch(() => undefined);
    void refreshApprovals().catch(problem => setError(problem.message));
    const timer = window.setInterval(() => { if (document.visibilityState === "visible") { void refreshQuota(); void api<{ storage: StorageStatus }>("/api/system/status").then(result => setStorage(result.storage)).catch(() => undefined); } }, 30_000);
    const visible = () => {
      if (document.visibilityState !== "visible") return;
      void refreshQuota(true);
      void refresh().catch(problem => setError(problem.message));
      void refreshApprovals().catch(problem => setError(problem.message));
      void refreshQueue().catch(problem => setError(problem.message));
    };
    window.addEventListener("focus", visible);
    document.addEventListener("visibilitychange", visible);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener("focus", visible);
      document.removeEventListener("visibilitychange", visible);
    };
  }, []);

  useEffect(() => {
    const pop = () => {
      const next = readRoute();
      selectionRef.current = { projectId: next.projectId, conversationId: next.conversationId };
      setProjectId(next.projectId);
      setConversationId(next.conversationId);
      setArchived(next.archived);
    };
    window.addEventListener("popstate", pop);
    return () => window.removeEventListener("popstate", pop);
  }, []);

  useEffect(() => {
    if (model) localStorage.setItem(`${provider}-model`, model);
    if (effort) localStorage.setItem(`${provider}-effort`, effort);
  }, [model, effort, provider]);

  useEffect(() => {
    if (!projectId) return;
    localStorage.setItem("codex-project", projectId);
    setConversations([]);
    setFeed([]);
    setQueuedMessages([]);
    setKnowledgeOpen(false);
    setSidebarLimit(100);
    setConversationCursor(null);
    void refresh(projectId, archived).catch(problem => setError(problem.message));
  }, [projectId, archived, refresh]);

  useEffect(() => {
    if (!projectId) return;
    const timer = window.setTimeout(() => { setSidebarLimit(100); void refresh(projectId, archived, conversationSearch).catch(problem => setError(problem.message)); }, 250);
    return () => window.clearTimeout(timer);
  }, [conversationSearch]);

  useEffect(() => {
    if (conversationId || !projectId || archived || !conversations.length || busy) return;
    const saved = conversations.find(item => item.id === localStorage.getItem(`codex-conversation-${projectId}`));
    if (saved) chooseConversation(saved, true);
  }, [conversations, conversationId, projectId, archived, busy]);

  useEffect(() => {
    if (draftOwner.current) draftCache.current.set(draftOwner.current, { message, files });
    setFeed([]);
    setError("");
    setAtBottom(true);
    setVisibleFeedCount(240);
    setHistoryCursor(null);
    recognition.current?.stop();
    const cached = draftCache.current.get(conversationId);
    const stored = readDraft(conversationId);
    const restoredFiles = stored?.attachments.map(item => ({
      ...item,
      mimeType: item.mimeType || mimeFromName(item.name),
      contentUrl: item.contentUrl ?? (item.attachmentId ? attachmentUrl(conversationId, item.attachmentId) : undefined),
    })) ?? [];
    setMessage(cached?.message ?? stored?.message ?? "");
    setFiles(cached?.files ?? restoredFiles);
    draftOwner.current = conversationId;
    if (conversationId) {
      void loadHistory(conversationId).catch(problem => setError(problem.message));
      void refreshQueue(conversationId).catch(problem => setError(problem.message));
    }
  }, [conversationId, loadHistory, refreshQueue]);

  useEffect(() => {
    if (!conversationId || draftOwner.current !== conversationId) return;
    draftCache.current.set(conversationId, { message, files });
    const stored = readDraft(conversationId) ?? { message: "", attachments: [] };
    writeDraft(conversationId, {
      ...stored,
      message,
      attachments: files.filter(item => item.attachmentId).map(({ key, name, size, uploadOperationId, attachmentId, mimeType, contentUrl }) => ({ key, name, size, uploadOperationId, attachmentId, mimeType, contentUrl })),
    });
  }, [conversationId, message, files]);

  useEffect(() => {
    const source = new EventSource("/api/events");
    const listen = (name: string, handler: (data: any) => void) => source.addEventListener(name, event => {
      try { handler(JSON.parse((event as MessageEvent).data)); }
      catch { setError("A live update could not be displayed. Reopen the conversation to reload it."); }
    });
    listen("agent.event", event => {
      if (event.conversationId === selectionRef.current.conversationId) setFeed(current => updateFeed(current, event));
      if (["turn/completed", "turn/started"].includes(event.method)) {
        setConversations(current => current.map(item => item.id === event.conversationId ? { ...item, activeTurnId: event.method === "turn/started" ? event.params.turn.id : null, status: event.method === "turn/started" ? "active" : event.params.turn.status } : item));
        void refresh().catch(problem => setError(problem.message));
        if (event.method === "turn/completed") {
          void refreshQuota(true);
          if (event.conversationId === selectionRef.current.conversationId) {
            void loadHistory(event.conversationId).catch(problem => setError(problem.message));
          }
        }
      }
    });
    listen("approval.requested", event => event.approval && setApprovals(current => [...current.filter(item => item.id !== event.approval.id), event.approval]));
    listen("approval.resolved", event => setApprovals(current => current.filter(item => item.id !== event.approvalId)));
    listen("quota.updated", event => { setQuota(event.quota); setQuotaError(""); });
    listen("context.updated", event => setConversations(current => current.map(item => item.id === event.conversationId ? { ...item, contextState: event.state ?? item.contextState, contextUsedTokens: event.usedTokens ?? item.contextUsedTokens, contextWindowTokens: event.windowTokens ?? item.contextWindowTokens, compactedAt: event.compactedAt ?? item.compactedAt } : item)));
    listen("conversation.continued", () => void refresh().catch(problem => setError(problem.message)));
    listen("queue.updated", event => { if (event.conversationId === selectionRef.current.conversationId) void refreshQueue(event.conversationId).catch(problem => setError(problem.message)); });
    listen("agent.error", event => { if (!event.conversationId || event.conversationId === selectionRef.current.conversationId) setError(event.message); });
    listen("agent.status", () => {
      void refresh().catch(problem => setError(problem.message));
      void refreshApprovals().catch(problem => setError(problem.message));
      void refreshQueue().catch(problem => setError(problem.message));
    });
    source.onopen = () => {
      setConnected(true);
      void refresh().catch(problem => setError(problem.message));
      void loadHistory().catch(problem => setError(problem.message));
      void refreshApprovals().catch(problem => setError(problem.message));
      void refreshQuota();
    };
    source.onerror = () => setConnected(false);
    return () => source.close();
  }, [loadHistory, refresh, refreshApprovals, refreshQueue, refreshQuota]);

  useEffect(() => {
    if (atBottom && feedRef.current) feedRef.current.scrollTop = feedRef.current.scrollHeight;
  }, [feed, selectedApprovals, atBottom]);

  useEffect(() => () => {
    recognition.current?.stop();
    for (const draft of draftCache.current.values()) for (const item of draft.files) if (item.preview) URL.revokeObjectURL(item.preview);
  }, []);

  function selectProject(id: string) {
    searchRef.current = "";
    setConversationSearch("");
    selectionRef.current = { projectId: id, conversationId: "" };
    setProjectId(id);
    setConversationId("");
    setArchived(false);
    navigate({ projectId: id, conversationId: "", archived: false });
  }

  function chooseConversation(item: Conversation, replace = false) {
    if (busy || item.projectId !== selectionRef.current.projectId) return;
    selectionRef.current.conversationId = item.id;
    localStorage.setItem(`codex-conversation-${item.projectId}`, item.id);
    setConversationId(item.id);
    const chosen = models.find(entry => entry.model === item.model) ?? models.find(entry => entry.isDefault) ?? models[0];
    if (chosen) {
      setModel(chosen.model);
      setEffort(chosen.supportedReasoningEfforts.some(entry => entry.reasoningEffort === item.reasoningEffort) ? item.reasoningEffort! : chosen.defaultReasoningEffort);
    }
    navigate({ projectId: item.projectId, conversationId: item.id, archived }, replace);
    setDrawer(false);
  }

  async function newConversation() {
    if (!projectId || busy) return;
    setBusy(true);
    try {
      searchRef.current = ""; setConversationSearch("");
      const result = await api<{ conversation: Conversation }>("/api/conversations", { method: "POST", body: JSON.stringify({ projectId, model, reasoningEffort: effort }) });
      if (selectionRef.current.projectId === result.conversation.projectId) {
        setArchived(false);
        await refresh(projectId, false);
        chooseConversation(result.conversation);
      }
    } catch (problem) { setError((problem as Error).message); }
    finally { setBusy(false); }
  }

  async function uploadPending(id: string, pending: PendingFile[]): Promise<PendingFile[]> {
    const next = [...pending];
    for (let index = 0; index < next.length; index += 1) {
      const item = next[index]!;
      if (item.attachmentId) continue;
      if (!item.file) throw new Error(`Select ${item.name} again before sending.`);
      const result = await api<{ attachment: Attachment }>(`/api/conversations/${id}/attachments`, {
        method: "POST",
        headers: {
          "content-type": "application/octet-stream",
          "x-file-name": encodeURIComponent(item.name),
          "x-content-type": item.file.type || "application/octet-stream",
          "x-upload-operation-id": item.uploadOperationId,
        },
        body: item.file,
      });
      next[index] = { ...item, attachmentId: result.attachment.id, mimeType: result.attachment.mimeType, contentUrl: result.attachment.contentUrl };
      setFiles([...next]);
      const stored = readDraft(id) ?? { message, attachments: [] };
      writeDraft(id, { ...stored, message, attachments: next.filter(entry => entry.attachmentId).map(({ key, name, size, uploadOperationId, attachmentId, mimeType, contentUrl }) => ({ key, name, size, uploadOperationId, attachmentId, mimeType, contentUrl })) });
    }
    return next;
  }

  async function submitMessage(action: "start" | "steer" | "queue") {
    if (busy || !conversationId || (!message.trim() && !files.length)) return;
    if (action === "start" && conversation?.activeTurnId) return;
    if (action !== "start" && !conversation?.activeTurnId) return;
    const id = conversationId;
    const text = message.trim() || "Please review the attached file(s).";
    const optimisticKey = `sending-${crypto.randomUUID()}`;
    setBusy(true);
    setAtBottom(true);
    if (action !== "queue") setFeed(current => [...current, { key: optimisticKey, kind: "user", text, attachments: files.map(item => ({ id: item.attachmentId, name: item.name, mimeType: item.mimeType, contentUrl: item.preview ?? item.contentUrl })), optimistic: true, status: action === "steer" ? "Steering…" : "Sending…" }]);
    try {
      const uploaded = await uploadPending(id, files);
      const attachmentIds = uploaded.map(item => item.attachmentId!).filter(Boolean);
      if (action !== "queue") setFeed(current => current.map(item => item.key === optimisticKey ? { ...item, attachments: uploaded.map(file => ({ id: file.attachmentId, name: file.name, mimeType: file.mimeType, contentUrl: file.contentUrl ?? (file.attachmentId ? attachmentUrl(id, file.attachmentId) : file.preview) })) } : item));
      const fingerprint = JSON.stringify({ action, text, model, effort, attachmentIds });
      const stored = readDraft(id) ?? { message, attachments: [] };
      const operationId = stored.sendFingerprint === fingerprint && stored.sendOperationId ? stored.sendOperationId : crypto.randomUUID();
      writeDraft(id, { ...stored, message, sendFingerprint: fingerprint, sendOperationId: operationId });
      const endpoint = action === "start" ? "messages" : action;
      const result = await api<{ conversation?: Conversation; turnId?: string; operationId?: string; message?: QueuedMessage }>(`/api/conversations/${id}/${endpoint}`, {
        method: "POST",
        body: JSON.stringify({ text, model, reasoningEffort: effort, attachmentIds, operationId }),
      });
      if (action !== "queue") setFeed(current => current.some(item => item.kind === "user" && !item.optimistic && item.turnId === result.turnId) ? current.filter(item => item.key !== optimisticKey) : current.map(item => item.key === optimisticKey ? { ...item, turnId: result.turnId, status: undefined } : item));
      for (const item of uploaded) if (item.preview) URL.revokeObjectURL(item.preview);
      draftCache.current.delete(id);
      removeDraft(id);
      setFiles([]);
      setMessage("");
      await refresh();
      if (action === "queue") void refreshQueue(id).catch(problem => setError(problem.message));
      else void loadHistory(id).catch(problem => setError(problem.message));
    } catch (problem) {
      if (action !== "queue") setFeed(current => current.filter(item => item.key !== optimisticKey));
      setError((problem as Error).message);
    } finally { setBusy(false); }
  }

  function send(event: FormEvent) { event.preventDefault(); void submitMessage(conversation?.activeTurnId ? "steer" : "start"); }

  async function queuedAction(item: QueuedMessage, action: "cancel" | "retry") {
    if (busy) return;
    setBusy(true);
    try {
      await api(`/api/conversations/${item.conversationId}/queue/${item.id}${action === "retry" ? "/retry" : ""}`, { method: action === "retry" ? "POST" : "DELETE" });
      await refreshQueue(item.conversationId);
    } catch (problem) { setError((problem as Error).message); }
    finally { setBusy(false); }
  }

  function addFiles(list: FileList | null) {
    if (!list) return;
    const allowed = /\.(png|jpe?g|webp|pdf|txt|md|markdown|json|tsx?|jsx?|mjs|cjs|py|go|rs|java|c|h|hpp|css|html|xml|ya?ml|toml|sh|sql|csv|mp3|wav|m4a|aac|flac|ogg|opus|webm|zip)$/i;
    const valid = [...list].filter(item => allowed.test(item.name));
    if (valid.length !== list.length) setError("Some files are not supported.");
    setFiles(current => [...current, ...valid.slice(0, 20 - current.length).map(file => ({ key: crypto.randomUUID(), name: file.name, size: file.size, file, mimeType: file.type || mimeFromName(file.name), uploadOperationId: crypto.randomUUID(), preview: URL.createObjectURL(file) }))].slice(0, 20));
  }

  function removeFile(index: number) {
    setFiles(current => {
      const item = current[index];
      if (item?.preview) URL.revokeObjectURL(item.preview);
      return current.filter((_, itemIndex) => itemIndex !== index);
    });
  }

  function dictate() {
    const speechWindow = window as unknown as { SpeechRecognition?: new () => SpeechController; webkitSpeechRecognition?: new () => SpeechController };
    const Constructor = speechWindow.SpeechRecognition ?? speechWindow.webkitSpeechRecognition;
    if (!Constructor) { setError("Voice dictation is unavailable in this browser."); return; }
    if (dictating) { recognition.current?.stop(); return; }
    const instance = new Constructor();
    instance.continuous = true;
    instance.interimResults = true;
    instance.lang = navigator.language;
    const initial = message;
    instance.onresult = event => {
      const transcript = Array.from(event.results as ArrayLike<any>).map(result => result[0].transcript).join(" ");
      setMessage(`${initial} ${transcript}`.trim());
    };
    instance.onerror = () => setError("Voice dictation could not access the microphone.");
    instance.onend = () => setDictating(false);
    recognition.current = instance;
    instance.start();
    setDictating(true);
  }

  async function renameConversation(item: Conversation) {
    const title = prompt("Conversation name", item.title)?.trim();
    if (!title || title === item.title) return;
    try { await api(`/api/conversations/${item.id}`, { method: "PATCH", body: JSON.stringify({ title }) }); await refresh(); }
    catch (problem) { setError((problem as Error).message); }
  }

  async function archiveConversation(item: Conversation) {
    if (!confirm(`Archive “${item.title}”?`)) return;
    try {
      await api(`/api/conversations/${item.id}/archive`, { method: "POST" });
      if (item.id === conversationId) { selectionRef.current.conversationId = ""; setConversationId(""); navigate({ projectId, conversationId: "", archived }); }
      await refresh();
    } catch (problem) { setError((problem as Error).message); }
  }

  async function restoreConversation(item: Conversation) {
    try {
      searchRef.current = ""; setConversationSearch("");
      const result = await api<{ conversation: Conversation }>(`/api/conversations/${item.id}/unarchive`, { method: "POST" });
      setArchived(false);
      await refresh(projectId, false);
      chooseConversation(result.conversation);
    } catch (problem) { setError((problem as Error).message); }
  }

  async function decide(approval: Approval, decision: string, response?: unknown) {
    try {
      await api(`/api/approvals/${approval.id}/decision`, { method: "POST", body: JSON.stringify({ decision, response }) });
      setApprovals(current => current.filter(item => item.id !== approval.id));
    } catch (problem) { setError((problem as Error).message); throw problem; }
  }

  async function openKnowledge() {
    if (!projectId) return;
    try {
      const result = await api<{ knowledge: ProjectKnowledge }>(`/api/projects/${projectId}/knowledge`);
      setKnowledge(result.knowledge);
      setKnowledgeFile(result.knowledge.files.some(item => item.path === knowledgeFile) ? knowledgeFile : result.knowledge.files[0]?.path ?? "INDEX.md");
      setKnowledgeOpen(true);
    } catch (problem) { setError((problem as Error).message); }
  }

  async function continueFresh() {
    if (!conversation || conversation.activeTurnId || continuing) return;
    setContinuing(true);
    const operationKey = `workspace-continuation-${conversation.id}`;
    const operationId = localStorage.getItem(operationKey) ?? crypto.randomUUID();
    localStorage.setItem(operationKey, operationId);
    try {
      const result = await api<{ conversation: Conversation; handoffId: string }>(`/api/conversations/${conversation.id}/continue`, { method: "POST", body: JSON.stringify({ operationId }) });
      const currentDraft = draftCache.current.get(conversation.id) ?? { message, files };
      draftCache.current.set(result.conversation.id, currentDraft);
      const stored = readDraft(conversation.id);
      if (stored) writeDraft(result.conversation.id, stored);
      draftCache.current.delete(conversation.id);
      removeDraft(conversation.id);
      localStorage.removeItem(operationKey);
      searchRef.current = ""; setConversationSearch("");
      setArchived(false);
      await refresh(projectId, false);
      chooseConversation(result.conversation);
    } catch (problem) { setError((problem as Error).message); }
    finally { setContinuing(false); }
  }

  async function openAudit() {
    try { setAuditRecords((await api<{ records: AuditRecord[] }>("/api/audit?limit=200")).records); setAuditOpen(true); }
    catch (problem) { setError((problem as Error).message); }
  }

  function toggleArchived() {
    const next = !archived;
    setArchived(next);
    selectionRef.current.conversationId = "";
    setConversationId("");
    navigate({ projectId, conversationId: "", archived: next });
  }

  function togglePin(id: string) {
    setPins(current => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id); else next.add(id);
      localStorage.setItem("codex-pinned-conversations", JSON.stringify([...next]));
      return next;
    });
  }

  const visibleConversations = useMemo(() => {
    const query = conversationSearch.trim().toLowerCase();
    return conversations
      .filter(item => archived ? item.status === "archived" : item.status !== "archived")
      .filter(item => !query || item.title.toLowerCase().includes(query))
      .sort((left, right) => Number(pins.has(right.id)) - Number(pins.has(left.id)) || new Date(right.updatedAt).getTime() - new Date(left.updatedAt).getTime());
  }, [archived, conversationSearch, conversations, pins]);
  const shownConversations = visibleConversations.slice(0, sidebarLimit);
  const shownFeed = feed.slice(-visibleFeedCount);
  const contextWarning = conversation && !conversation.readOnly && ["approaching", "compacted", "exceeded"].includes(conversation.contextState);
  const legacy = Boolean(conversation?.readOnly);
  const activeName = providerName(provider);
  const agentName = conversation ? providerName(conversation.provider) : activeName;

  return <div className={`app-shell ${collapsed ? "sidebar-collapsed" : ""}`}>
    {attachmentView && <AttachmentDialog attachment={attachmentView} close={() => setAttachmentView(null)} />}
    {knowledgeOpen && knowledge && <KnowledgeDialog knowledge={knowledge} selected={knowledgeFile} select={setKnowledgeFile} close={() => setKnowledgeOpen(false)} />}
    {attentionOpen && <AttentionDialog approvals={approvals} decide={decide} agentName={providerName(provider)} close={() => setAttentionOpen(false)} />}
    {auditOpen && <AuditDialog records={auditRecords} close={() => setAuditOpen(false)} />}
    {newProjectOpen && <NewProject close={() => setNewProjectOpen(false)} created={created => { setProjects(current => [...current, created]); setNewProjectOpen(false); selectProject(created.id); }} />}
    <header>
      <button className="icon-button mobile" aria-label="Open projects" onClick={() => setDrawer(true)}>☰</button>
      <button className="icon-button desktop" aria-label="Toggle sidebar" onClick={() => setCollapsed(current => !current)}>☰</button>
      <div className="brand"><span className="brand-mark small">C</span><strong>Chotu</strong></div>
      <div className="top-context"><strong>{project?.displayName ?? "No project"}</strong><span>{project?.defaultBranch ? `⌥ ${project.defaultBranch}` : "No branch data"}</span><i className={`status ${conversation?.status ?? "idle"}`} /><span>{conversation?.activeTurnId ? "Running" : conversation?.status ?? "Idle"}</span></div>
      <QuotaView quota={quota} busy={quotaBusy} error={quotaError} refresh={() => void refreshQuota(true)} />
      <div className="account"><button className={`attention-button ${approvals.length ? "has-items" : ""}`} onClick={() => setAttentionOpen(true)} aria-label={`${approvals.length} items need attention`}>!<span>{approvals.length || ""}</span></button>{!locked && <button className="ghost audit-button" onClick={openAudit}>Audit</button>}<span>{session.username}</span><button className="ghost" onClick={async () => { await api("/api/auth/logout", { method: "POST" }); logout(); }}>Log out</button></div>
    </header>
    <div className={`scrim ${drawer ? "visible" : ""}`} onClick={() => setDrawer(false)} />
    <aside className={drawer ? "open" : ""}>
      <div className="aside-section">
        <p className="eyebrow">ACTIVE PROJECT</p>
        {locked ? <strong>{project?.displayName ?? "Project unavailable"}</strong> : <select aria-label="Active project" disabled={busy} value={projectId} onChange={event => selectProject(event.target.value)}><option value="">Select a project</option>{projects.map(item => <option key={item.id} value={item.id}>{item.displayName}</option>)}</select>}
        {project && <small className="project-path">{project.rootPath}</small>}
        <div className="project-actions">{!locked && <button className="create-project" disabled={busy} onClick={() => setNewProjectOpen(true)}>＋ New project</button>}<button className="create-project" disabled={!projectId} onClick={() => void openKnowledge()}>◇ Project knowledge</button></div>
      </div>
      <div className="threads-heading"><p className="eyebrow">{archived ? "ARCHIVED" : "CONVERSATIONS"}</p><div><button className="archive-toggle" onClick={toggleArchived}>{archived ? "Back" : "Archive"}</button><button className="new-button" aria-label="New conversation" onClick={() => void newConversation()} disabled={!projectId || busy}>＋</button></div></div>
      <div className="thread-search"><input type="search" aria-label="Search conversations" placeholder="Search conversations" value={conversationSearch} onChange={event => { setConversationSearch(event.target.value); setSidebarLimit(100); }} /></div>
      <nav className="threads">
        {!shownConversations.length && projectId && <p className="empty-hint">{archived ? "No archived conversations." : "No conversations found."}</p>}
        {shownConversations.map(item => <div key={item.id} className={`thread-row ${archived ? "archived-row" : ""} ${item.id === conversationId ? "selected" : ""}`}><button disabled={busy} onClick={() => chooseConversation(item)}><span>{item.title}</span><small><i className={`status ${item.status}`} />{item.activeTurnId ? "running" : item.status} · {ago(item.updatedAt)}</small></button><div className="thread-actions"><button aria-label={`${pins.has(item.id) ? "Unpin" : "Pin"} ${item.title}`} onClick={() => togglePin(item.id)}>{pins.has(item.id) ? "◆" : "◇"}</button>{archived ? <button aria-label={`Restore ${item.title}`} onClick={() => void restoreConversation(item)}>↥</button> : <><button aria-label={`Rename ${item.title}`} onClick={() => void renameConversation(item)}>✎</button><button aria-label={`Archive ${item.title}`} disabled={Boolean(item.activeTurnId) || busy} onClick={() => void archiveConversation(item)}>⌫</button></>}</div></div>)}
        {(visibleConversations.length > sidebarLimit || conversationCursor) && <button className="load-more" onClick={() => visibleConversations.length > sidebarLimit ? setSidebarLimit(limit => limit + 100) : void loadMoreConversations()}>{conversationCursor && visibleConversations.length <= sidebarLimit ? "Load 100 more" : "Show 100 more"}</button>}
      </nav>
    </aside>
    <main className="workspace">
      <div className="toolbar">
        <div><h2>{conversation?.title ?? (archived ? "Archived conversations" : "Select a conversation")}</h2><span>{project ? `${project.displayName} · ${conversation?.activeTurnId ? `${activeName} is working` : legacy ? `${agentName} history · read-only` : conversation ? `Memory revision ${conversation.memoryRevision}` : "Ready"}` : "Choose a project to begin"}</span></div>
        <div className="toolbar-actions">{conversation && <button className="secondary continue-button" disabled={Boolean(conversation.activeTurnId) || continuing || busy} onClick={() => void continueFresh()}>{continuing ? "Saving handoff…" : "Continue fresh"}</button>}{!legacy && locked && <div className="model-controls"><label><span>{activeName} model</span><strong>{selectedModel?.displayName ?? locked.model} · {locked.effort}</strong></label></div>}{!legacy && !locked && <div className="model-controls"><label><span>{activeName} model</span><select value={model} onChange={event => { const next = models.find(item => item.model === event.target.value); setModel(event.target.value); if (next) setEffort(next.supportedReasoningEfforts.some(item => item.reasoningEffort === effort) ? effort : next.defaultReasoningEffort); }}>{models.map(item => <option key={item.id} value={item.model} title={item.description}>{item.displayName}</option>)}</select></label>{(selectedModel?.supportedReasoningEfforts.length ?? 0) > 1 && <label><span>Effort</span><select value={effort} onChange={event => setEffort(event.target.value)}>{selectedModel?.supportedReasoningEfforts.map(item => <option key={item.reasoningEffort} value={item.reasoningEffort}>{item.reasoningEffort === "default" ? "Default" : item.reasoningEffort}</option>)}</select></label>}</div>}</div>
      </div>
      {contextWarning && <div className={`context-banner ${conversation.contextState}`} role="status"><div><strong>{conversation.contextState === "exceeded" ? "This conversation reached its context limit." : conversation.contextState === "compacted" ? `${activeName} compacted this conversation.` : "This conversation is getting full."}</strong><span>Your progress and project knowledge are saved. A fresh conversation will load the handoff automatically.</span></div><button className="primary" disabled={Boolean(conversation.activeTurnId) || continuing} onClick={() => void continueFresh()}>{conversation.activeTurnId ? "Available when work finishes" : "Continue in new conversation"}</button></div>}
      {legacy && !archived && <div className="context-banner approaching" role="status"><div><strong>This conversation ran on {agentName} and is read-only.</strong><span>{conversation?.provider === provider ? "It predates the move to Claude; its history is shown as exported." : `Chotu now runs ${activeName}; this history stays available to read.`} Continue in a new {activeName} conversation to carry its saved handoff and project knowledge forward.</span></div><button className="primary" disabled={continuing} onClick={() => void continueFresh()}>{continuing ? "Saving handoff…" : `Continue with ${activeName}`}</button></div>}
      {storage && !storage.healthy && <div className="storage-banner" role="alert"><strong>Workspace storage is low.</strong><span>{storage.freeBytes == null ? "Free space could not be measured." : `${formatStorage(storage.freeBytes)} free; ${formatStorage(storage.minimumFreeBytes)} is required to start new work.`}</span></div>}
      {!connected && <div className="connection-banner" role="status">Reconnecting… Your task can continue while the connection recovers.</div>}
      <section className="feed" ref={feedRef} onScroll={event => { const element = event.currentTarget; setAtBottom(element.scrollHeight - element.scrollTop - element.clientHeight < 100); }}>
        {!conversationId ? <div className="empty-state"><div className="brand-mark">C</div><h2>{archived ? "Archived conversations" : "Ready when you are"}</h2><p>{archived ? "Restore a conversation to continue its work and history." : "Build, inspect, fix, and verify any registered project. Project memory follows your work across conversations."}</p>{!archived && <button className="primary" disabled={!projectId} onClick={() => void newConversation()}>New conversation</button>}</div> : !feed.length ? <div className="empty-state compact"><h2>{historyLoading ? "Loading conversation…" : "What would you like to work on?"}</h2><p>{historyLoading ? "Retrieving your messages." : "Project context will be loaded automatically when you send a task."}</p></div> : <>{(feed.length > visibleFeedCount || historyCursor) && <button className="show-earlier" disabled={historyLoading} onClick={() => { if (feed.length > visibleFeedCount) setVisibleFeedCount(count => count + 240); else if (historyCursor) void loadHistory(conversationId, historyCursor); }}>{historyLoading ? "Loading…" : feed.length > visibleFeedCount ? `Show earlier activity (${feed.length - visibleFeedCount})` : "Load earlier history"}</button>}{shownFeed.map(item => <FeedCard key={item.key} item={item} agentName={agentName} viewAttachment={setAttachmentView} />)}</>}
        {conversation?.activeTurnId && !selectedApprovals.length && <div className="working-indicator" role="status"><span className="spinner" />{activeName} is working…</div>}
        {selectedApprovals.map(item => <ApprovalCard key={item.id} approval={item} decide={decide} agentName={activeName} />)}
        {!atBottom && <button className="jump-bottom" onClick={() => { setAtBottom(true); if (feedRef.current) feedRef.current.scrollTop = feedRef.current.scrollHeight; }}>↓ Latest</button>}
        <div />
      </section>
      {conversationId && !archived && !legacy && <form className={`composer ${conversation?.activeTurnId ? "active-turn" : ""}`} onSubmit={send}>
        <input ref={fileRef} type="file" hidden multiple accept={attachmentAccept} onChange={event => { addFiles(event.target.files); event.currentTarget.value = ""; }} />
        {queuedMessages.length > 0 && <div className="queued-list" aria-label="Queued follow-ups">{queuedMessages.map(item => <article key={item.id} className={item.status}><div><strong>{item.status === "failed" ? "Queue failed" : item.status === "starting" ? "Starting next" : "Queued next"}</strong><span>{item.text || "Follow-up accepted"}{item.attachmentCount ? ` · ${item.attachmentCount} attachment${item.attachmentCount === 1 ? "" : "s"}` : ""}</span>{item.error && <small>{item.error}</small>}</div><div>{item.status === "failed" && <button type="button" className="secondary" disabled={busy} onClick={() => void queuedAction(item, "retry")}>Retry</button>}{item.status !== "starting" && <button type="button" className="ghost" disabled={busy} onClick={() => void queuedAction(item, "cancel")}>Cancel</button>}</div></article>)}</div>}
        {modelRecommendation && recommendationKey !== dismissedRecommendation && <div className="model-advice" role="status"><div><strong>Model suggestion</strong><span>{modelRecommendation.reason}</span><small>{modelRecommendation.displayName} · {modelRecommendation.effort} reasoning</small></div><button type="button" className="secondary" onClick={() => { setModel(modelRecommendation.model); setEffort(modelRecommendation.effort); setDismissedRecommendation(""); }}>Use suggestion</button><button type="button" className="ghost" aria-label="Dismiss model suggestion" onClick={() => setDismissedRecommendation(recommendationKey)}>×</button></div>}
        {files.length > 0 && <div className="file-list">{files.map((item, index) => { const contentUrl = item.preview ?? item.contentUrl; const attachment = { id: item.attachmentId, name: item.name, mimeType: item.mimeType, contentUrl }; return <div className="file-chip" key={item.key}><button type="button" className="file-thumb" disabled={!contentUrl} aria-label={`View ${item.name}`} onClick={() => setAttachmentView(attachment)}>{isImage(item.mimeType, item.name) && contentUrl ? <img src={contentUrl} alt="" /> : <span aria-hidden="true">{fileIcon(item.mimeType)}</span>}</button><span title={item.name}>{item.name}<small>{item.attachmentId ? "Uploaded · " : ""}{bytes(item.size)}</small></span><button type="button" className="file-view" disabled={!contentUrl} onClick={() => setAttachmentView(attachment)}>View</button><button type="button" aria-label={`Remove ${item.name}`} onClick={() => removeFile(index)}>×</button></div>; })}</div>}
        <textarea disabled={busy} aria-label={`Message ${activeName}`} rows={2} placeholder={conversation?.activeTurnId ? "Steer or queue the next instruction…" : `Ask ${activeName} to work on this project…`} value={message} onChange={event => setMessage(event.target.value)} onKeyDown={event => { if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing && !matchMedia("(pointer: coarse)").matches) { event.preventDefault(); event.currentTarget.form?.requestSubmit(); } }} />
        <div className="composer-actions"><button className="composer-icon" type="button" onClick={() => fileRef.current?.click()} disabled={busy} aria-label="Add attachment" title="Add attachment (images, audio, documents, ZIP)">＋</button><button className={`composer-icon ${dictating ? "recording" : ""}`} type="button" disabled={busy} onClick={dictate} title="Dictate; review before sending">●</button>{conversation?.activeTurnId && <><button type="button" className="danger" onClick={() => api(`/api/conversations/${conversationId}/interrupt`, { method: "POST" }).catch(problem => setError(problem.message))}>Stop</button><button type="button" className="secondary queue-next" disabled={busy || (!message.trim() && !files.length)} onClick={() => void submitMessage("queue")}>Queue next</button></>}<span>Draft saved · Enter to {conversation?.activeTurnId ? "steer" : "send"}</span><button className="send" disabled={busy || (!message.trim() && !files.length)}>{busy ? "Sending…" : conversation?.activeTurnId ? "Steer now ↑" : "Send ↑"}</button></div>
      </form>}
      {error && <div className="toast" role="alert" onClick={() => setError("")}>{error}<span>×</span></div>}
    </main>
  </div>;
}

function KnowledgeDialog({ knowledge, selected, select, close }: { knowledge: ProjectKnowledge; selected: string; select: (path: string) => void; close: () => void }) {
  const file = knowledge.files.find(item => item.path === selected) ?? knowledge.files[0];
  return <Dialog label="Project knowledge" close={close} className="review-panel knowledge-panel"><header><div><p className="eyebrow">PROJECT KNOWLEDGE</p><h2>Memory revision {knowledge.revision}</h2><span>Updated {new Date(knowledge.updatedAt).toLocaleString()}</span></div><button className="icon-button" aria-label="Close dialog" onClick={close}>×</button></header><div className="knowledge-body"><nav aria-label="Memory files">{knowledge.files.map(item => <button className={item.path === file?.path ? "selected" : ""} key={item.path} onClick={() => select(item.path)}>{item.path}</button>)}</nav><article><p className="eyebrow">{file?.path}</p><Markdown text={file?.content ?? "No memory file selected."} /></article></div></Dialog>;
}

function AttachmentDialog({ attachment, close }: { attachment: FeedAttachment; close: () => void }) {
  const url = attachment.contentUrl;
  const image = isImage(attachment.mimeType, attachment.name);
  const audio = isAudio(attachment.mimeType, attachment.name);
  const archive = /\.zip$/i.test(attachment.name);
  return <Dialog label={`View ${attachment.name}`} close={close} className="review-panel attachment-dialog"><header><div><p className="eyebrow">ATTACHMENT</p><h2>{attachment.name}</h2><span>{attachment.mimeType}</span></div><button className="icon-button" aria-label="Close attachment" onClick={close}>×</button></header><div className={`attachment-body ${audio ? "audio-preview" : ""}`}>{!url ? <p className="muted">This attachment is no longer available to preview.</p> : image ? <img src={url} alt={attachment.name} /> : audio ? <audio src={url} controls preload="metadata" aria-label={`Play ${attachment.name}`}>Your browser cannot play this audio file.</audio> : archive ? <p className="muted">ZIP archive attached. Download it to view its contents.</p> : <iframe src={url} title={attachment.name} />}</div><footer><span />{url && (archive ? <a className="secondary" href={url} download={attachment.name}>Download ZIP ↓</a> : <a className="secondary" href={url} target="_blank" rel="noreferrer">Open in new tab ↗</a>)}<button className="primary" onClick={close}>Close</button></footer></Dialog>;
}

function AttentionDialog({ approvals, decide, agentName, close }: { approvals: Approval[]; decide: (approval: Approval, decision: string, response?: unknown) => Promise<unknown>; agentName: string; close: () => void }) {
  return <Dialog label="Needs your attention" close={close} className="review-panel attention-panel"><header><div><p className="eyebrow">NEEDS YOUR ATTENTION</p><h2>{approvals.length ? `${approvals.length} pending request${approvals.length === 1 ? "" : "s"}` : "Nothing is waiting"}</h2></div><button className="icon-button" aria-label="Close dialog" onClick={close}>×</button></header><div className="review-body">{approvals.length ? approvals.map(item => <ApprovalCard key={item.id} approval={item} decide={decide} agentName={agentName} />) : <div className="empty-state compact"><p>Claude has no pending approvals or questions.</p></div>}</div></Dialog>;
}

function AuditDialog({ records, close }: { records: AuditRecord[]; close: () => void }) {
  return <Dialog label="Audit log" close={close} className="review-panel audit-panel"><header><div><p className="eyebrow">SECURITY AND TASK EVENTS</p><h2>Audit log</h2></div><button className="icon-button" aria-label="Close dialog" onClick={close}>×</button></header><div className="review-body audit-list">{records.length ? records.map(record => <article key={record.id}><div><strong>{record.action}</strong><time>{new Date(record.createdAt).toLocaleString()}</time></div><span>{record.targetType ?? "application"}{record.targetId ? ` · ${record.targetId}` : ""}{record.ip ? ` · ${record.ip}` : ""}</span>{record.details != null && <pre>{JSON.stringify(record.details, null, 2)}</pre>}</article>) : <p className="muted">No audit events recorded.</p>}</div></Dialog>;
}

function Dialog({ label, close, className, children }: { label: string; close: () => void; className: string; children: ReactNode }) {
  const panel = useRef<HTMLElement>(null);
  useEffect(() => {
    const previous = document.activeElement as HTMLElement | null;
    const element = panel.current;
    const focusable = () => [...(element?.querySelectorAll<HTMLElement>("button:not([disabled]),a[href],input:not([disabled]),select:not([disabled]),textarea:not([disabled]),[tabindex]:not([tabindex='-1'])") ?? [])];
    (focusable()[0] ?? element)?.focus();
    const keydown = (event: KeyboardEvent) => {
      if (event.key === "Escape") { event.preventDefault(); close(); return; }
      if (event.key !== "Tab") return;
      const items = focusable();
      if (!items.length) { event.preventDefault(); return; }
      const first = items[0]!, last = items[items.length - 1]!;
      if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last.focus(); }
      else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); }
    };
    document.addEventListener("keydown", keydown);
    return () => { document.removeEventListener("keydown", keydown); previous?.focus(); };
  }, [close]);
  return <div className="review-backdrop" onMouseDown={event => { if (event.target === event.currentTarget) close(); }}><section ref={panel} tabIndex={-1} role="dialog" aria-modal="true" aria-label={label} className={className}>{children}</section></div>;
}

function providerName(provider: AgentProvider): string { return provider === "codex" ? "Codex" : "Claude"; }

function QuotaView({ quota, busy, error, refresh }: { quota: Quota | null; busy: boolean; error: string; refresh: () => void }) {
  const [open, setOpen] = useState(false);
  const name = providerName(quota?.provider ?? "claude");
  const pill = (label: string, window: Quota["fiveHour"]) => <div className="quota-pill"><div><span>{label}</span><strong title={window ? `${window.remainingPercent}% remaining` : `Reported after ${name}'s next request`}>{window ? `${window.remainingPercent}%` : "—"}</strong></div><div className="meter"><i style={{ width: `${window?.remainingPercent ?? 0}%` }} /></div></div>;
  const detail = (label: string, window: Quota["fiveHour"]) => <div className="quota-detail"><strong>{label}</strong>{window ? <><span>{window.remainingPercent}% remaining · {window.usedPercent}% used</span><small>Resets {resetTime(window.resetsAt)}</small></> : <span>Not reported yet</span>}</div>;
  return <div className="quota-wrap"><button className="quota-strip" aria-label={`${name} usage`} onClick={() => setOpen(current => !current)}>{pill(`${name} 5h`, quota?.fiveHour ?? null)}{pill("7 day", quota?.weekly ?? null)}</button>{open && <div className="quota-popover"><strong>{name} plan usage</strong><button className="ghost" onClick={refresh} disabled={busy}>{busy ? "Refreshing…" : "Refresh"}</button>{error && <p className="error">{error}</p>}{quota?.rateLimitReached && <p className="error">{name}'s usage limit is reached{quota.resetsAt ? `; it resets ${resetTime(quota.resetsAt)}` : ""}.</p>}{quota?.updatedAt ? <small>Reported by {name} {new Date(quota.updatedAt).toLocaleTimeString()}</small> : <small>{name} reports usage with each request; values appear after its next response.</small>}{detail("5-hour window", quota?.fiveHour ?? null)}{detail("7-day window", quota?.weekly ?? null)}</div>}</div>;
}

function FeedCard({ item, agentName, viewAttachment }: { item: Feed; agentName: string; viewAttachment: (attachment: FeedAttachment) => void }) {
  const collapsible = ["command", "file", "progress"].includes(item.kind);
  const [open, setOpen] = useState(!collapsible);
  const [copied, setCopied] = useState(false);
  const title = item.title ?? ({ user: "You", agent: agentName, command: "Command", file: "File changes", system: "System", progress: "Activity" }[item.kind]);
  const copy = async () => { try { await navigator.clipboard.writeText(item.text); setCopied(true); } catch { setCopied(false); } };
  return <article className={`feed-card ${item.kind}`}><div className="feed-meta">{collapsible ? <button className="feed-title" aria-expanded={open} onClick={() => setOpen(current => !current)}>{open ? "⌄" : "›"} {title}</button> : <span className="feed-title">{title}</span>}<span>{item.status === "inProgress" ? "Running" : item.status}</span>{item.kind === "agent" && <button className="copy" onClick={copy}>{copied ? "Copied" : "Copy"}</button>}</div>{open && <>{item.kind === "agent" ? <Markdown text={item.text || "Working…"} /> : item.text && <pre>{item.text}</pre>}{item.attachments && item.attachments.length > 0 && <div className="message-attachments">{item.attachments.map((attachment, index) => <button type="button" key={attachment.id ?? `${attachment.name}-${index}`} onClick={() => viewAttachment(attachment)} disabled={!attachment.contentUrl}><span className="message-attachment-thumb">{isImage(attachment.mimeType, attachment.name) && attachment.contentUrl ? <img src={attachment.contentUrl} alt="" loading="lazy" /> : <i aria-hidden="true">{fileIcon(attachment.mimeType)}</i>}</span><span><strong>{attachment.name}</strong><small>{attachment.contentUrl ? isAudio(attachment.mimeType, attachment.name) ? "Play audio" : "View attachment" : "Preview unavailable"}</small></span></button>)}</div>}{item.kind !== "agent" && !item.text && !item.attachments?.length && <pre>Running…</pre>}</>}</article>;
}

function readRoute(): RouteState {
  const match = window.location.pathname.match(/^\/projects\/([^/]+)(?:\/(archive)|\/conversations\/([^/]+))?\/?$/);
  return match ? { projectId: decodeURIComponent(match[1]!), conversationId: match[3] ? decodeURIComponent(match[3]) : "", archived: match[2] === "archive" } : { projectId: "", conversationId: "", archived: false };
}
function navigate(route: RouteState, replace = false) {
  const path = route.projectId ? route.archived ? `/projects/${encodeURIComponent(route.projectId)}/archive` : route.conversationId ? `/projects/${encodeURIComponent(route.projectId)}/conversations/${encodeURIComponent(route.conversationId)}` : `/projects/${encodeURIComponent(route.projectId)}` : "/";
  window.history[replace ? "replaceState" : "pushState"]({}, "", path);
}
function draftKey(id: string) { return `codex-draft-${id}`; }
function readDraft(id: string): StoredDraft | null {
  if (!id) return null;
  try { const value = JSON.parse(localStorage.getItem(draftKey(id)) ?? "null") as StoredDraft | null; return value && typeof value.message === "string" && Array.isArray(value.attachments) ? value : null; }
  catch { return null; }
}
function writeDraft(id: string, draft: StoredDraft) {
  if (!id) return;
  if (!draft.message && !draft.attachments.length && !draft.sendOperationId) localStorage.removeItem(draftKey(id));
  else localStorage.setItem(draftKey(id), JSON.stringify(draft));
}
function removeDraft(id: string) { if (id) localStorage.removeItem(draftKey(id)); }
function readPins(): Set<string> { try { const value = JSON.parse(localStorage.getItem("codex-pinned-conversations") ?? "[]"); return new Set(Array.isArray(value) ? value.filter(item => typeof item === "string") : []); } catch { return new Set(); } }
function attachmentUrl(conversationId: string, attachmentId: string): string { return `/api/conversations/${encodeURIComponent(conversationId)}/attachments/${encodeURIComponent(attachmentId)}/content`; }
function mimeFromName(name: string): string {
  const extension = name.split(".").pop()?.toLowerCase();
  if (["png", "jpg", "jpeg", "webp"].includes(extension ?? "")) return extension === "png" ? "image/png" : extension === "webp" ? "image/webp" : "image/jpeg";
  const audioMime: Record<string, string> = { mp3: "audio/mpeg", wav: "audio/wav", m4a: "audio/mp4", aac: "audio/aac", flac: "audio/flac", ogg: "audio/ogg", opus: "audio/opus", webm: "audio/webm" };
  if (extension && audioMime[extension]) return audioMime[extension];
  if (extension === "zip") return "application/zip";
  if (extension === "pdf") return "application/pdf";
  if (extension === "json") return "application/json";
  return "text/plain";
}
function isImage(mimeType: string, name: string): boolean { return mimeType.startsWith("image/") || /\.(?:png|jpe?g|webp)$/i.test(name); }
function isAudio(mimeType: string, name: string): boolean { return mimeType.startsWith("audio/") || /\.(?:mp3|wav|m4a|aac|flac|ogg|opus|webm)$/i.test(name); }
function fileIcon(mimeType: string): string { return ["application/zip", "application/x-zip-compressed"].includes(mimeType) ? "ZIP" : mimeType === "application/pdf" ? "PDF" : mimeType.startsWith("audio/") ? "AUD" : mimeType.startsWith("text/") || mimeType === "application/json" ? "TXT" : "FILE"; }
function ago(value: string) { const seconds = (Date.now() - new Date(value).getTime()) / 1000; return seconds < 60 ? "now" : seconds < 3600 ? `${Math.floor(seconds / 60)}m` : seconds < 86400 ? `${Math.floor(seconds / 3600)}h` : `${Math.floor(seconds / 86400)}d`; }
function bytes(value: number) { return value < 1_048_576 ? `${Math.ceil(value / 1024)} KB` : `${(value / 1_048_576).toFixed(1)} MB`; }
function formatStorage(value: number) { return value >= 1_073_741_824 ? `${(value / 1_073_741_824).toFixed(1)} GiB` : `${Math.round(value / 1_048_576)} MiB`; }
