import { EventEmitter } from "node:events";
import { mkdir, mkdtemp, realpath, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import type { PermissionRequest, TurnEvent } from "../server/agent/driver.js";
import { CodexAgentClient } from "../server/codex/agent.js";
import type { CodexAppServerClient, CodexClientOptions } from "../server/codex/client.js";
import { unwrapShellCommand } from "../server/codex/history.js";
import { emptyCodexUsage, mergeCodexRateLimits } from "../server/codex/usage.js";

/** A scripted `codex app-server`: records requests and responses; tests push notifications and server requests. */
class FakeCodex extends EventEmitter {
  requests: Array<{ method: string; params: any }> = [];
  responses = new Map<string | number, unknown>();
  /** What `thread/turns/list` returns, shared because the reader child is created on demand. */
  static history: any[] = [];
  stopped = false;
  status = "ready";
  constructor(public options: CodexClientOptions) { super(); }
  async start(): Promise<void> {}
  async request<T>(method: string, params?: any): Promise<T> {
    this.requests.push({ method, params });
    const results: Record<string, unknown> = {
      "account/read": { account: { type: "chatgpt" }, requiresOpenaiAuth: true },
      "model/list": { data: [{ id: "gpt-test", model: "gpt-test", displayName: "GPT Test", description: "", hidden: false, isDefault: true, supportedReasoningEfforts: [{ reasoningEffort: "low", description: "Fast" }] }, { id: "hidden", model: "hidden", hidden: true }], nextCursor: null },
      "account/rateLimits/read": { rateLimits: { primary: { usedPercent: 25, windowDurationMins: 300, resetsAt: 1_800_000_000 }, secondary: { usedPercent: 60, windowDurationMins: 10_080, resetsAt: 1_800_500_000 } } },
      "thread/start": { thread: { id: "thread-1" } },
      "thread/resume": { thread: { id: params?.threadId } },
      "turn/start": { turn: { id: "codex-turn-1" } },
      "thread/turns/list": { data: FakeCodex.history, nextCursor: null },
    };
    return (results[method] ?? {}) as T;
  }
  respond(id: string | number, result: unknown): void { this.responses.set(id, result); }
  respondError(id: string | number, _code: number, message: string): void { this.responses.set(id, { error: message }); }
  async stop(): Promise<void> { this.stopped = true; }
  notify(method: string, params: Record<string, unknown>): void { this.emit("notification", { method, params: { threadId: "thread-1", turnId: "codex-turn-1", ...params } }); }
  ask(id: number, method: string, params: Record<string, unknown>): void { this.emit("serverRequest", { id, method, params: { threadId: "thread-1", turnId: "codex-turn-1", ...params } }); }
}

async function setup(policy: { bashSandbox?: "required" | "off" } = {}) {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), "crw-codex-driver-")));
  const project = path.join(root, "projects", "one"), uploads = path.join(root, "uploads"), state = path.join(root, "state");
  const own = path.join(uploads, "p1", "c1");
  await mkdir(project, { recursive: true }); await mkdir(own, { recursive: true }); await mkdir(path.join(uploads, "p1", "c2"), { recursive: true }); await mkdir(path.join(uploads, "p2"), { recursive: true });
  await mkdir(path.join(state, "codex-home"), { recursive: true }); await writeFile(path.join(root, "secret.env"), "x");
  const clients: FakeCodex[] = [];
  const agent = new CodexAgentClient({ bashSandbox: policy.bashSandbox ?? "required", allowedDomains: ["registry.npmjs.org"], protectedPaths: [state, path.join(root, "secret.env"), path.join(root, "missing")], uploadRoot: uploads, codexHome: path.join(state, "codex-home") }, "codex", (_binary, options) => { const client = new FakeCodex(options); clients.push(client); return client as unknown as CodexAppServerClient; });
  const permissions: PermissionRequest[] = [];
  const decide = async (request: PermissionRequest) => { permissions.push(request); return request.toolName === "Edit" ? { behavior: "deny" as const, message: "no" } : { behavior: "allow" as const }; };
  return { root, project, uploads, state, own, agent, clients, permissions, decide };
}

