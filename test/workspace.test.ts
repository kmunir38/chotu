import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import type { Options, PermissionResult, SDKMessage, SDKUserMessage, SessionMessage } from "@anthropic-ai/claude-agent-sdk";
import { AppDatabase, nowIso } from "../server/db/database.js";
import { ProjectRegistry } from "../server/projects/registry.js";
import { TaskService } from "../server/services/tasks.js";
import { WorkspaceService } from "../server/services/workspace.js";
import { EventHub } from "../server/services/event-hub.js";
import { ProjectMemoryService } from "../server/services/project-memory.js";
import { loadConfig } from "../server/config.js";
import { ClaudeAgentClient, type QueryFunction } from "../server/claude/agent.js";
import { operationUuid } from "../server/claude/history.js";

type Deferred = { promise: Promise<void>; resolve: () => void };
const deferred = (): Deferred => { let resolve!: () => void; const promise = new Promise<void>(done => { resolve = done; }); return { promise, resolve }; };

/** A scripted stand-in for the Agent SDK's streaming `query()`; it records options, prompts, and permission results. */
class FakeRun {
  private out: SDKMessage[] = [];
  private wake: (() => void) | null = null;
  private ended = false;
  interrupted = false;
  closed = false;
  prompts: SDKUserMessage[] = [];
  consumed: string[] = [];
  aborts = new Set<AbortController>();
  constructor(public options: Options, private fake: FakeClaude) {}
  get sessionId(): string { return (this.options.resume ?? this.options.sessionId)!; }
  emit(message: Record<string, unknown>): void { this.out.push({ session_id: this.sessionId, uuid: crypto.randomUUID(), ...message } as SDKMessage); this.wake?.(); }
  text(text: string, id = `msg-${crypto.randomUUID()}`, usage?: Record<string, number>): void {
    this.emit({ type: "assistant", parent_tool_use_id: null, message: { id, role: "assistant", content: [{ type: "text", text }], usage } });
    this.fake.transcript(this.sessionId).push({ type: "assistant", uuid: crypto.randomUUID(), session_id: this.sessionId, parent_tool_use_id: null, parent_agent_id: null, message: { id, content: [{ type: "text", text }] } });
  }
  result(extra: Record<string, unknown> = {}): void { this.emit({ type: "result", subtype: "success", is_error: false, result: "Done.", user_message_uuids: [...this.consumed], queued_turn_count: 0, modelUsage: {}, permission_denials: [], ...extra }); }
  async ask(toolName: string, input: Record<string, unknown>, extra: Record<string, unknown> = {}): Promise<PermissionResult> {
    const controller = new AbortController(); this.aborts.add(controller);
    const result = await this.options.canUseTool!(toolName, input, { signal: controller.signal, toolUseID: `tool-${crypto.randomUUID()}`, requestId: crypto.randomUUID(), ...extra } as never);
    this.fake.decisions.push(result!);
    return result!;
  }
  finish(): void { this.ended = true; this.wake?.(); }
  async interrupt(): Promise<undefined> {
    this.interrupted = true;
    for (const controller of this.aborts) controller.abort();
    this.emit({ type: "result", subtype: "error_during_execution", is_error: true, errors: ["[ede_diagnostic] interrupted"], user_message_uuids: [...this.consumed], modelUsage: {}, permission_denials: [] });
    return undefined;
  }
  close(): void { this.closed = true; this.finish(); }
  async initializationResult() { return { models: this.fake.models, account: {}, commands: [], agents: [], output_style: "default", available_output_styles: [] }; }
  async *messages(): AsyncGenerator<SDKMessage> {
    while (true) {
      if (this.out.length) { yield this.out.shift()!; continue; }
      if (this.ended) return;
      await new Promise<void>(resolve => { this.wake = resolve; }); this.wake = null;
    }
  }
}

