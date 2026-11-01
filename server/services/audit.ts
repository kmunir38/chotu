import { randomUUID } from "node:crypto";
import type { AppDatabase } from "../db/database.js";
import { nowIso } from "../db/database.js";

export function audit(db: AppDatabase, action: string, options: { userId?: string; targetType?: string; targetId?: string; ip?: string; details?: unknown } = {}): void {
  db.run("INSERT INTO audit_records (id,user_id,action,target_type,target_id,ip,details,created_at) VALUES (?,?,?,?,?,?,?,?)",
    randomUUID(), options.userId ?? null, action, options.targetType ?? null, options.targetId ?? null, options.ip ?? null,
    options.details === undefined ? null : JSON.stringify(options.details), nowIso());
}
