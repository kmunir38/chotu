import express from "express";
import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import path from "node:path";
const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || "playwright");
const streams = new Set();
const app = express();
app.get("/api/events", (req, res) => { res.set({ "Content-Type": "text/event-stream", "Cache-Control": "no-cache" }); res.flushHeaders(); streams.add(res); req.on("close", () => streams.delete(res)); });
app.use(express.static("dist/client"));
app.use((req, res) => res.sendFile(path.resolve("dist/client/index.html")));
const server = app.listen(0, "127.0.0.1"); await new Promise(resolve => server.once("listening", resolve));
const browser = await chromium.launch({ headless: true, executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH });
const origin = `http://127.0.0.1:${server.address().port}`;
const project = { id: "one", slug: "one", displayName: "Website project", rootPath: "/srv/codex/projects/one", defaultBranch: "main" };
const conversation = { id: "conversation", projectId: "one", title: "Improve the customer experience", status: "completed", activeTurnId: null, codexThreadId: "thread", model: "test", reasoningEffort: "high", updatedAt: new Date().toISOString() };
try {
  await mkdir("data/audit-screenshots", { recursive: true });
  for (const width of [1440, 768, 390, 320]) {
    const page = await browser.newPage({ viewport: { width, height: 900 } });
    const errors = []; page.on("pageerror", e => errors.push(e.message));
    await page.route("**/api/**", async route => {
      const path = new URL(route.request().url()).pathname; let body = {};
      if (path === "/api/auth/session") body = { authenticated: true, username: "admin", csrfToken: "test-only", fullyAuthenticated: true, totpEnabled: true };
      else if (path === "/api/projects") body = { projects: [project, { ...project, id: "two", displayName: "Other project" }] };
      else if (path === "/api/models") body = { models: [{ id: "test", model: "test", displayName: "Available Codex model", isDefault: true, defaultReasoningEffort: "high", supportedReasoningEfforts: [{ reasoningEffort: "high" }] }] };
      else if (path === "/api/quota") body = { quota: { fiveHour: width <= 390 ? null : { remainingPercent: 76, usedPercent: 24, resetsAt: 1_789_480_000 }, weekly: { remainingPercent: 88, usedPercent: 12, resetsAt: 1_789_900_000 }, updatedAt: new Date().toISOString() } };
      else if (path === "/api/conversations") body = { conversations: new URL(route.request().url()).searchParams.get("projectId") === "two" ? [] : [conversation, { ...conversation, id: "second", title: "Another conversation" }] };
      else if (path.endsWith("/history")) body = { thread: { turns: [{ items: Array.from({ length: 35 }, (_, i) => ({ id: `item-${i}`, type: i % 3 ? "agentMessage" : "userMessage", text: `Update ${i}: The project changes are saved and verified.\n${"This is a long response used to check transcript scrolling. ".repeat(5)}`, content: [{ text: `Please improve section ${i}.` }] })) }] } };
      else if (path.endsWith("/messages")) { await route.fulfill({ status: 409, contentType: "application/json", body: JSON.stringify({ error: "Simulated busy project" }) }); return; }
      else if (path === "/api/approvals") body = { approvals: [] };
      else if (path === "/api/events") { await route.continue(); return; }
      await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(body) });
    });
    await page.goto(origin);
    if (width <= 800) await page.getByRole("button", { name: "Open projects" }).click();
    await page.locator(".thread-row>button").first().click();
    await page.locator(".feed-card").first().waitFor();
    await page.locator('input[type="file"]').setInputFiles({ name: "voice-note.wav", mimeType: "audio/wav", buffer: Buffer.from("RIFF\0\0\0\0WAVEfmt ") });
    await page.getByRole("button", { name: "View voice-note.wav", exact: true }).click();
    const audioDialog = page.getByRole("dialog", { name: "View voice-note.wav", exact: true });
    assert.equal(await audioDialog.locator("audio").isVisible(), true, `Audio player is hidden at ${width}px`);
    await audioDialog.getByRole("button", { name: "Close attachment", exact: true }).click();
    await page.getByRole("button", { name: "Remove voice-note.wav", exact: true }).click();
    assert.ok((await page.locator('input[type="file"]').getAttribute("accept")).split(",").includes(".zip"));
    await page.locator('input[type="file"]').setInputFiles({ name: "project.ZIP", mimeType: "", buffer: Buffer.concat([Buffer.from([0x50, 0x4b, 0x05, 0x06]), Buffer.alloc(18)]) });
    await page.getByRole("button", { name: "View project.ZIP", exact: true }).click();
    const zipDialog = page.getByRole("dialog", { name: "View project.ZIP", exact: true });
    assert.equal(await zipDialog.locator("iframe").count(), 0);
    assert.equal(await zipDialog.getByRole("link", { name: "Download ZIP ↓" }).getAttribute("download"), "project.ZIP");
    assert.ok((await zipDialog.innerText()).includes("application/zip"));
    await zipDialog.getByRole("button", { name: "Close attachment", exact: true }).click();
    await page.getByRole("button", { name: "Remove project.ZIP", exact: true }).click();
    await page.getByRole("textbox", { name: "Message Codex" }).fill("Preserve my draft if sending fails");
    await page.getByRole("button", { name: "Send ↑" }).click();
    await page.getByRole("alert").waitFor();
    assert.equal(await page.getByRole("textbox", { name: "Message Codex" }).inputValue(), "Preserve my draft if sending fails");
    await page.getByRole("alert").click();
    const modelSelect = page.locator(".model-controls select").nth(0);
    const reasoningSelect = page.locator(".model-controls select").nth(1);
    assert.equal(await modelSelect.isVisible(), true, `Model selection is hidden at ${width}px`);
    assert.equal(await reasoningSelect.isVisible(), true, `Reasoning selection is hidden at ${width}px`);
    const geometry = await page.evaluate(() => {
      const feed = document.querySelector(".feed"), composer = document.querySelector(".composer"), toolbar = document.querySelector(".toolbar"), modelControls = document.querySelector(".model-controls");
      const controls = modelControls.getBoundingClientRect();
      return { scrollWidth: document.documentElement.scrollWidth, width: innerWidth, scrollHeight: document.documentElement.scrollHeight, height: innerHeight, feedBottom: feed.getBoundingClientRect().bottom, composerTop: composer.getBoundingClientRect().top, toolbarBottom: toolbar.getBoundingClientRect().bottom, feedTop: feed.getBoundingClientRect().top, modelControlsLeft: controls.left, modelControlsRight: controls.right };
    });
    assert.ok(geometry.scrollWidth <= geometry.width, JSON.stringify(geometry));
    assert.ok(geometry.scrollHeight <= geometry.height + 1, JSON.stringify(geometry));
    assert.ok(geometry.feedBottom <= geometry.composerTop + 1, JSON.stringify(geometry));
    assert.ok(geometry.toolbarBottom <= geometry.feedTop + 1, JSON.stringify(geometry));
    assert.ok(geometry.modelControlsLeft >= 0 && geometry.modelControlsRight <= geometry.width + 1, JSON.stringify(geometry));
    await page.locator(".feed").evaluate(feed => { feed.scrollTop = 100; });
    await page.getByRole("button", { name: "↓ Latest" }).waitFor();
    const before = await page.locator(".feed").evaluate(feed => feed.scrollTop);
    for (const stream of streams) stream.write(`event: codex.event\ndata: ${JSON.stringify({ conversationId: conversation.id, method: "item/agentMessage/delta", params: { itemId: "live", delta: "New output while reading earlier messages." } })}\n\n`);
    await page.getByText("New output while reading earlier messages.").waitFor({ state: "attached" });
    assert.equal(await page.locator(".feed").evaluate(feed => feed.scrollTop), before);
    await page.getByRole("button", { name: "↓ Latest" }).click();
    await page.locator(".quota-strip").click();
    assert.ok(!(await page.locator(".quota-popover").innerText()).includes("1970"));
    await page.locator(".quota-strip").click();
    await page.screenshot({ path: `data/audit-screenshots/workspace-${width}.png` });
    // Switching chats must retain each unsent draft independently.
    const openThreads = async () => { if (width <= 800) await page.getByRole("button", { name: "Open projects" }).click(); };
    await openThreads(); await page.getByRole("button", { name: /^Another conversation/ }).click();
    assert.equal(await page.getByRole("textbox", { name: "Message Codex" }).inputValue(), "");
    await page.getByRole("textbox", { name: "Message Codex" }).fill("A separate draft");
    await openThreads(); await page.getByRole("button", { name: /^Improve the customer experience/ }).click();
    assert.equal(await page.getByRole("textbox", { name: "Message Codex" }).inputValue(), "Preserve my draft if sending fails");
    await openThreads(); await page.getByRole("button", { name: /^Another conversation/ }).click();
    assert.equal(await page.getByRole("textbox", { name: "Message Codex" }).inputValue(), "A separate draft");
    await page.reload(); await page.getByRole("heading", { name: "Another conversation" }).waitFor();
    assert.deepEqual(errors, []);
    console.log(`Passed viewport ${width}px: layout, failed-send and per-chat drafts, restored selection, reset date, no runtime errors`);
    await page.close();
  }
} finally { await browser.close(); server.close(); }