it("runs a Codex turn under the untrusted policy with a Claude-equivalent sandbox and maps its events and approvals", async () => {
  const { root, project, uploads, state, own, agent, clients, permissions, decide } = await setup();
  process.env.SESSION_SECRET = "must-not-reach-codex";
  const models = await agent.models();
  expect(models.map(item => item.model)).toEqual(["gpt-test"]);
  expect(models[0]!.supportedReasoningEfforts.map(item => item.reasoningEffort)).toEqual(["default", "low"]);
  expect(agent.usage).toMatchObject({ provider: "codex", fiveHour: { usedPercent: 25 }, weekly: { usedPercent: 60 } });

  const turn = await agent.startTurn({ cwd: project, sessionId: null, model: "gpt-test", effort: "low", instructions: "Work here.", allowRules: [], attachmentReadDir: own, requestPermission: decide }, { uuid: "prompt-1", text: "Do it", attachments: [{ id: "a", originalName: "shot.png", mimeType: "image/png", storedPath: path.join(own, "shot.png") }] });
  const client = clients.at(-1)!;
  expect(client.options.args).toEqual(expect.arrayContaining(["features.apps=false", "features.hooks=false", "features.guardian_approval=false", "features.unified_exec=false"]));
  expect(client.options.env).toMatchObject({ CODEX_HOME: path.join(state, "codex-home") });
  expect(client.options.env?.SESSION_SECRET).toBeUndefined();
  const thread = client.requests.find(item => item.method === "thread/start")!.params;
  expect(thread).toMatchObject({ cwd: project, approvalPolicy: "untrusted", approvalsReviewer: "user", developerInstructions: "Work here.", ephemeral: false });
  expect(thread.sandbox).toBeUndefined();
  const filesystem = thread.config.permissions.chotu.filesystem;
  expect(thread.config).toMatchObject({ default_permissions: "chotu", projects: { [project]: { trust_level: "untrusted" } }, features: { network_proxy: true } });
  expect(thread.config.permissions.chotu.network).toEqual({ enabled: true, domains: { "registry.npmjs.org": "allow" } });
  // Outermost existing protected paths only; the conversation's own uploads stay readable, every sibling is denied.
  expect(Object.entries(filesystem).filter(([, access]) => access === "deny").map(([key]) => key).sort()).toEqual([path.join(root, "secret.env"), state, path.join(uploads, "p1", "c2"), path.join(uploads, "p2")].sort());
  expect(filesystem[":workspace_roots"]).toEqual({ ".": "write", ".git": "write", ".codex": "write" });
  expect(client.requests.find(item => item.method === "turn/start")!.params).toMatchObject({ threadId: "thread-1", clientUserMessageId: "prompt-1", model: "gpt-test", effort: "low", input: [{ type: "text", text: "Do it" }, { type: "localImage", path: path.join(own, "shot.png") }] });

  const events: TurnEvent[] = [];
  const collected = (async () => { for await (const event of turn.events) events.push(event); })();
  client.notify("item/started", { item: { type: "userMessage", id: "u1", content: [] } });
  client.notify("item/started", { item: { type: "commandExecution", id: "c1", command: "/bin/bash -lc 'npm test'", status: "inProgress" } });
  client.ask(1, "item/commandExecution/requestApproval", { itemId: "c1", command: "/bin/bash -lc 'npm test'", cwd: project, reason: "run tests" });
  client.notify("item/commandExecution/outputDelta", { itemId: "c1", delta: "ok" });
  client.notify("item/completed", { item: { type: "commandExecution", id: "c1", command: "/bin/bash -lc 'npm test'", status: "completed", exitCode: 0 } });
  client.notify("item/started", { item: { type: "fileChange", id: "f1", status: "inProgress", changes: [{ path: path.join(project, "a.ts"), kind: { type: "update" }, diff: "-a\n+b" }, { path: "/etc/hosts", kind: { type: "update" }, diff: "x" }] } });
  client.ask(2, "item/fileChange/requestApproval", { itemId: "f1" });
  client.ask(3, "item/permissions/requestApproval", { permissions: { network: { enabled: true } } });
  client.ask(4, "item/commandExecution/requestApproval", { itemId: "c2", networkApprovalContext: { host: "example.com", protocol: "https" } });
  client.notify("item/started", { item: { type: "commandExecution", id: "blocked", command: "/bin/bash -lc 'cat ~/.ssh/id_rsa'", status: "inProgress" } });
  client.notify("item/completed", { item: { type: "agentMessage", id: "m1", text: "All done." } });
  client.notify("item/completed", { item: { type: "contextCompaction", id: "k1" } });
  client.notify("account/rateLimits/updated", { rateLimits: { primary: { usedPercent: 30, windowDurationMins: 300, resetsAt: 1_800_000_000 } } });
  client.notify("thread/tokenUsage/updated", { tokenUsage: { last: { totalTokens: 1200 }, modelContextWindow: 100_000 } });
  await expect.poll(() => client.responses.size).toBe(4);
  client.notify("turn/completed", { turn: { id: "codex-turn-1", status: "completed", error: null } });
  await collected;

  expect(permissions.map(item => [item.toolName, item.input])).toEqual([
    ["Bash", { command: "npm test", cwd: project }],
    ["Edit", { file_path: path.join(project, "a.ts"), paths: [path.join(project, "a.ts"), "/etc/hosts"], diff: expect.stringContaining("/etc/hosts") }],
    ["SandboxNetworkAccess", { host: "example.com", protocol: "https" }],
  ]);
  expect(permissions[0]!.description).toBe("run tests");
  expect(Object.fromEntries(client.responses)).toEqual({ 1: { decision: "accept" }, 2: { decision: "decline" }, 3: { permissions: {}, scope: "turn" }, 4: { decision: "accept" } });
  const feed = events.filter((event): event is Extract<TurnEvent, { type: "feed" }> => event.type === "feed");
  expect(feed.some(event => event.method === "item/started" && (event.params.item as { type: string }).type === "userMessage")).toBe(false);
  expect(feed.find(event => event.method === "item/commandExecution/outputDelta")!.params).toEqual({ itemId: "c1", delta: "ok" });
  expect(feed.some(event => event.method === "agent/notice")).toBe(true);
  // A command the sandbox blocked never completes in Codex; the turn closes it as failed.
  expect(feed.filter(event => event.method === "item/completed").map(event => event.params.item as { id: string; status?: string }).find(item => item.id === "blocked")).toMatchObject({ status: "failed" });
  expect(events.filter(event => event.type !== "feed")).toEqual([
    { type: "progress", kind: "command", status: "completed", detail: "npm test" },
    { type: "compacted", itemId: "k1" },
    { type: "usage", usage: expect.objectContaining({ provider: "codex", fiveHour: expect.objectContaining({ usedPercent: 30 }), weekly: expect.objectContaining({ usedPercent: 60 }) }) },
    { type: "progress", kind: "command", status: "failed", detail: "cat ~/.ssh/id_rsa" },
    { type: "context", usedTokens: 1200, windowTokens: 100_000 },
    { type: "summary", text: "All done." },
    { type: "finished", ok: true, error: null },
  ]);
  turn.close();
  expect(client.stopped).toBe(true);
  expect(agent.activeRuns).toBe(0);
  agent.stop();
});

