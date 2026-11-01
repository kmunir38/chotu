import type { NextFunction, Request, Response } from "express";
import type { AuthContext, AuthService } from "../auth/service.js";

declare global {
  namespace Express {
    interface Request { auth?: AuthContext }
  }
}

export function attachAuth(auth: AuthService) {
  return (req: Request, _res: Response, next: NextFunction) => { req.auth = auth.authenticate(req) ?? undefined; next(); };
}

export function requireAuth(req: Request, res: Response, next: NextFunction) {
  if (!req.auth) { res.status(401).json({ error: "Authentication required" }); return; }
  next();
}

export function requireFullAuth(req: Request, res: Response, next: NextFunction) {
  if (!req.auth) { res.status(401).json({ error: "Authentication required" }); return; }
  if (!req.auth.fullyAuthenticated) { res.status(403).json({ error: "Authenticator enrollment required", code: "TOTP_ENROLLMENT_REQUIRED" }); return; }
  next();
}

export function requireCsrf(req: Request, res: Response, next: NextFunction) {
  if (["GET", "HEAD", "OPTIONS"].includes(req.method)) { next(); return; }
  if (!req.auth || req.headers["x-csrf-token"] !== req.auth.csrfToken) { res.status(403).json({ error: "Invalid CSRF token" }); return; }
  next();
}
