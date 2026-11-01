import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import express from "express";
import { randomBytes, randomUUID } from "node:crypto";
import { AppDatabase, nowIso } from "../server/db/database.js";
import { loadConfig } from "../server/config.js";
import { AuthService } from "../server/auth/service.js";
import { ProjectRegistry } from "../server/projects/registry.js";
import { EventHub } from "../server/services/event-hub.js";
import { ProjectMemoryService } from "../server/services/project-memory.js";
import { TaskService } from "../server/services/tasks.js";
import { WorkspaceService } from "../server/services/workspace.js";
import { createApp } from "../server/app.js";

const playwright = await import(process.env.PLAYWRIGHT_MODULE || "playwright");
const { chromium } = playwright;
const root = await mkdtemp(path.join(tmpdir(), "crw-roadmap-browser-"));
const projectRoot = path.join(root, "project");
await mkdir(projectRoot);
const git = (...args: string[]) => execFileSync("git", ["-C", projectRoot, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
git("init", "-b", "staging"); git("config", "user.name", "Browser Test"); git("config", "user.email", "browser@localhost");
await writeFile(path.join(projectRoot, "app.txt"), "base\n"); git("add", "."); git("commit", "-m", "base");

type FixtureTurn = { id: string; status: string; items: any[]; error?: unknown };
class FixtureCodex extends EventEmitter {
  status = "ready";
  failBeforeAcceptance = false;
  sequence = 0;
  responses: any[] = [];
  threadTurns = new Map<string, FixtureTurn[]>();
  calls: Array<{ method: string; params: any }> = [];
  async start() {}
  respond(id: unknown, result: unknown) { this.responses.push({ id, result }); }
  respondError(id: unknown, code: unknown, message?: unknown) { this.responses.push({ id, code, message }); }
  async request(method: string, params: any): Promise<any> {
    this.calls.push({ method, params });
    if (method === "model/list") return { data: [{ id: "fixture", model: "fixture", displayName: "Roadmap fixture", isDefault: true, defaultReasoningEffort: "medium", supportedReasoningEfforts: [{ reasoningEffort: "low" }, { reasoningEffort: "medium" }, { reasoningEffort: "high" }] }], nextCursor: null };
    if (method === "account/rateLimits/read") return { rateLimits: { primary: { usedPercent: 18, windowDurationMins: 300, resetsAt: Math.floor(Date.now() / 1000) + 3600 }, secondary: { usedPercent: 9, windowDurationMins: 10080, resetsAt: Math.floor(Date.now() / 1000) + 86400 } } };
    if (method === "thread/start") { const id = `fixture-thread-${++this.sequence}`; this.threadTurns.set(id, []); return { thread: { id }, model: "fixture", reasoningEffort: "medium" }; }
    if (method === "thread/resume" || method === "thread/archive" || method === "thread/unarchive") return { thread: { id: params.threadId } };
    if (method === "thread/turns/list") {
      const turns = this.threadTurns.get(params.threadId) ?? [];
      const offset = Number(params.cursor ?? 0);
      const descending = [...turns].reverse();
      const data = descending.slice(offset, offset + params.limit);
      return { data, nextCursor: offset + data.length < descending.length ? String(offset + data.length) : null, backwardsCursor: null };
    }
    if (method === "thread/items/list") {
      const entries = [...(this.threadTurns.get(params.threadId) ?? [])].reverse().flatMap(turn => [...turn.items].reverse().map(item => ({ turnId: turn.id, item })));
      return { data: entries.slice(0, params.limit), nextCursor: null, backwardsCursor: null };
    }
    if (method === "thread/read") return { thread: { id: params.threadId, turns: this.threadTurns.get(params.threadId) ?? [] } };
    if (method === "turn/start") {
      if (this.failBeforeAcceptance) throw new Error("Simulated provider outage before acceptance");
      const id = `turn-${++this.sequence}`;
      const turn: FixtureTurn = { id, status: "inProgress", items: [{ id: `user-${id}`, type: "userMessage", clientId: params.clientUserMessageId, content: params.input }] };
      const turns = this.threadTurns.get(params.threadId) ?? []; turns.push(turn); this.threadTurns.set(params.threadId, turns);
      this.emit("notification", { method: "turn/started", params: { threadId: params.threadId, turn } });
      setTimeout(async () => {
        await writeFile(path.join(params.cwd, "app.txt"), `browser change ${this.sequence}\n`);
        const agent = { id: `agent-${id}`, type: "agentMessage", text: "## Verified change\n\nUpdated `app.txt` and finished the requested browser task." };
        turn.items.push(agent); turn.status = "completed";
        this.emit("notification", { method: "item/completed", params: { threadId: params.threadId, turnId: id, item: agent } });
        this.emit("notification", { method: "turn/completed", params: { threadId: params.threadId, turn } });
      }, 120);
      return { turn };
    }
    if (method === "turn/interrupt") return {};
    return {};
  }
}

const password = randomBytes(24).toString("hex");
const config = loadConfig({ SESSION_SECRET: randomBytes(32).toString("hex"), APP_ENCRYPTION_KEY: randomBytes(32).toString("hex"), APP_PASSWORD: password, REQUIRE_TOTP: "false", ALLOWED_PROJECT_ROOTS: root, PROJECT_MEMORY_DIR: path.join(root, "memory"), DATABASE_PATH: path.join(root, "test.sqlite"), UPLOAD_DIR: path.join(root, "uploads"), MIN_FREE_DISK_BYTES: "1" });
const db = new AppDatabase(config.databasePath);
const auth = new AuthService(db, config); await auth.bootstrap();
const projects = new ProjectRegistry(db, [root]); await projects.initialize(JSON.stringify([{ slug: "workspace", displayName: "Power workspace", rootPath: projectRoot, defaultBranch: "staging" }]));
const project = projects.list()[0]!;
const events = new EventHub(), codex = new FixtureCodex(), tasks = new TaskService(db, projects, events, config), memory = new ProjectMemoryService(db, projects, config.memoryDir!);
const workspace = new WorkspaceService(db, projects, codex as any, events, tasks, "user", memory, 80);
await workspace.initialize();
const primary = await workspace.createConversation(project.id, "Long-running workspace", undefined, undefined);
db.run("UPDATE conversations SET codex_thread_id=?,updated_at=? WHERE id=?", "large-thread", "2026-12-31T23:59:59.000Z", primary.id);
codex.threadTurns.set("large-thread", Array.from({ length: 5000 }, (_, index) => ({ id: `history-turn-${index}`, status: "completed", items: [{ id: `history-user-${index}`, type: "userMessage", clientId: `history-message-${index}`, content: [{ type: "text", text: `Historical request ${index}` }] }, { id: `history-agent-${index}`, type: "agentMessage", text: `Historical result ${index}` }] })));
db.raw.exec("BEGIN IMMEDIATE");
try {
  const stamp = "2026-01-01T00:00:00.000Z";
  for (let index = 0; index < 999; index += 1) db.run("INSERT INTO conversations (id,project_id,title,model,reasoning_effort,status,created_at,updated_at) VALUES (?,?,?,'fixture','medium','idle',?,?)", `bulk-${String(index).padStart(4, "0")}`, project.id, `Bulk conversation ${String(index).padStart(4, "0")}`, stamp, stamp);
  db.raw.exec("COMMIT");
} catch (error) { db.raw.exec("ROLLBACK"); throw error; }

const app = createApp({ config, db, auth, projects, workspace, events });
app.use(express.static("dist/client"));
app.use((req, res) => res.sendFile(path.resolve("dist/client/index.html")));
const server = app.listen(0, "127.0.0.1"); await new Promise(resolve => server.once("listening", resolve));
const origin = `http://127.0.0.1:${(server.address() as any).port}`;
const browser = await chromium.launch({ headless: true });
const page = await browser.newPage({ viewport: { width: 1440, height: 960 } });
page.setDefaultTimeout(30_000);
const runtimeErrors: string[] = [];
page.on("pageerror", (error: Error) => runtimeErrors.push(error.message));
page.on("dialog", (dialog: any) => dialog.accept());
await mkdir("data/roadmap-verification", { recursive: true });

try {
  await page.goto(origin);
  await page.getByLabel("Password", { exact: true }).fill(password);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await page.getByRole("button", { name: /^Long-running workspace/ }).click();
  await page.locator(".feed-card").first().waitFor();
  assert.match(new URL(page.url()).pathname, /^\/projects\/[^/]+\/conversations\//);
  assert.equal(await page.locator(".thread-row").count(), 100, "sidebar should render only the first conversation page");
  assert.equal(await page.locator(".feed-card").count(), 100, "history should load only 50 turns / 100 items initially");
  assert.ok(await page.locator("*").count() < 2500, "large history should keep the DOM bounded");
  assert.equal(codex.calls.filter(call => call.method === "thread/turns/list").at(-1)?.params.limit, 50);
  await page.getByRole("button", { name: "Load earlier history" }).click();
  await page.getByText("Historical request 4900", { exact: true }).waitFor();
  assert.equal(await page.locator(".feed-card").count(), 200);

  const search = page.getByRole("searchbox", { name: "Search conversations" });
  await search.fill("Bulk conversation 0001");
  await page.getByRole("button", { name: /^Bulk conversation 0001/ }).waitFor();
  await page.getByRole("button", { name: /^Bulk conversation 0001/ }).click();
  assert.match(new URL(page.url()).pathname, /bulk-0001$/);
  await page.goBack();
  await page.getByRole("heading", { name: "Long-running workspace" }).waitFor();

  await page.getByRole("button", { name: /^Bulk conversation 0001/ }).click();
  await page.getByRole("button", { name: "Archive Bulk conversation 0001", exact: true }).click();
  await page.getByRole("button", { name: "Archive", exact: true }).click();
  assert.match(new URL(page.url()).pathname, /\/archive$/);
  await page.getByRole("button", { name: "Restore Bulk conversation 0001", exact: true }).waitFor();
  await page.getByRole("button", { name: "Restore Bulk conversation 0001", exact: true }).click();
  await page.getByRole("heading", { name: "Bulk conversation 0001" }).waitFor();
  await page.getByRole("button", { name: /^Long-running workspace/ }).click();

  const composer = page.getByRole("textbox", { name: "Message Codex" });
  await composer.fill("Draft survives a route reload");
  await page.reload();
  await page.getByRole("heading", { name: "Long-running workspace" }).waitFor();
  assert.equal(await composer.inputValue(), "Draft survives a route reload");

  await page.getByRole("button", { name: /New project/ }).click();
  await page.getByRole("dialog", { name: "Create a project" }).waitFor();
  for (let index = 0; index < 8; index += 1) { await page.keyboard.press("Tab"); assert.ok(await page.evaluate(() => Boolean(document.activeElement?.closest('[role="dialog"]'))), "focus escaped the modal"); }
  await page.keyboard.press("Escape");
  await page.getByRole("dialog", { name: "Create a project" }).waitFor({ state: "detached" });

  codex.failBeforeAcceptance = true;
  await composer.fill("Apply marker ORCHID and verify the attachment");
  await page.locator('input[type="file"]').setInputFiles({ name: "roadmap-note.txt", mimeType: "text/plain", buffer: Buffer.from("roadmap browser attachment") });
  await page.getByRole("button", { name: "Send ↑" }).click();
  await page.getByRole("alert").waitFor();
  assert.equal(db.get<{ count: number }>("SELECT count(*) AS count FROM attachments WHERE conversation_id=?", primary.id)!.count, 1);
  await page.getByRole("alert").click();
  codex.failBeforeAcceptance = false;
  await page.getByRole("button", { name: "Send ↑" }).click();
  await page.getByRole("heading", { name: "Verified change" }).waitFor();
  assert.equal(db.get<{ count: number }>("SELECT count(*) AS count FROM attachments WHERE conversation_id=?", primary.id)!.count, 1, "retry duplicated the upload");
  assert.equal(codex.calls.filter(call => call.method === "turn/start").length, 2, "one failed pre-acceptance attempt plus one accepted attempt expected");
  assert.match(await readFile(path.join(projectRoot, "app.txt"), "utf8"), /^browser change/);

  const originalTask = tasks.list(primary.id)[0]!;
  assert.equal(originalTask.status, "completed");
  assert.equal(originalTask.worktreePath, projectRoot);

  const activityItems = [
    { id: "web-visible", type: "webSearch", status: "completed", action: { type: "search", query: "workspace roadmap" } },
    { id: "mcp-visible", type: "mcpToolCall", server: "files", tool: "inspect", status: "completed", arguments: {}, result: { content: [{ type: "text", text: "done" }] } },
    { id: "agent-visible", type: "collabAgentToolCall", tool: "spawnAgent", status: "completed", senderThreadId: "large-thread", receiverThreadIds: ["child"], prompt: "Inspect UI", agentsStates: {} },
  ];
  for (const item of activityItems) events.publish("codex.event", { conversationId: primary.id, method: "item/completed", params: { turnId: "activity-turn", item } });
  await page.getByRole("button", { name: /Web search/ }).waitFor();
  assert.equal(await page.getByRole("button", { name: /files · inspect/ }).count(), 1);
  assert.equal(await page.getByRole("button", { name: /Agent · spawnAgent/ }).count(), 1);

  db.run("UPDATE conversations SET active_turn_id=?,status='active' WHERE id=?", "approval-turn", primary.id);
  codex.emit("serverRequest", { id: 91, method: "item/commandExecution/requestApproval", params: { threadId: "large-thread", turnId: "approval-turn", command: "node verify.js", availableDecisions: ["accept", "cancel"] } });
  await page.getByRole("button", { name: /^Bulk conversation 0998/ }).click();
  await page.getByRole("button", { name: "1 items need attention" }).click();
  const attention = page.getByRole("dialog", { name: "Needs your attention" });
  await attention.waitFor();
  assert.deepEqual(await attention.locator(".approval-actions button").allTextContents(), ["Allow once", "Cancel"]);
  await attention.getByRole("button", { name: "Cancel", exact: true }).click();
  assert.deepEqual(codex.responses.at(-1), { id: 91, result: { decision: "cancel" } });
  await attention.getByRole("button", { name: "Close dialog" }).click();
  db.run("UPDATE conversations SET active_turn_id=NULL,status='idle' WHERE id=?", primary.id);
  await page.getByRole("button", { name: /^Long-running workspace/ }).click();

  await page.getByRole("button", { name: "Project knowledge" }).click();
  const knowledge = page.getByRole("dialog", { name: "Project knowledge" });
  await knowledge.getByText(/Memory revision/).waitFor();
  assert.ok(await knowledge.getByRole("button", { name: /runs\// }).count());
  await knowledge.getByRole("button", { name: "Close dialog" }).click();

  codex.emit("notification", { method: "thread/tokenUsage/updated", params: { threadId: "large-thread", turnId: "last", tokenUsage: { last: { totalTokens: 85 }, modelContextWindow: 100 } } });
  await page.getByText("This conversation is getting full.", { exact: true }).waitFor();
  codex.emit("notification", { method: "thread/compacted", params: { threadId: "large-thread" } });
  await page.getByText("Codex compacted this conversation.", { exact: true }).waitFor();
  codex.emit("notification", { method: "error", params: { threadId: "large-thread", error: { message: "Context window reached", codexErrorInfo: "contextWindowExceeded" } } });
  await page.getByText("This conversation reached its context limit.", { exact: true }).waitFor();
  await composer.fill("Carry this unsent draft into the fresh conversation");
  await page.getByRole("button", { name: "Continue in new conversation" }).click();
  await page.getByRole("heading", { name: "Continue: Long-running workspace" }).waitFor();
  const successor = workspace.getConversation(primary.id)?.successorConversationId;
  assert.ok(successor);
  assert.equal(workspace.getConversation(successor!)?.predecessorConversationId, primary.id);
  assert.equal(workspace.getConversation(successor!)?.codexThreadId, null, "opening a handoff should not execute a turn");
  assert.equal(await composer.inputValue(), "Carry this unsent draft into the fresh conversation");
  await composer.fill("Continue with marker ORCHID from saved project context");
  await page.getByRole("button", { name: "Send ↑" }).click();
  await page.getByText("Ready to review", { exact: true }).waitFor();
  const freshThreadStart = codex.calls.filter(call => call.method === "thread/start").at(-1)!;
  assert.match(freshThreadStart.params.developerInstructions, /Conversation handoff/);
  assert.match(freshThreadStart.params.developerInstructions, /ORCHID/);
  const handoff = workspace.getConversation(successor!)!.handoffId!;
  assert.match(await readFile(path.join(config.memoryDir!, project.id, "handoffs", `${handoff}.md`), "utf8"), /ORCHID/);

  await page.setViewportSize({ width: 390, height: 500 });
  const geometry = await page.evaluate(() => { const feed = document.querySelector(".feed")!.getBoundingClientRect(); return { width: document.documentElement.scrollWidth, viewportWidth: innerWidth, pageHeight: document.documentElement.scrollHeight, viewportHeight: innerHeight, feedHeight: feed.height }; });
  assert.ok(geometry.width <= geometry.viewportWidth);
  assert.ok(geometry.pageHeight <= geometry.viewportHeight + 1);
  assert.ok(geometry.feedHeight >= 120, JSON.stringify(geometry));
  await page.screenshot({ path: "data/roadmap-verification/mobile-390x500.png", animations: "disabled" });
  await page.setViewportSize({ width: 1440, height: 960 });
  await page.screenshot({ path: "data/roadmap-verification/desktop-final.png", animations: "disabled", fullPage: false });
  assert.deepEqual(runtimeErrors, []);
  console.log("Passed roadmap browser verification", { conversations: 1000, transcriptItems: 10000, initialSidebarRows: 100, initialTranscriptCards: 100, successor });
} catch (error) {
  await page.screenshot({ path: "data/roadmap-verification/failure.png", animations: "disabled" });
  throw error;
} finally {
  await browser.close();
  server.closeAllConnections();
  await new Promise(resolve => server.close(resolve));
  await tasks.shutdown();
  db.close();
}