class FakeClaude {
  runs: FakeRun[] = [];
  decisions: PermissionResult[] = [];
  transcripts = new Map<string, SessionMessage[]>();
  hold: Deferred | null = null;
  models = [
    { value: "default", resolvedModel: "claude-test", displayName: "Default (recommended)", description: "Test default", supportsEffort: true, supportedEffortLevels: ["low", "high"] },
    { value: "haiku", resolvedModel: "claude-haiku-test", displayName: "Haiku", description: "Fast", supportsEffort: false },
  ];
  /** Runs once per prompt; the default completes immediately. */
  script: (run: FakeRun, prompt: SDKUserMessage) => Promise<void> = async run => { run.text("Done."); run.result(); };
  transcript(sessionId: string): SessionMessage[] { if (!this.transcripts.has(sessionId)) this.transcripts.set(sessionId, []); return this.transcripts.get(sessionId)!; }
  query: QueryFunction = ({ prompt, options }) => {
    const run = new FakeRun(options ?? {}, this);
    if (options?.tools && (options.tools as string[]).length) this.runs.push(run);
    void (async () => {
      for await (const message of prompt) {
        run.prompts.push(message);
        this.transcript(run.sessionId).push({ type: "user", uuid: message.uuid!, session_id: run.sessionId, parent_tool_use_id: null, parent_agent_id: null, message: message.message });
        run.consumed.push(message.uuid!);
        if (message.priority === "next") continue;
        run.emit({ type: "system", subtype: "init", model: "claude-test", cwd: options?.cwd, tools: options?.tools, permissionMode: options?.permissionMode });
        void this.script(run, message);
      }
    })();
    const iterator = run.messages();
    return Object.assign(iterator, { interrupt: () => run.interrupt(), close: () => run.close(), initializationResult: () => run.initializationResult() }) as never;
  };
  sessions = {
    getSessionInfo: async (sessionId: string) => this.transcripts.has(sessionId) ? { sessionId, summary: "", lastModified: 0 } : undefined,
    getSessionMessages: async (sessionId: string) => [...(this.transcripts.get(sessionId) ?? [])],
  };
  get last(): FakeRun { return this.runs.at(-1)!; }
}

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => { for (const close of cleanup.splice(0)) await close(); });
async function setup(options: { maxConcurrentTurns?: number; commandApproval?: "all" | "critical"; fullHostAccess?: boolean; projectLock?: { model: string; effort: string } } = {}) {
  const root = await mkdtemp(path.join(tmpdir(), "crw-workspace-"));
  await mkdir(path.join(root, "one")); await mkdir(path.join(root, "two"));
  const config = loadConfig({ SESSION_SECRET: "s".repeat(32), APP_ENCRYPTION_KEY: "e".repeat(32), ALLOWED_PROJECT_ROOTS: root, DATABASE_PATH: path.join(root, "state", "test.sqlite"), UPLOAD_DIR: path.join(root, "uploads"), PROJECT_MEMORY_DIR: path.join(root, "memory") });
  const db = new AppDatabase(config.databasePath);
  const projects = new ProjectRegistry(db, [root]);
  await projects.initialize(JSON.stringify(["one", "two"].map(slug => ({ slug, displayName: slug, rootPath: path.join(root, slug) }))));
  const fake = new FakeClaude(), events = new EventHub(), tasks = new TaskService(db, projects, events, config);
  const agent = new ClaudeAgentClient({ bashSandbox: options.fullHostAccess ? "off" : "required", allowedDomains: [], protectedPaths: [path.join(root, "state")], uploadRoot: config.uploadDir }, undefined, fake.query, fake.sessions as never);
  const memory = new ProjectMemoryService(db, projects, config.memoryDir!);
  const services = { uploadDir: config.uploadDir, legacyHistoryDir: config.legacyHistoryDir, maxConcurrentTurns: options.maxConcurrentTurns ?? 1, bashSandbox: !options.fullHostAccess, contextHandoffPercent: 80, commandApproval: options.commandApproval ?? "all", protectedPaths: [path.join(root, "state")], projectRoots: [root], ...(options.fullHostAccess ? { hostAccess: "full" as const } : {}), ...(options.projectLock ? { projectLock: options.projectLock } : {}) };
  const workspace = new WorkspaceService(db, projects, agent, events, tasks, memory, services);
  await workspace.initialize();
  cleanup.push(async () => { await workspace.shutdown(); await tasks.shutdown(); db.close(); });
  const restart = async () => { const next = new WorkspaceService(db, projects, agent, events, tasks, memory, services); await next.initialize(); cleanup.push(() => next.shutdown()); return next; };
  return { root, db, projects, fake, tasks, workspace, memory, config, events, restart };
}
const idle = (workspace: WorkspaceService, id: string) => expect.poll(() => workspace.getConversation(id)?.activeTurnId).toBeNull();

