import { createHash, createHmac, randomBytes, randomUUID } from "node:crypto";
import QRCode from "qrcode";
import type { Request, Response } from "express";
import type { AppConfig } from "../config.js";
import { AppDatabase, nowIso } from "../db/database.js";
import { hashPassword, verifyPassword } from "./password.js";
import { createTotpSecret, decryptSecret, encryptSecret, hashRecoveryCode, matchingTotpCounter, recoveryCode } from "./totp.js";

/** Set only for the project account: the one project it may see and the model it is locked to. */
export type ProjectScope = { projectSlug: string; model: string; effort: string };
export type AuthContext = { userId: string; sessionId: string; username: string; csrfToken: string; fullyAuthenticated: boolean; totpEnabled: boolean; projectScope: ProjectScope | null };

type UserRole = "owner" | "project";
type UserRow = { id: string; username: string; password_hash: string; totp_secret_encrypted: string | null; totp_pending_encrypted: string | null; totp_enabled: number; last_totp_counter: number | null; role: UserRole };
type SessionRow = { id: string; user_id: string; csrf_token: string; fully_authenticated: number; expires_at: string; username: string; totp_enabled: number; role: UserRole };

export class AuthService {
  private attempts = new Map<string, { count: number; firstAt: number; blockedUntil: number }>();

  constructor(private db: AppDatabase, private config: AppConfig) {}

  async bootstrap(): Promise<void> {
    const current = this.db.get<{ count: number }>("SELECT COUNT(*) AS count FROM users WHERE role='owner'")?.count ?? 0;
    if (current > 0) return;
    const passwordHash = this.config.appPasswordHash ?? (this.config.appPassword ? await hashPassword(this.config.appPassword) : null);
    if (!passwordHash) throw new Error("Set APP_PASSWORD_HASH or APP_PASSWORD to bootstrap the private user");
    if (!passwordHash.startsWith("scrypt$")) throw new Error("APP_PASSWORD_HASH has an unsupported format; generate it with npm run auth:hash");
    const now = nowIso();
    this.db.run("INSERT INTO users (id, username, password_hash, created_at, updated_at) VALUES (?, ?, ?, ?, ?)", randomUUID(), this.config.adminUsername, passwordHash, now, now);
  }

  /** Creates or updates the configured project account. Sessions of project accounts that are no longer configured, or whose password changed, end. */
  async syncProjectAccount(): Promise<void> {
    const account = this.config.projectAccount;
    const stale = account ? "role='project' AND username<>?" : "role='project'";
    this.db.run(`DELETE FROM sessions WHERE user_id IN (SELECT id FROM users WHERE ${stale})`, ...(account ? [account.username] : []));
    if (!account) return;
    const existing = this.db.get<UserRow>("SELECT * FROM users WHERE username=?", account.username);
    if (existing && existing.role !== "project") throw new Error("PROJECT_ACCOUNT_USERNAME belongs to the owner account");
    const unchanged = existing && (account.passwordHash ? existing.password_hash === account.passwordHash : await verifyPassword(account.password!, existing.password_hash));
    if (unchanged) return;
    const passwordHash = account.passwordHash ?? await hashPassword(account.password!);
    const now = nowIso();
    if (existing) {
      this.db.run("UPDATE users SET password_hash=?,updated_at=? WHERE id=?", passwordHash, now, existing.id);
      this.db.run("DELETE FROM sessions WHERE user_id=?", existing.id);
    } else this.db.run("INSERT INTO users (id,username,password_hash,role,created_at,updated_at) VALUES (?,?,?,'project',?,?)", randomUUID(), account.username, passwordHash, now, now);
  }

  async login(username: string, password: string, secondFactor: string | undefined, ip: string, userAgent: string): Promise<{ token: string; context: AuthContext }> {
    this.checkRate(ip);
    const user = this.db.get<UserRow>("SELECT * FROM users WHERE username = ?", username);
    const passwordOk = user ? await verifyPassword(password, user.password_hash) : await this.fakePasswordCheck(password);
    if (!user || !passwordOk || (user.role === "project" && !this.scopeFor(user))) {
      this.recordFailure(ip);
      throw new AuthError("Invalid credentials", 401);
    }
    if (user.role === "project") {
      this.attempts.delete(ip);
      return this.createSession(user, ip, userAgent, true);
    }
    if (user.totp_enabled) {
      if (!secondFactor || !this.verifySecondFactor(user, secondFactor)) {
        this.recordFailure(ip);
        throw new AuthError("A valid authenticator or recovery code is required", 401);
      }
    }
    this.attempts.delete(ip);
    const fullyAuthenticated = Boolean(user.totp_enabled) || !this.config.requireTotp;
    return this.createSession(user, ip, userAgent, fullyAuthenticated);
  }

