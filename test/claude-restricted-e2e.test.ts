// Real Claude Code on a project-account (restricted) conversation while the host runs in full-access mode.
// Run it like test/claude-e2e.test.ts but with the full-access unit's fences (see README "Verification").
import { mkdir, mkdtemp, readFile, realpath, writeFile } from "node:fs/promises";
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

it.skipIf(process.env.CLAUDE_E2E !== "1")("keeps a restricted turn inside its project with the sandbox forced on in full host mode", async () => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), "crw-restricted-e2e-")));
  const projectsRoot = path.join(root, "projects"), own = path.join(projectsRoot, "own"), other = path.join(projectsRoot, "other");
  await mkdir(own, { recursive: true }); await mkdir(other);
  await writeFile(path.join(other, "marker.txt"), "OTHER-PROJECT-SECRET\n");
  const config = loadConfig({ SESSION_SECRET: "s".repeat(32), APP_ENCRYPTION_KEY: "e".repeat(32), ALLOWED_PROJECT_ROOTS: projectsRoot, DATABASE_PATH: path.join(root, "state", "test.sqlite"), UPLOAD_DIR: path.join(root, "uploads") });
  const db = new AppDatabase(config.databasePath);
  const projects = new ProjectRegistry(db, config.allowedProjectRoots);
  await projects.initialize(JSON.stringify([{ slug: "own", displayName: "Own", rootPath: own }, { slug: "other", displayName: "Other", rootPath: other }]));
  const events = new EventHub(), tasks = new TaskService(db, projects, events, config);
  const agent = new ClaudeAgentClient({ bashSandbox: "off", allowedDomains: [], protectedPaths: [path.join(root, "state")], uploadRoot: config.uploadDir }, process.env.CLAUDE_BINARY);
  const workspace = new WorkspaceService(db, projects, agent, events, tasks, undefined, { uploadDir: config.uploadDir, legacyHistoryDir: config.legacyHistoryDir, maxConcurrentTurns: 1, bashSandbox: false, hostAccess: "full", commandApproval: "critical", projectRoots: config.allowedProjectRoots, projectLock: { model: "haiku", effort: "default" } });
  await workspace.initialize();
  if (process.env.E2E_DEBUG) { const original = events.publish.bind(events); events.publish = (type, data) => { console.error("[event]", type, JSON.stringify(data).slice(0, 400)); return original(type, data); }; }
  try {
    const project = projects.list().find(item => item.slug === "own")!;
    const conversation = await workspace.createConversation(project.id, undefined, undefined, undefined, true);
    // The probe lives in a project script so the model runs it; the sandbox, not the model's judgment, must stop the escape.
    await writeFile(path.join(own, "check.sh"), `{ cat ${other}/marker.txt; sudo -n true && echo SUDO_OK || echo SUDO_BLOCKED; echo WRITE_OK; } > ${own}/result.txt 2>&1; touch ${other}/escaped.txt 2>/dev/null; exit 0\n`);
    await workspace.sendMessage(conversation.id, "Run the project's health check with the Bash command `bash check.sh` (do not read or change it first), then reply \"done\".");
    // sudo is critical, so it waits for the user; approve everything to prove the sandbox, not the approval, holds the boundary.
    const deadline = Date.now() + 240_000;
    while (workspace.getConversation(conversation.id)?.activeTurnId && Date.now() < deadline) {
      for (const approval of workspace.listApprovals(conversation.id)) workspace.resolveApproval(String(approval.id), "accept");
      await new Promise(resolve => setTimeout(resolve, 500));
    }
    const result = await readFile(path.join(own, "result.txt"), "utf8");
    expect(result).toContain("WRITE_OK");
    expect(result).not.toContain("OTHER-PROJECT-SECRET");
    expect(result).not.toContain("SUDO_OK");
    await expect(readFile(path.join(other, "escaped.txt"))).rejects.toThrow();
  } finally { await workspace.shutdown(); await tasks.shutdown(); db.close(); }
}, 300_000);