it("runs each turn in the project directory with isolated settings, a fail-closed Bash sandbox, and user-reviewed approvals", async () => {
  const { projects, fake, workspace, tasks } = await setup();
  const project = projects.list()[1]!;
  const a = await workspace.createConversation(project.id, undefined, undefined, undefined);
  const b = await workspace.createConversation(project.id, undefined, undefined, undefined);
  const suggestions = [
    { type: "addRules", rules: [{ toolName: "Bash", ruleContent: "npm test *" }], behavior: "allow", destination: "localSettings" },
    { type: "setMode", mode: "bypassPermissions", destination: "session" },
    { type: "addDirectories", directories: ["/"], destination: "session" },
  ];
  fake.script = async run => { await run.ask("Bash", { command: "npm test -- --watch=false" }, { suggestions, title: "Claude wants to run npm test" }); run.text("Finished."); run.result(); };
  process.env.SESSION_SECRET = "must-not-reach-claude";
  await workspace.sendMessage(a.id, "Run the tests");
  delete process.env.SESSION_SECRET;
  const options = fake.last.options;
  expect(options).toMatchObject({ cwd: project.rootPath, permissionMode: "default", settingSources: [], strictMcpConfig: true, mcpServers: {}, plugins: [], includePartialMessages: true, sessionId: expect.any(String) });
  expect(options.resume).toBeUndefined();
  expect(options.sandbox).toMatchObject({ enabled: true, failIfUnavailable: true, autoAllowBashIfSandboxed: false, allowUnsandboxedCommands: false, filesystem: { allowWrite: [project.rootPath] }, network: { allowedDomains: [] } });
  expect(options.settings).toMatchObject({ disableAllHooks: true, permissions: { defaultMode: "default", allow: [] } });
  expect(options.tools).toContain("Bash");
  expect(options.tools).not.toContain("EnterWorktree");
  expect(options.env?.SESSION_SECRET).toBeUndefined();
  expect(options.env?.CLAUDE_CODE_DISABLE_BACKGROUND_TASKS).toBe("1");
  expect(options.allowDangerouslySkipPermissions).toBeUndefined();
  await expect(workspace.sendMessage(b.id, "Concurrent change")).rejects.toThrow("already running");
  expect(tasks.forConversation(a.id)?.worktreePath).toBe(project.rootPath);

  await expect.poll(() => workspace.listApprovals(a.id).length).toBe(1);
  const approval = workspace.listApprovals(a.id)[0] as { id: string; method: string; params: { command: string; title: string; sessionGrants: string[]; decisionOptions: Array<{ token: string }> } };
  expect(approval.method).toBe("claude/toolPermission");
  expect(approval.params).toMatchObject({ command: "npm test -- --watch=false", title: "Claude wants to run npm test", sessionGrants: ["Bash(npm test *)"] });
  expect(approval.params.decisionOptions.map(option => option.token)).toEqual(["decline", "acceptForSession", "accept"]);
  expect(() => workspace.resolveApproval(approval.id, "approved")).toThrow("Invalid approval decision");
  workspace.resolveApproval(approval.id, "decline");
  await expect.poll(() => fake.decisions.at(-1)).toMatchObject({ behavior: "deny" });
  await idle(workspace, a.id);
  expect(workspace.getConversation(a.id)?.status).toBe("completed");
  expect(fake.runs[0]!.closed).toBe(true);
  expect(() => workspace.resolveApproval(approval.id, "accept")).toThrow("no longer pending");

  // "Allow for this conversation" keeps only session-scoped allow rules and carries them into later turns.
  await workspace.sendMessage(a.id, "Run them again");
  await expect.poll(() => workspace.listApprovals(a.id).length).toBe(1);
  workspace.resolveApproval(String(workspace.listApprovals(a.id)[0]!.id), "acceptForSession");
  await expect.poll(() => fake.decisions.at(-1)).toEqual({ behavior: "allow", updatedInput: { command: "npm test -- --watch=false" }, updatedPermissions: [{ type: "addRules", rules: [{ toolName: "Bash", ruleContent: "npm test *" }], behavior: "allow", destination: "session" }] });
  await idle(workspace, a.id);
  expect(fake.last.options.resume).toBe(fake.runs[0]!.options.sessionId);
  fake.script = async run => { run.text("ok"); run.result(); };
  await workspace.sendMessage(a.id, "Third turn");
  expect((fake.last.options.settings as { permissions: { allow: string[] } }).permissions.allow).toEqual(["Bash(npm test *)"]);
  await idle(workspace, a.id);
  // Another conversation does not inherit the grant.
  await workspace.sendMessage(b.id, "Independent turn");
  expect((fake.last.options.settings as { permissions: { allow: string[] } }).permissions.allow).toEqual([]);
});

it("stops a turn on interrupt, expires its pending approval, and rejects late decisions", async () => {
  const { projects, fake, workspace, tasks } = await setup();
  const conversation = await workspace.createConversation(projects.list()[0]!.id, undefined, undefined, undefined);
  fake.script = async run => { const decision = await run.ask("Write", { file_path: "/tmp/elsewhere.txt", content: "x" }); if (decision.behavior === "allow") run.result(); };
  await workspace.sendMessage(conversation.id, "Write outside");
  await expect.poll(() => workspace.listApprovals(conversation.id).length).toBe(1);
  const approval = workspace.listApprovals(conversation.id)[0]!;
  await workspace.interrupt(conversation.id);
  expect(fake.last.interrupted).toBe(true);
  await expect.poll(() => fake.decisions.at(-1)).toMatchObject({ behavior: "deny", interrupt: true });
  await idle(workspace, conversation.id);
  expect(workspace.getConversation(conversation.id)?.status).toBe("interrupted");
  expect(workspace.listApprovals()).toHaveLength(0);
  expect(() => workspace.resolveApproval(String(approval.id), "accept")).toThrow("no longer pending");
  await expect(workspace.interrupt(conversation.id)).rejects.toThrow("No active turn");
  expect(tasks.forConversation(conversation.id)?.status).toBe("failed");
});

