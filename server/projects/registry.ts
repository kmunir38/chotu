import { mkdir, readFile, realpath, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { AppDatabase, nowIso } from "../db/database.js";
import type { Project } from "../types.js";

export type ProjectInput = {
  slug: string;
  displayName: string;
  rootPath: string;
  repositoryUrl?: string | null;
  defaultBranch?: string | null;
  projectType?: string;
  enabled?: boolean;
};

type ProjectRow = {
  id: string;
  slug: string;
  display_name: string;
  root_path: string;
  repository_url: string | null;
  default_branch: string | null;
  project_type: string;
  enabled: number;
  created_at: string;
  updated_at: string;
};

const workspaceGuideMarker = "<!-- codex-remote-workspace-guide:v1 -->";
const workspaceGuideEndMarker = "<!-- /codex-remote-workspace-guide:v1 -->";
const workspaceGuide = `${workspaceGuideMarker}
# Chotu workspace rules

These rules apply to every managed project below this directory, whichever coding agent (Claude or Codex) is working in it.

- Work directly in the selected project directory. Never create a temporary clone, checkout, snapshot, or Git worktree.
- Treat explicit requests to edit, build, test, deploy, commit, merge, or manage branches as tasks to carry through, subject to the normal sandbox and approval boundary.
- Inspect the repository and its local instructions before editing. Preserve unrelated user changes and existing data.
- Implement the requested outcome completely, then run the smallest relevant verification. Never claim a command passed, a deployment succeeded, or a service is healthy without checking it.
- Diagnose failures from evidence. Fix root causes when they are in scope; report the exact blocker when they are not.
- Keep changes focused, secure, maintainable, and consistent with the existing architecture. Do not add speculative infrastructure or duplicate existing mechanisms.
- Read the project's .codex/INDEX.md, PROJECT.md, STATE.md, and DECISIONS.md when present. Use them to avoid repeated discovery, but verify revision-sensitive facts in the actual workspace.
- Update .codex/PROJECT.md or .codex/DECISIONS.md when work reveals durable project facts or architectural decisions. Leave generated INDEX.md, STATE.md, run journals, and handoffs to the workspace service. Never put secrets, credentials, tokens, or raw private configuration in Markdown memory.
- Conserve tokens: search narrowly, read relevant ranges, reuse established patterns, and summarize noisy command output.
- Follow the user's prompt, but think like the project's owner: before starting, briefly flag ambiguity, scope conflicts, risks, or a simpler or safer approach. Ask only when a missing choice would materially change the result; otherwise make a safe, stated assumption and continue.
- After finishing, suggest at most three concrete next steps you noticed. Reply in the user's language, briefly and outcome first.
${workspaceGuideEndMarker}
`;

export class ProjectRegistry {
  private allowedRoots: string[] = [];

  constructor(private db: AppDatabase, private configuredRoots: string[]) {}

  async initialize(projectsJson: string): Promise<void> {
    this.allowedRoots = await Promise.all(this.configuredRoots.map(root => realpath(root)));
    await Promise.all(this.allowedRoots.map(root => ensureWorkspaceGuide(root)));
    let inputs: unknown;
    try { inputs = JSON.parse(projectsJson); } catch { throw new Error("PROJECTS_JSON must be valid JSON"); }
    if (!Array.isArray(inputs)) throw new Error("PROJECTS_JSON must be an array");
    const configured = new Set<string>();
    for (const input of inputs) configured.add((await this.upsert(input as ProjectInput)).id);
    for (const project of this.list(false)) {
      if (!configured.has(project.id)) this.db.run("UPDATE projects SET enabled=0,public_port=NULL,updated_at=? WHERE id=? AND created_in_app=0", nowIso(), project.id);
    }
  }

  list(enabledOnly = true): Project[] {
    const rows = this.db.all<ProjectRow>(`SELECT * FROM projects ${enabledOnly ? "WHERE enabled=1" : ""} ORDER BY display_name COLLATE NOCASE`);
    return rows.map(mapProject);
  }

  get(id: string, requireEnabled = true): Project | null {
    const row = this.db.get<ProjectRow>(`SELECT * FROM projects WHERE id=? ${requireEnabled ? "AND enabled=1" : ""}`, id);
    return row ? mapProject(row) : null;
  }

  /** Creates only the managed directory. Project knowledge is initialized separately. */
  async create(slug: string, displayName: string): Promise<Project> {
    const root = this.allowedRoots[0];
    if (!root) throw new Error("No project root configured");
    validateProjectInput({ slug, displayName, rootPath: root });
    if (this.db.get("SELECT id FROM projects WHERE slug=?", slug)) throw Object.assign(new Error("A project with this name already exists"), { status: 409 });
    const candidate = path.join(root, slug);
    try { await mkdir(candidate, { mode: 0o750 }); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") throw Object.assign(new Error("That directory already exists. Register existing projects in the server configuration."), { status: 409 });
      throw error;
    }
    const project = await this.upsert({ slug, displayName, rootPath: await this.resolveManagedPath(candidate), projectType: "other" });
    this.db.run("UPDATE projects SET created_in_app=1 WHERE id=?", project.id);
    return this.get(project.id)!;
  }

  async ensureCurrent(project: Project): Promise<string> {
    const current = await this.resolveManagedPath(project.rootPath);
    if (current !== project.rootPath) throw new Error("Project root changed after registration");
    return current;
  }

  async upsert(input: ProjectInput): Promise<Project> {
    validateProjectInput(input);
    const rootPath = await this.resolveManagedPath(input.rootPath);
    if (!(await stat(rootPath)).isDirectory()) throw new Error("Project root must be a directory");
    const now = nowIso();
    const existing = this.db.get<{ id: string; created_at: string }>("SELECT id,created_at FROM projects WHERE slug=?", input.slug);
    if (existing && this.get(existing.id, false)?.rootPath !== rootPath && this.db.get("SELECT id FROM conversations WHERE project_id=? LIMIT 1", existing.id)) throw new Error("Cannot move a project with existing conversations to another directory");
    const id = existing?.id ?? randomUUID();
    this.db.run(`INSERT INTO projects (id,slug,display_name,root_path,repository_url,default_branch,project_type,build_config,test_config,preview_config,public_port,enabled,created_at,updated_at)
      VALUES (?,?,?,?,?,?,?,NULL,NULL,NULL,NULL,?,?,?)
      ON CONFLICT(slug) DO UPDATE SET display_name=excluded.display_name,root_path=excluded.root_path,repository_url=excluded.repository_url,
      default_branch=excluded.default_branch,project_type=excluded.project_type,build_config=NULL,test_config=NULL,preview_config=NULL,public_port=NULL,
      enabled=excluded.enabled,updated_at=excluded.updated_at`,
      id, input.slug, input.displayName, rootPath, input.repositoryUrl ?? null, input.defaultBranch ?? null, input.projectType ?? "other",
      input.enabled === false ? 0 : 1, existing?.created_at ?? now, now);
    return this.get(id, false)!;
  }

  async resolveManagedPath(candidate: string): Promise<string> {
    if (!path.isAbsolute(candidate)) throw new Error("Project path must be absolute");
    const resolved = await realpath(candidate);
    const allowed = this.allowedRoots.some(root => {
      const relative = path.relative(root, resolved);
      return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
    });
    if (!allowed) throw new Error("Project path is outside the configured allowed roots");
    return resolved;
  }
}

function validateProjectInput(input: ProjectInput): void {
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(input.slug ?? "")) throw new Error("Project slug must be lowercase kebab-case");
  if (!input.displayName?.trim() || input.displayName.length > 120) throw new Error("Project display name is required and must be at most 120 characters");
  if (!input.rootPath) throw new Error("Project root path is required");
}

function mapProject(row: ProjectRow): Project {
  return {
    id: row.id,
    slug: row.slug,
    displayName: row.display_name,
    rootPath: row.root_path,
    repositoryUrl: row.repository_url,
    defaultBranch: row.default_branch,
    projectType: row.project_type,
    enabled: Boolean(row.enabled),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

async function ensureWorkspaceGuide(root: string): Promise<void> {
  const target = path.join(root, "AGENTS.md");
  let current = "";
  try { current = await readFile(target, "utf8"); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  const start = current.indexOf(workspaceGuideMarker);
  let content: string;
  if (start === -1) content = current.trim() ? `${current.trimEnd()}\n\n${workspaceGuide}` : workspaceGuide;
  else {
    const end = current.indexOf(workspaceGuideEndMarker, start);
    const suffix = end === -1 ? "" : current.slice(end + workspaceGuideEndMarker.length).trim();
    content = `${current.slice(0, start).trimEnd()}${start ? "\n\n" : ""}${workspaceGuide}${suffix ? `\n${suffix}\n` : ""}`;
  }
  if (content !== current) await writeFile(target, content, { encoding: "utf8", mode: 0o640 });
}
