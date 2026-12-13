import { mkdirSync, chmodSync, existsSync } from "node:fs";
import path from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";

export class AppDatabase {
  readonly raw: DatabaseSync;

  constructor(filename: string) {
    mkdirSync(path.dirname(filename), { recursive: true, mode: 0o700 });
    this.raw = new DatabaseSync(filename);
    this.raw.exec("PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA synchronous=NORMAL; PRAGMA busy_timeout=5000;");
    if (filename !== ":memory:") for (const file of [filename, `${filename}-wal`, `${filename}-shm`]) if (existsSync(file)) chmodSync(file, 0o600);
    this.migrate();
  }

  run(sql: string, ...params: SQLInputValue[]) {
    return this.raw.prepare(sql).run(...params);
  }

  get<T>(sql: string, ...params: SQLInputValue[]): T | undefined {
    return this.raw.prepare(sql).get(...params) as T | undefined;
  }

  all<T>(sql: string, ...params: SQLInputValue[]): T[] {
    return this.raw.prepare(sql).all(...params) as T[];
  }

  close(): void { this.raw.close(); }

  private migrate(): void {
    this.raw.exec(`
      CREATE TABLE IF NOT EXISTS users (
        id TEXT PRIMARY KEY,
        username TEXT NOT NULL UNIQUE,
        password_hash TEXT NOT NULL,
        totp_secret_encrypted TEXT,
        totp_pending_encrypted TEXT,
        totp_enabled INTEGER NOT NULL DEFAULT 0,
        last_totp_counter INTEGER,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS recovery_codes (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        code_hash TEXT NOT NULL UNIQUE,
        used_at TEXT,
        created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS sessions (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        token_hash TEXT NOT NULL UNIQUE,
        csrf_token TEXT NOT NULL,
        fully_authenticated INTEGER NOT NULL DEFAULT 0,
        ip TEXT,
        user_agent TEXT,
        expires_at TEXT NOT NULL,
        created_at TEXT NOT NULL,
        last_seen_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS sessions_token_idx ON sessions(token_hash);
      CREATE TABLE IF NOT EXISTS projects (
        id TEXT PRIMARY KEY,
        slug TEXT NOT NULL UNIQUE,
        display_name TEXT NOT NULL,
        root_path TEXT NOT NULL UNIQUE,
        repository_url TEXT,
        default_branch TEXT,
        project_type TEXT NOT NULL,
        build_config TEXT,
        test_config TEXT,
        preview_config TEXT,
        enabled INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS conversations (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(id),
        codex_thread_id TEXT UNIQUE,
        title TEXT NOT NULL,
        model TEXT,
        reasoning_effort TEXT,
        active_turn_id TEXT,
        status TEXT NOT NULL DEFAULT 'idle',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS conversations_project_idx ON conversations(project_id, updated_at DESC);
      CREATE TABLE IF NOT EXISTS task_state (
        id TEXT PRIMARY KEY,
        conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
        state TEXT NOT NULL,
        details TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS project_tasks (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(id),
        conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
        workspace_kind TEXT NOT NULL,
        branch TEXT,
        base_branch TEXT,
        base_sha TEXT NOT NULL,
        worktree_path TEXT NOT NULL,
        codex_thread_id TEXT,
        status TEXT NOT NULL,
        validation_results TEXT,
        final_summary TEXT,
        preview_status TEXT,
        preview_port INTEGER,
        preview_last_accessed_at TEXT,
        error TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        completed_at TEXT
      );
      CREATE INDEX IF NOT EXISTS project_tasks_project_status_idx ON project_tasks(project_id,status,updated_at DESC);
      CREATE TABLE IF NOT EXISTS attachments (
        id TEXT PRIMARY KEY,
        conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
        original_name TEXT NOT NULL,
        stored_name TEXT NOT NULL UNIQUE,
        mime_type TEXT NOT NULL,
        byte_size INTEGER NOT NULL,
        sha256 TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS approvals (
        id TEXT PRIMARY KEY,
        conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
        rpc_request_id TEXT NOT NULL,
        method TEXT NOT NULL,
        params TEXT NOT NULL,
        status TEXT NOT NULL,
        decision TEXT,
        created_at TEXT NOT NULL,
        resolved_at TEXT
      );
      CREATE INDEX IF NOT EXISTS approvals_pending_idx ON approvals(status, conversation_id);
      CREATE TABLE IF NOT EXISTS previews (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        conversation_id TEXT REFERENCES conversations(id) ON DELETE SET NULL,
        status TEXT NOT NULL,
        url TEXT,
        metadata TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS audit_records (
        id TEXT PRIMARY KEY,
        user_id TEXT,
        action TEXT NOT NULL,
        target_type TEXT,
        target_id TEXT,
        ip TEXT,
        details TEXT,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS audit_created_idx ON audit_records(created_at DESC);
      CREATE TABLE IF NOT EXISTS project_memory (
        project_id TEXT PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
        revision INTEGER NOT NULL DEFAULT 0,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS conversation_handoffs (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        from_conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
        to_conversation_id TEXT NOT NULL UNIQUE REFERENCES conversations(id) ON DELETE CASCADE,
        operation_id TEXT NOT NULL UNIQUE,
        memory_revision INTEGER NOT NULL,
        relative_path TEXT NOT NULL,
        status TEXT NOT NULL,
        created_at TEXT NOT NULL,
        completed_at TEXT
      );
      CREATE INDEX IF NOT EXISTS conversation_handoffs_from_idx ON conversation_handoffs(from_conversation_id,created_at DESC);
      CREATE TABLE IF NOT EXISTS message_operations (
        id TEXT PRIMARY KEY,
        conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
        request_hash TEXT NOT NULL,
        status TEXT NOT NULL,
        turn_id TEXT,
        error TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS message_operations_conversation_idx ON message_operations(conversation_id,created_at DESC);
      CREATE TABLE IF NOT EXISTS queued_messages (
        id TEXT PRIMARY KEY,
        conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
        operation_id TEXT NOT NULL UNIQUE,
        request_hash TEXT NOT NULL,
        text TEXT NOT NULL,
        model TEXT,
        reasoning_effort TEXT,
        attachments_json TEXT NOT NULL DEFAULT '[]',
        status TEXT NOT NULL,
        turn_id TEXT,
        attempt_count INTEGER NOT NULL DEFAULT 0,
        error TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS queued_messages_status_idx ON queued_messages(status,created_at);
      CREATE INDEX IF NOT EXISTS queued_messages_conversation_idx ON queued_messages(conversation_id,created_at);
    `);
    // Older installations allowed only one task per conversation. Rebuild just
    // this metadata table transactionally, preserving every task and audit ID.
    const taskSchema = this.get<{ sql: string }>("SELECT sql FROM sqlite_master WHERE type='table' AND name='project_tasks'")!.sql;
    if (/conversation_id TEXT NOT NULL UNIQUE/i.test(taskSchema)) {
      this.raw.exec("BEGIN IMMEDIATE");
      try {
        this.raw.exec(taskSchema.replace("project_tasks", "project_tasks_next").replace(/conversation_id TEXT NOT NULL UNIQUE/i, "conversation_id TEXT NOT NULL"));
        this.raw.exec(`INSERT INTO project_tasks_next SELECT * FROM project_tasks;
          DROP TABLE project_tasks;
          ALTER TABLE project_tasks_next RENAME TO project_tasks;
          CREATE INDEX project_tasks_project_status_idx ON project_tasks(project_id,status,updated_at DESC);
          COMMIT;`);
      } catch (error) { this.raw.exec("ROLLBACK"); throw error; }
    }
    this.raw.exec("CREATE INDEX IF NOT EXISTS project_tasks_conversation_idx ON project_tasks(conversation_id,created_at DESC)");
    const taskColumns = this.all<{ name: string }>("PRAGMA table_info(project_tasks)");
    if (!taskColumns.some(column => column.name === "review_changed_files")) this.raw.exec("ALTER TABLE project_tasks ADD COLUMN review_changed_files TEXT");
    if (!taskColumns.some(column => column.name === "review_stat")) this.raw.exec("ALTER TABLE project_tasks ADD COLUMN review_stat TEXT");
    if (!taskColumns.some(column => column.name === "review_diff")) this.raw.exec("ALTER TABLE project_tasks ADD COLUMN review_diff TEXT");
    if (!taskColumns.some(column => column.name === "integrated_sha")) this.raw.exec("ALTER TABLE project_tasks ADD COLUMN integrated_sha TEXT");
    const userColumns = this.all<{ name: string }>("PRAGMA table_info(users)");
    if (!userColumns.some((column) => column.name === "last_totp_counter")) this.raw.exec("ALTER TABLE users ADD COLUMN last_totp_counter INTEGER");
    // `project` users are the configured project account; the role is stored so removing its configuration can never widen it to the owner's access.
    if (!userColumns.some((column) => column.name === "role")) this.raw.exec("ALTER TABLE users ADD COLUMN role TEXT NOT NULL DEFAULT 'owner'");
    const projectColumns = this.all<{ name: string }>("PRAGMA table_info(projects)");
    if (!projectColumns.some(column => column.name === "created_in_app")) this.raw.exec("ALTER TABLE projects ADD COLUMN created_in_app INTEGER NOT NULL DEFAULT 0");
    if (!projectColumns.some(column => column.name === "public_port")) this.raw.exec("ALTER TABLE projects ADD COLUMN public_port INTEGER; CREATE UNIQUE INDEX IF NOT EXISTS projects_public_port_idx ON projects(public_port)");
    const conversationColumns = this.all<{ name: string }>("PRAGMA table_info(conversations)");
    if (!conversationColumns.some(column => column.name === "predecessor_conversation_id")) this.raw.exec("ALTER TABLE conversations ADD COLUMN predecessor_conversation_id TEXT");
    if (!conversationColumns.some(column => column.name === "successor_conversation_id")) this.raw.exec("ALTER TABLE conversations ADD COLUMN successor_conversation_id TEXT");
    if (!conversationColumns.some(column => column.name === "handoff_id")) this.raw.exec("ALTER TABLE conversations ADD COLUMN handoff_id TEXT");
    if (!conversationColumns.some(column => column.name === "memory_revision")) this.raw.exec("ALTER TABLE conversations ADD COLUMN memory_revision INTEGER NOT NULL DEFAULT 0");
    if (!conversationColumns.some(column => column.name === "context_used_tokens")) this.raw.exec("ALTER TABLE conversations ADD COLUMN context_used_tokens INTEGER");
    if (!conversationColumns.some(column => column.name === "context_window_tokens")) this.raw.exec("ALTER TABLE conversations ADD COLUMN context_window_tokens INTEGER");
    if (!conversationColumns.some(column => column.name === "context_state")) this.raw.exec("ALTER TABLE conversations ADD COLUMN context_state TEXT NOT NULL DEFAULT 'unknown'");
    if (!conversationColumns.some(column => column.name === "compacted_at")) this.raw.exec("ALTER TABLE conversations ADD COLUMN compacted_at TEXT");
    if (!conversationColumns.some(column => column.name === "provider")) {
      // Conversations with a Codex thread stay Codex-owned and read-only. Ones that never reached
      // Codex have no transcript to preserve, so they move to Claude without their Codex model choice.
      this.raw.exec("BEGIN IMMEDIATE");
      try {
        this.raw.exec("ALTER TABLE conversations ADD COLUMN provider TEXT NOT NULL DEFAULT 'codex'");
        this.raw.exec("UPDATE conversations SET provider='claude',model=NULL,reasoning_effort=NULL WHERE codex_thread_id IS NULL");
        this.raw.exec("COMMIT");
      } catch (error) { this.raw.exec("ROLLBACK"); throw error; }
    }
    if (!conversationColumns.some(column => column.name === "claude_session_id")) this.raw.exec("ALTER TABLE conversations ADD COLUMN claude_session_id TEXT");
    // Restricted conversations belong to the project account: every turn in them runs confined to the project on the locked model.
    if (!conversationColumns.some(column => column.name === "restricted")) this.raw.exec("ALTER TABLE conversations ADD COLUMN restricted INTEGER NOT NULL DEFAULT 0");
    if (!conversationColumns.some(column => column.name === "legacy")) {
      // Codex conversations that exist now predate the Claude migration; their threads live in the old ~/.codex and
      // are served from the one-time export. New Codex conversations (AGENT_PROVIDER=codex) are live, not legacy.
      this.raw.exec("BEGIN IMMEDIATE");
      try {
        this.raw.exec("ALTER TABLE conversations ADD COLUMN legacy INTEGER NOT NULL DEFAULT 0");
        this.raw.exec("UPDATE conversations SET legacy=1 WHERE provider='codex'");
        this.raw.exec("COMMIT");
      } catch (error) { this.raw.exec("ROLLBACK"); throw error; }
    }
    this.raw.exec("CREATE UNIQUE INDEX IF NOT EXISTS conversations_claude_session_idx ON conversations(claude_session_id) WHERE claude_session_id IS NOT NULL");
    this.raw.exec("CREATE INDEX IF NOT EXISTS conversations_predecessor_idx ON conversations(predecessor_conversation_id); CREATE INDEX IF NOT EXISTS conversations_successor_idx ON conversations(successor_conversation_id)");
    const attachmentColumns = this.all<{ name: string }>("PRAGMA table_info(attachments)");
    if (!attachmentColumns.some(column => column.name === "upload_operation_id")) this.raw.exec("ALTER TABLE attachments ADD COLUMN upload_operation_id TEXT");
    this.raw.exec("CREATE UNIQUE INDEX IF NOT EXISTS attachments_upload_operation_idx ON attachments(conversation_id,upload_operation_id) WHERE upload_operation_id IS NOT NULL");
  }
}

export function nowIso(): string { return new Date().toISOString(); }
