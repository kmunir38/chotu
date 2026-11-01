import { describe, expect, it } from "vitest";
import { safeFilename, validateAttachment } from "../server/app.js";
import { loadConfig } from "../server/config.js";

describe("security boundaries", () => {
  it("forces the application listener to loopback and caps uploads", () => {
    const base = { SESSION_SECRET: "s".repeat(32), APP_ENCRYPTION_KEY: "e".repeat(32), ALLOWED_PROJECT_ROOTS: "/tmp" };
    expect(() => loadConfig({ ...base, HOST: "0.0.0.0" })).toThrow("127.0.0.1");
    expect(loadConfig(base).maxUploadBytes).toBe(100 * 1024 * 1024);
    expect(loadConfig({ ...base, MAX_UPLOAD_BYTES: String(100 * 1024 * 1024) }).maxUploadBytes).toBe(100 * 1024 * 1024);
    expect(loadConfig({ ...base, MAX_UPLOAD_BYTES: String(200 * 1024 * 1024) }).maxUploadBytes).toBe(100 * 1024 * 1024);
    expect(loadConfig({ ...base, MAX_UPLOAD_BYTES: String(10 * 1024 * 1024) }).maxUploadBytes).toBe(10 * 1024 * 1024);
    expect(loadConfig(base).claudeBashSandbox).toBe("required");
    expect(loadConfig({ ...base, CLAUDE_BASH_SANDBOX: "off" }).claudeBashSandbox).toBe("off");
    expect(() => loadConfig({ ...base, CLAUDE_BASH_SANDBOX: "invalid" })).toThrow("CLAUDE_BASH_SANDBOX");
    // The Codex full-access switch has no Claude equivalent and is ignored.
    expect(loadConfig({ ...base, CODEX_SANDBOX_MODE: "danger-full-access" })).not.toHaveProperty("codexSandboxMode");
    expect(loadConfig(base).claudeCommandApproval).toBe("all");
    expect(loadConfig({ ...base, CLAUDE_COMMAND_APPROVAL: "critical" }).claudeCommandApproval).toBe("critical");
    expect(() => loadConfig({ ...base, CLAUDE_COMMAND_APPROVAL: "none" })).toThrow("CLAUDE_COMMAND_APPROVAL");
    expect(loadConfig(base).claudeHostAccess).toBe("project");
    expect(loadConfig({ ...base, CLAUDE_HOST_ACCESS: "full" }).claudeHostAccess).toBe("full");
    expect(() => loadConfig({ ...base, CLAUDE_HOST_ACCESS: "root" })).toThrow("CLAUDE_HOST_ACCESS");
    expect(loadConfig(base).claudeMaxConcurrentTurns).toBe(1);
    expect(loadConfig({ ...base, CLAUDE_MAX_CONCURRENT_TURNS: "99" }).claudeMaxConcurrentTurns).toBe(4);
    expect(loadConfig({ ...base, CLAUDE_ALLOWED_DOMAINS: "registry.npmjs.org, *.github.com" }).claudeAllowedDomains).toEqual(["registry.npmjs.org", "*.github.com"]);
    expect(() => loadConfig({ ...base, CLAUDE_ALLOWED_DOMAINS: "https://example.com/path" })).toThrow("CLAUDE_ALLOWED_DOMAINS");
    expect(loadConfig({ ...base, DATABASE_PATH: "/var/lib/app/db.sqlite" }).legacyHistoryDir).toBe("/var/lib/app/codex-history");
  });
  it("rejects malformed names, spoofed images, binary text, and invalid JSON", () => {
    expect(() => safeFilename("%ZZ")).toThrow("filename");
    expect(() => validateAttachment("photo.png", "image/png", Buffer.from("not an image"))).toThrow("content");
    expect(() => validateAttachment("note.txt", "text/plain", Buffer.from([65, 0, 66]))).toThrow("binary");
    expect(() => validateAttachment("data.json", "application/json", Buffer.from("{broken"))).toThrow("JSON");
    expect(validateAttachment("note.md", "text/markdown", Buffer.from("# safe"))).toBe("text/plain");
  });
  it("accepts signature-verified audio formats and rejects spoofed audio", () => {
    const samples: Array<[string, string, Buffer, string]> = [
      ["voice.mp3", "audio/mpeg", Buffer.from("ID3audio"), "audio/mpeg"],
      ["voice.wav", "audio/x-wav", Buffer.from("RIFF\0\0\0\0WAVEdata"), "audio/wav"],
      ["voice.m4a", "audio/x-m4a", Buffer.concat([Buffer.alloc(4), Buffer.from("ftypM4A ")]), "audio/mp4"],
      ["voice.aac", "audio/aac", Buffer.from([0xff, 0xf1, 0x50, 0x80]), "audio/aac"],
      ["voice.flac", "audio/flac", Buffer.from("fLaCaudio"), "audio/flac"],
      ["voice.ogg", "audio/ogg", Buffer.from("OggSaudio"), "audio/ogg"],
      ["voice.opus", "audio/ogg", Buffer.from("OggSheaderOpusHeadaudio"), "audio/opus"],
      ["voice.webm", "audio/webm", Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x42, 0x86]), "audio/webm"],
    ];
    for (const [name, suppliedMime, body, canonicalMime] of samples) expect(validateAttachment(name, suppliedMime, body)).toBe(canonicalMime);
    expect(() => validateAttachment("voice.mp3", "audio/mpeg", Buffer.from("not audio"))).toThrow("content");
    expect(() => validateAttachment("voice.mp3", "audio/wav", Buffer.from("ID3audio"))).toThrow("MIME");
  });
  it("accepts ZIP browser MIME variants and rejects spoofed or truncated headers", () => {
    const zip = Buffer.from("UEsDBBQAAAAIACSyUF3F1OhrEgAAABAAAAAJAAAAbm90ZXMudHh0i/IMUCgtyMlPTFEoSS0u4QIAUEsBAhQDFAAAAAgAJLJQXcXU6GsSAAAAEAAAAAkAAAAAAAAAAAAAAIABAAAAAG5vdGVzLnR4dFBLBQYAAAAAAQABADcAAAA5AAAAAAA=", "base64");
    for (const mime of ["application/zip", "application/x-zip-compressed", "application/octet-stream", "Application/Zip; charset=binary"]) {
      expect(validateAttachment("project.ZIP", mime, zip)).toBe("application/zip");
    }
    const emptyZip = Buffer.concat([Buffer.from([0x50, 0x4b, 0x05, 0x06]), Buffer.alloc(18)]);
    expect(validateAttachment("empty.zip", "application/zip", emptyZip)).toBe("application/zip");
    for (const body of [Buffer.alloc(0), Buffer.from("not a ZIP"), zip.subarray(0, 4), emptyZip.subarray(0, 21)]) {
      expect(() => validateAttachment("project.zip", "application/zip", body)).toThrow("content");
    }
    expect(() => validateAttachment("project.zip", "image/png", zip)).toThrow("MIME");
    expect(() => validateAttachment("project.txt", "application/zip", zip)).toThrow();
  });
});
