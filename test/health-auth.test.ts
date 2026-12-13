import { afterEach, describe, expect, it, vi } from "vitest";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { createApp } from "../server/app.js";

let server: Server | undefined;
afterEach(() => { server?.close(); server = undefined; });
function services(status: "ready" | "stopped") { const workspace = { provider: "claude", readiness: vi.fn(() => ({ ready: status === "ready", status })) }; return { workspace, values: { config: { trustProxy: 1, production: false }, db: { get: vi.fn(() => ({ ok: 1 })) }, auth: { authenticate: vi.fn(() => null) }, projects: {}, workspace, events: {} } }; }
async function request(values: unknown, path: string) { const app = createApp(values as never); server = app.listen(0, "127.0.0.1"); await new Promise<void>(resolve => server!.once("listening", resolve)); const port = (server.address() as AddressInfo).port; return fetch(`http://127.0.0.1:${port}${path}`); }

describe("health and authentication boundary", () => {
  it("reports readiness without model or quota calls", async () => { const fake = services("ready"); const response = await request(fake.values, "/health/ready"); expect(response.status).toBe(200); expect(await response.json()).toMatchObject({ status: "ready", database: "ready", agent: { provider: "claude", status: "ready" } }); expect(fake.workspace.readiness).toHaveBeenCalled(); });
  it("fails readiness when Claude is unavailable and protects audit records", async () => { const fake = services("stopped"); let response = await request(fake.values, "/health/ready"); expect(response.status).toBe(503); server!.close(); server = undefined; response = await request(fake.values, "/api/audit"); expect(response.status).toBe(401); });
});
