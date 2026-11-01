// Real Express, SQLite and SSE with direct project edits; deterministic Codex responses for UI regression checks.
import express from "express";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, writeFile, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { CodexAppServerClient } from "../server/codex/client.js";
import { AppDatabase } from "../server/db/database.js";
import { loadConfig } from "../server/config.js";
import { AuthService } from "../server/auth/service.js";
import { ProjectRegistry } from "../server/projects/registry.js";
import { TaskService } from "../server/services/tasks.js";
import { WorkspaceService } from "../server/services/workspace.js";
import { EventHub } from "../server/services/event-hub.js";
import { createApp } from "../server/app.js";
const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || "playwright");
const root = await mkdtemp(path.join(tmpdir(), "crw-browser-workflow-"));
const projectRoot = path.join(root, "site"); await mkdir(projectRoot);
const git = (...args: string[]) => execFileSync("git", ["-C", projectRoot, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
git("init", "-b", "staging"); git("config", "user.name", "Test"); git("config", "user.email", "test@localhost");
await writeFile(path.join(projectRoot, "app.txt"), "base\n"); git("add", "."); git("commit", "-m", "base");
class FixtureCodex extends EventEmitter {
  status = "ready"; turns: any[] = []; next = 0;
  async start() {} respond() {} respondError() {}
  async request(method: string, params: any): Promise<any> {
    if (method === "model/list") return { data: [{ id: "fixture", model: "fixture", displayName: "Browser test model", isDefault: true, defaultReasoningEffort: "low", supportedReasoningEfforts: [{ reasoningEffort: "low" }] }], nextCursor: null };
    if (method === "account/rateLimits/read") return { rateLimits: {} };
    if (method === "thread/start") return { thread: { id: "fixture-thread" }, model: "fixture", reasoningEffort: "low" };
    if (method === "thread/read") return { thread: { id: "fixture-thread", turns: this.turns } };
    if (method === "turn/start") {
      const id = `turn-${++this.next}`;
      const turn = { id, status: "inProgress", items: [{ id: `user-${id}`, type: "userMessage", content: [{ type: "text", text: params.input[0].text }] }] };
      this.turns.push(turn);
      this.emit("notification", { method: "turn/started", params: { threadId: params.threadId, turn } });
      setTimeout(async () => {
        await writeFile(path.join(params.cwd, "app.txt"), `change ${this.next}\n`);
        const item = { id: `agent-${id}`, type: "agentMessage", text: "## Changes complete\n\nUpdated **app.txt** directly in the project.\n\n- Verified the file\n- Ready for the next prompt\n\n```ts\nconst ready = true;\n```" };
        turn.items.push(item as any); turn.status = "completed";
        this.emit("notification", { method: "item/completed", params: { threadId: params.threadId, item } });
        this.emit("notification", { method: "turn/completed", params: { threadId: params.threadId, turn } });
      }, 250);
      return { turn };
    }
    return {};
  }
}
const password = randomBytes(24).toString("hex");
const config = loadConfig({ SESSION_SECRET: randomBytes(32).toString("hex"), APP_ENCRYPTION_KEY: randomBytes(32).toString("hex"), APP_PASSWORD: password, REQUIRE_TOTP: "false", ALLOWED_PROJECT_ROOTS: root, DATABASE_PATH: path.join(root, "test.sqlite") });
const db = new AppDatabase(config.databasePath), auth = new AuthService(db, config); await auth.bootstrap();
const projects = new ProjectRegistry(db, [root]); await projects.initialize(JSON.stringify([{ slug: "site", displayName: "Website project", rootPath: projectRoot, defaultBranch: "staging" }]));
const events = new EventHub(), codex = process.env.REAL_CODEX === "1" ? new CodexAppServerClient() : new FixtureCodex(), tasks = new TaskService(db, projects, events, config), workspace = new WorkspaceService(db, projects, codex as any, events, tasks);
await workspace.initialize();
const conversation = await workspace.createConversation(projects.list()[0]!.id, "Improve the website", undefined, undefined);
const app = createApp({ config, db, auth, projects, workspace, events }); app.use(express.static("dist/client")); app.use((req, res) => res.sendFile(path.resolve("dist/client/index.html")));
const server = app.listen(0, "127.0.0.1"); await new Promise(resolve => server.once("listening", resolve));
const browser = await chromium.launch({ headless: true }); const page = await browser.newPage({ viewport: { width: 1440, height: 960 } });
page.setDefaultTimeout(120_000);
const errors: string[] = []; page.on("pageerror", (e: Error) => errors.push(e.message)); page.on("dialog", (d: any) => d.accept());
try {
  await page.goto(`http://127.0.0.1:${(server.address() as any).port}`);
  await page.getByLabel("Password", { exact: true }).fill(password); await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await page.getByRole("button", { name: /Improve the website/ }).click();
  const composer = page.getByRole("textbox", { name: "Message Codex" });
  await composer.fill("Write app.txt with exactly change 1 and a trailing newline. Verify the file, then finish. Do not commit. Remember the marker BLUEBIRD for my next message."); await page.getByRole("button", { name: "Send ↑" }).click();
  await page.getByRole("heading", { name: "Changes complete" }).waitFor();
  assert.equal(await readFile(path.join(projectRoot, "app.txt"), "utf8"), "change 1\n");
  const originalThread = workspace.getConversation(conversation.id)!.codexThreadId;
  await composer.fill("Continue in the CURRENT working directory. Write app.txt with exactly change 2 and a trailing newline. Verify it, then finish. Do not commit. Repeat the marker from my first message in your response."); await page.getByRole("button", { name: "Send ↑" }).click();
  await page.getByRole("heading", { name: "Changes complete" }).nth(1).waitFor();
  await mkdir("data/audit-screenshots", { recursive: true });
  await page.screenshot({ path: `data/audit-screenshots/merge-${process.env.EXPECT_BROKEN ? "before" : "after"}.png` });
  if (process.env.EXPECT_BROKEN) { assert.ok(await page.getByRole("alert").count()); console.log("Reproduced after-merge failure:", await page.getByRole("alert").innerText()); }
  else {
    assert.equal(await page.getByRole("alert").count(), 0);
    assert.equal(workspace.getConversation(conversation.id)?.codexThreadId, originalThread);
    assert.equal(tasks.list(conversation.id).length, 2);
    assert.equal(await readFile(path.join(projectRoot, "app.txt"), "utf8"), "change 2\n");
    if (codex instanceof CodexAppServerClient) {
      const history = await workspace.history(conversation.id) as any;
      assert.ok(history.thread.turns.at(-1).items.some((item: any) => item.type === "agentMessage" && item.text.includes("BLUEBIRD")));
    }
    assert.equal(await page.locator(".feed-card.user").count(), 2);
    // A page reload must reopen this conversation with canonical history.
    await page.reload(); await page.getByRole("heading", { name: "Improve the website" }).waitFor();
    await page.locator(".feed-card.user").first().waitFor();
    assert.equal(await page.locator(".feed-card.user").count(), 2);
    if (!(codex instanceof CodexAppServerClient)) {
      assert.equal(await page.locator(".feed-card.agent .markdown h2").count(), 2);
      assert.equal(await page.locator(".feed-card.agent .markdown pre code").count(), 2);
    }
    await page.screenshot({ animations: "disabled", path: "data/audit-screenshots/conversation-verified-desktop.png" });
    await page.setViewportSize({ width: 390, height: 844 });
    await page.locator(".feed").evaluate((feed: HTMLElement) => { feed.scrollTop = feed.scrollHeight; });
    await page.screenshot({ animations: "disabled", path: "data/audit-screenshots/conversation-verified-mobile.png" });
    console.log("Passed: login, direct edit, stream, follow-up in the same project and thread", { realCodex: codex instanceof CodexAppServerClient });
  }
  assert.deepEqual(errors, []);
} catch (error) {
  await page.screenshot({ path: "data/audit-screenshots/workflow-failure.png" });
  throw error;
} finally { await browser.close(); server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); await tasks.shutdown(); if (codex instanceof CodexAppServerClient) await codex.stop(); db.close(); }
