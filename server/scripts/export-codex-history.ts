// One-time, read-only export of Codex-owned transcripts for conversations created before the Claude migration.
// The application serves these files as read-only history; it never resumes a Codex thread with Claude.
//
//   npm run codex:export -- --database /var/lib/codex-remote/codex-remote.sqlite [--out DIR] [--codex /usr/bin/codex] [--force]
import { mkdir, rename, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { CodexAppServerClient } from "../codex/client.js";

function option(name: string): string | undefined { const index = process.argv.indexOf(`--${name}`); return index === -1 ? undefined : process.argv[index + 1]; }

async function main() {
  if (typeof process.getuid === "function" && process.getuid() === 0) throw new Error("Run the export as the service account, not root");
  const database = path.resolve(option("database") ?? process.env.DATABASE_PATH ?? "./data/codex-remote.sqlite");
  const out = path.resolve(option("out") ?? process.env.LEGACY_CODEX_HISTORY_DIR ?? path.join(path.dirname(database), "codex-history"));
  const force = process.argv.includes("--force");
  // Read-only: the export must not run application migrations or change metadata.
  const db = new DatabaseSync(database, { readOnly: true });
  const rows = db.prepare("SELECT id,codex_thread_id FROM conversations WHERE codex_thread_id IS NOT NULL ORDER BY created_at").all() as Array<{ id: string; codex_thread_id: string }>;
  db.close();
  await mkdir(out, { recursive: true, mode: 0o700 });
  const codex = new CodexAppServerClient(option("codex") ?? process.env.CODEX_BINARY ?? "codex");
  const summary = { exported: 0, skipped: 0, failed: 0 };
  try {
    await codex.start();
    for (const row of rows) {
      if (!/^[0-9a-f-]{36}$/i.test(row.id)) { summary.failed += 1; console.error(`invalid conversation id ${row.id}`); continue; }
      const target = path.join(out, `${row.id}.json`);
      if (!force && await stat(target).then(() => true, () => false)) { summary.skipped += 1; continue; }
      try {
        const history = await codex.request<{ thread?: { id?: string; turns?: unknown[] } }>("thread/read", { threadId: row.codex_thread_id, includeTurns: true }, 120_000);
        const temporary = `${target}.${process.pid}.tmp`;
        await writeFile(temporary, JSON.stringify({ exportedAt: new Date().toISOString(), conversationId: row.id, provider: "codex", thread: { id: row.codex_thread_id, turns: history.thread?.turns ?? [] } }), { mode: 0o600, flag: "wx" });
        await rename(temporary, target);
        summary.exported += 1;
        console.log(`exported ${row.id} (${history.thread?.turns?.length ?? 0} turns)`);
      } catch (error) {
        summary.failed += 1;
        console.error(`failed ${row.id}: ${error instanceof Error ? error.message : "unknown error"}`);
      }
    }
  } finally { await codex.stop(); }
  console.log(JSON.stringify({ conversations: rows.length, ...summary, out }));
  if (summary.failed) process.exitCode = 2;
}

main().catch(error => { console.error(error instanceof Error ? error.message : String(error)); process.exit(1); });