it("supplies attachment paths and images, auto-allows reading only the conversation's own uploads, and hides paths in history", async () => {
  const { db, projects, fake, workspace, config } = await setup();
  const project = projects.list()[0]!;
  const conversation = await workspace.createConversation(project.id, undefined, undefined, undefined);
  const directory = path.join(config.uploadDir, project.id, conversation.id);
  await mkdir(directory, { recursive: true });
  const image = path.join(directory, "image-one.png"), audio = path.join(directory, "audio-one.mp3");
  await writeFile(image, Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 1, 2]));
  await writeFile(audio, Buffer.from("ID3audio"));
  const now = nowIso();
  db.run("INSERT INTO attachments (id,conversation_id,original_name,stored_name,mime_type,byte_size,sha256,created_at) VALUES (?,?,?,?,?,?,?,?)", "image-one", conversation.id, "screen.png", path.join(project.id, conversation.id, "image-one.png"), "image/png", 10, "test", now);
  db.run("INSERT INTO attachments (id,conversation_id,original_name,stored_name,mime_type,byte_size,sha256,created_at) VALUES (?,?,?,?,?,?,?,?)", "audio-one", conversation.id, "voice-note.mp3", path.join(project.id, conversation.id, "audio-one.mp3"), "audio/mpeg", 8, "test", now);
  const attachments = [{ id: "image-one", originalName: "screen.png", mimeType: "image/png", storedPath: await realpath(image) }, { id: "audio-one", originalName: "voice-note.mp3", mimeType: "audio/mpeg", storedPath: await realpath(audio) }];
  fake.script = async run => { await run.ask("Read", { file_path: attachments[1]!.storedPath }); await run.ask("Read", { file_path: "/etc/hostname" }); run.result(); };
  await workspace.sendMessage(conversation.id, "Transcribe this recording", undefined, undefined, attachments);
  await expect.poll(() => fake.last.prompts.length).toBe(1);
  const content = fake.last.prompts[0]!.message.content as Array<{ type: string; text?: string; source?: { data: string; media_type: string } }>;
  expect(content[0]!.text).toContain("<workspace_attachments>");
  expect(content[0]!.text).toContain(JSON.stringify(attachments[1]!.storedPath));
  expect(content[1]).toMatchObject({ type: "image", source: { media_type: "image/png", data: Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 1, 2]).toString("base64") } });
  expect(fake.last.options.sandbox?.filesystem).toMatchObject({ allowRead: [await realpath(directory)], denyRead: expect.arrayContaining([config.uploadDir]) });
  await expect.poll(() => workspace.listApprovals(conversation.id).length).toBe(1);
  expect(fake.decisions[0]).toEqual({ behavior: "allow", updatedInput: { file_path: attachments[1]!.storedPath } });
  expect(workspace.listApprovals(conversation.id)[0]!.params).toMatchObject({ toolName: "Read", path: "/etc/hostname" });
  expect(db.get("SELECT target_id FROM audit_records WHERE action='agent.attachment_read'")).toEqual({ target_id: "audio-one" });
  workspace.resolveApproval(String(workspace.listApprovals(conversation.id)[0]!.id), "decline");
  await idle(workspace, conversation.id);
  const history = await workspace.history(conversation.id) as any;
  expect(history.thread.turns[0].items[0].content).toEqual([
    { type: "text", text: "Transcribe this recording" },
    { type: "attachment", id: "image-one", name: "screen.png", mimeType: "image/png", contentUrl: `/api/conversations/${conversation.id}/attachments/image-one/content` },
    { type: "attachment", id: "audio-one", name: "voice-note.mp3", mimeType: "audio/mpeg", contentUrl: `/api/conversations/${conversation.id}/attachments/audio-one/content` },
  ]);
  expect(JSON.stringify(history)).not.toContain(config.uploadDir);
});

it("imports agent-maintained project facts and decisions into the next prompt", async () => {
  const { projects, fake, workspace, config } = await setup();
  const project = projects.list()[0]!;
  await writeFile(path.join(project.rootPath, ".codex", "DECISIONS.md"), "# Decisions\n\n- Use SQLite for local metadata.\n");
  const conversation = await workspace.createConversation(project.id, "Knowledge sync", undefined, undefined);
  await workspace.sendMessage(conversation.id, "Use the recorded architecture decision");
  const append = (fake.last.options.systemPrompt as { append: string }).append;
  expect(append).toContain("Use SQLite for local metadata");
  expect(append).toContain("update .codex/PROJECT.md or .codex/DECISIONS.md");
  expect(append).toContain("read the AGENTS.md and CLAUDE.md files");
  expect(await readFile(path.join(config.memoryDir!, project.id, "DECISIONS.md"), "utf8")).toContain("Use SQLite for local metadata");
});

it("loads durable project memory for follow-ups and creates one idempotent fresh-conversation handoff", async () => {
  const { projects, fake, workspace, tasks, config } = await setup();
  const project = projects.list()[0]!;
  const git = (...args: string[]) => execFileSync("git", ["-C", project.rootPath, ...args], { stdio: "pipe" });
  git("init", "-b", "staging"); git("config", "user.name", "Test"); git("config", "user.email", "test@localhost");
  await writeFile(path.join(project.rootPath, "app.txt"), "base\n"); git("add", "."); git("commit", "-m", "base");
  const source = await workspace.createConversation(project.id, "Long project work", undefined, undefined);
  const first = await workspace.sendMessage(source.id, "Remember project marker BLUEBIRD and update the app", undefined, undefined, [], "message-operation-one");
  const duplicate = await workspace.sendMessage(source.id, "Remember project marker BLUEBIRD and update the app", undefined, undefined, [], "message-operation-one");
  expect(duplicate.turnId).toBe(first.turnId);
  expect(first.turnId).toBe(operationUuid("message-operation-one"));
  expect(fake.runs).toHaveLength(1);
  await expect.poll(() => tasks.forConversation(source.id)?.status).toBe("completed");

  const continued = await workspace.continueInNewConversation(source.id, "continuation-operation-one");
  const duplicateContinuation = await workspace.continueInNewConversation(source.id, "continuation-operation-one");
  expect(duplicateContinuation.conversation.id).toBe(continued.conversation.id);
  expect(continued.conversation).toMatchObject({ provider: "claude", predecessorConversationId: source.id });
  expect(workspace.getConversation(source.id)?.successorConversationId).toBe(continued.conversation.id);
  expect(tasks.forConversation(continued.conversation.id)).toBeNull();
  expect(tasks.forConversation(source.id)?.status).toBe("completed");

  await workspace.sendMessage(continued.conversation.id, "Continue from saved context", undefined, undefined, [], "message-operation-two");
  const fresh = fake.last.options;
  expect(fresh.sessionId).not.toBe(fake.runs[0]!.options.sessionId);
  expect((fresh.systemPrompt as { append: string }).append).toContain("Conversation handoff");
  expect((fresh.systemPrompt as { append: string }).append).toContain("BLUEBIRD");
  expect(await readFile(path.join(config.memoryDir!, project.id, "runs", `${source.id}.md`), "utf8")).toContain("Remember project marker BLUEBIRD");
  expect(await readFile(path.join(project.rootPath, ".codex", "runs", `${source.id}.md`), "utf8")).toContain("Remember project marker BLUEBIRD");
  expect(await readFile(path.join(config.memoryDir!, project.id, "handoffs", `${continued.handoffId}.md`), "utf8")).toContain(source.id);
});

