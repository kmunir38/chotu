# Chotu — Agent Guide

## Architecture

This is a private, single-user Node.js/TypeScript + Express backend and React/TypeScript + Vite frontend. It is designed for a roughly 1 GB host: one Node process, at most `CLAUDE_MAX_CONCURRENT_TURNS` (default 1) supervised Claude Code children, Node's built-in SQLite, SSE, and no Docker or external queue/cache. The app is named Chotu; the service, directory, database, Nginx/AppArmor, and project-guide marker names still say "codex" for continuity and must not be renamed casually. The active coding agent is Claude.

The agent integration is `server/claude/agent.ts`. It wraps the Claude Agent SDK for TypeScript (`@anthropic-ai/claude-agent-sdk`, pinned exactly) and runs one streaming-input `query()` per turn over private stdio. Model discovery uses the SDK's initialization response. Never expose a network listener for the agent, never add a per-message shell wrapper around `claude -p`, and never pass `bypassPermissions` or `allowDangerouslySkipPermissions`.

`server/agent/driver.ts` defines the provider-neutral `AgentDriver`/`AgentTurn` contract (turn events, permission requests in Claude Code's tool vocabulary, usage, history); `ClaudeAgentClient` implements it, with SDK message mapping in `server/claude/turn.ts`. `server/services/workspace.ts` talks only to that contract and owns model caching, conversation-to-session association, project-scoped turns, steering (`priority: "next"`), interrupts, event mapping, and approval callbacks (`canUseTool`). `server/claude/history.ts` maps Claude transcripts and live tool calls onto the feed's item vocabulary. `server/projects/registry.ts` owns the project trust boundary. `server/auth` owns password/session/TOTP/recovery-code behavior. `server/db/database.ts` owns metadata migrations. `server/app.ts` exposes APIs; `server/services/event-hub.ts` fans safe authenticated events out over SSE. The frontend is under `src/`.

Claude Code owns canonical transcript history (`~/.claude/projects/...`), read back with `getSessionMessages`. SQLite stores only application metadata and session IDs; do not duplicate full transcripts unless a future searchable-summary requirement justifies it.

### Codex legacy

Conversations created before the migration have `provider='codex'` and keep their `codex_thread_id`. They are read-only: their history is served from the one-time export written by `npm run codex:export` into `LEGACY_CODEX_HISTORY_DIR`, and "Continue with Claude" creates a new Claude conversation from the saved handoff. Never try to resume a Codex thread with Claude, and never rewrite Codex thread IDs. `server/codex/client.ts` remains only for that export script.

## Security invariants

- Never expose Claude or Codex credentials (`~/.claude`, `~/.claude.json`, `~/.codex`), application secrets, or local agent state to the browser.
- Never add `/exec`, `/shell`, `/run-command`, specialized build/deploy/merge buttons, or any browser API accepting arbitrary commands. The operator asks Claude for these actions in the normal prompt flow, where the Bash sandbox and approvals apply.
- Never trust project or attachment paths from the browser. Resolve filesystem realpaths server-side and require equality with or descent from an explicitly configured `ALLOWED_PROJECT_ROOTS` entry. Symlink escapes must fail.
- Every conversation belongs to exactly one project. Each turn runs with that project's server-resolved `cwd`.
- Keep `permissionMode: "default"` with every non-pre-authorized tool call routed through `canUseTool` to the browser. Omitting the mode can select Claude Code's `auto` classifier, which approves without the user. The only server-side allow is the Read tool on a realpath-verified upload belonging to the same conversation, and each one is audited.
- "Allow for this conversation" may only add session-scoped `addRules` allow suggestions; strip `setMode`, directory grants, and any settings-file destination.
- Keep Claude isolated from filesystem configuration: `settingSources: []`, `strictMcpConfig: true`, no MCP servers or plugins, `disableAllHooks: true`, and the explicit `workspaceTools` allowlist (no worktree, scheduler, remote-trigger, or cross-project tools). Background tasks stay disabled so no approved command outlives its turn.
- `CLAUDE_BASH_SANDBOX=required` (default) enables Claude Code's Bubblewrap sandbox with `failIfUnavailable`, `autoAllowBashIfSandboxed: false`, and `allowUnsandboxedCommands: false`. Writes are limited to the project, credentials and application state are unreadable, the upload root is hidden except for the active conversation's own directory, and each network host needs approval unless it is listed in `CLAUDE_ALLOWED_DOMAINS`. The sandbox confines approved commands; it never replaces the approval.
- Operator-selected modes (systemd drop-ins only, never a browser setting): `CLAUDE_COMMAND_APPROVAL=critical` lets the server approve routine calls itself (each audited as `agent.tool_auto_approved`) and sends only the actions in `server/claude/policy.ts` to the browser; `CLAUDE_HOST_ACCESS=full` with `deploy/systemd/codex-remote-workspace.full-access.conf` additionally disables the sandbox and systemd fences so sudo works. The current host runs in full mode by the owner's explicit choice. Keep `AskUserQuestion`, unknown tools, and the critical list going to the user in every mode.
- Pending approvals live only for the running Claude child. Expire them on interrupt, turn end, and restart.
- Discover models from the SDK; never hardcode a model catalog. Validate effort against the selected model's returned levels (`default` lets Claude choose).
- Claude plan usage comes only from `rate_limit_event` (`five_hour`, `seven_day`; utilization is a 0–1 fraction). Never present Codex quota as Claude usage, and do not call the SDK's experimental usage API.
- Strip `SESSION_SECRET`, `APP_ENCRYPTION_KEY`, `APP_PASSWORD`, `APP_PASSWORD_HASH`, `PROJECTS_JSON`, and the path/configuration variables listed in `server/claude/agent.ts` from the Claude child environment.
- Sessions are opaque random tokens stored hashed in SQLite. Production cookies must remain `Secure`, `HttpOnly`, and `SameSite=Strict`. State changes require the session CSRF token.
- No public signup. Bootstrap only the single configured owner when no owner exists. The optional `PROJECT_ACCOUNT_*` user (role `project`, no TOTP) is synced from configuration at startup and loses access when unconfigured.
- The project account sees only its project's `restricted` conversations, over HTTP and SSE, and never the audit log or project creation. Every turn in a restricted conversation uses the locked model, forces the Bash sandbox regardless of `CLAUDE_HOST_ACCESS`, and denies file tools outside the project server-side. Keep both layers when changing turns or routes.
- Treat the reverse proxy as the TLS/network boundary. The default listener stays on `127.0.0.1`.

## Agent protocol

The implementation targets `@anthropic-ai/claude-agent-sdk` 0.3.314 with its bundled Claude Code 2.1.314. Before changing agent code, read the installed `node_modules/@anthropic-ai/claude-agent-sdk/sdk.d.ts` rather than relying on memory; key surfaces are `query()` options, `Query.interrupt/close/initializationResult`, `CanUseTool`/`PermissionResult`, `SDKUserMessage.priority/uuid`, `SDKResultMessage.user_message_uuids/queued_turn_count`, `getSessionMessages`, and `SandboxSettings`.

Each turn's initial prompt UUID is derived from the client operation ID (`operationUuid`), so a lost response is reconciled against the transcript instead of sending twice. A turn finishes on a `result` with no queued turns once every steered prompt UUID has been consumed. Claude can add new permission prompts and tools; anything unrecognized still goes through `canUseTool` and is shown to the user, never auto-approved.

## Commands

```bash
npm install
npm run dev
npm run typecheck
npm test
npm run build
npm start
npm run auth:hash -- 'a-long-password'
npm run codex:export -- --database /var/lib/codex-remote/codex-remote.sqlite
```

After changes, run type checks, tests, and a production build. For changes to turn, approval, or streaming code, also run the real end-to-end test through Express and SSE under the service's AppArmor profile (see README "Verification"); it covers an upload, a declined approval, an approved sandboxed command, and an interrupt.

## Operational notes

- Database defaults to `data/codex-remote.sqlite` with WAL mode. Uploads default to `data/uploads` and are not publicly served. Legacy Codex exports default to `codex-history` beside the database.
- Do not log secrets, raw cookies, CSRF tokens, passwords, TOTP secrets, recovery codes, or Claude/Codex authentication material.
- Keep dependencies light and avoid resident background infrastructure. Each Claude child uses about 200 MB; raise `CLAUDE_MAX_CONCURRENT_TURNS` only with the systemd memory limit in mind.
- Preserve existing user data and migrations. Do not delete conversations, Claude or Codex transcripts, uploads, exports, or audit records as part of routine development unless the operator explicitly requests a reset.
- The Bash sandbox needs the service's AppArmor `userns` profile and must not run with systemd `ProtectKernelTunables` or `ProtectKernelLogs`, which block Bubblewrap from mounting `/proc`. Do not weaken or disable the sandbox merely to silence a startup failure; it fails closed.
