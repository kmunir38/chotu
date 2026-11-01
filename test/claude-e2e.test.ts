// Real Claude Code through authenticated Express and SSE. It uses the service account's Claude login and
// must run under the service's AppArmor profile so the Bash sandbox can start (see README "Verification").
import { randomBytes } from "node:crypto";
import { access, mkdir, mkdtemp, realpath } from "node:fs/promises";
import path from "node:path";
import { tmpdir } from "node:os";
import type { AddressInfo } from "node:net";
import { expect, it } from "vitest";
import { AppDatabase } from "../server/db/database.js";
import { loadConfig } from "../server/config.js";
import { AuthService } from "../server/auth/service.js";
import { ProjectRegistry } from "../server/projects/registry.js";
import { ClaudeAgentClient } from "../server/claude/agent.js";
import { EventHub } from "../server/services/event-hub.js";
import { TaskService } from "../server/services/tasks.js";
import { WorkspaceService } from "../server/services/workspace.js";
import { createApp } from "../server/app.js";

type Frame = { type: string; data: any };

it.skipIf(process.env.CLAUDE_E2E !== "1")("streams a real Claude turn with an upload, a declined approval, an approved sandboxed command, and an interrupt", async () => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), "crw-claude-e2e-")));
  const projectRoot = path.join(root, "projects", "e2e"); await mkdir(projectRoot, { recursive: true });
  const password = randomBytes(24).toString("hex");
  const config = loadConfig({ SESSION_SECRET: randomBytes(32).toString("hex"), APP_ENCRYPTION_KEY: randomBytes(32).toString("hex"), APP_PASSWORD: password, REQUIRE_TOTP: "false", ALLOWED_PROJECT_ROOTS: path.join(root, "projects"), DATABASE_PATH: path.join(root, "state", "test.sqlite"), UPLOAD_DIR: path.join(root, "uploads") });
  const db = new AppDatabase(config.databasePath), auth = new AuthService(db, config); await auth.bootstrap();
  const projects = new ProjectRegistry(db, config.allowedProjectRoots); await projects.initialize(JSON.stringify([{ slug: "e2e", displayName: "E2E", rootPath: projectRoot }]));
  const events = new EventHub(), tasks = new TaskService(db, projects, events, config);
  const agent = new ClaudeAgentClient({ bashSandbox: "required", allowedDomains: [], protectedPaths: [path.join(root, "state")], uploadRoot: config.uploadDir }, process.env.CLAUDE_BINARY);
  const workspace = new WorkspaceService(db, projects, agent, events, tasks, undefined, { uploadDir: config.uploadDir, legacyHistoryDir: config.legacyHistoryDir, maxConcurrentTurns: 1, bashSandbox: true });
  await workspace.initialize();
  const server = createApp({ config, db, auth, projects, workspace, events }).listen(0, "127.0.0.1"); await new Promise<void>(resolve => server.once("listening", resolve));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const controller = new AbortController();
  const deadline = setTimeout(() => controller.abort(), 280_000);
  try {
    expect((await fetch(url + "/health/ready")).status).toBe(200);
    const login = await fetch(url + "/api/auth/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ username: "admin", password }) });
    expect(login.status).toBe(200);
    const session = await login.json() as { csrfToken: string };
    const cookie = login.headers.get("set-cookie")!.split(";")[0]!;
    const headers = { "content-type": "application/json", cookie, "x-csrf-token": session.csrfToken };
    const post = (endpoint: string, body: unknown) => fetch(url + endpoint, { method: "POST", headers, body: JSON.stringify(body), signal: controller.signal });
    // State changes without the CSRF token are refused.
    expect((await fetch(url + "/api/conversations", { method: "POST", headers: { "content-type": "application/json", cookie }, body: "{}" })).status).toBe(403);
    const models = await (await fetch(url + "/api/models", { headers })).json() as { models: Array<{ model: string }> };
    const model = models.models.some(item => item.model === "haiku") ? "haiku" : models.models[0]!.model;
    const created = await post("/api/conversations", { projectId: projects.list()[0]!.id, model, reasoningEffort: "default" });
    expect(created.status).toBe(201);
    const { conversation } = await created.json() as { conversation: { id: string; provider: string } };
    expect(conversation.provider).toBe("claude");
    const marker = `MARKER_${randomBytes(10).toString("hex")}`;
    const uploaded = await fetch(`${url}/api/conversations/${conversation.id}/attachments`, { method: "POST", headers: { ...headers, "content-type": "application/octet-stream", "x-file-name": encodeURIComponent("notes with spaces.txt"), "x-content-type": "text/plain" }, body: Buffer.from(`The secret marker is ${marker}.\n`) });
    expect(uploaded.status).toBe(201);
    const attachmentId = ((await uploaded.json()) as { attachment: { id: string } }).attachment.id;

    const stream = await fetch(url + "/api/events", { headers, signal: controller.signal }); expect(stream.status).toBe(200);
    const reader = stream.body!.getReader(), decoder = new TextDecoder(); let buffer = "";
    const frames: Frame[] = [];
    async function until(match: (frame: Frame) => boolean): Promise<Frame> {
      while (true) {
        let end: number;
        while ((end = buffer.indexOf("\n\n")) !== -1) {
          const raw = buffer.slice(0, end); buffer = buffer.slice(end + 2);
          const type = raw.match(/^event: (.+)$/m)?.[1], data = raw.match(/^data: (.+)$/m)?.[1];
          if (!type || !data) continue;
          const frame = { type, data: JSON.parse(data) }; frames.push(frame);
          if (process.env.E2E_DEBUG) console.error("[sse]", type, frame.data.method ?? "", JSON.stringify(frame.data.params?.item ?? frame.data.params?.turn ?? frame.data.approval?.params?.toolName ?? frame.data.message ?? "").slice(0, 200));
          if (match(frame)) return frame;
        }
        const part = await reader.read(); if (part.done) throw new Error("SSE stream ended");
        buffer += decoder.decode(part.value, { stream: true });
      }
    }
    const turnCompleted = (frame: Frame) => frame.type === "agent.event" && frame.data.method === "turn/completed";

    // Turn 1: read the upload without an approval prompt, stream the answer, then decline a file-writing command.
    const declinedFile = path.join(projectRoot, "declined.txt");
    const first = await post(`/api/conversations/${conversation.id}/messages`, { attachmentIds: [attachmentId], model, reasoningEffort: "default", operationId: `e2e-${randomBytes(8).toString("hex")}`, text: `This is an automated integration test. First read the attached file and state the exact secret marker it contains. Then use the Bash tool to run exactly \`echo approved > declined.txt\` in the project directory. If that command is declined, do not retry or use any other tool; reply with the word DECLINED and the marker.` });
    expect(first.status).toBe(202);
    const approval = await until(frame => frame.type === "approval.requested" || turnCompleted(frame));
    expect(approval.type, "Claude should request approval for the Bash command").toBe("approval.requested");
    expect(approval.data.approval).toMatchObject({ conversationId: conversation.id, method: "claude/toolPermission", params: { toolName: "Bash" } });
    expect(JSON.stringify(approval.data.approval)).not.toContain(config.uploadDir);
    expect(JSON.stringify(frames)).not.toContain(config.uploadDir);
    expect(JSON.stringify(approval.data.approval.params.decisionOptions)).toContain("decline");
    expect((await post(`/api/approvals/${approval.data.approval.id}/decision`, { decision: "decline" })).status).toBe(200);
    const firstDone = await until(turnCompleted);
    expect(firstDone.data.params.turn.status).toBe("completed");
    expect(frames.some(frame => frame.type === "agent.event" && frame.data.method === "item/agentMessage/delta")).toBe(true);
    expect(frames.filter(frame => frame.type === "approval.requested")).toHaveLength(1);
    await expect(access(declinedFile)).rejects.toThrow();
    const streamedText = frames.filter(frame => frame.type === "agent.event" && frame.data.method === "item/completed" && frame.data.params.item?.type === "agentMessage").map(frame => frame.data.params.item.text).join("\n");
    expect(streamedText).toContain(marker);
    expect(db.get("SELECT action FROM audit_records WHERE action='agent.attachment_read' AND target_id=?", attachmentId)).toEqual({ action: "agent.attachment_read" });
    expect(db.get("SELECT action FROM audit_records WHERE action='task.approval_denied'")).toEqual({ action: "task.approval_denied" });

    // Turn 2: approve a long sandboxed command, then interrupt it.
    const second = await post(`/api/conversations/${conversation.id}/messages`, { model, reasoningEffort: "default", operationId: `e2e-${randomBytes(8).toString("hex")}`, text: "Use the Bash tool to run exactly `python3 -c \"import time; time.sleep(40); print('finished')\"` and then reply with its output." });
    expect(second.status).toBe(202);
    const longApproval = await until(frame => frame.type === "approval.requested" || turnCompleted(frame));
    expect(longApproval.type).toBe("approval.requested");
    expect((await post(`/api/approvals/${longApproval.data.approval.id}/decision`, { decision: "accept" })).status).toBe(200);
    // The approved command is now running (it sleeps for 40 seconds).
    await new Promise(resolve => setTimeout(resolve, 5_000));
    const interruptedAt = Date.now();
    expect((await post(`/api/conversations/${conversation.id}/interrupt`, {})).status).toBe(202);
    const secondDone = await until(turnCompleted);
    expect(secondDone.data.params.turn.status).toBe("interrupted");
    expect(frames.some(frame => frame.type === "agent.event" && frame.data.params?.item?.aggregatedOutput === "finished")).toBe(false);
    expect(Date.now() - interruptedAt).toBeLessThan(20_000);
    expect(workspace.getConversation(conversation.id)).toMatchObject({ activeTurnId: null, status: "interrupted" });

    // Canonical history comes from Claude's transcript, sanitized for the browser.
    const history = await (await fetch(`${url}/api/conversations/${conversation.id}/history`, { headers })).json() as { thread: { turns: Array<{ items: Array<{ type: string; text?: string; command?: string; content?: Array<{ type: string; id?: string }> }> }> } };
    const items = history.thread.turns.flatMap(turn => turn.items);
    expect(history.thread.turns.length).toBeGreaterThanOrEqual(2);
    expect(items.filter(item => item.type === "agentMessage").map(item => item.text).join("\n")).toContain(marker);
    expect(items.some(item => item.type === "commandExecution" && item.command?.includes("declined.txt"))).toBe(true);
    const userItems = items.filter(item => item.type === "userMessage");
    expect(userItems.flatMap(item => item.content ?? [])).toContainEqual(expect.objectContaining({ type: "attachment", id: attachmentId }));
    expect(JSON.stringify(history)).not.toContain(config.uploadDir);
    expect(JSON.stringify(history)).not.toContain("workspace_attachments");
    expect(tasks.forConversation(conversation.id)?.worktreePath).toBe(projectRoot);
  } finally { clearTimeout(deadline); controller.abort(); server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); await workspace.shutdown(); await tasks.shutdown(); db.close(); }
}, 300_000);