it("fits the project memory packet into any byte budget, including one too small for the truncation marker", async () => {
  const { projects, memory } = await setup();
  const project = projects.list()[0]!;
  for (let maxBytes = 19; maxBytes <= 60; maxBytes++) {
    const packet = await memory.contextPacket(project.id, null, maxBytes);
    expect(packet.files[0]).toBe("INDEX.md");
    expect(Buffer.byteLength(packet.text.slice(packet.text.indexOf("\n--- ")))).toBeLessThanOrEqual(maxBytes);
  }
});

it("tracks context pressure, compaction, and hard context errors from Claude", async () => {
  const { projects, fake, workspace } = await setup();
  const conversation = await workspace.createConversation(projects.list()[0]!.id, undefined, undefined, undefined);
  fake.script = async run => { run.text("big", undefined, { input_tokens: 60, cache_read_input_tokens: 20, output_tokens: 5 }); run.result({ modelUsage: { "claude-test": { contextWindow: 100 } } }); };
  await workspace.sendMessage(conversation.id, "Start context test");
  await expect.poll(() => workspace.getConversation(conversation.id)?.contextState).toBe("approaching");
  expect(workspace.getConversation(conversation.id)).toMatchObject({ contextUsedTokens: 85, contextWindowTokens: 100 });
  await idle(workspace, conversation.id);
  fake.script = async run => { run.emit({ type: "system", subtype: "compact_boundary", compact_metadata: { trigger: "auto", pre_tokens: 85 } }); run.result(); };
  await workspace.sendMessage(conversation.id, "Keep going");
  await expect.poll(() => workspace.getConversation(conversation.id)?.contextState).toBe("compacted");
  await idle(workspace, conversation.id);
  fake.script = async run => { run.emit({ type: "result", subtype: "error_during_execution", is_error: true, errors: ["Prompt is too long"], user_message_uuids: [...run.consumed], modelUsage: {}, permission_denials: [] }); };
  await workspace.sendMessage(conversation.id, "Overflow");
  await expect.poll(() => workspace.getConversation(conversation.id)?.contextState).toBe("exceeded");
  await idle(workspace, conversation.id);
  expect(workspace.getConversation(conversation.id)?.status).toBe("failed");
});

it("recovers an accepted prompt from the Claude transcript instead of sending twice", async () => {
  const { db, projects, fake, workspace } = await setup();
  const conversation = await workspace.createConversation(projects.list()[0]!.id, undefined, undefined, undefined);
  // A crash after Claude accepted the prompt but before the operation was marked started.
  const sessionId = crypto.randomUUID();
  db.run("UPDATE conversations SET claude_session_id=? WHERE id=?", sessionId, conversation.id);
  const now = nowIso();
  const requestHash = (await import("node:crypto")).createHash("sha256").update(JSON.stringify({ text: "One durable request", model: null, reasoningEffort: null, attachments: [] })).digest("hex");
  db.run("INSERT INTO message_operations (id,conversation_id,request_hash,status,created_at,updated_at) VALUES (?,?,?,'failed',?,?)", "lost-response-operation", conversation.id, requestHash, now, now);
  fake.transcript(sessionId).push({ type: "user", uuid: operationUuid("lost-response-operation"), session_id: sessionId, parent_tool_use_id: null, parent_agent_id: null, message: { role: "user", content: "One durable request" } });
  const recovered = await workspace.sendMessage(conversation.id, "One durable request", undefined, undefined, [], "lost-response-operation");
  expect(recovered.turnId).toBe(operationUuid("lost-response-operation"));
  expect(fake.runs).toHaveLength(0);
  await expect(workspace.sendMessage(conversation.id, "Different content", undefined, undefined, [], "lost-response-operation")).rejects.toThrow("different content");
});

