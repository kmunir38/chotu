import { DatabaseSync } from "node:sqlite";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { AppDatabase } from "../server/db/database.js";

it("migrates existing one-task conversations without losing metadata and is restart-safe", async () => {
  const filename = path.join(await mkdtemp(path.join(tmpdir(), "crw-migration-")), "test.sqlite");
  let db = new AppDatabase(filename);
  db.run("INSERT INTO projects (id,slug,display_name,root_path,project_type,created_at,updated_at) VALUES ('project','project','Project','/test','other','now','now')");
  db.run("INSERT INTO conversations (id,project_id,title,created_at,updated_at) VALUES ('conversation','project','Existing chat','now','now')");
  db.run("INSERT INTO project_tasks (id,project_id,conversation_id,workspace_kind,base_sha,worktree_path,status,final_summary,created_at,updated_at) VALUES ('old','project','conversation','git','base','/old','completed','Keep me','now','now')");
  const before = db.get("SELECT * FROM project_tasks WHERE id='old'");
  db.close();
  const legacy = new DatabaseSync(filename);
  const schema = (legacy.prepare("SELECT sql FROM sqlite_master WHERE name='project_tasks'").get() as { sql: string }).sql;
  legacy.exec("ALTER TABLE project_tasks RENAME TO project_tasks_temp");
  legacy.exec(schema.replace("conversation_id TEXT NOT NULL", "conversation_id TEXT NOT NULL UNIQUE"));
  legacy.exec("INSERT INTO project_tasks SELECT * FROM project_tasks_temp; DROP TABLE project_tasks_temp"); legacy.close();
  db = new AppDatabase(filename);
  expect(db.get("SELECT * FROM project_tasks WHERE id='old'")).toEqual(before);
  db.run("INSERT INTO project_tasks (id,project_id,conversation_id,workspace_kind,base_sha,worktree_path,status,created_at,updated_at) VALUES ('new','project','conversation','git','next','/new','idle','later','later')");
  expect(db.all("PRAGMA foreign_key_check")).toEqual([]); db.close();
  db = new AppDatabase(filename);
  expect(db.get<{ n: number }>("SELECT count(*) n FROM project_tasks")?.n).toBe(2); db.close();
});

it("adds Claude metadata without overwriting Codex thread IDs", async () => {
  const filename = path.join(await mkdtemp(path.join(tmpdir(), "crw-provider-migration-")), "test.sqlite");
  let db = new AppDatabase(filename);
  db.run("INSERT INTO projects (id,slug,display_name,root_path,project_type,created_at,updated_at) VALUES ('project','project','Project','/test','other','now','now')");
  db.run("INSERT INTO conversations (id,project_id,codex_thread_id,title,model,reasoning_effort,status,created_at,updated_at) VALUES ('with-thread','project','thread-1','Codex chat','gpt-model','high','completed','now','now')");
  db.run("INSERT INTO conversations (id,project_id,title,model,reasoning_effort,created_at,updated_at) VALUES ('never-started','project','Empty chat','gpt-model','high','now','now')");
  db.close();
  // Recreate the pre-migration schema.
  const legacy = new DatabaseSync(filename);
  legacy.exec("DROP INDEX conversations_claude_session_idx; ALTER TABLE conversations DROP COLUMN claude_session_id; ALTER TABLE conversations DROP COLUMN provider; ALTER TABLE conversations DROP COLUMN legacy; UPDATE conversations SET model='gpt-model',reasoning_effort='high'");
  legacy.close();
  db = new AppDatabase(filename);
  expect(db.get("SELECT provider,codex_thread_id,model,reasoning_effort,claude_session_id FROM conversations WHERE id='with-thread'")).toEqual({ provider: "codex", codex_thread_id: "thread-1", model: "gpt-model", reasoning_effort: "high", claude_session_id: null });
  expect(db.get("SELECT provider,codex_thread_id,model,reasoning_effort FROM conversations WHERE id='never-started'")).toEqual({ provider: "claude", codex_thread_id: null, model: null, reasoning_effort: null });
  // Codex conversations from before the migration are marked legacy: they stay read-only even when Codex is the active provider.
  expect(db.all("SELECT id,legacy FROM conversations ORDER BY id")).toEqual([{ id: "never-started", legacy: 0 }, { id: "with-thread", legacy: 1 }]);
  db.run("INSERT INTO conversations (id,project_id,provider,codex_thread_id,title,status,created_at,updated_at) VALUES ('live-codex','project','codex','thread-2','Live Codex chat','idle','now','now')");
  db.run("UPDATE conversations SET claude_session_id='s1' WHERE id='never-started'");
  expect(() => db.run("UPDATE conversations SET claude_session_id='s1' WHERE id='with-thread'")).toThrow();
  db.close();
  // Re-running migrations is a no-op and never flips a later Claude conversation back.
  db = new AppDatabase(filename);
  expect(db.get<{ provider: string }>("SELECT provider FROM conversations WHERE id='never-started'")?.provider).toBe("claude");
  expect(db.get("SELECT legacy FROM conversations WHERE id='live-codex'")).toEqual({ legacy: 0 });
  db.close();
});
