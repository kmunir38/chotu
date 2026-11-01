import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { AuthService } from "../server/auth/service.js";
import { totpCode } from "../server/auth/totp.js";
import type { AppConfig } from "../server/config.js";
import { AppDatabase } from "../server/db/database.js";

const databases: AppDatabase[] = [];
afterEach(() => { for (const db of databases.splice(0)) db.close(); });

describe("AuthService", () => {
  it("bootstraps password auth, requires TOTP enrollment, and accepts TOTP login", async () => {
    const base = await mkdtemp(path.join(tmpdir(), "crw-auth-test-"));
    const config: AppConfig = { host: "127.0.0.1", port: 1, production: false, sessionSecret: "session-secret-at-least-thirty-two-characters", encryptionKey: "encryption-secret-at-least-thirty-two-chars", adminUsername: "admin", appPassword: "correct horse battery staple", requireTotp: true, sessionTtlMs: 60_000, trustProxy: 1, databasePath: path.join(base, "db.sqlite"), uploadDir: path.join(base, "uploads"), maxUploadBytes: 1024, claudeBashSandbox: "required", claudeCommandApproval: "all", claudeHostAccess: "project", claudeMaxConcurrentTurns: 1, claudeAllowedDomains: [], legacyHistoryDir: "/tmp/codex-history", allowedProjectRoots: [base], projectsJson: "[]" };
    const db = new AppDatabase(config.databasePath); databases.push(db); const auth = new AuthService(db, config); await auth.bootstrap();
    const first = await auth.login("admin", config.appPassword!, undefined, "127.0.0.1", "test");
    expect(first.context.fullyAuthenticated).toBe(false);
    const enrollment = await auth.beginTotp(first.context); const codes = auth.completeTotp(first.context, totpCode(enrollment.secret));
    expect(codes).toHaveLength(10);
    expect(db.get<{ count: number }>("SELECT COUNT(*) AS count FROM sessions")?.count).toBe(1);
    db.run("UPDATE users SET last_totp_counter=NULL WHERE username=?", "admin");
    const second = await auth.login("admin", config.appPassword!, totpCode(enrollment.secret), "127.0.0.1", "test");
    expect(second.context.fullyAuthenticated).toBe(true);
    await expect(auth.login("admin", config.appPassword!, totpCode(enrollment.secret), "127.0.0.2", "test")).rejects.toThrow("valid authenticator");
  });
});
