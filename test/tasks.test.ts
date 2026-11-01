import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { AppConfig } from "../server/config.js";
import { AppDatabase, nowIso } from "../server/db/database.js";
import { ProjectRegistry } from "../server/projects/registry.js";
import { EventHub } from "../server/services/event-hub.js";
import { TaskService } from "../server/services/tasks.js";

const databases: AppDatabase[] = [];
afterEach(() => { for (const db of databases.splice(0)) db.close(); });

function config(base: string): AppConfig {
  return {
    host: "127.0.0.1", port: 4310, production: false, sessionSecret: "s".repeat(32), encryptionKey: "e".repeat(32),
    adminUsername: "admin", requireTotp: false, sessionTtlMs: 1000, trustProxy: 1,
    databasePath: path.join(base, "test.sqlite"), uploadDir: path.join(base, "uploads"), memoryDir: path.join(base, "memory"),
    maxUploadBytes: 1024, claudeBashSandbox: "required", claudeCommandApproval: "all", claudeHostAccess: "project", claudeMaxConcurrentTurns: 1, claudeAllowedDomains: [], legacyHistoryDir: path.join(base, "codex-history"), allowedProjectRoots: [path.join(base, "projects")], projectsJson: "[]",
  };
}

function insertConversation(db: AppDatabase, id: string, projectId: string): void {
  const now = nowIso();
  db.run("INSERT INTO conversations (id,project_id,title,status,created_at,updated_at) VALUES (?,?,?,'idle',?,?)", id, projectId, id, now, now);
}

async function setup() {
  const base = await mkdtemp(path.join(tmpdir(), "crw-direct-task-"));
  const appConfig = config(base), projectRoot = path.join(appConfig.allowedProjectRoots[0]!, "site");
  await mkdir(projectRoot, { recursive: true });
  await writeFile(path.join(projectRoot, "app.txt"), "base\n");
  const db = new AppDatabase(appConfig.databasePath); databases.push(db);
  const registry = new ProjectRegistry(db, appConfig.allowedProjectRoots);
  await registry.initialize(JSON.stringify([{ slug: "site", displayName: "Site", rootPath: projectRoot, defaultBranch: "main" }]));
  const project = registry.list()[0]!, events = new EventHub(), tasks = new TaskService(db, registry, events, appConfig);
  return { db, project, projectRoot, tasks };
}

describe("TaskService direct project workflow", () => {
  it("always points the agent at the registered directory and changes are immediately integrated", async () => {
    const { db, project, projectRoot, tasks } = await setup();
    insertConversation(db, "conversation-1", project.id);
    const task = await tasks.ensure("conversation-1", project);
    expect(task).toMatchObject({ workspaceKind: "project", worktreePath: projectRoot, branch: null, baseBranch: null, baseSha: "direct" });
    expect(await tasks.ensureWorkspaceForConversation("conversation-1")).toBe(projectRoot);
    await writeFile(path.join(task.worktreePath, "app.txt"), "changed directly\n");
    expect(await readFile(path.join(projectRoot, "app.txt"), "utf8")).toBe("changed directly\n");
  });

  it("does not expose preview, review, validation, apply, discard, or merge operations", async () => {
    const { tasks } = await setup();
    for (const method of ["startPreview", "review", "validate", "apply", "discard", "publicPreviewRoot"]) expect(method in (tasks as any)).toBe(false);
  });

  it("records successful and failed turns without running hidden commands", async () => {
    const { db, project, tasks } = await setup();
    insertConversation(db, "success", project.id); insertConversation(db, "failure", project.id);
    const success = await tasks.ensure("success", project);
    tasks.agentStarted("success"); await tasks.agentCompleted("success", true);
    expect(tasks.get(success.id)).toMatchObject({ status: "completed", validationResults: [] });
    const failure = await tasks.ensure("failure", project);
    tasks.agentStarted("failure"); await tasks.agentCompleted("failure", false);
    expect(tasks.get(failure.id)).toMatchObject({ status: "failed", error: "Agent turn did not complete successfully" });
  });

  it("creates a new status record for a follow-up while reusing the same project root", async () => {
    const { db, project, projectRoot, tasks } = await setup();
    insertConversation(db, "conversation-1", project.id);
    const first = await tasks.ensure("conversation-1", project);
    tasks.agentStarted("conversation-1"); await tasks.agentCompleted("conversation-1", true);
    expect(await tasks.ensureWorkspaceForConversation("conversation-1")).toBeNull();
    const second = await tasks.ensure("conversation-1", project);
    expect(second.id).not.toBe(first.id);
    expect(second.worktreePath).toBe(projectRoot);
    expect(tasks.list("conversation-1")).toHaveLength(2);
  });

  it("allows separate conversations to share direct metadata while turn concurrency is enforced by WorkspaceService", async () => {
    const { db, project, projectRoot, tasks } = await setup();
    insertConversation(db, "conversation-1", project.id); insertConversation(db, "conversation-2", project.id);
    const [first, second] = await Promise.all([tasks.ensure("conversation-1", project), tasks.ensure("conversation-2", project)]);
    expect(first.worktreePath).toBe(projectRoot);
    expect(second.worktreePath).toBe(projectRoot);
  });
});
