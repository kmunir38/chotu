import { mkdir, mkdtemp, readFile, readdir, realpath, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { AppDatabase } from "../server/db/database.js";
import { ProjectRegistry } from "../server/projects/registry.js";

const databases: AppDatabase[] = [];
afterEach(() => { for (const db of databases.splice(0)) db.close(); });

async function setup(prefix: string) {
  const base = await mkdtemp(path.join(tmpdir(), prefix));
  const allowed = path.join(base, "allowed");
  await mkdir(allowed, { recursive: true });
  const db = new AppDatabase(path.join(base, "test.sqlite"));
  databases.push(db);
  const registry = new ProjectRegistry(db, [allowed]);
  return { base, allowed, db, registry };
}

describe("ProjectRegistry direct workspaces", () => {
  it("accepts descendants and rejects symlink escapes", async () => {
    const { base, allowed, registry } = await setup("crw-path-test-");
    const project = path.join(allowed, "project"), outside = path.join(base, "outside");
    await mkdir(project); await mkdir(outside); await symlink(outside, path.join(allowed, "escape"));
    await registry.initialize("[]");
    expect(await registry.resolveManagedPath(project)).toBe(await realpath(project));
    await expect(registry.resolveManagedPath(path.join(allowed, "escape"))).rejects.toThrow("outside");
  });

  it("creates the inherited workspace guide with strict direct-edit rules", async () => {
    const { allowed, registry } = await setup("crw-guide-test-");
    await registry.initialize("[]");
    const guide = await readFile(path.join(allowed, "AGENTS.md"), "utf8");
    expect(guide).toContain("Work directly in the selected project directory");
    expect(guide).toContain("Never create a temporary clone");
    expect(guide).toContain("build, test, deploy, commit, merge");
  });

  it("upgrades its managed guide block without retaining stale rules", async () => {
    const { allowed, registry } = await setup("crw-guide-upgrade-test-");
    await writeFile(path.join(allowed, "AGENTS.md"), "Personal rule.\n\n<!-- codex-remote-workspace-guide:v1 -->\nOld managed rules.\n");
    await registry.initialize("[]");
    const guide = await readFile(path.join(allowed, "AGENTS.md"), "utf8");
    expect(guide).toContain("Personal rule.");
    expect(guide).toContain("Update .codex/PROJECT.md or .codex/DECISIONS.md");
    expect(guide).toContain("<!-- /codex-remote-workspace-guide:v1 -->");
    expect(guide).not.toContain("Old managed rules.");
  });

  it("disables configured projects removed from the authoritative configuration", async () => {
    const { allowed, registry } = await setup("crw-authority-test-");
    const root = path.join(allowed, "project"); await mkdir(root);
    await registry.initialize(JSON.stringify([{ slug: "site", displayName: "Site", rootPath: root }]));
    expect(registry.list()).toHaveLength(1);
    await registry.initialize("[]");
    expect(registry.list()).toHaveLength(0);
  });

  it("creates a clean directory without Git, starter files, or preview metadata", async () => {
    const { allowed, registry } = await setup("crw-create-test-");
    await registry.initialize("[]");
    const created = await registry.create("clean-project", "Clean Project");
    expect(created).toMatchObject({ slug: "clean-project", defaultBranch: null, projectType: "other" });
    expect(await readdir(created.rootPath)).toEqual([]);
    expect(created.rootPath).toBe(path.join(allowed, "clean-project"));
    expect(created).not.toHaveProperty("previewUrl");
    expect(created).not.toHaveProperty("publicPort");
  });

  it("drops legacy build and preview configuration during registration", async () => {
    const { allowed, db, registry } = await setup("crw-legacy-config-test-");
    const root = path.join(allowed, "project"); await mkdir(root);
    await registry.initialize("[]");
    await registry.upsert({ slug: "site", displayName: "Site", rootPath: root, buildConfig: { command: "npm run build" }, previewConfig: { command: "npm start" } } as any);
    expect(db.get<{ build_config:null; preview_config:null; public_port:null }>("SELECT build_config,preview_config,public_port FROM projects WHERE slug='site'")).toEqual({ build_config: null, preview_config: null, public_port: null });
  });
});