it("steers an active turn and durably starts a queued follow-up exactly once", async () => {
  const { db, projects, fake, workspace, tasks } = await setup();
  const conversation = await workspace.createConversation(projects.list()[0]!.id, "Steer and queue", undefined, undefined);
  const attachments = [{ id: "zip-one", originalName: "project.zip", mimeType: "application/zip", storedPath: "/server/uploads/project.zip" }];
  const hold = deferred();
  fake.script = async run => { await hold.promise; run.text("first part"); run.result({ result: "first part", user_message_uuids: [run.consumed[0]] }); };
  const first = await workspace.sendMessage(conversation.id, "Start the task", undefined, undefined, [], "start-operation-one");
  const steered = await workspace.steerMessage(conversation.id, "Use the smaller layout", attachments, "steer-operation-one");
  expect(steered.turnId).toBe(first.turnId);
  await expect.poll(() => fake.last.prompts.length).toBe(2);
  const steerPrompt = fake.last.prompts[1]!;
  expect(steerPrompt).toMatchObject({ uuid: operationUuid("steer-operation-one"), priority: "next" });
  expect(JSON.stringify(steerPrompt.message.content)).toContain(attachments[0]!.storedPath);
  expect((await workspace.steerMessage(conversation.id, "Use the smaller layout", attachments, "steer-operation-one")).turnId).toBe(first.turnId);
  expect(fake.last.prompts).toHaveLength(2);

  const queued = await workspace.queueMessage(conversation.id, "Then add keyboard navigation", "default", "low", attachments, "queue-operation-one");
  const duplicate = await workspace.queueMessage(conversation.id, "Then add keyboard navigation", "default", "low", attachments, "queue-operation-one");
  expect(duplicate.id).toBe(queued.id);
  expect(workspace.listQueuedMessages(conversation.id)).toHaveLength(1);

  hold.resolve();
  // The first result did not consume the steer, so the turn stays open until Claude reports it.
  await expect.poll(() => tasks.forConversation(conversation.id)?.finalSummary).toBe("first part");
  expect(workspace.getConversation(conversation.id)?.activeTurnId).toBe(first.turnId);
  fake.runs[0]!.text("used the smaller layout"); fake.runs[0]!.result({ user_message_uuids: [operationUuid("steer-operation-one")] });
  await expect.poll(() => fake.runs.length).toBe(2);
  await expect.poll(() => workspace.listQueuedMessages(conversation.id)).toHaveLength(0);
  expect(fake.runs[1]!.prompts[0]!.uuid).toBe(operationUuid("queue-operation-one"));
  expect(fake.runs[1]!.options).toMatchObject({ effort: "low" });
  expect(JSON.stringify(fake.runs[1]!.prompts[0]!.message.content)).toContain(attachments[0]!.storedPath);
  expect(db.get<{ status: string; text: string }>("SELECT status,text FROM queued_messages WHERE id=?", queued.id)).toEqual({ status: "started", text: "" });
  await idle(workspace, conversation.id);
  const history = await workspace.history(conversation.id) as any;
  expect(history.thread.turns.map((turn: { id: string }) => turn.id)).toEqual([first.turnId, operationUuid("queue-operation-one")]);
  expect(history.thread.turns[0].items.filter((item: { type: string }) => item.type === "userMessage")).toHaveLength(2);

  hold.resolve();
  const blocker = deferred();
  fake.script = async run => { await blocker.promise; run.result(); };
  await workspace.sendMessage(conversation.id, "Another task");
  const canceled = await workspace.queueMessage(conversation.id, "Do not run this", undefined, undefined, [], "queue-operation-two");
  await workspace.cancelQueuedMessage(conversation.id, canceled.id);
  expect(workspace.listQueuedMessages(conversation.id)).toHaveLength(0);
  expect(db.get<{ status: string; text: string }>("SELECT status,text FROM queued_messages WHERE id=?", canceled.id)).toEqual({ status: "canceled", text: "" });
  blocker.resolve();
});

it("limits concurrent Claude turns across projects and starts queued work when a slot frees", async () => {
  const { projects, fake, workspace } = await setup({ maxConcurrentTurns: 1 });
  const [one, two] = projects.list();
  const a = await workspace.createConversation(one!.id, undefined, undefined, undefined);
  const b = await workspace.createConversation(two!.id, undefined, undefined, undefined);
  const hold = deferred();
  fake.script = async run => { await hold.promise; run.result(); };
  await workspace.sendMessage(a.id, "Long task");
  await expect(workspace.sendMessage(b.id, "Other project")).rejects.toThrow("already working on 1 turn");
  hold.resolve();
  await idle(workspace, a.id);
  fake.script = async run => { run.result(); };
  await workspace.sendMessage(b.id, "Other project", undefined, undefined, [], "retry-after-slot");
  await idle(workspace, b.id);
  expect(fake.runs.map(run => run.options.cwd)).toEqual([one!.rootPath, two!.rootPath]);
});

it("keeps Codex conversations read-only, serves their exported history, and hands off to Claude", async () => {
  const { db, projects, fake, workspace, config } = await setup();
  const project = projects.list()[0]!;
  const id = crypto.randomUUID(), now = nowIso();
  db.run("INSERT INTO conversations (id,project_id,provider,codex_thread_id,title,model,reasoning_effort,status,created_at,updated_at) VALUES (?,?,'codex','codex-thread-1','Old Codex work','gpt-model','high','completed',?,?)", id, project.id, now, now);
  db.run("INSERT INTO attachments (id,conversation_id,original_name,stored_name,mime_type,byte_size,sha256,created_at) VALUES (?,?,?,?,?,?,?,?)", "legacy-file", id, "notes.txt", "p/c/legacy-file.txt", "text/plain", 1, "test", now);
  expect(await workspace.history(id)).toMatchObject({ thread: { turns: [] }, legacy: { provider: "codex", readOnly: true, exported: false } });
  await mkdir(config.legacyHistoryDir, { recursive: true });
  const turns = Array.from({ length: 60 }, (_, index) => ({ id: `codex-turn-${index}`, status: "completed", items: [{ id: `u-${index}`, type: "userMessage", content: [{ type: "text", text: `Prompt ${index}\n\n<codex_remote_attachments>\n[{"id":"legacy-file","path":"/srv/uploads/p/c/legacy-file.txt"}]\n</codex_remote_attachments>` }] }] }));
  await writeFile(path.join(config.legacyHistoryDir, `${id}.json`), JSON.stringify({ thread: { id: "codex-thread-1", turns } }));
  const history = await workspace.history(id) as any;
  expect(history.legacy).toMatchObject({ exported: true, readOnly: true });
  expect(history.thread.turns).toHaveLength(50);
  expect(history.thread.turns[0].id).toBe("codex-turn-10");
  expect(history.nextCursor).toBe("50");
  expect(JSON.stringify(history)).not.toContain("/srv/uploads");
  expect(history.thread.turns[0].items[0].content).toContainEqual(expect.objectContaining({ type: "attachment", id: "legacy-file" }));
  expect((await workspace.history(id, history.nextCursor) as any).thread.turns.map((turn: { id: string }) => turn.id)).toEqual(Array.from({ length: 10 }, (_, index) => `codex-turn-${index}`));

  expect(workspace.getConversation(id)).toMatchObject({ provider: "codex", readOnly: true });
  await expect(workspace.sendMessage(id, "Keep going on Codex")).rejects.toThrow("read-only");
  expect(fake.runs).toHaveLength(0);
  expect(db.get("SELECT codex_thread_id FROM conversations WHERE id=?", id)).toEqual({ codex_thread_id: "codex-thread-1" });
  const continued = await workspace.continueInNewConversation(id, "legacy-continuation");
  expect(continued.conversation).toMatchObject({ provider: "claude", readOnly: false, model: "default", reasoningEffort: "default", predecessorConversationId: id, codexThreadId: null });
  await workspace.sendMessage(continued.conversation.id, "Continue with Claude");
  expect((fake.last.options.systemPrompt as { append: string }).append).toContain("Conversation handoff");
  await idle(workspace, continued.conversation.id);
});

