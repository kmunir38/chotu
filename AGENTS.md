# Chotu — Agent Guide

## Architecture

This is a private, single-user Node.js/TypeScript + Express backend and React/TypeScript + Vite frontend. It is designed for a roughly 1 GB host: one Node process, at most `CLAUDE_MAX_CONCURRENT_TURNS` (default 1) supervised agent children, Node's built-in SQLite, SSE, and no Docker or external queue/cache. The app is named Chotu; the service, directory, database, Nginx/AppArmor, and project-guide marker names still say "codex" for continuity and must not be renamed casually. The active coding agent is Claude by default; `AGENT_PROVIDER=codex` makes it the OpenAI Codex CLI instead. Only one provider runs turns at a time.

The Claude integration is `server/claude/agent.ts`. It wraps the Claude Agent SDK for TypeScript (`@anthropic-ai/claude-agent-sdk`, pinned exactly) and runs one streaming-input `query()` per turn over private stdio. Model discovery uses the SDK's initialization response. Never expose a network listener for the agent, never add a per-message shell wrapper around `claude -p`, and never pass `bypassPermissions` or `allowDangerouslySkipPermissions`.

`server/agent/driver.ts` defines the provider-neutral `AgentDriver`/`AgentTurn` contract (turn events, permission requests in Claude Code's tool vocabulary, usage, history); `ClaudeAgentClient` implements it, with SDK message mapping in `server/claude/turn.ts`. `server/codex/agent.ts` (`CodexAgentClient`) implements it for Codex over `codex app-server --stdio` (`server/codex/client.ts`): one child per turn plus an idle-closed reader child for models, usage, and history; `server/codex/turn.ts` maps notifications and approval requests (a shell command becomes `Bash`, a patch `Edit`/`Write` with every path in `input.paths`, a question `AskUserQuestion`, a network host `SandboxNetworkAccess`). `server/services/workspace.ts` talks only to that contract and owns model caching, conversation-to-session association, project-scoped turns, steering (`priority: "next"`), interrupts, event mapping, and approval callbacks (`canUseTool`). `server/claude/history.ts` maps Claude transcripts and live tool calls onto the feed's item vocabulary. `server/projects/registry.ts` owns the project trust boundary. `server/auth` owns password/session/TOTP/recovery-code behavior. `server/db/database.ts` owns metadata migrations. `server/app.ts` exposes APIs; `server/services/event-hub.ts` fans safe authenticated events out over SSE. The frontend is under `src/`.

Each provider owns canonical history: Claude Code's transcripts (`~/.claude/projects/...`, read with `getSessionMessages`) and Codex's threads in the service's `CODEX_HOME_DIR` (read with `thread/turns/list`; a turn's ID is its first prompt's `clientId`). The inactive provider's driver still reads history for its read-only conversations. SQLite stores only application metadata and session IDs; do not duplicate full transcripts unless a future searchable-summary requirement justifies it.

### Providers and Codex legacy

A conversation is writable only on the provider it ran on, and only while that provider is active (`Conversation.readOnly`); "Continue with …" carries its handoff to a new conversation on the active one. Conversations created before the Claude migration have `provider='codex'`, keep their `codex_thread_id`, and are marked `legacy=1`: they stay read-only even under Codex (their threads live in the old `~/.codex`), and their history is served from the one-time export written by `npm run codex:export` into `LEGACY_CODEX_HISTORY_DIR`. Never resume a Codex thread with Claude or a Claude session with Codex, and never rewrite thread or session IDs.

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
- Codex (`AGENT_PROVIDER=codex`) keeps the same boundaries: every turn uses `approvalPolicy: "untrusted"` with `approvalsReviewer: "user"` (never `auto_review` or `never`); children get the stripped environment plus `CODEX_HOME` set to `CODEX_HOME_DIR` (never the personal `~/.codex`) and the `features.*=false` isolation flags in `server/codex/agent.ts` (apps/plugins/MCP, hooks, browser and computer use, multi-agent, `guardian_approval`, `unified_exec`, goals, memories, image generation); the project is passed as `trust_level = "untrusted"` so project `.codex` configuration and rules never load. With the sandbox on, the `chotu` permission profile denies protected paths, `CODEX_HOME_DIR`, other conversations' uploads (siblings are denied because Codex cannot re-allow inside a denied path), and, for restricted turns, other projects; network is limited to `CLAUDE_ALLOWED_DOMAINS`. `item/permissions/requestApproval` (sandbox widening) is declined without asking. Run `test/codex-e2e.test.ts` after changing Codex turn, approval, or sandbox code.
- Pending approvals live only for the running agent child. Expire them on interrupt, turn end, and restart.
- Discover models from the SDK; never hardcode a model catalog. Validate effort against the selected model's returned levels (`default` lets Claude choose).
- Claude plan usage comes only from `rate_limit_event` (`five_hour`, `seven_day`; utilization is a 0–1 fraction); Codex usage only from `account/rateLimits/*` (windows matched by duration; `usedPercent` is 0–100). Usage always carries its provider and is labelled with it; never present one provider's quota as the other's, and do not call the Claude SDK's experimental usage API.
- Strip `SESSION_SECRET`, `APP_ENCRYPTION_KEY`, `APP_PASSWORD`, `APP_PASSWORD_HASH`, `PROJECTS_JSON`, and the path/configuration variables in `strippedEnvironment` (`server/agent/driver.ts`) from every agent child environment.
- Sessions are opaque random tokens stored hashed in SQLite. Production cookies must remain `Secure`, `HttpOnly`, and `SameSite=Strict`. State changes require the session CSRF token.
- No public signup. Bootstrap only the single configured owner when no owner exists. The optional `PROJECT_ACCOUNT_*` user (role `project`, no TOTP) is synced from configuration at startup and loses access when unconfigured.
- The project account sees only its project's `restricted` conversations, over HTTP and SSE, and never the audit log or project creation. Every turn in a restricted conversation uses the locked model, forces the Bash sandbox regardless of `CLAUDE_HOST_ACCESS`, and denies file tools outside the project server-side. Keep both layers when changing turns or routes.
- Treat the reverse proxy as the TLS/network boundary. The default listener stays on `127.0.0.1`.

## Agent protocol

The implementation targets `@anthropic-ai/claude-agent-sdk` 0.3.314 with its bundled Claude Code 2.1.314. Before changing agent code, read the installed `node_modules/@anthropic-ai/claude-agent-sdk/sdk.d.ts` rather than relying on memory; key surfaces are `query()` options, `Query.interrupt/close/initializationResult`, `CanUseTool`/`PermissionResult`, `SDKUserMessage.priority/uuid`, `SDKResultMessage.user_message_uuids/queued_turn_count`, `getSessionMessages`, and `SandboxSettings`.

Each turn's initial prompt UUID is derived from the client operation ID (`operationUuid`), so a lost response is reconciled against the transcript instead of sending twice. A turn finishes on a `result` with no queued turns once every steered prompt UUID has been consumed. Claude can add new permission prompts and tools; anything unrecognized still goes through `canUseTool` and is shown to the user, never auto-approved.

The Codex driver targets the Codex CLI 0.155 app-server protocol (v2: `thread/start|resume`, `turn/start|steer|interrupt`, `thread/turns/list`, `model/list`, `account/rateLimits/read`, and the `item/*/requestApproval` server requests). Before changing it, generate the installed protocol with `codex app-server generate-ts --out <dir>` rather than relying on memory. Codex sends no `item/completed` for a command the sandbox blocks; the turn closes such items as failed. Unknown server requests are answered with an error, never approved.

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

After changes, run type checks, tests, and a production build. For changes to turn, approval, or streaming code, also run the real end-to-end tests through Express and SSE under the service's AppArmor profile (see README "Verification"): `test/claude-e2e.test.ts` and, for Codex or shared workspace code, `test/codex-e2e.test.ts`. They cover an upload, a declined approval, an approved sandboxed command, and an interrupt; the Codex one also checks sandbox confinement and that planted project configuration is ignored.

## Operational notes

- Database defaults to `data/codex-remote.sqlite` with WAL mode. Uploads default to `data/uploads` and are not publicly served. Legacy Codex exports default to `codex-history` beside the database.
- Do not log secrets, raw cookies, CSRF tokens, passwords, TOTP secrets, recovery codes, or Claude/Codex authentication material.
- Keep dependencies light and avoid resident background infrastructure. Each Claude child uses about 200 MB (a Codex turn runs one `codex app-server` child, plus a reader child that closes after a minute idle); raise `CLAUDE_MAX_CONCURRENT_TURNS` only with the systemd memory limit in mind.
- Preserve existing user data and migrations. Do not delete conversations, Claude or Codex transcripts, uploads, exports, or audit records as part of routine development unless the operator explicitly requests a reset.
- The Bash sandbox needs the service's AppArmor `userns` profile and must not run with systemd `ProtectKernelTunables` or `ProtectKernelLogs`, which block Bubblewrap from mounting `/proc`. Do not weaken or disable the sandbox merely to silence a startup failure; it fails closed.
