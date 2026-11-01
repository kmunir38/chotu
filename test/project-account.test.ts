import { mkdir, mkdtemp, rm } from "node:fs/promises";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createApp } from "../server/app.js";
import { AuthService } from "../server/auth/service.js";
import { ClaudeAgentClient, type QueryFunction } from "../server/claude/agent.js";
import { loadConfig } from "../server/config.js";
import { AppDatabase } from "../server/db/database.js";
import { ProjectRegistry } from "../server/projects/registry.js";
import { EventHub } from "../server/services/event-hub.js";
import { TaskService } from "../server/services/tasks.js";
import { WorkspaceService } from "../server/services/workspace.js";

const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); });

const models = [
  { value: "default", displayName: "Default", description: "", supportsEffort: true, supportedEffortLevels: ["low", "high"] },
  { value: "opus", resolvedModel: "claude-opus-test", displayName: "Opus", description: "", supportsEffort: true, supportedEffortLevels: ["low", "high", "max"] },
  { value: "haiku", displayName: "Haiku", description: "", supportsEffort: false },
];
/** Model discovery only: the probe answers its initialization request and never runs a turn. */
const discoveryOnly: QueryFunction = () => Object.assign((async function* () {})(), { interrupt: async () => undefined, close: () => undefined, initializationResult: async () => ({ models }) }) as never;

const accountEnv = { PROJECT_ACCOUNT_USERNAME: "project-user", PROJECT_ACCOUNT_PASSWORD: "project-account-password", PROJECT_ACCOUNT_PROJECT: "alpha" };

async function setup(extraEnv: Record<string, string> = accountEnv) {
  const root = await mkdtemp(path.join(tmpdir(), "crw-project-account-"));
  cleanup.push(() => rm(root, { recursive: true, force: true }));
  const projectsRoot = path.join(root, "projects");
  await mkdir(path.join(projectsRoot, "alpha"), { recursive: true }); await mkdir(path.join(projectsRoot, "beta"));
  const config = loadConfig({ SESSION_SECRET: "s".repeat(32), APP_ENCRYPTION_KEY: "e".repeat(32), APP_PASSWORD: "owner-password", ALLOWED_PROJECT_ROOTS: projectsRoot, DATABASE_PATH: path.join(root, "state", "app.sqlite"), UPLOAD_DIR: path.join(root, "uploads"), MIN_FREE_DISK_BYTES: "1", ...extraEnv });
  const db = new AppDatabase(config.databasePath);
  cleanup.push(() => db.close());
  const auth = new AuthService(db, config);
  await auth.bootstrap(); await auth.syncProjectAccount();
  const projects = new ProjectRegistry(db, config.allowedProjectRoots);
  await projects.initialize(JSON.stringify(["alpha", "beta"].map(slug => ({ slug, displayName: slug, rootPath: path.join(projectsRoot, slug) }))));
  const events = new EventHub(), tasks = new TaskService(db, projects, events, config);
  cleanup.push(() => tasks.shutdown());
  const agent = new ClaudeAgentClient({ bashSandbox: "off", allowedDomains: [], protectedPaths: [], uploadRoot: config.uploadDir }, undefined, discoveryOnly);
  const workspace = new WorkspaceService(db, projects, agent, events, tasks, undefined, { uploadDir: config.uploadDir, legacyHistoryDir: config.legacyHistoryDir, maxConcurrentTurns: 1, bashSandbox: false, hostAccess: "full", commandApproval: "critical", projectRoots: config.allowedProjectRoots, projectLock: { model: config.projectAccount!.model, effort: config.projectAccount!.effort } });
  const app = createApp({ config, db, auth, projects, workspace, events });
  const server: Server = app.listen(0, "127.0.0.1");
  await new Promise<void>(resolve => server.once("listening", resolve));
  cleanup.push(() => new Promise<void>(resolve => { server.closeAllConnections(); server.close(() => resolve()); }));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const [alpha, beta] = projects.list() as [ReturnType<typeof projects.list>[number], ReturnType<typeof projects.list>[number]];
  return { config, db, auth, workspace, events, origin, alpha, beta };
}

async function signIn(origin: string, username: string, password: string) {
  const response = await fetch(`${origin}/api/auth/login`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ username, password }) });
  const body = await response.json() as Record<string, unknown>;
  const cookie = response.headers.get("set-cookie")?.split(";", 1)[0] ?? "";
  const call = (url: string, init: RequestInit = {}) => fetch(`${origin}${url}`, { ...init, headers: { "Content-Type": "application/json", cookie, "x-csrf-token": String(body.csrfToken), ...init.headers } });
  return { status: response.status, body, call };
}

