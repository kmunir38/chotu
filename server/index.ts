import "dotenv/config";
import express from "express";
import { createServer } from "node:http";
import { existsSync, mkdirSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { AuthService } from "./auth/service.js";
import type { AgentPolicy } from "./agent/driver.js";
import { ClaudeAgentClient } from "./claude/agent.js";
import { CodexAgentClient } from "./codex/agent.js";
import { loadConfig } from "./config.js";
import { AppDatabase } from "./db/database.js";
import { ProjectRegistry } from "./projects/registry.js";
import { createApp } from "./app.js";
import { EventHub } from "./services/event-hub.js";
import { WorkspaceService } from "./services/workspace.js";
import { TaskService } from "./services/tasks.js";
import { log } from "./services/logger.js";
import { ProjectMemoryService } from "./services/project-memory.js";

async function main() {
  if (typeof process.getuid === "function" && process.getuid() === 0) throw new Error("Chotu must not run as root");
  const config = loadConfig();
  const db = new AppDatabase(config.databasePath);
  const auth = new AuthService(db, config);
  await auth.bootstrap();
  await auth.syncProjectAccount();
  const projects = new ProjectRegistry(db, config.allowedProjectRoots);
  await projects.initialize(config.projectsJson);
  if (config.projectAccount && !projects.list().some(project => project.slug === config.projectAccount!.projectSlug)) log("warn", "auth.project_account_project_missing", { project: config.projectAccount.projectSlug });
  const events = new EventHub();
  const memoryDir = config.memoryDir ?? path.resolve("./data/project-memory");
  // Tools may never read agent credentials, application state, or this service's own code and configuration.
  // The upload root is handled separately: sandboxed commands see only the active conversation's uploads.
  const stateDir = path.dirname(config.databasePath);
  // The service's own CODEX_HOME lives with the application state, so it is protected like the rest of it.
  if (config.agentProvider === "codex") mkdirSync(config.codexHome, { recursive: true, mode: 0o700 });
  const stateEntries = existsSync(stateDir) ? readdirSync(stateDir).map(name => path.join(stateDir, name)).filter(item => !isInside(config.uploadDir, item)) : [];
  const credentialPaths = [".claude", ".claude.json", ".codex", ".ssh", ".aws", ".git-credentials", ".config/gh", ".docker/config.json", ".npmrc"].map(item => path.join(homedir(), item));
  const protectedPaths = [...new Set([...credentialPaths, ...stateEntries, config.databasePath, memoryDir, config.legacyHistoryDir, process.cwd(), "/etc/codex-remote-workspace.env"])]
    .filter(item => !config.allowedProjectRoots.some(root => isInside(root, item)) && !isInside(config.uploadDir, item));
  const policy: AgentPolicy = { bashSandbox: config.claudeBashSandbox, allowedDomains: config.claudeAllowedDomains, protectedPaths, uploadRoot: config.uploadDir };
  const claude = new ClaudeAgentClient(policy, config.claudeExecutable);
  const codex = new CodexAgentClient({ ...policy, codexHome: config.codexHome }, config.codexExecutable);
  // Only the active provider runs turns; the other one only reads history for its existing, now read-only, conversations.
  const [agent, reader] = config.agentProvider === "codex" ? [codex, claude] : [claude, codex];
  const tasks = new TaskService(db, projects, events, config);
  const memory = new ProjectMemoryService(db, projects, memoryDir);
  const workspace = new WorkspaceService(db, projects, agent, events, tasks, memory, { uploadDir: config.uploadDir, legacyHistoryDir: config.legacyHistoryDir, maxConcurrentTurns: config.claudeMaxConcurrentTurns, bashSandbox: config.claudeBashSandbox === "required", commandApproval: config.claudeCommandApproval, hostAccess: config.claudeHostAccess, protectedPaths, contextHandoffPercent: config.contextHandoffPercent ?? 80, projectRoots: config.allowedProjectRoots, historyReaders: { [reader.provider]: reader }, ...(config.projectAccount ? { projectLock: { model: config.projectAccount.model, effort: config.projectAccount.effort } } : {}) });
  const app = createApp({ config, db, auth, projects, workspace, events });

  if (config.production) {
    const clientDir = path.resolve("dist/client");
    app.use(express.static(clientDir, { index: false, maxAge: "1h" }));
    app.use((req, res, next) => {
      if (!["GET", "HEAD"].includes(req.method) || req.path.startsWith("/api/")) { next(); return; }
      res.setHeader("Cache-Control", "no-cache");
      res.sendFile(path.join(clientDir, "index.html"));
    });
  } else {
    const { createServer: createViteServer } = await import("vite");
    const vite = await createViteServer({ server: { middlewareMode: true }, appType: "spa" });
    app.use(vite.middlewares);
  }

  await workspace.initialize();
  const server = createServer(app);
  server.listen(config.port, config.host, () => {
    log("info", "server.listening", { host: config.host, port: config.port });
  });

  let closing = false;
  const shutdown = async (signal: string) => {
    if (closing) return;
    closing = true;
    log("info", "server.shutdown", { signal });
    server.close();
    await workspace.shutdown();
    await tasks.shutdown();
    db.close();
    process.exit(0);
  };
  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
}

function isInside(child: string, parent: string): boolean { const relative = path.relative(parent, child); return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative)); }

main().catch((error) => { log("error", "server.fatal", { error: error instanceof Error ? error.message : String(error) }); process.exit(1); });
