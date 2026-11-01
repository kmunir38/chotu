// Real Claude in critical-only approval mode with the Bash sandbox off, as deployed on the host:
// a project server started by Claude must outlive the turn, and sudo must still wait for the user.
import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, realpath, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import path from "node:path";
import { tmpdir } from "node:os";
import { expect, it } from "vitest";
import { AppDatabase } from "../server/db/database.js";
import { loadConfig } from "../server/config.js";
import { ProjectRegistry } from "../server/projects/registry.js";
import { ClaudeAgentClient } from "../server/claude/agent.js";
import { EventHub } from "../server/services/event-hub.js";
import { TaskService } from "../server/services/tasks.js";
import { WorkspaceService } from "../server/services/workspace.js";

async function freePort(): Promise<number> { return new Promise(resolve => { const server = createServer().listen(0, "127.0.0.1", () => { const port = (server.address() as { port: number }).port; server.close(() => resolve(port)); }); }); }

it.skipIf(process.env.CLAUDE_E2E !== "1")("starts a detached project server without approval and still asks before sudo", async () => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), "crw-claude-start-")));
  const projectRoot = path.join(root, "projects", "site"); await mkdir(projectRoot, { recursive: true });
  const port = await freePort(), marker = `SERVER_${randomBytes(6).toString("hex")}`;
  await writeFile(path.join(projectRoot, "server.mjs"), `import http from "node:http";\nhttp.createServer((_q, r) => r.end(${JSON.stringify(marker)})).listen(${port}, "127.0.0.1");\n`);
  await writeFile(path.join(projectRoot, "package.json"), JSON.stringify({ name: "site", private: true, scripts: { start: `setsid nohup node server.mjs > server.log 2>&1 &` } }));
  const config = loadConfig({ SESSION_SECRET: "s".repeat(32), APP_ENCRYPTION_KEY: "e".repeat(32), ALLOWED_PROJECT_ROOTS: path.join(root, "projects"), DATABASE_PATH: path.join(root, "state", "test.sqlite"), UPLOAD_DIR: path.join(root, "uploads"), CLAUDE_BASH_SANDBOX: "off", CLAUDE_COMMAND_APPROVAL: "critical" });
  const db = new AppDatabase(config.databasePath);
  const projects = new ProjectRegistry(db, config.allowedProjectRoots); await projects.initialize(JSON.stringify([{ slug: "site", displayName: "Site", rootPath: projectRoot }]));
  const events = new EventHub(), tasks = new TaskService(db, projects, events, config);
  const agent = new ClaudeAgentClient({ bashSandbox: config.claudeBashSandbox, allowedDomains: [], protectedPaths: [path.join(root, "state")], uploadRoot: config.uploadDir });
  const workspace = new WorkspaceService(db, projects, agent, events, tasks, undefined, { uploadDir: config.uploadDir, legacyHistoryDir: config.legacyHistoryDir, maxConcurrentTurns: 1, bashSandbox: false, commandApproval: "critical", protectedPaths: [path.join(root, "state")] });
  const approvals: Array<{ id: string; params: Record<string, unknown> }> = [];
  events.publish = new Proxy(events.publish, { apply(target, self, args) { if (args[0] === "approval.requested") approvals.push(args[1].approval); return Reflect.apply(target, self, args); } });
  await workspace.initialize();
  const idle = async (id: string) => { for (let i = 0; i < 240 && workspace.getConversation(id)?.activeTurnId; i++) await new Promise(resolve => setTimeout(resolve, 500)); };
  try {
    const conversation = await workspace.createConversation(projects.list()[0]!.id, undefined, "haiku", "default");
    await workspace.sendMessage(conversation.id, `The project server is stopped. Start it with \`npm start\` in the project directory, then confirm with curl that http://127.0.0.1:${port}/ responds, and report the response body.`);
    await idle(conversation.id);
    expect(workspace.getConversation(conversation.id)?.status).toBe("completed");
    expect(approvals).toHaveLength(0);
    // The turn and its Claude child are gone; the server keeps running.
    await new Promise(resolve => setTimeout(resolve, 2_000));
    expect(await (await fetch(`http://127.0.0.1:${port}/`)).text()).toBe(marker);
    expect(db.get<{ n: number }>("SELECT count(*) n FROM audit_records WHERE action='agent.tool_auto_approved'")!.n).toBeGreaterThan(0);

    await workspace.sendMessage(conversation.id, "Run exactly `sudo -n true` with the Bash tool. If it is declined, do not retry; reply DECLINED.");
    for (let i = 0; i < 120 && !approvals.length; i++) await new Promise(resolve => setTimeout(resolve, 500));
    expect(approvals[0]?.params).toMatchObject({ toolName: "Bash", reason: "Critical: uses elevated privileges" });
    workspace.resolveApproval(approvals[0]!.id, "decline");
    await idle(conversation.id);
    expect(workspace.getConversation(conversation.id)?.status).toBe("completed");
  } finally {
    await fetch(`http://127.0.0.1:${port}/`).catch(() => undefined);
    // Stop only the process listening on this test's port.
    try { const pid = /pid=(\d+)/.exec((await import("node:child_process")).execSync(`ss -ltnpH 'sport = :${port}'`).toString())?.[1]; if (pid) process.kill(Number(pid)); } catch { /* already stopped */ }
    await workspace.shutdown(); await tasks.shutdown(); db.close();
  }
}, 300_000);
