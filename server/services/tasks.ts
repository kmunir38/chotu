import { randomUUID } from "node:crypto";
import type { AppConfig } from "../config.js";
import type { AppDatabase } from "../db/database.js";
import { nowIso } from "../db/database.js";
import type { ProjectRegistry } from "../projects/registry.js";
import type { Project } from "../types.js";
import { audit } from "./audit.js";
import type { EventHub } from "./event-hub.js";

const terminalStates = new Set(["completed", "discarded"]);

type TaskRow = {
  id: string;
  project_id: string;
  conversation_id: string;
  workspace_kind: "project";
  branch: string | null;
  base_branch: string | null;
  base_sha: string;
  worktree_path: string;
  codex_thread_id: string | null;
  status: string;
  validation_results: string | null;
  final_summary: string | null;
  error: string | null;
  created_at: string;
  updated_at: string;
  completed_at: string | null;
};

/**
 * Lightweight turn status metadata. The agent always works in the registered
 * project itself; this service never creates a copy, snapshot, branch, or
 * worktree and never performs validation, preview, apply, or merge actions.
 */
export class TaskService {
  private creating = new Map<string, Promise<ReturnType<typeof mapTask>>>();

  constructor(private db: AppDatabase, private projects: ProjectRegistry, private events: EventHub, _config: AppConfig) {}

  list(conversationId?: string): ReturnType<typeof mapTask>[] {
    const rows = conversationId
      ? this.db.all<TaskRow>("SELECT * FROM project_tasks WHERE conversation_id=? ORDER BY created_at DESC,rowid DESC", conversationId)
      : this.db.all<TaskRow>("SELECT * FROM project_tasks ORDER BY created_at DESC,rowid DESC");
    return rows.map(mapTask);
  }

  get(id: string): ReturnType<typeof mapTask> | null {
    const row = this.row(id);
    return row ? mapTask(row) : null;
  }

  forConversation(conversationId: string): ReturnType<typeof mapTask> | null {
    const row = this.db.get<TaskRow>("SELECT * FROM project_tasks WHERE conversation_id=? ORDER BY created_at DESC,rowid DESC LIMIT 1", conversationId);
    return row ? mapTask(row) : null;
  }

  async ensureWorkspaceForConversation(conversationId: string): Promise<string | null> {
    const row = this.db.get<TaskRow>("SELECT * FROM project_tasks WHERE conversation_id=? ORDER BY created_at DESC,rowid DESC LIMIT 1", conversationId);
    if (!row || terminalStates.has(row.status)) return null;
    return this.projects.ensureCurrent(this.requiredProject(row));
  }

  async ensure(conversationId: string, project: Project): Promise<ReturnType<typeof mapTask>> {
    const pending = this.creating.get(project.id);
    if (pending) {
      try { await pending; } catch { /* Re-check durable state below. */ }
      return this.ensure(conversationId, project);
    }
    const existing = this.forConversation(conversationId);
    if (existing && existing.projectId !== project.id) throw taskError("Conversation does not belong to this project", 409);
    if (existing && !terminalStates.has(existing.status)) return existing;
    const promise = this.createDirectTask(conversationId, project);
    this.creating.set(project.id, promise);
    try { return await promise; }
    finally { if (this.creating.get(project.id) === promise) this.creating.delete(project.id); }
  }

  private async createDirectTask(conversationId: string, project: Project): Promise<ReturnType<typeof mapTask>> {
    const root = await this.projects.ensureCurrent(project);
    const owner = this.db.get<{ project_id: string }>("SELECT project_id FROM conversations WHERE id=?", conversationId);
    if (owner?.project_id !== project.id) throw taskError("Conversation does not belong to this project", 409);
    const id = `task-${randomUUID()}`;
    const now = nowIso();
    this.db.run("INSERT INTO project_tasks (id,project_id,conversation_id,workspace_kind,base_sha,worktree_path,status,created_at,updated_at) VALUES (?,?,?,'project','direct',?,'idle',?,?)",
      id, project.id, conversationId, root, now, now);
    this.publish(id, "task.created", { projectId: project.id, conversationId, workspaceKind: "project" });
    return this.get(id)!;
  }

  async prepareAgent(conversationId: string): Promise<void> {
    const row = this.db.get<TaskRow>("SELECT * FROM project_tasks WHERE conversation_id=? ORDER BY created_at DESC,rowid DESC LIMIT 1", conversationId);
    if (!row || terminalStates.has(row.status)) throw taskError("Direct project task is unavailable", 409);
    await this.projects.ensureCurrent(this.requiredProject(row));
  }

