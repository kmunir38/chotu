import { createHash, randomUUID } from "node:crypto";
import { existsSync, lstatSync, realpathSync, statfsSync } from "node:fs";
import { mkdir, writeFile, unlink, lstat, realpath } from "node:fs/promises";
import path from "node:path";
import express, { type NextFunction, type Request, type Response } from "express";
import helmet from "helmet";
import type { AppConfig } from "./config.js";
import { AuthError, AuthService, type AuthContext } from "./auth/service.js";
import type { AppDatabase } from "./db/database.js";
import { nowIso } from "./db/database.js";
import { attachAuth, requireAuth, requireCsrf, requireFullAuth } from "./http/auth-middleware.js";
import type { ProjectRegistry } from "./projects/registry.js";
import { audit } from "./services/audit.js";
import type { EventHub, WorkspaceEvent } from "./services/event-hub.js";
import { HttpError, WorkspaceService } from "./services/workspace.js";
import { log } from "./services/logger.js";
import type { Conversation } from "./types.js";

export type AppServices = { config: AppConfig; db: AppDatabase; auth: AuthService; projects: ProjectRegistry; workspace: WorkspaceService; events: EventHub };

export function createApp(services: AppServices) {
  const { config, db, auth, projects, workspace, events } = services;
  const app = express();
  let sseConnections = 0;
  const activeUploads = new Set<string>();
  const activeMessages = new Set<string>();
  const runMessageAction = async <T>(id: string, action: () => Promise<T>): Promise<T> => { if (activeMessages.has(id)) throw new HttpError("Another message is already starting in this conversation", 409); activeMessages.add(id); try { return await action(); } finally { activeMessages.delete(id); } };
  /** The project account's project ID, or null for the owner. A project account whose project is gone sees nothing. */
  const scopedProjectId = (req: Request): string | null => {
    const scope = req.auth!.projectScope;
    if (!scope) return null;
    const project = projects.list().find(item => item.slug === scope.projectSlug);
    if (!project) throw new HttpError("This account's project is unavailable", 403);
    return project.id;
  };
  const visibleTo = (projectId: string, conversation: Conversation | null) => Boolean(conversation?.restricted && conversation.projectId === projectId);
  const ownerOnly = (req: Request, res: Response, next: NextFunction) => { if (req.auth!.projectScope) { res.status(403).json({ error: "Not available for this account" }); return; } next(); };
  const sessionView = (context: AuthContext) => {
    const scope = context.projectScope;
    const projectId = scope ? projects.list().find(item => item.slug === scope.projectSlug)?.id ?? null : null;
    return { authenticated: true, username: context.username, csrfToken: context.csrfToken, fullyAuthenticated: context.fullyAuthenticated, totpEnabled: context.totpEnabled, projectScope: scope ? { projectId, model: scope.model, effort: scope.effort } : null };
  };
  const serializeUpload = (req: Request, res: Response, next: NextFunction) => { const id = param(req, "id"); if (activeUploads.has(id)) { res.status(429).json({ error: "Another upload is in progress" }); return; } activeUploads.add(id); let done = false; const release = () => { if (!done) { done = true; activeUploads.delete(id); } }; res.on("finish", release); res.on("close", release); next(); };
  app.use((req, res, next) => { const started = Date.now(); const requestId = randomUUID(); const requestPath = req.originalUrl.split("?", 1)[0] ?? req.path; res.setHeader("X-Request-Id", requestId); res.on("finish", () => log("info", "http.request", { requestId, method: req.method, path: requestPath, status: res.statusCode, durationMs: Date.now() - started })); next(); });
  app.disable("x-powered-by");
  app.set("trust proxy", config.trustProxy);
  app.use(helmet({ contentSecurityPolicy: config.production ? { directives: { imgSrc: ["'self'", "data:", "blob:"], mediaSrc: ["'self'", "blob:"], frameSrc: ["'self'", "blob:"] } } : false, xFrameOptions: { action: "sameorigin" } }));
  app.use(express.json({ limit: "1mb" }));
  app.use(attachAuth(auth));

  app.get("/health/live", (_req, res) => res.json({ status: "ok" }));
  app.get("/health/ready", (_req, res) => { try { db.get("SELECT 1 AS ok"); const state = workspace.readiness(); const storage = storageStatus(config); const ready = state.ready && storage.healthy; res.status(ready ? 200 : 503).json({ status: ready ? "ready" : "not_ready", agent: { provider: workspace.provider, status: state.status }, database: "ready", storage }); } catch { res.status(503).json({ status: "not_ready", agent: { provider: "claude", status: workspace.readiness().status }, database: "unavailable", storage: storageStatus(config) }); } });
  app.get("/api/health", (_req, res) => { const state = workspace.readiness(); res.status(state.ready ? 200 : 503).json({ ok: state.ready, agent: { provider: workspace.provider, status: state.status } }); });
  app.get("/api/auth/session", (req, res) => {
    if (!req.auth) { res.status(401).json({ authenticated: false }); return; }
    res.json(sessionView(req.auth));
  });
  app.post("/api/auth/login", asyncHandler(async (req, res) => {
    const { username, password, secondFactor } = req.body as Record<string, unknown>;
    if (typeof username !== "string" || typeof password !== "string") throw new AuthError("Username and password are required", 400);
    if (!username.trim() || username.length > 120 || password.length > 1024 || (typeof secondFactor === "string" && secondFactor.length > 128)) throw new AuthError("Invalid login request", 400);
    const result = await auth.login(username, password, typeof secondFactor === "string" ? secondFactor : undefined, req.ip ?? "unknown", req.get("user-agent") ?? "");
    auth.setCookie(res, result.token);
    audit(db, "auth.login", { userId: result.context.userId, ip: req.ip });
    res.json(sessionView(result.context));
  }));
  app.post("/api/auth/logout", requireAuth, requireCsrf, (req, res) => {
    audit(db, "auth.logout", { userId: req.auth!.userId, ip: req.ip });
    auth.logout(req.auth!); auth.clearCookie(res); res.status(204).end();
  });
  app.post("/api/auth/totp/enroll", requireAuth, requireCsrf, asyncHandler(async (req, res) => {
    const enrollment = await auth.beginTotp(req.auth!);
    audit(db, "auth.totp.enrollment_started", { userId: req.auth!.userId, ip: req.ip });
    res.json(enrollment);
  }));
  app.post("/api/auth/totp/verify", requireAuth, requireCsrf, (req, res) => {
    const token = typeof req.body?.token === "string" ? req.body.token : "";
    const recoveryCodes = auth.completeTotp(req.auth!, token);
    audit(db, "auth.totp.enabled", { userId: req.auth!.userId, ip: req.ip });
    res.json({ enabled: true, recoveryCodes });
  });
  const api = express.Router();
  api.use(requireFullAuth, requireCsrf);
  // The project account reaches only its own restricted conversations, and everything below them.
  api.use("/conversations/:id", (req, _res, next) => {
    const projectId = scopedProjectId(req);
    if (projectId && !visibleTo(projectId, workspace.getConversation(param(req, "id")))) throw new HttpError("Conversation not found", 404);
    next();
  });
  api.get("/audit", ownerOnly, (req, res) => { const limit = Math.min(200, Math.max(1, Number(req.query.limit) || 100)); const before = asString(req.query.before); const rows = before ? db.all<{ id:string; user_id:string|null; action:string; target_type:string|null; target_id:string|null; ip:string|null; details:string|null; created_at:string }>("SELECT * FROM audit_records WHERE created_at < ? ORDER BY created_at DESC LIMIT ?", before, limit) : db.all<{ id:string; user_id:string|null; action:string; target_type:string|null; target_id:string|null; ip:string|null; details:string|null; created_at:string }>("SELECT * FROM audit_records ORDER BY created_at DESC LIMIT ?", limit); res.json({ records: rows.map(row => ({ id: row.id, userId: row.user_id, action: row.action, targetType: row.target_type, targetId: row.target_id, ip: row.ip, details: safeJson(row.details), createdAt: row.created_at })) }); });
  api.get("/system/status", (_req, res) => res.json({ storage: storageStatus(config) }));
  api.get("/projects", (req, res) => { const projectId = scopedProjectId(req); res.json({ projects: projects.list().filter(item => !projectId || item.id === projectId) }); });
  api.get("/projects/:id/knowledge", asyncHandler(async (req, res) => {
    const projectId = scopedProjectId(req);
    if (projectId && projectId !== param(req, "id")) throw new HttpError("Project not found", 404);
    res.json({ knowledge: await workspace.projectKnowledge(param(req, "id")) });
  }));
  let creatingProject = false;
  api.post("/projects", ownerOnly, asyncHandler(async (req, res) => {
    ensureStorageCapacity(config);
    if (creatingProject) throw new HttpError("Another project is being created", 409);
    const { slug, displayName } = req.body ?? {};
    if (typeof slug !== "string" || typeof displayName !== "string" || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(slug) || slug.length > 64 || !displayName.trim() || displayName.length > 120) throw new HttpError("Enter a project name and a lowercase name using letters, numbers, and hyphens");
    creatingProject = true;
    try {
      const project = await projects.create(slug, displayName.trim());
      await workspace.initializeProject(project.id);
      audit(db, "project.create", { userId: req.auth!.userId, targetType: "project", targetId: project.id });
      res.status(201).json({ project });
    }
    finally { creatingProject = false; }
  }));
  api.get("/models", asyncHandler(async (req, res) => {
    const models = await workspace.getModels();
    const scope = req.auth!.projectScope;
    if (!scope) { res.json({ models, provider: workspace.provider }); return; }
    // The project account sees only its locked model and effort. An empty lock means the provider's default model.
    const locked = scope.model ? models.find(item => item.model === scope.model || item.resolvedModel === scope.model) : models.find(item => item.isDefault) ?? models[0];
    const effort = locked?.supportedReasoningEfforts.filter(item => item.reasoningEffort === scope.effort) ?? [];
    res.json({ provider: workspace.provider, models: locked && effort.length ? [{ ...locked, supportedReasoningEfforts: effort, defaultReasoningEffort: scope.effort, isDefault: true }] : [] });
  }));
  api.get("/quota", asyncHandler(async (req, res) => { res.setHeader("Cache-Control", "no-store"); res.json({ quota: workspace.getQuota() }); }));

  api.get("/conversations", (req, res) => res.json(workspace.listConversationPage({ projectId: scopedProjectId(req) ?? asString(req.query.projectId), restrictedOnly: Boolean(req.auth!.projectScope), archived: req.query.archived === "true", search: asString(req.query.search), cursor: asString(req.query.cursor), limit: Number(req.query.limit) || 100 })));
  api.get("/conversations/:id", (req, res) => { const conversation = workspace.getConversation(param(req, "id")); if (!conversation) throw new HttpError("Conversation not found", 404); res.json({ conversation }); });
  api.post("/conversations", asyncHandler(async (req, res) => {
    const { projectId, title, model, reasoningEffort } = req.body as Record<string, unknown>;
    if (typeof projectId !== "string") throw new HttpError("projectId is required");
    const scoped = scopedProjectId(req);
    if (scoped && projectId !== scoped) throw new HttpError("Project not found or disabled", 404);
    const conversation = await workspace.createConversation(projectId, asString(title), asString(model), asString(reasoningEffort), Boolean(scoped));
    audit(db, "conversation.create", { userId: req.auth!.userId, targetType: "conversation", targetId: conversation.id, ip: req.ip });
    res.status(201).json({ conversation });
  }));
  api.post("/conversations/:id/resume", asyncHandler(async (req, res) => res.json({ conversation: await workspace.resumeConversation(param(req, "id")) })));
  api.patch("/conversations/:id", asyncHandler(async (req, res) => {
    const title = asString(req.body?.title);
    if (!title) throw new HttpError("title is required");
    res.json({ conversation: await workspace.renameConversation(param(req, "id"), title) });
  }));
  api.post("/conversations/:id/archive", asyncHandler(async (req, res) => {
    const conversation = await workspace.archiveConversation(param(req, "id"));
    audit(db, "conversation.archive", { userId: req.auth!.userId, targetType: "conversation", targetId: conversation.id, ip: req.ip });
    res.json({ conversation });
  }));
  api.post("/conversations/:id/unarchive", asyncHandler(async (req, res) => {
    const conversation = await workspace.unarchiveConversation(param(req, "id"));
    audit(db, "conversation.unarchive", { userId: req.auth!.userId, targetType: "conversation", targetId: conversation.id, ip: req.ip });
    res.json({ conversation });
  }));
  api.post("/conversations/:id/continue", asyncHandler(async (req, res) => {
    const operationId = asString(req.body?.operationId);
    if (!operationId) throw new HttpError("operationId is required");
    const result = await workspace.continueInNewConversation(param(req, "id"), operationId);
    audit(db, "conversation.continue", { userId: req.auth!.userId, targetType: "conversation", targetId: result.conversation.id, ip: req.ip, details: { fromConversationId: param(req, "id"), handoffId: result.handoffId } });
    res.status(201).json(result);
  }));
  api.get("/conversations/:id/history", asyncHandler(async (req, res) => res.json(await workspace.history(param(req, "id"), asString(req.query.cursor)))));
  api.get("/conversations/:id/queue", (req, res) => res.json({ messages: workspace.listQueuedMessages(param(req, "id")) }));
  api.post("/conversations/:id/messages", asyncHandler(async (req, res) => {
    ensureStorageCapacity(config);
    const { text, model, reasoningEffort, attachmentIds, operationId } = req.body as Record<string, unknown>;
    if (typeof text !== "string") throw new HttpError("text is required");
    const conversationId = param(req, "id");
    const attachmentInputs = attachmentRows(db, config.uploadDir, conversationId, attachmentIds);
    const result = await runMessageAction(conversationId, () => workspace.sendMessage(conversationId, text, asString(model), asString(reasoningEffort), attachmentInputs, asString(operationId)));
    audit(db, "agent.turn.start", { userId: req.auth!.userId, targetType: "conversation", targetId: conversationId, ip: req.ip, details: { turnId: result.turnId } });
    res.status(202).json(result);
  }));
  api.post("/conversations/:id/steer", asyncHandler(async (req, res) => {
    ensureStorageCapacity(config);
    const { text, attachmentIds, operationId } = req.body as Record<string, unknown>;
    if (typeof text !== "string") throw new HttpError("text is required");
    const conversationId = param(req, "id");
    const inputs = attachmentRows(db, config.uploadDir, conversationId, attachmentIds);
    const result = await runMessageAction(conversationId, () => workspace.steerMessage(conversationId, text, inputs, asString(operationId)));
    audit(db, "agent.turn.steer", { userId: req.auth!.userId, targetType: "conversation", targetId: conversationId, ip: req.ip, details: { turnId: result.turnId } });
    res.status(202).json(result);
  }));
  api.post("/conversations/:id/queue", asyncHandler(async (req, res) => {
    ensureStorageCapacity(config);
    const { text, model, reasoningEffort, attachmentIds, operationId } = req.body as Record<string, unknown>;
    if (typeof text !== "string") throw new HttpError("text is required");
    const conversationId = param(req, "id");
    const inputs = attachmentRows(db, config.uploadDir, conversationId, attachmentIds);
    const message = await runMessageAction(conversationId, () => workspace.queueMessage(conversationId, text, asString(model), asString(reasoningEffort), inputs, asString(operationId)));
    audit(db, "agent.turn.queue", { userId: req.auth!.userId, targetType: "conversation", targetId: conversationId, ip: req.ip, details: { queueId: message.id } });
    res.status(202).json({ message });
  }));
  api.delete("/conversations/:id/queue/:queueId", asyncHandler(async (req, res) => {
    await workspace.cancelQueuedMessage(param(req, "id"), param(req, "queueId"));
    audit(db, "agent.turn.queue_cancel", { userId: req.auth!.userId, targetType: "conversation", targetId: param(req, "id"), ip: req.ip, details: { queueId: param(req, "queueId") } });
    res.status(204).end();
  }));
  api.post("/conversations/:id/queue/:queueId/retry", asyncHandler(async (req, res) => {
    const message = await workspace.retryQueuedMessage(param(req, "id"), param(req, "queueId"));
    audit(db, "agent.turn.queue_retry", { userId: req.auth!.userId, targetType: "conversation", targetId: param(req, "id"), ip: req.ip, details: { queueId: message.id } });
    res.status(202).json({ message });
  }));
  api.post("/conversations/:id/interrupt", asyncHandler(async (req, res) => {
    await workspace.interrupt(param(req, "id"));
    audit(db, "agent.turn.interrupt", { userId: req.auth!.userId, targetType: "conversation", targetId: param(req, "id"), ip: req.ip });
    res.status(202).json({ accepted: true });
  }));

  api.get("/approvals", (req, res) => {
    const projectId = scopedProjectId(req);
    const approvals = workspace.listApprovals(asString(req.query.conversationId));
    res.json({ approvals: projectId ? approvals.filter(item => visibleTo(projectId, workspace.getConversation(String(item.conversationId)))) : approvals });
  });
  api.post("/approvals/:id/decision", (req, res) => {
    const projectId = scopedProjectId(req);
    if (projectId && !visibleTo(projectId, workspace.getConversation(workspace.approvalConversationId(param(req, "id")) ?? ""))) throw new HttpError("Approval is no longer pending", 409);
    const decision = typeof req.body?.decision === "string" ? req.body.decision : "";
    workspace.resolveApproval(param(req, "id"), decision, req.body?.response);
    audit(db, "agent.approval.resolve", { userId: req.auth!.userId, targetType: "approval", targetId: param(req, "id"), ip: req.ip, details: { decision } });
    res.json({ resolved: true });
  });

  api.get("/conversations/:id/attachments", (req, res) => {
    const conversationId = param(req, "id");
    const rows = db.all<{ id:string; conversation_id:string; original_name:string; mime_type:string; byte_size:number; sha256:string; created_at:string }>("SELECT id,conversation_id,original_name,mime_type,byte_size,sha256,created_at FROM attachments WHERE conversation_id=? ORDER BY created_at", conversationId);
    res.json({ attachments: rows.map(row => publicAttachment(row)) });
  });
  api.post("/conversations/:id/attachments", serializeUpload, express.raw({ type: "application/octet-stream", limit: config.maxUploadBytes }), asyncHandler(async (req, res) => {
    ensureStorageCapacity(config);
    const conversationId = param(req, "id");
    const conversation = workspace.getConversation(conversationId);
    if (!conversation) throw new HttpError("Conversation not found", 404);
    if (!Buffer.isBuffer(req.body) || req.body.length === 0) throw new HttpError("Non-empty application/octet-stream body required");
    const uploadOperationId = asString(req.get("x-upload-operation-id"));
    if (uploadOperationId && !/^[a-zA-Z0-9-]{8,120}$/.test(uploadOperationId)) throw new HttpError("Invalid upload operation ID");
    if (uploadOperationId) {
      const existing = db.get<{ id:string; conversation_id:string; original_name:string; mime_type:string; byte_size:number; sha256:string }>("SELECT id,conversation_id,original_name,mime_type,byte_size,sha256 FROM attachments WHERE conversation_id=? AND upload_operation_id=?", conversationId, uploadOperationId);
      if (existing) { res.json({ attachment: publicAttachment(existing) }); return; }
    }
    const usage = db.get<{ count: number; bytes: number }>("SELECT COUNT(*) AS count, COALESCE(SUM(byte_size),0) AS bytes FROM attachments WHERE conversation_id=?", conversationId);
    if ((usage?.count ?? 0) >= 100 || (usage?.bytes ?? 0) + req.body.length > 200 * 1024 * 1024) throw new HttpError("Conversation attachment limit reached (200 MB or 100 files)", 413);
    const originalName = safeFilename(req.get("x-file-name") ?? "attachment.bin");
    const mimeType = validateAttachment(originalName, req.get("x-content-type") ?? "application/octet-stream", req.body);
    const id = randomUUID(); const storedName = `${id}${path.extname(originalName).toLowerCase()}`;
    const relativeDir = path.join(conversation.projectId, conversationId);
    const directory = path.join(config.uploadDir, relativeDir);
    await mkdir(directory, { recursive: true, mode: 0o700 });
    await writeFile(path.join(directory, storedName), req.body, { mode: 0o600, flag: "wx" });
    const sha256 = createHash("sha256").update(req.body).digest("hex");
    db.run("INSERT INTO attachments (id,conversation_id,original_name,stored_name,mime_type,byte_size,sha256,created_at,upload_operation_id) VALUES (?,?,?,?,?,?,?,?,?)",
      id, conversationId, originalName, path.join(relativeDir, storedName), mimeType, req.body.length, sha256, nowIso(), uploadOperationId ?? null);
    audit(db, "attachment.upload", { userId: req.auth!.userId, targetType: "attachment", targetId: id, ip: req.ip, details: { byteSize: req.body.length } });
    res.status(201).json({ attachment: publicAttachment({ id, conversation_id: conversationId, original_name: originalName, mime_type: mimeType, byte_size: req.body.length, sha256, created_at: nowIso() }) });
  }));
  api.get("/conversations/:id/attachments/:attachmentId/content", asyncHandler(async (req, res) => {
    const conversationId = param(req, "id");
    const attachmentId = param(req, "attachmentId");
    const row = db.get<{ stored_name:string; original_name:string; mime_type:string }>("SELECT stored_name,original_name,mime_type FROM attachments WHERE id=? AND conversation_id=?", attachmentId, conversationId);
    if (!row) throw new HttpError("Attachment not found", 404);
    const filePath = await verifiedAttachmentPath(config.uploadDir, row.stored_name);
    res.setHeader("Cache-Control", "private, max-age=3600");
    res.setHeader("Content-Type", row.mime_type);
    res.setHeader("Content-Disposition", `${row.mime_type === "application/zip" ? "attachment" : "inline"}; filename*=UTF-8''${encodeURIComponent(row.original_name)}`);
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.sendFile(filePath);
  }));
  api.delete("/conversations/:id/attachments/:attachmentId", asyncHandler(async (req, res) => {
    if (workspace.attachmentIsQueued(param(req, "id"), param(req, "attachmentId"))) throw new HttpError("This attachment belongs to a queued message. Cancel that message before deleting it.", 409);
    const row = db.get<{ stored_name: string }>("SELECT stored_name FROM attachments WHERE id=? AND conversation_id=?", param(req, "attachmentId"), param(req, "id"));
    if (!row) throw new HttpError("Attachment not found", 404);
    const filePath = path.resolve(config.uploadDir, row.stored_name);
    if (!isWithin(config.uploadDir, filePath)) throw new HttpError("Invalid attachment path", 400);
    try { const info = await lstat(filePath); if (!info.isFile() || info.isSymbolicLink()) throw new HttpError("Invalid attachment file", 400); const actual = await realpath(filePath); if (!isWithin(config.uploadDir, actual)) throw new HttpError("Invalid attachment path", 400); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
    await unlink(filePath).catch((error: NodeJS.ErrnoException) => { if (error.code !== "ENOENT") throw error; });
    db.run("DELETE FROM attachments WHERE id=?", param(req, "attachmentId"));
    res.status(204).end();
  }));

  api.get("/events", (req, res) => {
    if (sseConnections >= 10) { res.status(429).json({ error: "Too many live connections" }); return; }
    sseConnections += 1;
    res.status(200).set({ "Content-Type": "text/event-stream", "Cache-Control": "no-cache, no-transform", Connection: "keep-alive", "X-Accel-Buffering": "no" });
    res.flushHeaders();
    const scope = req.auth!.projectScope;
    const projectId = scope ? projects.list().find(item => item.slug === scope.projectSlug)?.id ?? "" : null;
    const visible = projectId === null ? undefined : (event: WorkspaceEvent) => scopedEventVisible(event, conversationId => visibleTo(projectId, workspace.getConversation(conversationId)));
    const cleanup = events.attach(res, Number(req.get("last-event-id") ?? 0), () => auth.isSessionValid(req.auth!), visible);
    let closed = false; req.on("close", () => { if (closed) return; closed = true; sseConnections -= 1; cleanup(); });
  });
  app.use("/api", api);

  app.use((error: unknown, req: Request, res: Response, _next: NextFunction) => {
    const status = error instanceof AuthError || error instanceof HttpError ? error.status : (typeof (error as { status?: unknown })?.status === "number" ? (error as { status: number }).status : 500);
    const message = status >= 500 ? "Internal server error" : (error as Error).message;
    if (status >= 500) log("error", "http.error", { method: req.method, path: req.originalUrl.split("?", 1)[0] ?? req.path, status, errorName: error instanceof Error ? error.name : "unknown" });
    audit(db, "http.error", { userId: req.auth?.userId, ip: req.ip, details: { path: req.originalUrl.split("?", 1)[0] ?? req.path, status, message: status >= 500 ? "Internal server error" : message.slice(0, 500) } });
    res.status(status).json({ error: message });
  });
  return app;
}

/** Project-account streams carry account-wide status and events for their own conversations; anything without a conversation stays with the owner. */
function scopedEventVisible(event: WorkspaceEvent, visibleConversation: (id: string) => boolean): boolean {
  if (event.type === "agent.status" || event.type === "quota.updated") return true;
  const data = event.data as { conversationId?: unknown; approval?: { conversationId?: unknown }; conversation?: { id?: unknown } };
  const conversationId = data.conversationId ?? data.approval?.conversationId ?? data.conversation?.id;
  if (typeof conversationId !== "string") return event.type === "agent.error";
  return visibleConversation(conversationId);
}
function param(req: Request, name: string): string { const value = req.params[name]; if (typeof value !== "string") throw new HttpError(`Invalid ${name}`); return value; }
function asString(value: unknown): string | undefined { return typeof value === "string" && value.trim() ? value.trim() : undefined; }
function publicAttachment(row: { id:string; conversation_id:string; original_name:string; mime_type:string; byte_size:number; sha256:string; created_at?:string }) {
  return {
    id: row.id,
    conversationId: row.conversation_id,
    originalName: row.original_name,
    mimeType: row.mime_type,
    byteSize: row.byte_size,
    sha256: row.sha256,
    createdAt: row.created_at,
    contentUrl: `/api/conversations/${encodeURIComponent(row.conversation_id)}/attachments/${encodeURIComponent(row.id)}/content`,
  };
}
const allowedExtensions = new Set([".png", ".jpg", ".jpeg", ".webp", ".pdf", ".txt", ".md", ".markdown", ".json", ".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".py", ".go", ".rs", ".java", ".c", ".h", ".hpp", ".css", ".html", ".xml", ".yaml", ".yml", ".toml", ".sh", ".sql", ".csv", ".mp3", ".wav", ".m4a", ".aac", ".flac", ".ogg", ".opus", ".webm", ".zip"]);
const imageMimeByExtension: Record<string, string> = { ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".webp": "image/webp" };
const audioFormats: Record<string, { mime: string; suppliedMimes: string[]; signature: (body: Buffer) => boolean }> = {
  ".mp3": { mime: "audio/mpeg", suppliedMimes: ["audio/mpeg", "audio/mp3"], signature: body => body.subarray(0, 3).toString("ascii") === "ID3" || (body[0] === 0xff && ((body[1] ?? 0) & 0xe0) === 0xe0) },
  ".wav": { mime: "audio/wav", suppliedMimes: ["audio/wav", "audio/wave", "audio/x-wav"], signature: body => body.subarray(0, 4).toString("ascii") === "RIFF" && body.subarray(8, 12).toString("ascii") === "WAVE" },
  ".m4a": { mime: "audio/mp4", suppliedMimes: ["audio/mp4", "audio/m4a", "audio/x-m4a"], signature: body => body.subarray(4, 8).toString("ascii") === "ftyp" },
  ".aac": { mime: "audio/aac", suppliedMimes: ["audio/aac", "audio/x-aac"], signature: body => body[0] === 0xff && ((body[1] ?? 0) & 0xf6) === 0xf0 },
  ".flac": { mime: "audio/flac", suppliedMimes: ["audio/flac", "audio/x-flac"], signature: body => body.subarray(0, 4).toString("ascii") === "fLaC" },
  ".ogg": { mime: "audio/ogg", suppliedMimes: ["audio/ogg", "application/ogg"], signature: body => body.subarray(0, 4).toString("ascii") === "OggS" },
  ".opus": { mime: "audio/opus", suppliedMimes: ["audio/opus", "audio/ogg", "application/ogg"], signature: body => body.subarray(0, 4).toString("ascii") === "OggS" && body.subarray(0, 96).includes(Buffer.from("OpusHead")) },
  ".webm": { mime: "audio/webm", suppliedMimes: ["audio/webm"], signature: body => body.subarray(0, 4).equals(Buffer.from([0x1a, 0x45, 0xdf, 0xa3])) },
};
export function safeFilename(value: string): string { let decoded: string; try { decoded = decodeURIComponent(value); } catch { throw new HttpError("Invalid attachment filename"); } const name = path.basename(decoded).replace(/[\u0000-\u001f<>:"/\\|?*]/g, "_").trim().slice(0, 255); if (!name || name === "." || name === "..") throw new HttpError("Invalid attachment filename"); return name; }
export function validateAttachment(name: string, suppliedMime: string, body: Buffer): string {
  const extension = path.extname(name).toLowerCase();
  if (!allowedExtensions.has(extension)) throw new HttpError("This attachment type is not supported", 415);
  const normalizedMime = suppliedMime.toLowerCase().split(";", 1)[0]!.trim();
  if (extension === ".zip") {
    if (!["application/zip", "application/x-zip-compressed", "application/octet-stream"].includes(normalizedMime)) throw new HttpError("Attachment MIME type does not match its filename", 415);
    // Check the file signature only; archives stay opaque and are never extracted on upload.
    const signature = body.subarray(0, 4);
    const regularZip = body.length >= 30 && signature.equals(Buffer.from([0x50, 0x4b, 0x03, 0x04]));
    const emptyZip = body.length >= 22 && signature.equals(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
    if (!regularZip && !emptyZip) throw new HttpError("Attachment content does not match its filename", 415);
    return "application/zip";
  }
  const audio = audioFormats[extension];
  if (audio) {
    if (normalizedMime !== "application/octet-stream" && !audio.suppliedMimes.includes(normalizedMime)) throw new HttpError("Attachment MIME type does not match its filename", 415);
    if (!audio.signature(body)) throw new HttpError("Attachment content does not match its filename", 415);
    return audio.mime;
  }
  const imageMime = imageMimeByExtension[extension];
  if (imageMime && normalizedMime !== imageMime) throw new HttpError("Attachment MIME type does not match its filename", 415);
  const signatureOk = extension === ".png"
    ? body.subarray(0, 8).equals(Buffer.from([137,80,78,71,13,10,26,10]))
    : [".jpg", ".jpeg"].includes(extension)
      ? body[0] === 0xff && body[1] === 0xd8 && body[2] === 0xff
      : extension === ".webp"
        ? body.subarray(0, 4).toString() === "RIFF" && body.subarray(8, 12).toString() === "WEBP"
        : extension === ".pdf"
          ? body.subarray(0, 5).toString() === "%PDF-"
          : true;
  if (!signatureOk) throw new HttpError("Attachment content does not match its filename", 415);
  if (!imageMime && extension !== ".pdf") {
    if (body.includes(0)) throw new HttpError("Text attachments may not contain binary data", 415);
    let text: string;
    try { text = new TextDecoder("utf-8", { fatal: true }).decode(body); }
    catch { throw new HttpError("Text attachment must be valid UTF-8", 415); }
    if (extension === ".json") try { JSON.parse(text); } catch { throw new HttpError("JSON attachment is invalid", 415); }
  }
  if (!imageMime && !(/^text\//.test(normalizedMime) || normalizedMime === "application/json" || normalizedMime === "application/pdf" || normalizedMime === "application/octet-stream")) throw new HttpError("Attachment MIME type is not supported", 415);
  return imageMime ?? (extension === ".pdf" ? "application/pdf" : extension === ".json" ? "application/json" : "text/plain");
}
function isWithin(root: string, target: string): boolean { const relative = path.relative(path.resolve(root), target); return relative !== "" && !relative.startsWith(`..${path.sep}`) && relative !== ".." && !path.isAbsolute(relative); }
async function verifiedAttachmentPath(uploadDir: string, storedName: string): Promise<string> {
  const filePath = path.resolve(uploadDir, storedName);
  if (!isWithin(uploadDir, filePath)) throw new HttpError("Invalid attachment path", 400);
  let info;
  try { info = await lstat(filePath); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") throw new HttpError("Attachment file is unavailable", 404); throw error; }
  if (!info.isFile() || info.isSymbolicLink()) throw new HttpError("Invalid attachment file", 400);
  const actual = await realpath(filePath);
  if (!isWithin(uploadDir, actual)) throw new HttpError("Invalid attachment path", 400);
  return actual;
}
function attachmentRows(db: AppDatabase, uploadDir: string, conversationId: string, ids: unknown): Array<{ id: string; originalName: string; mimeType: string; storedPath: string }> { if (ids === undefined) return []; if (!Array.isArray(ids) || ids.some((id) => typeof id !== "string") || ids.length > 20) throw new HttpError("Invalid attachment selection"); const unique = [...new Set(ids)]; if (!unique.length) return []; const placeholders = unique.map(() => "?").join(","); const rows = db.all<{ id: string; original_name: string; mime_type: string; stored_name: string }>(`SELECT id,original_name,mime_type,stored_name FROM attachments WHERE conversation_id=? AND id IN (${placeholders})`, conversationId, ...unique); if (rows.length !== unique.length) throw new HttpError("One or more attachments are unavailable", 404); return rows.map((row) => { const storedPath = path.resolve(uploadDir, row.stored_name); if (!isWithin(uploadDir, storedPath)) throw new HttpError("Invalid attachment path", 400); let actual: string; try { const info = lstatSync(storedPath); if (!info.isFile() || info.isSymbolicLink()) throw new Error("not regular"); actual = realpathSync(storedPath); } catch { throw new HttpError("Attachment file is unavailable", 404); } if (!isWithin(uploadDir, actual)) throw new HttpError("Invalid attachment path", 400); return { id: row.id, originalName: row.original_name, mimeType: row.mime_type, storedPath: actual }; }); }
function asyncHandler(handler: (req: Request, res: Response, next: NextFunction) => Promise<unknown>) { return (req: Request, res: Response, next: NextFunction) => { void handler(req, res, next).catch(next); }; }
function safeJson(value: string | null): unknown { if (!value) return null; try { return JSON.parse(value); } catch { return null; } }
function storageStatus(config: AppConfig): { healthy: boolean; freeBytes: number | null; totalBytes: number | null; minimumFreeBytes: number } {
  const minimumFreeBytes = config.minFreeDiskBytes ?? 512 * 1024 * 1024;
  try {
    let target = path.resolve(config.databasePath ?? ".");
    while (!existsSync(target)) { const parent = path.dirname(target); if (parent === target) break; target = parent; }
    const info = statfsSync(target, { bigint: true });
    const freeBytes = Number(info.bavail * info.bsize), totalBytes = Number(info.blocks * info.bsize);
    return { healthy: freeBytes >= minimumFreeBytes, freeBytes, totalBytes, minimumFreeBytes };
  } catch { return { healthy: false, freeBytes: null, totalBytes: null, minimumFreeBytes }; }
}
function ensureStorageCapacity(config: AppConfig): void { if (!storageStatus(config).healthy) throw new HttpError("Workspace storage is below its safe free-space threshold. Free or expand storage before starting new work.", 507); }