  authenticate(req: Request): AuthContext | null {
    const token = parseCookies(req.headers.cookie ?? "").crw_session;
    if (!token) return null;
    const row = this.db.get<SessionRow>(`
      SELECT s.id, s.user_id, s.csrf_token, s.fully_authenticated, s.expires_at, u.username, u.totp_enabled, u.role
      FROM sessions s JOIN users u ON u.id=s.user_id WHERE s.token_hash=?`, this.tokenHash(token));
    const projectScope = row?.role === "project" ? this.scopeFor(row) : null;
    if (!row || Date.parse(row.expires_at) <= Date.now() || (row.role === "project" && !projectScope)) {
      if (row) this.db.run("DELETE FROM sessions WHERE id=?", row.id);
      return null;
    }
    this.db.run("UPDATE sessions SET last_seen_at=? WHERE id=?", nowIso(), row.id);
    return { userId: row.user_id, sessionId: row.id, username: row.username, csrfToken: row.csrf_token, fullyAuthenticated: Boolean(row.fully_authenticated), totpEnabled: Boolean(row.totp_enabled), projectScope };
  }

  setCookie(res: Response, token: string): void {
    res.cookie("crw_session", token, { httpOnly: true, secure: this.config.production, sameSite: "strict", path: "/", maxAge: this.config.sessionTtlMs });
  }

  logout(context: AuthContext): void { this.db.run("DELETE FROM sessions WHERE id=?", context.sessionId); }
  isSessionValid(context: AuthContext): boolean { return Boolean(this.db.get("SELECT id FROM sessions WHERE id=? AND user_id=? AND fully_authenticated=1 AND expires_at>?", context.sessionId, context.userId, nowIso())); }
  clearCookie(res: Response): void { res.clearCookie("crw_session", { httpOnly: true, secure: this.config.production, sameSite: "strict", path: "/" }); }

  async beginTotp(context: AuthContext): Promise<{ qrDataUrl: string; secret: string; uri: string }> {
    if (context.projectScope) throw new AuthError("The project account does not use an authenticator", 403);
    if (context.totpEnabled) throw new AuthError("Authenticator is already enabled", 409);
    const secret = createTotpSecret();
    const encrypted = encryptSecret(secret, this.config.encryptionKey);
    this.db.run("UPDATE users SET totp_pending_encrypted=?, updated_at=? WHERE id=?", encrypted, nowIso(), context.userId);
    const issuer = "Chotu";
    const label = `${issuer}:${context.username}`;
    const uri = `otpauth://totp/${encodeURIComponent(label)}?secret=${secret}&issuer=${encodeURIComponent(issuer)}&algorithm=SHA1&digits=6&period=30`;
    return { qrDataUrl: await QRCode.toDataURL(uri, { errorCorrectionLevel: "M", margin: 1, width: 240 }), secret, uri };
  }

  completeTotp(context: AuthContext, token: string): string[] {
    if (context.projectScope) throw new AuthError("The project account does not use an authenticator", 403);
    const user = this.db.get<UserRow>("SELECT * FROM users WHERE id=?", context.userId);
    if (!user?.totp_pending_encrypted) throw new AuthError("Start authenticator enrollment first", 400);
    const secret = decryptSecret(user.totp_pending_encrypted, this.config.encryptionKey);
    const totpCounter = matchingTotpCounter(secret, token);
    if (totpCounter === null) throw new AuthError("Invalid authenticator code", 400);
    const codes = Array.from({ length: 10 }, recoveryCode);
    const now = nowIso();
    this.db.raw.exec("BEGIN IMMEDIATE");
    try {
      this.db.run("UPDATE users SET totp_secret_encrypted=?, totp_pending_encrypted=NULL, totp_enabled=1, last_totp_counter=?, updated_at=? WHERE id=?", user.totp_pending_encrypted, totpCounter, now, context.userId);
      this.db.run("DELETE FROM recovery_codes WHERE user_id=?", context.userId);
      for (const code of codes) this.db.run("INSERT INTO recovery_codes (id,user_id,code_hash,created_at) VALUES (?,?,?,?)", randomUUID(), context.userId, hashRecoveryCode(code, this.config.sessionSecret), now);
      this.db.run("UPDATE sessions SET fully_authenticated=1 WHERE id=?", context.sessionId);
      this.db.run("DELETE FROM sessions WHERE user_id=? AND id<>?", context.userId, context.sessionId);
      this.db.raw.exec("COMMIT");
    } catch (error) {
      this.db.raw.exec("ROLLBACK");
      throw error;
    }
    return codes;
  }