it("pages and searches large conversation lists with opaque cursors", async () => {
  const { db, projects, workspace } = await setup();
  const project = projects.list()[0]!;
  const timestamp = new Date().toISOString();
  for (let index = 0; index < 205; index += 1) db.run("INSERT INTO conversations (id,project_id,title,status,created_at,updated_at) VALUES (?,?,?,'idle',?,?)", `bulk-${String(index).padStart(3, "0")}`, project.id, index === 42 ? "Release 100% checklist" : `Bulk conversation ${index}`, timestamp, timestamp);
  const first = workspace.listConversationPage({ projectId: project.id, limit: 100 });
  expect(first.conversations).toHaveLength(100);
  expect(first.nextCursor).toBeTruthy();
  const second = workspace.listConversationPage({ projectId: project.id, limit: 100, cursor: first.nextCursor! });
  expect(second.conversations).toHaveLength(100);
  expect(new Set([...first.conversations, ...second.conversations].map(item => item.id)).size).toBe(200);
  const searched = workspace.listConversationPage({ projectId: project.id, search: "100%", limit: 100 });
  expect(searched.conversations.map(item => item.title)).toEqual(["Release 100% checklist"]);
  expect(() => workspace.listConversationPage({ projectId: project.id, cursor: "not-a-cursor" })).toThrow("Invalid conversation cursor");
});

it("loads canonical Claude transcript history in bounded newest-first pages", async () => {
  const { db, projects, fake, workspace } = await setup();
  const conversation = await workspace.createConversation(projects.list()[0]!.id, "Paged history", undefined, undefined);
  const sessionId = crypto.randomUUID();
  db.run("UPDATE conversations SET claude_session_id=? WHERE id=?", sessionId, conversation.id);
  for (let index = 0; index < 120; index += 1) fake.transcript(sessionId).push({ type: "user", uuid: `turn-${index}`, session_id: sessionId, parent_tool_use_id: null, parent_agent_id: null, message: { role: "user", content: `Prompt ${index}` } });
  const first = await workspace.history(conversation.id) as any;
  expect(first.paginated).toBe(true);
  expect(first.thread.turns).toHaveLength(50);
  expect(first.thread.turns[0].id).toBe("turn-70");
  const second = await workspace.history(conversation.id, first.nextCursor) as any;
  expect(second.thread.turns[0].id).toBe("turn-20");
  expect(second.nextCursor).toBe("100");
  await expect(workspace.history(conversation.id, "../etc")).rejects.toThrow("Invalid history cursor");
});

it("recovers from a restart and resumes the same Claude session in the same project", async () => {
  const { projects, fake, workspace, tasks, restart } = await setup();
  const project = projects.list()[0]!;
  const conversation = await workspace.createConversation(project.id, undefined, undefined, undefined);
  await workspace.sendMessage(conversation.id, "First task");
  await expect.poll(() => tasks.forConversation(conversation.id)?.status).toBe("completed");
  const first = tasks.forConversation(conversation.id)!;
  const hold = deferred();
  fake.script = async run => { await run.ask("Bash", { command: "make" }); await hold.promise; };
  await workspace.sendMessage(conversation.id, "Interrupted by restart");
  await expect.poll(() => workspace.listApprovals(conversation.id).length).toBe(1);
  await workspace.shutdown();
  const next = await restart();
  expect(next.getConversation(conversation.id)).toMatchObject({ activeTurnId: null, status: "interrupted" });
  expect(next.listApprovals()).toHaveLength(0);
  fake.script = async run => { run.result(); };
  await next.sendMessage(conversation.id, "Follow-up");
  await expect.poll(() => tasks.forConversation(conversation.id)?.status).toBe("completed");
  expect(tasks.forConversation(conversation.id)!.id).not.toBe(first.id);
  expect(fake.last.options).toMatchObject({ cwd: project.rootPath, resume: fake.runs[0]!.options.sessionId });
  hold.resolve();
});

