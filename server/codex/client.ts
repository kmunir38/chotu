import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { EventEmitter } from "node:events";
import readline from "node:readline";

type RpcId = string | number;
type Pending = { resolve: (value: unknown) => void; reject: (error: Error) => void; timeout: NodeJS.Timeout };

export type CodexNotification = { method: string; params?: Record<string, unknown>; emittedAtMs?: number };
export type CodexServerRequest = { id: RpcId; method: string; params?: Record<string, unknown> };
/**
 * `args` are appended to `codex app-server --stdio`; `env` replaces the default stripped environment; `restart: false`
 * makes the client single-use, as a turn's child must never come back after it exits; `optOutNotifications` are
 * notification methods the server should not send at all.
 */
export type CodexClientOptions = { args?: string[]; env?: NodeJS.ProcessEnv; restart?: boolean; optOutNotifications?: string[] };

export class CodexAppServerClient extends EventEmitter {
  private child: ChildProcessWithoutNullStreams | null = null;
  private pending = new Map<RpcId, Pending>();
  private nextId = 1;
  private readyPromise: Promise<void> | null = null;
  private stopping = false;
  private restartAttempt = 0;
  private generation = 0;
  private initialized = false;

  constructor(private binary = "codex", private options: CodexClientOptions = {}) { super(); }
  private assertUnprivileged(): void { if (typeof process.getuid === "function" && process.getuid() === 0) throw new Error("Codex app-server must not run as root"); }

  start(): Promise<void> {
    this.stopping = false;
    if (!this.readyPromise) this.readyPromise = this.spawnAndInitialize();
    return this.readyPromise;
  }

  async request<T = unknown>(method: string, params?: unknown, timeoutMs = 60_000): Promise<T> {
    await this.start();
    return this.requestRaw<T>(method, params, timeoutMs);
  }

  respond(id: RpcId, result: unknown): void { this.write({ id, result }); }
  respondError(id: RpcId, code: number, message: string): void { this.write({ id, error: { code, message } }); }

  async stop(): Promise<void> {
    this.stopping = true;
    const child = this.child;
    this.child = null;
    this.initialized = false;
    this.readyPromise = null;
    this.rejectPending(new Error("Codex app-server stopped"));
    if (child && child.exitCode === null && child.signalCode === null) await new Promise<void>((resolve) => {
      const timer = setTimeout(() => { child.kill("SIGKILL"); resolve(); }, 3_000);
      child.once("exit", () => { clearTimeout(timer); resolve(); });
      child.kill("SIGTERM");
    });
  }

  get status(): "stopped" | "starting" | "ready" { return this.child ? (this.initialized ? "ready" : "starting") : "stopped"; }

  private async spawnAndInitialize(): Promise<void> {
    this.assertUnprivileged();
    const generation = ++this.generation;
    this.emit("status", { status: "starting", generation });
    let childEnv = this.options.env;
    if (!childEnv) {
      childEnv = { ...process.env };
      for (const key of ["SESSION_SECRET", "APP_ENCRYPTION_KEY", "APP_PASSWORD", "APP_PASSWORD_HASH", "PROJECTS_JSON", "DATABASE_PATH", "UPLOAD_DIR", "ALLOWED_PROJECT_ROOTS"]) delete childEnv[key];
    }
    const child = spawn(this.binary, ["app-server", "--stdio", ...(this.options.args ?? [])], { stdio: ["pipe", "pipe", "pipe"], env: childEnv });
    this.child = child;
    const lines = readline.createInterface({ input: child.stdout });
    lines.on("line", (line) => this.handleLine(line));
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => this.emit("stderr", chunk));
    child.once("error", (error) => { if (this.child === child) this.handleExit(error); });
    child.once("exit", (code, signal) => { if (this.child === child) this.handleExit(new Error(`Codex app-server exited (${code ?? signal ?? "unknown"})`)); });

    try {
      await this.requestRaw("initialize", {
        clientInfo: { name: "chotu", title: "Chotu", version: "0.2.0" },
        capabilities: { experimentalApi: false, ...(this.options.optOutNotifications?.length ? { optOutNotificationMethods: this.options.optOutNotifications } : {}) },
      }, 30_000);
      this.write({ method: "initialized", params: {} });
      this.restartAttempt = 0;
      this.initialized = true;
      this.emit("status", { status: "ready", generation });
    } catch (error) {
      if (this.child === child && !child.killed) child.kill("SIGTERM");
      throw error;
    }
  }

  private requestRaw<T>(method: string, params?: unknown, timeoutMs = 60_000): Promise<T> {
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      const timeout = setTimeout(() => { this.pending.delete(id); reject(new Error(`Codex request timed out: ${method}`)); }, timeoutMs);
      this.pending.set(id, { resolve: resolve as (value: unknown) => void, reject, timeout });
      try { this.write(params === undefined ? { method, id } : { method, id, params }); }
      catch (error) { clearTimeout(timeout); this.pending.delete(id); reject(error as Error); }
    });
  }

  private write(message: unknown): void {
    if (!this.child?.stdin.writable) throw new Error("Codex app-server is not writable");
    this.child.stdin.write(`${JSON.stringify(message)}\n`);
  }

  private handleLine(line: string): void {
    if (this.stopping) return;
    let message: Record<string, unknown>;
    try { message = JSON.parse(line) as Record<string, unknown>; }
    catch { this.emit("protocolError", new Error("Invalid JSON from Codex app-server")); return; }
    if (message.id !== undefined && !message.method) {
      const pending = this.pending.get(message.id as RpcId);
      if (!pending) return;
      clearTimeout(pending.timeout);
      this.pending.delete(message.id as RpcId);
      if (message.error) {
        const rpcError = message.error as { code?: number; message?: string };
        pending.reject(new Error(`Codex RPC ${rpcError.code ?? "error"}: ${rpcError.message ?? "Unknown error"}`));
      } else pending.resolve(message.result);
      return;
    }
    if (message.id !== undefined && typeof message.method === "string") {
      this.emit("serverRequest", message as CodexServerRequest);
      return;
    }
    if (typeof message.method === "string") this.emit("notification", message as CodexNotification);
  }

  private handleExit(error: Error): void {
    if (!this.child) return;
    this.child = null;
    this.initialized = false;
    this.readyPromise = null;
    this.rejectPending(error);
    this.emit("status", { status: "stopped", error: error.message, generation: this.generation });
    if (this.stopping || this.options.restart === false) return;
    const delay = Math.min(30_000, 500 * 2 ** Math.min(this.restartAttempt++, 6));
    setTimeout(() => { if (!this.stopping && !this.readyPromise) this.start().catch((spawnError) => this.emit("protocolError", spawnError)); }, delay).unref();
  }

  private rejectPending(error: Error): void {
    for (const pending of this.pending.values()) { clearTimeout(pending.timeout); pending.reject(error); }
    this.pending.clear();
  }
}
