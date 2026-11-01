import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../server/app.js";
import { loadConfig } from "../server/config.js";
import { AppDatabase, nowIso } from "../server/db/database.js";
import { EventHub } from "../server/services/event-hub.js";

let server: Server | undefined;
let db: AppDatabase | undefined;
let root: string | undefined;

afterEach(async () => {
  if (server) await new Promise<void>(resolve => server!.close(() => resolve()));
  server = undefined;
  db?.close();
  db = undefined;
  if (root) await rm(root, { recursive: true, force: true });
  root = undefined;
});

describe("authenticated attachment content", () => {
  it("serves owned files inline without exposing their stored path", async () => {
    root = await mkdtemp(path.join(tmpdir(), "crw-attachment-"));
    const uploadDir = path.join(root, "uploads");
    const projectRoot = path.join(root, "project");
    await mkdir(projectRoot);
    const config = loadConfig({
      SESSION_SECRET: "s".repeat(32),
      APP_ENCRYPTION_KEY: "e".repeat(32),
      DATABASE_PATH: path.join(root, "app.sqlite"),
      UPLOAD_DIR: uploadDir,
      ALLOWED_PROJECT_ROOTS: projectRoot,
      MIN_FREE_DISK_BYTES: "1",
    });
    db = new AppDatabase(config.databasePath);
    const now = nowIso();
    db.run("INSERT INTO projects (id,slug,display_name,root_path,project_type,enabled,created_at,updated_at) VALUES ('project','project','Project',?,'other',1,?,?)", projectRoot, now, now);
    db.run("INSERT INTO conversations (id,project_id,title,status,created_at,updated_at) VALUES ('conversation','project','Conversation','idle',?,?)", now, now);
    const body = Buffer.from("attachment contents\n");
    const storedName = path.join("project", "conversation", "random-name.txt");
    await mkdir(path.join(uploadDir, "project", "conversation"), { recursive: true });
    await writeFile(path.join(uploadDir, storedName), body);
    db.run("INSERT INTO attachments (id,conversation_id,original_name,stored_name,mime_type,byte_size,sha256,created_at) VALUES ('attachment','conversation','notes.txt',?,'text/plain',?,?,?)",
      storedName, body.length, createHash("sha256").update(body).digest("hex"), now);

    const auth = {
      authenticate: vi.fn(() => ({ userId: "user", sessionId: "session", username: "admin", csrfToken: "csrf", fullyAuthenticated: true, totpEnabled: false })),
      isSessionValid: vi.fn(() => true),
    };
    const workspace = {
      readiness: vi.fn(() => ({ ready: true, status: "ready" })),
      getConversation: vi.fn((id: string) => id === "conversation" ? { id, projectId: "project" } : null),
    };
    const app = createApp({ config, db, auth, projects: {}, workspace, events: new EventHub() } as never);
    server = app.listen(0, "127.0.0.1");
    await new Promise<void>(resolve => server!.once("listening", resolve));
    const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

    const list = await fetch(`${origin}/api/conversations/conversation/attachments`);
    expect(list.status).toBe(200);
    const listed = await list.json() as { attachments: Array<Record<string, unknown>> };
    expect(listed.attachments[0]).toMatchObject({
      id: "attachment",
      originalName: "notes.txt",
      contentUrl: "/api/conversations/conversation/attachments/attachment/content",
    });
    expect(JSON.stringify(listed)).not.toContain("random-name");
    expect(JSON.stringify(listed)).not.toContain(uploadDir);

    const content = await fetch(`${origin}/api/conversations/conversation/attachments/attachment/content`);
    expect(content.status).toBe(200);
    expect(content.headers.get("content-type")).toMatch(/^text\/plain/);
    expect(content.headers.get("content-disposition")).toContain("notes.txt");
    expect(await content.text()).toBe(body.toString());
    expect((await fetch(`${origin}/api/conversations/other/attachments/attachment/content`)).status).toBe(404);

    const wav = Buffer.from("RIFF\0\0\0\0WAVEfmt ");
    const upload = await fetch(`${origin}/api/conversations/conversation/attachments`, {
      method: "POST",
      headers: {
        "content-type": "application/octet-stream",
        "x-content-type": "audio/wav",
        "x-file-name": "voice-note.wav",
        "x-upload-operation-id": "audio-upload-one",
        "x-csrf-token": "csrf",
      },
      body: wav,
    });
    expect(upload.status).toBe(201);
    const uploaded = await upload.json() as { attachment: { id: string; mimeType: string; contentUrl: string } };
    expect(uploaded.attachment.mimeType).toBe("audio/wav");
    const audioContent = await fetch(`${origin}${uploaded.attachment.contentUrl}`);
    expect(audioContent.status).toBe(200);
    expect(audioContent.headers.get("content-type")).toMatch(/^audio\/wav/);
    expect(Buffer.from(await audioContent.arrayBuffer())).toEqual(wav);

    const zip = Buffer.from("UEsDBBQAAAAIACSyUF3F1OhrEgAAABAAAAAJAAAAbm90ZXMudHh0i/IMUCgtyMlPTFEoSS0u4QIAUEsBAhQDFAAAAAgAJLJQXcXU6GsSAAAAEAAAAAkAAAAAAAAAAAAAAIABAAAAAG5vdGVzLnR4dFBLBQYAAAAAAQABADcAAAA5AAAAAAA=", "base64");
    const zipHeaders = { "content-type": "application/octet-stream", "x-content-type": "application/x-zip-compressed", "x-file-name": "project.zip", "x-csrf-token": "csrf" };
    const rejected = await fetch(`${origin}/api/conversations/conversation/attachments`, { method: "POST", headers: zipHeaders, body: "not a zip" });
    expect(rejected.status).toBe(415);
    const zipUpload = await fetch(`${origin}/api/conversations/conversation/attachments`, { method: "POST", headers: zipHeaders, body: zip });
    expect(zipUpload.status).toBe(201);
    const zipResult = await zipUpload.json() as { attachment: { id: string; mimeType: string; contentUrl: string; byteSize: number } };
    expect(zipResult.attachment).toMatchObject({ mimeType: "application/zip", byteSize: zip.length });
    expect(JSON.stringify(zipResult)).not.toContain(uploadDir);
    const zipContent = await fetch(`${origin}${zipResult.attachment.contentUrl}`);
    expect(zipContent.status).toBe(200);
    expect(zipContent.headers.get("content-type")).toBe("application/zip");
    expect(zipContent.headers.get("content-disposition")).toBe("attachment; filename*=UTF-8''project.zip");
    expect(Buffer.from(await zipContent.arrayBuffer())).toEqual(zip);
    expect((await fetch(`${origin}/api/conversations/other/attachments/${zipResult.attachment.id}/content`)).status).toBe(404);

    // Seed existing usage to exercise the actual quota boundary without allocating 200 MB.
    db.run("UPDATE attachments SET byte_size=? WHERE id='attachment'", 200 * 1024 * 1024 - wav.length - zip.length - 1);
    const uploadByte = () => fetch(`${origin}/api/conversations/conversation/attachments`, {
      method: "POST",
      headers: { "content-type": "application/octet-stream", "x-file-name": "limit.txt", "x-content-type": "text/plain", "x-csrf-token": "csrf" },
      body: "a",
    });
    const atLimit = await uploadByte();
    expect(atLimit.status).toBe(201);
    await atLimit.json();
    const overLimit = await uploadByte();
    expect(overLimit.status).toBe(413);
    expect(await overLimit.json()).toMatchObject({ error: "Conversation attachment limit reached (200 MB or 100 files)" });
    expect(db.get<{ bytes: number }>("SELECT SUM(byte_size) AS bytes FROM attachments WHERE conversation_id='conversation'")?.bytes).toBe(200 * 1024 * 1024);
  });
});