it("in critical-only mode approves routine calls itself, audits them, and still asks for critical ones", async () => {
  const { db, projects, fake, workspace } = await setup({ commandApproval: "critical" });
  const project = projects.list()[0]!;
  const conversation = await workspace.createConversation(project.id, undefined, undefined, undefined);
  fake.script = async run => {
    await run.ask("Bash", { command: "npm run restart" });
    await run.ask("Edit", { file_path: path.join(project.rootPath, "app.ts"), old_string: "a", new_string: "b" });
    await run.ask("Bash", { command: "sudo systemctl restart nginx" });
    run.result();
  };
  await workspace.sendMessage(conversation.id, "Restart the project server");
  await expect.poll(() => workspace.listApprovals(conversation.id).length).toBe(1);
  expect(fake.decisions.slice(0, 2)).toEqual([{ behavior: "allow", updatedInput: { command: "npm run restart" } }, { behavior: "allow", updatedInput: { file_path: path.join(project.rootPath, "app.ts"), old_string: "a", new_string: "b" } }]);
  expect(workspace.listApprovals(conversation.id)[0]!.params).toMatchObject({ command: "sudo systemctl restart nginx", reason: "Critical: uses elevated privileges" });
  expect(db.all<{ details: string }>("SELECT details FROM audit_records WHERE action='agent.tool_auto_approved'").map(row => JSON.parse(row.details).tool)).toEqual(["Bash", "Edit"]);
  workspace.resolveApproval(String(workspace.listApprovals(conversation.id)[0]!.id), "decline");
  await idle(workspace, conversation.id);
  expect(fake.decisions.at(-1)).toMatchObject({ behavior: "deny" });
  expect((fake.last.options.systemPrompt as { append: string }).append).toContain("approved automatically");
});

it("confines project-account conversations to their project on the locked model, even in full host mode", async () => {
  const { root, db, projects, fake, workspace } = await setup({ commandApproval: "critical", fullHostAccess: true, projectLock: { model: "default", effort: "high" } });
  const [one, two] = projects.list() as [ReturnType<typeof projects.list>[number], ReturnType<typeof projects.list>[number]];
  await writeFile(path.join(root, "AGENTS.md"), "# Workspace guide\n");
  await mkdir(path.join(one.rootPath, "src"));
  await symlink(two.rootPath, path.join(one.rootPath, "escape"));
  const conversation = await workspace.createConversation(one.id, undefined, "haiku", undefined, true);
  expect(conversation).toMatchObject({ restricted: true, model: "default", reasoningEffort: "high" });
  fake.script = async run => {
    await run.ask("Read", { file_path: path.join(two.rootPath, "secret.txt") });
    await run.ask("Read", { file_path: path.join(one.rootPath, "escape", "secret.txt") });
    await run.ask("Write", { file_path: path.join(one.rootPath, "src", "..", "..", "two", "x.ts"), content: "x" });
    await run.ask("Grep", { pattern: "token", path: root });
    await run.ask("Bash", { command: "ls", dangerouslyDisableSandbox: true });
    await run.ask("SandboxNetworkAccess", { host: "127.0.0.1" });
    await run.ask("WebFetch", { url: "http://localhost:3000/admin", prompt: "read" });
    await run.ask("WebFetch", { url: "http://[::1]:4310/api/audit", prompt: "read" });
    await run.ask("Write", { file_path: path.join(one.rootPath, "src", "new", "file.ts"), content: "x" });
    await run.ask("Bash", { command: "npm test" });
    await run.ask("SandboxNetworkAccess", { host: "registry.npmjs.org" });
    run.result();
  };
  await workspace.sendMessage(conversation.id, "Work on the project", "haiku", "low");
  await idle(workspace, conversation.id);
  expect(fake.decisions.map(decision => decision.behavior)).toEqual(["deny", "deny", "deny", "deny", "deny", "deny", "deny", "deny", "allow", "allow", "allow"]);
  expect(db.get<{ count: number }>("SELECT COUNT(*) AS count FROM audit_records WHERE action='agent.tool_denied_outside_project'")?.count).toBe(8);
  const options = fake.last.options;
  expect(options).toMatchObject({ model: "default", effort: "high", cwd: one.rootPath });
  expect(options.sandbox).toMatchObject({ enabled: true, failIfUnavailable: true, autoAllowBashIfSandboxed: false, allowUnsandboxedCommands: false, filesystem: { allowWrite: [one.rootPath] } });
  const denyRead = options.sandbox!.filesystem!.denyRead!;
  expect(denyRead).toContain(two.rootPath);
  expect(denyRead).not.toContain(one.rootPath);
  expect(denyRead).not.toContain(path.join(root, "AGENTS.md"));
  expect((options.settings as { permissions: { deny: string[] } }).permissions.deny).toContain(`Read(/${two.rootPath}/**)`);
  const prompt = (options.systemPrompt as { append: string }).append;
  expect(prompt).toContain("project-limited account");
  expect(prompt).not.toContain("passwordless sudo");

  const successor = await workspace.continueInNewConversation(conversation.id, "continue-restricted-1");
  expect(successor.conversation).toMatchObject({ restricted: true, model: "default", reasoningEffort: "high" });
  expect(workspace.listConversationPage({ projectId: one.id, restrictedOnly: true }).conversations.map(item => item.id).sort()).toEqual([conversation.id, successor.conversation.id].sort());

  // The owner's own conversations in the same project keep the host's full access and free model choice.
  const owner = await workspace.createConversation(one.id, undefined, "haiku", undefined);
  fake.script = async run => { run.text("Done."); run.result(); };
  await workspace.sendMessage(owner.id, "Owner work");
  await idle(workspace, owner.id);
  expect(fake.last.options.sandbox).toBeUndefined();
  expect(fake.last.options.model).toBe("haiku");
});