it("resumes threads, steers and interrupts by Codex turn ID, reads history by prompt ID, and honours the operator's sandbox choice", async () => {
  const { project, agent, clients, decide } = await setup({ bashSandbox: "off" });
  const turn = await agent.startTurn({ cwd: project, sessionId: "thread-9", model: "gpt-test", effort: null, instructions: "", allowRules: [], attachmentReadDir: null, requestPermission: decide }, { uuid: "p1", text: "Again", attachments: [] });
  const client = clients.at(-1)!;
  const resume = client.requests.find(item => item.method === "thread/resume")!.params;
  expect(resume).toMatchObject({ threadId: "thread-9", sandbox: "danger-full-access", approvalPolicy: "untrusted", excludeTurns: true, config: { projects: { [project]: { trust_level: "untrusted" } } } });
  expect(resume.config.default_permissions).toBeUndefined();
  expect(client.requests.find(item => item.method === "turn/start")!.params.effort).toBeUndefined();
  await turn.steer({ uuid: "p2", text: "Also this", attachments: [] });
  await turn.interrupt();
  expect(client.requests.filter(item => item.method === "turn/steer" || item.method === "turn/interrupt").map(item => item.params)).toEqual([
    { threadId: "thread-9", expectedTurnId: "codex-turn-1", clientUserMessageId: "p2", input: [{ type: "text", text: "Also this", text_elements: [] }] },
    { threadId: "thread-9", turnId: "codex-turn-1" },
  ]);
  turn.close();

  // Restricted (project account) turns are always confined, whatever the operator chose.
  await agent.startTurn({ cwd: project, sessionId: null, model: "gpt-test", effort: null, instructions: "", allowRules: [], attachmentReadDir: null, confinement: { denyPaths: [] }, requestPermission: decide }, { uuid: "p3", text: "Hi", attachments: [] });
  expect(clients.at(-1)!.requests.find(item => item.method === "thread/start")!.params.config.default_permissions).toBe("chotu");

  FakeCodex.history = [{ id: "codex-a", status: "completed", items: [{ type: "userMessage", id: "u", clientId: "p1", content: [] }, { type: "hookPrompt", id: "h" }, { type: "agentMessage", id: "m", text: "Hi" }] }];
  expect(await agent.history("thread-9")).toEqual([{ id: "p1", status: "completed", items: [{ type: "userMessage", id: "u", clientId: "p1", content: [] }, { type: "agentMessage", id: "m", text: "Hi" }] }]);
  expect(await agent.hasPrompt("thread-9", project, "p1")).toBe(true);
  expect(await agent.hasPrompt("thread-9", project, "other")).toBe(false);
  const reader = clients.find(item => item.requests.some(request => request.method === "thread/turns/list"))!;
  expect(reader.requests.find(item => item.method === "thread/turns/list")!.params).toMatchObject({ threadId: "thread-9", itemsView: "full", sortDirection: "asc" });
  FakeCodex.history = [];
  agent.stop();
});

