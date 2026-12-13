# Chotu

**A self-hosted web workspace for running Claude Code or OpenAI Codex on your own server, from any browser, including your phone. You approve every risky action.**

Chotu runs on a small Linux server next to your projects. Open it in a browser, pick a project, and give the agent a task. Its text, commands, and file changes stream in live. When the agent wants to run a command or edit a file, an approval card appears and nothing runs until you allow it. You can close the tab, come back later from another device, and the conversation is still there.

It is built for one operator on a modest host. A 1 GB VPS is enough: one Node process, Node's built-in SQLite, Server-Sent Events, and no Docker, Redis, or job queue.

> Chotu drives [Claude Code](https://docs.claude.com/en/api/agent-sdk/overview) through the Claude Agent SDK (the default) or the [OpenAI Codex CLI](https://developers.openai.com/codex) through `codex app-server`; the operator picks one with `AGENT_PROVIDER` (see [Choosing the agent](#choosing-the-agent-claude-or-codex)). It was previously named *Codex Remote Workspace*, so some service, path, and database names still use `codex` to keep existing deployments working.

### Why

- **Long tasks run on the server.** Closing a laptop lid or losing mobile signal does not stop the work.
- **You stay in control from anywhere.** Every command, file edit, and network host the agent asks about is approved or declined in the browser. Its questions are answered there too.
- **It fails closed.** Commands run in a Bubblewrap sandbox with project-only writes and no access to credentials. Approving a command never lifts the sandbox. If the sandbox cannot start, commands fail instead of running unconfined.
- **No arbitrary command endpoint.** The web API accepts no shell, deploy, or exec requests. Builds, tests, Git, and deploys are things you ask the agent to do, and they go through the same approvals.

### How it works

```
Browser ──HTTPS──► Nginx ──► Express (127.0.0.1) ──stdio──► Claude Code or `codex app-server` child (one per turn)
   ▲                             │
   └────────── SSE events ◄──────┤  SQLite: users, sessions, projects, approvals, audit log
                                 └─ Transcripts stay with the agent (~/.claude, or Codex's CODEX_HOME)
```

Each turn runs one supervised agent child over private stdio: Claude Code through the Agent SDK's streaming `query()`, or Codex through its app-server JSON-RPC protocol. Both sit behind one provider-neutral driver (`server/agent/driver.ts`), so approvals, policy, project memory, and the browser feed are the same for either. The child has no network listener, and application secrets are stripped from its environment.

### Quick start (local)

```bash
git clone https://github.com/kmunir38/chotu.git
cd chotu
npm install
cp .env.example .env
npm run auth:hash -- 'a-long-unique-password'   # put the output in APP_PASSWORD_HASH
openssl rand -base64 48                         # SESSION_SECRET
openssl rand -base64 48                         # APP_ENCRYPTION_KEY
mkdir -p ~/chotu-projects/hello                 # set ALLOWED_PROJECT_ROOTS and PROJECTS_JSON to this
claude                                          # run /login once, then exit (or see "Choosing the agent" for Codex)
npm run dev                                     # http://127.0.0.1:4310
```

For local development, set `NODE_ENV=development` in `.env` (production cookies require HTTPS). The sandbox needs `bubblewrap` and `socat` (see [Requirements](#requirements)). For a real server, follow [Fresh Ubuntu server deployment](#fresh-ubuntu-server-deployment).

## Features

- Password login with scrypt password hashing, persistent opaque sessions, HttpOnly cookies, CSRF checks, expiration, and login throttling.
- Optional or required TOTP enrollment compatible with Google/Microsoft Authenticator, QR setup, and ten one-time recovery codes.
- SQLite registry for projects, conversations, Claude session and Codex thread IDs, model/effort choices, approvals, task state, attachment metadata, users, sessions, and audit records.
- Realpath-enforced project roots. A browser-provided path is never used until the backend resolves it and verifies it is within `ALLOWED_PROJECT_ROOTS`.
- Live model and effort discovery from the active agent (the Agent SDK's initialization response, or Codex's `model/list`).
- Plan usage (5-hour and 7-day windows, reset times, limit state) as the active agent reports it, labelled with that agent. Nothing is shown until it reports.
- New/resumed project-scoped sessions (Claude) or threads (Codex), turns, interrupts, active-turn steering, a durable per-project follow-up queue, canonical history read from the agent's own transcript, and SSE streaming for agent text, commands, file changes, errors, and lifecycle events.
- Read-only history for the inactive provider's conversations and for pre-migration Codex conversations (from a one-time export), with an explicit "Continue with …" handoff to the active agent.
- Application-owned Markdown project memory, automatic context loading on each task, context-pressure status, and idempotent fresh-conversation handoffs.
- Stable project/conversation routes, reload-safe text and uploaded-attachment drafts, archive/restore, searchable and pinned conversations, a global approval inbox, and bounded transcript/sidebar rendering.
- Claude runs in `default` permission mode with isolated settings: every tool call that is not pre-authorized is reviewed in the browser (Allow once, Allow for this conversation, or Decline), and Claude's questions are answered there. Bash runs inside Claude Code's Bubblewrap sandbox (project-only writes, no credential or application-state reads, per-host network approval) and fails closed if the sandbox cannot start.
- Codex runs under its `untrusted` approval policy reviewed by you, with its own isolated `CODEX_HOME`, apps/plugins/hooks disabled, and an equivalent Bubblewrap permission profile (project-only writes, no credential or application-state reads, network limited to an allowlist). See [Choosing the agent](#choosing-the-agent-claude-or-codex).
- Authenticated attachment thumbnails and a full-size viewer. There is no generic shell, arbitrary command, specialized build/deploy/merge, or preview endpoint.

This implementation was built and live-tested against `@anthropic-ai/claude-agent-sdk` 0.3.314 (bundled Claude Code 2.1.314) and the Codex CLI 0.155.1 app-server. Unknown message types are ignored, unknown permission prompts are shown to the user, and unknown Codex server requests are refused.

## Requirements

- Node.js 22.5 or newer (SQLite uses the built-in `node:sqlite` module).
- For Claude (default): Claude Code authentication for the service account. Sign in once with `claude` (claude.ai account) as that user, or set `ANTHROPIC_API_KEY` in the service environment. The SDK ships its own Claude Code binary; `CLAUDE_BINARY` can point at another one.
- For Codex: the Codex CLI (`codex`, built and tested against 0.155) signed in for the service's own `CODEX_HOME`; see [Choosing the agent](#choosing-the-agent-claude-or-codex).
- `bubblewrap` and `socat` for the sandbox, plus the included AppArmor profile on Ubuntu 24.04+. Both agents use Bubblewrap.
- Existing project directories beneath one or more explicitly configured roots.
- TLS at the reverse proxy for any non-local use. Keep the Node listener on loopback unless the network boundary is separately secured.

## Configure

```bash
cp .env.example .env
npm install
npm run auth:hash -- 'use-a-long-unique-password'
```

Put the printed hash in `APP_PASSWORD_HASH`, set independent random values for `SESSION_SECRET` and `APP_ENCRYPTION_KEY`, and leave `APP_PASSWORD` empty. Both application secrets must be at least 32 characters. Application secrets are stripped from the environment inherited by every agent child.

Register projects with `PROJECTS_JSON`, for example:

```dotenv
ALLOWED_PROJECT_ROOTS=/srv/codex/projects
PROJECTS_JSON=[{"slug":"site","displayName":"Site","rootPath":"/srv/codex/projects/site","projectType":"node","enabled":true}]
```

Registered directories and allowed roots must already exist. Startup fails closed for invalid JSON, missing paths, relative paths, and symlink/path escapes. Configured projects omitted from `PROJECTS_JSON` are disabled; projects created with **New project** persist across restarts. Project command configuration cannot be changed through the browser API.

Agent settings (the `CLAUDE_` names predate Codex support and apply to whichever agent is active):

- `CLAUDE_BASH_SANDBOX` — `required` (default) or `off`. `off` keeps approvals but lets approved commands run with the service account's full permissions; use it only on a disposable host.
- `CLAUDE_ALLOWED_DOMAINS` — comma-separated hosts that sandboxed commands may reach without a per-host prompt (for example `registry.npmjs.org`). Empty by default. Claude asks about any other host; Codex blocks it.
- `CLAUDE_MAX_CONCURRENT_TURNS` — agent children running at once across projects (default 1, maximum 4). A Claude child uses about 200 MB.
- `LEGACY_CODEX_HISTORY_DIR` — where exported Codex transcripts are read from (default `codex-history` beside the database).
- `CLAUDE_COMMAND_APPROVAL` — `all` (default) sends every tool call the agent asks about to the browser; `critical` approves routine calls on the server (audited as `agent.tool_auto_approved`) and asks only for the actions listed in `server/claude/policy.ts`.
- `CLAUDE_HOST_ACCESS` — `project` (default) or `full`. Full lets commands use sudo and change files anywhere, with only the most destructive actions still asking.

For a private server you fully control, `deploy/systemd/codex-remote-workspace.full-access.conf` sets all three (sandbox off, critical-only approvals, full host access) and removes the systemd fences that block sudo. Anyone who signs in then effectively has root on the host. Install it with `sudo install -m 644 deploy/systemd/codex-remote-workspace.full-access.conf /etc/systemd/system/codex-remote-workspace.service.d/full-access.conf`, then `daemon-reload` and restart; delete it to return to the sandboxed default. `CODEX_SANDBOX_MODE` is ignored.

### Choosing the agent (Claude or Codex)

`AGENT_PROVIDER` selects the agent that runs turns: `claude` (default) or `codex`. Only one is active at a time. Conversations that ran on the other provider stay readable but are read-only, and **Continue with …** carries their saved handoff and project knowledge into a new conversation on the active one. Codex conversations from before the move to Claude stay read-only in either mode and are served from their export.

To use Codex:

```bash
npm install -g @openai/codex      # or any install that puts `codex` on the service's PATH
sudo -u ubuntu env CODEX_HOME=/var/lib/codex-remote/codex-home codex login --device-auth
```

Then set `AGENT_PROVIDER=codex` and restart. Related settings:

- `CODEX_BINARY` — the `codex` executable (default: `codex` on `PATH`).
- `CODEX_HOME_DIR` — the service's own `CODEX_HOME` (default `codex-home` beside the database). It holds the service's Codex login and threads and is kept separate from your personal `~/.codex`, so your own Codex configuration, trusted projects, and MCP servers never apply to Chotu. Sign in for exactly this directory, as above. It is unreadable from sandboxed commands like the rest of the application state.
- `PROJECT_ACCOUNT_MODEL` / `PROJECT_ACCOUNT_EFFORT` — with Codex they default to Codex's default model and effort; set a Codex model ID to lock another one.

How Chotu runs Codex, and how it differs from Claude:

- Every turn uses Codex's `untrusted` approval policy with approvals reviewed by you (never Codex's auto-reviewer), so every command and patch goes to the browser, or through the server's critical-only policy when `CLAUDE_COMMAND_APPROVAL=critical`. Questions Codex asks appear as question cards.
- With the sandbox on, commands run under a Codex permission profile equivalent to Claude's: writes only inside the project (including `.git` and `.codex`) and temporary directories; credentials, application state, and other conversations' uploads unreadable; network limited to `CLAUDE_ALLOWED_DOMAINS` (other hosts are blocked rather than prompted). Requests to widen the sandbox are declined automatically, and an approved escalation still runs inside it.
- ChatGPT apps and plugins (MCP tools), hooks, browser and computer use, sub-agents, background terminals, goals, memories, and image generation are disabled. The project is marked untrusted, so a `.codex/config.toml` or rules file a turn writes is never loaded.
- "Allow for this conversation" is not offered for Codex approvals. Codex keeps only commands that ran in its history, so declined or sandbox-blocked commands disappear from a reloaded conversation.

Authenticator enrollment is required by default. Set `REQUIRE_TOTP=false` to allow password-only access. With it disabled, an authenticated user can still enroll from the TOTP endpoints; the initial shell currently launches forced enrollment only when it is required.

### Project account

`PROJECT_ACCOUNT_USERNAME`, `PROJECT_ACCOUNT_PASSWORD_HASH` (or `PROJECT_ACCOUNT_PASSWORD`, at least 16 characters), and `PROJECT_ACCOUNT_PROJECT` (a project slug) add one more sign-in for someone who should work on a single project. It signs in with the fixed password and no authenticator, sees only that project and the conversations it created there, and is locked to `PROJECT_ACCOUNT_MODEL`/`PROJECT_ACCOUNT_EFFORT` (default `opus`/`max` with Claude, Codex's default model and effort with Codex; validated against the discovered models). It cannot create projects, read the audit log, or enroll TOTP. The startup sync creates or updates the account; changing the password ends its sessions, and removing the variables disables it (its stored `project` role never becomes an owner).

Its conversations are stored as `restricted`, and every turn in them runs confined whoever sends it: the sandbox is forced on even under `full-access.conf` (so sudo and other projects are out of reach), file tools and patches are denied server-side outside the project (audited as `agent.tool_denied_outside_project`), and the model lock applies. The owner sees and can use these conversations; the owner's own conversations in the same project keep the host's normal mode. The account shares the owner's agent plan and `CLAUDE_MAX_CONCURRENT_TURNS`.

## Build and run

Development (Express with Vite middleware):

```bash
npm run dev
```

Production:

```bash
npm run build
npm start
```

The default address is `http://127.0.0.1:4310`. In production, the session cookie is `Secure`, `HttpOnly`, and `SameSite=Strict`, so access it through HTTPS. A systemd service should run `npm start` as the same Unix account that is signed in to the agent (Claude Code, or Codex for `CODEX_HOME_DIR`). Do not run the agent separately for the service.

## Verification

```bash
npm run typecheck
npm test
npm run build
npm audit --omit=dev
```

The real Claude end-to-end test (`test/claude-e2e.test.ts`) uses the service account's Claude login and must run under the service's AppArmor profile so the Bash sandbox can start:

```bash
sudo systemd-run --wait --pipe --collect -p User=ubuntu -p WorkingDirectory=$PWD -p AppArmorProfile=codex-remote-workspace \
  -p NoNewPrivileges=true -p PrivateTmp=true -p ProtectSystem=full -p MemoryMax=800M -E HOME=/home/ubuntu -E CLAUDE_E2E=1 \
  /usr/bin/node node_modules/vitest/vitest.mjs run test/claude-e2e.test.ts
```

It signs in through Express, uploads a file, streams a turn over SSE, declines a Bash approval, approves a long sandboxed command, and interrupts it.

The real Codex end-to-end test (`test/codex-e2e.test.ts`) copies a signed-in Codex login (`CODEX_E2E_AUTH`, default `~/.codex/auth.json`) into a temporary `CODEX_HOME` that it deletes afterwards:

```bash
sudo systemd-run --wait --pipe --collect -p User=ubuntu -p WorkingDirectory=$PWD -p AppArmorProfile=codex-remote-workspace \
  -p NoNewPrivileges=true -p PrivateTmp=true -p ProtectSystem=full -p MemoryMax=800M -E HOME=/home/ubuntu \
  -E PATH=/usr/local/bin:/usr/bin:/bin -E CODEX_E2E=1 /usr/bin/node node_modules/vitest/vitest.mjs run test/codex-e2e.test.ts
```

Besides the upload, declined approval, and interrupt, it checks that approved commands stay confined (credentials and protected files unreadable, network closed even after an approved escalation) and that a planted `.codex/config.toml` or rules file is ignored.

`test/claude-restricted-e2e.test.ts` checks a project-account turn under full host access. Run it the same way but with the full-access unit's fences (drop `NoNewPrivileges`, `PrivateTmp`, and `ProtectSystem`): the forced sandbox must hide the other project and block sudo.

## API map

- `POST /api/auth/login`, `POST /api/auth/logout`, `GET /api/auth/session`
- `POST /api/auth/totp/enroll`, `POST /api/auth/totp/verify`
- `GET /api/projects`, `POST /api/projects` (creation accepts only a name and slug; paths and ports are server-assigned)
- `GET|POST /api/conversations`, plus `resume`, paginated `history`, idempotent `messages`, `steer`, durable `queue`, `interrupt`, archive/restore, and fresh continuation
- `GET /api/projects/:id/knowledge`; `GET /api/system/status`
- `GET /api/events` (SSE)
- `GET /api/models` (with the active `provider`), `GET /api/quota` (the active agent's plan usage)
- `GET /api/approvals`, `POST /api/approvals/:id/decision`
- `GET|POST /api/conversations/:id/attachments`, plus authenticated attachment content
- `GET /api/audit`; `GET /health/live`; `GET /health/ready` (agent readiness and storage admission state)

All state-changing authenticated endpoints require the `X-CSRF-Token` returned by the session/login response. Attachments accept `application/octet-stream` with `X-File-Name` and optional `X-Content-Type`; files receive random server-side names and mode `0600`.

Attachments allow up to 100 MB per file (104,857,600 bytes) and 200 MB total per conversation (209,715,200 bytes), with up to 20 files per message and 100 files per conversation. `MAX_UPLOAD_BYTES` can lower the per-file limit; its default and maximum are 100 MB. Keep the reverse proxy body limit aligned with it.

## Direct project workflow and knowledge

Every turn uses the selected project's server-verified root directory. The agent edits that directory directly; the application does not create temporary clones, worktrees, review branches, or merge steps. Ask for builds, tests, deployments, commits, branch operations, or merges in the normal prompt box. Those commands remain governed by the sandbox and explicit approval requests. The browser never receives an arbitrary command endpoint.

New projects are clean directories. The service creates an `AGENTS.md` policy at each allowed workspace root and initializes `.codex/INDEX.md`, `PROJECT.md`, `STATE.md`, `DECISIONS.md`, run journals, and handoffs in each project. It updates the run journal for every prompt and lifecycle change, mirrors canonical application memory into the project, redacts common secret patterns, and appends a bounded context packet to the agent's instructions (Claude's system prompt or Codex's developer instructions) on every turn. The project directory keeps the `.codex/` name for this memory. **Project knowledge** is read-only in the browser. `CONTEXT_HANDOFF_PERCENT` controls the warning for a saved fresh-conversation handoff; the agent's automatic compaction remains enabled.

ZIP archives can be uploaded through the chat attachment button and downloaded from their file card. ZIP MIME types and file signatures are checked; archives are stored intact without automatic extraction. Each attached file is supplied to the agent with an explicit server-resolved path in the message. Images are also sent as native image input (Claude: PNG, JPEG, and WebP up to 3.75 MB; Codex: PNG, JPEG, WebP, and GIF as local images). Claude may read the conversation's own uploads with its Read tool without a prompt, and each such read is audited; Codex reads them with shell commands, which go through the normal approvals. These paths remain in canonical thread context for follow-ups; the browser receives safe attachment cards instead of the internal manifest. Uploaded images appear as thumbnails in drafts and messages. MP3, WAV, M4A, AAC, FLAC, OGG, Opus, and WebM audio files receive a player; other files receive a file card. All use an authenticated, ownership-checked content endpoint and can be opened in a large viewer without exposing server paths. Audio is supplied to the agent with an explicit server-local file reference so it can inspect or transcribe it with local tools; it is not sent as a native model audio input. Model advice is derived from the Claude models and effort levels Claude reports (Haiku for focused tasks, Sonnet for moderate ones, Opus or Fable for complex ones): inexpensive models are suggested for simple prompts and more capable options for complex work, but the operator remains in control. Codex models get no automatic suggestion.

### Regression checks

`npm test` covers project ownership, direct project paths, isolated Claude options and the fail-closed sandbox, the Codex driver (thread and turn parameters, permission profile, approval and event mapping, steering, history, and usage) against a scripted app-server, approval choices and session-scoped grants, interrupt, steering and the durable queue, transcript mapping, usage windows, read-only and legacy history, migrations, attachment sanitization, session revocation, and auth/security. The real tests are described under Verification. The `test/browser-*.mts` Playwright harnesses predate the migration and still drive the Codex fixtures; they need updating before use.


## Upgrading from a Codex Remote Workspace deployment

1. Back up the database, uploads, and project memory. Install `bubblewrap` and `socat`.
2. While the Codex CLI still works, export legacy transcripts (read-only against the database):

   ```bash
   npm run codex:export -- --database /var/lib/codex-remote/codex-remote.sqlite --codex /usr/bin/codex
   ```

3. Sign in to Claude as the service account, `npm ci && npm run build`, install the updated unit and AppArmor profile, remove any `full-access.conf` drop-in, `daemon-reload`, and restart.
4. On first start the metadata migration marks conversations with a Codex thread as read-only `codex` conversations (their thread IDs are kept) and moves never-started ones to Claude. Verify `curl http://127.0.0.1:4310/health/ready` reports `"agent":{"provider":"claude","status":"ready"}`.

Rollback: restore the previous application directory and unit; the migration only adds columns, so the earlier build still runs on the same database.

## Fresh Ubuntu server deployment

1. Create DNS only after choosing a domain. Until TLS is installed, keep ports 80/443 closed to untrusted networks and test through an SSH tunnel. Install prerequisites and verify Node 22.5 or newer:

```bash
sudo apt update
sudo apt install -y nginx git ca-certificates curl build-essential sqlite3 bubblewrap socat apparmor-utils
curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash -
sudo apt install -y nodejs
node --version
```

2. Place this application at `/opt/codex-remote-workspace`, build it, and sign in to the agent once as `ubuntu` (never with sudo). For Claude, use the SDK's bundled CLI, `node_modules/@anthropic-ai/claude-agent-sdk-linux-x64/claude`, or an installed `claude`; for Codex, run the `codex login` command from [Choosing the agent](#choosing-the-agent-claude-or-codex) instead:

```bash
sudo mkdir -p /opt/codex-remote-workspace /var/lib/codex-remote /srv/codex/projects
sudo chown -R ubuntu:ubuntu /opt/codex-remote-workspace /var/lib/codex-remote /srv/codex/projects
cd /opt/codex-remote-workspace
npm ci
npm run typecheck
npm test
npm run build
node_modules/@anthropic-ai/claude-agent-sdk-linux-x64/claude   # run /login, then exit
```

3. Generate separate secrets and the password hash, copy the environment template, then edit all placeholders and `PROJECTS_JSON`:

```bash
openssl rand -base64 48
openssl rand -base64 48
npm run auth:hash -- 'a-long-unique-password'
sudo cp deploy/codex-remote-workspace.env.example /etc/codex-remote-workspace.env
sudo chmod 600 /etc/codex-remote-workspace.env
sudo chown root:root /etc/codex-remote-workspace.env
sudoedit /etc/codex-remote-workspace.env
```

4. Install and start the service:

```bash
sudo cp deploy/codex-remote-workspace.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now codex-remote-workspace
sudo systemctl status codex-remote-workspace
curl http://127.0.0.1:4310/health/ready
sudo journalctl -u codex-remote-workspace -f
```

The unit runs Node and its agent children as `ubuntu`, rejects root execution in application code, restarts on failure, and applies memory/process/system hardening. It deliberately omits `ProtectKernelTunables` and `ProtectKernelLogs`, which stop Bubblewrap from mounting `/proc` for the sandbox. Adjust `WorkingDirectory` and `ReadWritePaths` if your paths differ; keep them narrowly scoped. The optional full-access drop-in (see Configure) removes these fences on purpose.

On Ubuntu 24.04+, install the included AppArmor profile before starting the service. This grants only this service permission to create the user namespace required by the agents' Bubblewrap sandbox; it does not disable the system-wide AppArmor user-namespace restriction:

```bash
sudo install -D -m 644 deploy/apparmor/codex-remote-workspace /etc/apparmor.d/codex-remote-workspace
sudo apparmor_parser -r /etc/apparmor.d/codex-remote-workspace
```

5. After a domain resolves to the server and a certificate exists, replace every `REPLACE_DOMAIN` in `deploy/nginx/codex-remote-workspace.conf`, install it, test, and reload:

```bash
sudo cp deploy/nginx/codex-remote-workspace.conf /etc/nginx/conf.d/codex-remote-workspace.conf
sudo nginx -t
sudo systemctl reload nginx
```

Do not enable the supplied Nginx template before its certificate paths exist. HTTPS is mandatory for real Internet login: production cookies are Secure and credentials must never cross plaintext HTTP. Expose only 80/443 (and tightly source-restricted SSH) in your firewall or cloud security group; never expose port 4310.

## Backup and restore

The minimal backup set is the SQLite database, `/etc/codex-remote-workspace.env` (configuration and project declarations), and any separate project metadata/configuration you need to reconstruct the registered roots. Use SQLite online backup or stop the service before copying:

```bash
sudo -u ubuntu sqlite3 /var/lib/codex-remote/codex-remote.sqlite ".backup '/secure-backup/codex-remote.sqlite'"
sudo install -m 600 /etc/codex-remote-workspace.env /secure-backup/codex-remote-workspace.env
```

Store backups encrypted with access controls at least as strict as the server. Claude transcripts live under `~/.claude/projects`, live Codex threads under `codex-home/sessions` beside the database, and exported Codex history under `codex-history`; include them if you want conversation history to survive a rebuild. Do not automatically copy `~/.claude/.credentials.json`, `~/.codex`, `codex-home/auth.json`, or other OAuth credentials; re-authenticate on restore. Uploads and project-local `.codex` knowledge files are optional private working data, not part of the minimal metadata backup. See [SECURITY.md](SECURITY.md) for the full trust model and remaining risks.

## Contributing

Issues and pull requests are welcome. Please run `npm run typecheck`, `npm test`, and `npm run build` before opening a PR, and read [AGENTS.md](AGENTS.md) first: it lists the security invariants that every change must keep (approvals, sandboxing, project path checks, and secret handling). Report security problems privately through GitHub's security advisories rather than a public issue.

## License

[MIT](LICENSE)