  private verifySecondFactor(user: UserRow, token: string): boolean {
    if (user.totp_secret_encrypted) { const counter = matchingTotpCounter(decryptSecret(user.totp_secret_encrypted, this.config.encryptionKey), token.replace(/\s/g, "")); if (counter !== null && (user.last_totp_counter === null || counter > user.last_totp_counter)) { const updated = this.db.run("UPDATE users SET last_totp_counter=?,updated_at=? WHERE id=? AND (last_totp_counter IS NULL OR last_totp_counter<?)", counter, nowIso(), user.id, counter); if (Number(updated.changes) === 1) return true; } }
    const codeHash = hashRecoveryCode(token, this.config.sessionSecret);
    const recovery = this.db.get<{ id: string }>("SELECT id FROM recovery_codes WHERE user_id=? AND code_hash=? AND used_at IS NULL", user.id, codeHash);
    if (!recovery) return false;
    const update = this.db.run("UPDATE recovery_codes SET used_at=? WHERE id=? AND used_at IS NULL", nowIso(), recovery.id); if (Number(update.changes) !== 1) return false;
    return true;
  }

  private createSession(user: UserRow, ip: string, userAgent: string, fullyAuthenticated: boolean): { token: string; context: AuthContext } {
    const token = randomBytes(32).toString("base64url");
    const id = randomUUID();
    const csrfToken = randomBytes(24).toString("base64url");
    const now = nowIso();
    const expiresAt = new Date(Date.now() + this.config.sessionTtlMs).toISOString();
    this.db.run("INSERT INTO sessions (id,user_id,token_hash,csrf_token,fully_authenticated,ip,user_agent,expires_at,created_at,last_seen_at) VALUES (?,?,?,?,?,?,?,?,?,?)", id, user.id, this.tokenHash(token), csrfToken, fullyAuthenticated ? 1 : 0, ip, userAgent.slice(0, 500), expiresAt, now, now);
    return { token, context: { userId: user.id, sessionId: id, username: user.username, csrfToken, fullyAuthenticated, totpEnabled: Boolean(user.totp_enabled), projectScope: user.role === "project" ? this.scopeFor(user) : null } };
  }

  /** A project user has access only while it is the configured project account. */
  private scopeFor(user: { username: string }): ProjectScope | null {
    const account = this.config.projectAccount;
    return account?.username === user.username ? { projectSlug: account.projectSlug, model: account.model, effort: account.effort } : null;
  }

  private tokenHash(token: string): string { return createHmac("sha256", this.config.sessionSecret).update(token).digest("hex"); }
  private async fakePasswordCheck(password: string): Promise<boolean> {
    const fake = `scrypt$32768$8$1$MDEyMzQ1Njc4OWFiY2RlZg$1Fx9SLzf-B9A3ILfPKfy75rOdgf0peV5WE22LWQCG8k`;
    return verifyPassword(password, fake);
  }
  private checkRate(ip: string): void {
    if (!this.attempts.has(ip) && this.attempts.size >= 10_000) this.attempts.delete(this.attempts.keys().next().value as string);
    const entry = this.attempts.get(ip);
    if (entry?.blockedUntil && entry.blockedUntil > Date.now()) throw new AuthError("Too many login attempts. Try again later.", 429);
    if (entry && Date.now() - entry.firstAt > 15 * 60_000) this.attempts.delete(ip);
  }
  private recordFailure(ip: string): void {
    const existing = this.attempts.get(ip);
    const entry = existing && Date.now() - existing.firstAt <= 15 * 60_000 ? existing : { count: 0, firstAt: Date.now(), blockedUntil: 0 };
    entry.count += 1;
    if (entry.count >= 5) entry.blockedUntil = Date.now() + Math.min(15 * 60_000, 30_000 * 2 ** (entry.count - 5));
    this.attempts.set(ip, entry);
  }
}

export class AuthError extends Error { constructor(message: string, public status: number) { super(message); } }

function parseCookies(header: string): Record<string, string> { const result: Record<string, string> = {}; for (const part of header.split(";")) { const separator = part.indexOf("="); if (separator <= 0) continue; const key = part.slice(0, separator).trim(); try { result[key] = decodeURIComponent(part.slice(separator + 1).trim()); } catch { continue; } } return result; }