it("unwraps Codex shell commands only when unambiguous and maps usage windows by duration", () => {
  expect(unwrapShellCommand("/bin/bash -lc 'git status'")).toBe("git status");
  expect(unwrapShellCommand("/bin/bash -lc 'echo '\\''hi'\\'''")).toBe("echo 'hi'");
  expect(unwrapShellCommand(`/bin/bash -lc "echo \\"a\\" \\$HOME"`)).toBe(`echo "a" $HOME`);
  expect(unwrapShellCommand("/bin/bash -lc 'a' && rm -rf /")).toBe("/bin/bash -lc 'a' && rm -rf /");
  expect(unwrapShellCommand("ls -la")).toBe("ls -la");
  const usage = mergeCodexRateLimits(emptyCodexUsage(), { primary: { usedPercent: 100, windowDurationMins: 10_080, resetsAt: 1_900_000_000 }, secondary: null, rateLimitReachedType: "rateLimitReached" }, new Date(0));
  expect(usage).toEqual({ provider: "codex", fiveHour: null, weekly: { usedPercent: 100, remainingPercent: 0, resetsAt: 1_900_000_000, status: null }, status: "rejected", rateLimitReached: true, limitType: "rateLimitReached", resetsAt: 1_900_000_000, updatedAt: new Date(0).toISOString() });
});