describe("project account", () => {
  it("signs in without an authenticator and sees only its project, its locked model, and its own conversations", async () => {
    const { workspace, origin, alpha, beta } = await setup();
    const ownerAlpha = await workspace.createConversation(alpha.id, "Owner alpha", undefined, undefined);
    const ownerBeta = await workspace.createConversation(beta.id, "Owner beta", undefined, undefined);

    const owner = await signIn(origin, "admin", "owner-password");
    expect(owner.body).toMatchObject({ fullyAuthenticated: false, projectScope: null });
    const account = await signIn(origin, "project-user", "project-account-password");
    expect(account.status).toBe(200);
    expect(account.body).toMatchObject({ fullyAuthenticated: true, totpEnabled: false, projectScope: { projectId: alpha.id, model: "opus", effort: "max" } });
    expect((await signIn(origin, "project-user", "wrong-password")).status).toBe(401);

    expect(await (await account.call("/api/projects")).json()).toEqual({ projects: [expect.objectContaining({ id: alpha.id })] });
    expect((await account.call(`/api/projects/${beta.id}/knowledge`)).status).toBe(404);
    expect((await account.call("/api/audit")).status).toBe(403);
    expect((await account.call("/api/projects", { method: "POST", body: JSON.stringify({ slug: "gamma", displayName: "Gamma" }) })).status).toBe(403);
    expect((await account.call("/api/auth/totp/enroll", { method: "POST" })).status).toBe(403);
    const listed = await (await account.call("/api/models")).json() as { models: Array<{ model: string; supportedReasoningEfforts: Array<{ reasoningEffort: string }> }> };
    expect(listed.models.map(item => [item.model, item.supportedReasoningEfforts.map(effort => effort.reasoningEffort)])).toEqual([["opus", ["max"]]]);

    expect((await account.call("/api/conversations", { method: "POST", body: JSON.stringify({ projectId: beta.id }) })).status).toBe(404);
    const created = await account.call("/api/conversations", { method: "POST", body: JSON.stringify({ projectId: alpha.id, model: "haiku", reasoningEffort: "low" }) });
    const { conversation } = await created.json() as { conversation: { id: string; restricted: boolean; model: string; reasoningEffort: string } };
    expect(conversation).toMatchObject({ restricted: true, model: "opus", reasoningEffort: "max" });

    const visible = await (await account.call(`/api/conversations?projectId=${beta.id}`)).json() as { conversations: Array<{ id: string }> };
    expect(visible.conversations.map(item => item.id)).toEqual([conversation.id]);
    for (const hidden of [ownerAlpha.id, ownerBeta.id]) {
      expect((await account.call(`/api/conversations/${hidden}`)).status).toBe(404);
      expect((await account.call(`/api/conversations/${hidden}/history`)).status).toBe(404);
      expect((await account.call(`/api/conversations/${hidden}/interrupt`, { method: "POST" })).status).toBe(404);
    }
    expect((await account.call(`/api/conversations/${conversation.id}`)).status).toBe(200);
  });

  it("streams only its own conversations' events", async () => {
    const { workspace, events, origin, alpha } = await setup();
    const ownerAlpha = await workspace.createConversation(alpha.id, "Owner alpha", undefined, undefined);
    const own = await workspace.createConversation(alpha.id, undefined, undefined, undefined, true);
    const account = await signIn(origin, "project-user", "project-account-password");
    const controller = new AbortController();
    const response = await account.call("/api/events", { signal: controller.signal });
    const reader = response.body!.getReader();
    events.publish("agent.event", { conversationId: ownerAlpha.id, method: "item/agentMessage/delta", params: { delta: "owner secret" } });
    events.publish("approval.requested", { approval: { id: "owner-approval", conversationId: ownerAlpha.id } });
    events.publish("task.updated", { taskId: "owner-task" });
    events.publish("agent.event", { conversationId: own.id, method: "item/agentMessage/delta", params: { delta: "own text" } });
    let text = "";
    while (!text.includes("own text")) text += new TextDecoder().decode((await reader.read()).value);
    controller.abort();
    expect(text).not.toContain("owner secret");
    expect(text).not.toContain("owner-approval");
    expect(text).not.toContain("owner-task");
  });

  it("refuses an owner username, rotates sessions on a password change, and loses access when unconfigured", async () => {
    await expect(setup({ ...accountEnv, PROJECT_ACCOUNT_USERNAME: "admin" })).rejects.toThrow("PROJECT_ACCOUNT_USERNAME");
    await expect(setup({ ...accountEnv, PROJECT_ACCOUNT_PASSWORD: "short" })).rejects.toThrow("PROJECT_ACCOUNT_PASSWORD");
    const { config, db, origin } = await setup();
    const account = await signIn(origin, "project-user", "project-account-password");
    expect((await account.call("/api/projects")).status).toBe(200);

    const rotated = new AuthService(db, { ...config, projectAccount: { ...config.projectAccount!, password: "a-new-project-password" } });
    await rotated.syncProjectAccount();
    expect((await account.call("/api/projects")).status).toBe(401);

    const unconfigured = new AuthService(db, { ...config, projectAccount: undefined });
    await unconfigured.syncProjectAccount();
    await expect(unconfigured.login("project-user", "a-new-project-password", undefined, "127.0.0.9", "test")).rejects.toThrow("Invalid credentials");
    expect(db.get<{ role: string }>("SELECT role FROM users WHERE username='project-user'")?.role).toBe("project");
  });
});