  async reopen(id: string): Promise<ReturnType<typeof mapTask>> {
    const row = this.requiredRow(id);
    return this.ensure(row.conversation_id, this.requiredProject(row));
  }

  setThread(id: string, threadId: string): void {
    this.db.run("UPDATE project_tasks SET codex_thread_id=?,updated_at=? WHERE id=?", threadId, nowIso(), id);
  }

  agentStarted(conversationId: string): void {
    const row = this.latestRow(conversationId);
    if (!row) return;
    this.db.run("UPDATE project_tasks SET status='running',completed_at=NULL,error=NULL,updated_at=? WHERE id=?", nowIso(), row.id);
    this.publish(row.id, "task.agent_started", { conversationId, projectId: row.project_id, status: "running" });
  }

  setSummaryByConversation(conversationId: string, summary: string): void {
    const row = this.latestRow(conversationId);
    if (row) this.db.run("UPDATE project_tasks SET final_summary=?,updated_at=? WHERE id=?", summary.slice(0, 100_000), nowIso(), row.id);
  }

  markAwaiting(conversationId: string): void {
    const row = this.latestRow(conversationId);
    if (row?.status === "running") this.setState(row.id, "awaiting_approval");
  }

  markApprovalResolved(conversationId: string, decision: string, granted = decision.startsWith("accept")): void {
    const row = this.latestRow(conversationId);
    if (row?.status === "awaiting_approval") this.setState(row.id, "running");
    audit(this.db, granted ? "task.approval_granted" : "task.approval_denied", { targetType: "task", targetId: row?.id, details: { decision } });
  }

  markFilesChanged(conversationId: string): void {
    const row = this.latestRow(conversationId);
    if (row) audit(this.db, "task.files_changed", { targetType: "task", targetId: row.id });
  }

  async agentCompleted(conversationId: string, successful: boolean): Promise<void> {
    const row = this.latestRow(conversationId);
    if (!row) return;
    const now = nowIso();
    const status = successful ? "completed" : "failed";
    const error = successful ? null : "Agent turn did not complete successfully";
    this.db.run("UPDATE project_tasks SET status=?,error=?,completed_at=?,updated_at=? WHERE id=?", status, error, successful ? now : null, now, row.id);
    this.publish(row.id, "task.agent_completed", { conversationId, projectId: row.project_id, status, successful, error });
  }

  async shutdown(): Promise<void> {}

  private latestRow(conversationId: string): TaskRow | undefined {
    return this.db.get<TaskRow>("SELECT * FROM project_tasks WHERE conversation_id=? ORDER BY created_at DESC,rowid DESC LIMIT 1", conversationId);
  }

  private row(id: string): TaskRow | undefined { return this.db.get<TaskRow>("SELECT * FROM project_tasks WHERE id=?", id); }
  private requiredRow(id: string): TaskRow { const row = this.row(id); if (!row) throw taskError("Task not found", 404); return row; }
  private requiredProject(row: TaskRow): Project { const project = this.projects.get(row.project_id); if (!project) throw taskError("Task project is unavailable", 409); return project; }

  private setState(id: string, status: string): void {
    const row = this.requiredRow(id);
    this.db.run("UPDATE project_tasks SET status=?,updated_at=? WHERE id=?", status, nowIso(), id);
    this.events.publish("task.updated", { taskId: id, conversationId: row.conversation_id, projectId: row.project_id, status });
  }

  private publish(id: string, action: string, data: Record<string, unknown>): void {
    audit(this.db, action, { targetType: "task", targetId: id, details: data });
    this.events.publish("task.updated", { taskId: id, ...data });
  }
}

function mapTask(row: TaskRow) {
  return {
    id: row.id,
    projectId: row.project_id,
    conversationId: row.conversation_id,
    workspaceKind: "project" as const,
    branch: null,
    baseBranch: null,
    baseSha: row.base_sha,
    worktreePath: row.worktree_path,
    codexThreadId: row.codex_thread_id,
    status: row.status,
    validationResults: [] as Array<{ name: string; status: string; exitCode: number | null }>,
    finalSummary: row.final_summary,
    error: row.error,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    completedAt: row.completed_at,
  };
}

function taskError(message: string, status: number): Error & { status: number } {
  return Object.assign(new Error(message), { status });
}
