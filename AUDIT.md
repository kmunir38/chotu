# Workspace audit — 2026-09-14

Implemented and deployed:

- Removed automatic worktree/snapshot creation. Thread start, resume, and every turn now use the selected project's revalidated realpath and explicit workspace-write policy. A project cannot run two Codex turns simultaneously. Old task records and files are preserved.
- Fixed a completion race where the turn/start response could overwrite an already completed turn. Restarts expire approvals and mark interrupted work honestly. Follow-up messages can reuse a completed direct-project conversation. Added project-scoped completion/verification instructions without automatically approving actions or blindly rerunning finished tasks.
- Added usable forms for Codex questions and MCP form requests. Unknown requests and unsupported URL elicitation fail closed with a visible error.
- Converted reset timestamps from Unix seconds for display. Added periodic/focus/reconnect/manual quota refresh, request coalescing, and freshness/error information. Metadata initialization no longer fails as a group when quota is unavailable.
- Guarded project/conversation fetches against stale responses, kept a stable SSE connection, reconciled canonical history on reconnect, removed duplicate fresh-connection delta replay, and preserved drafts when sends fail.
- Moved the task bar into the document layout. Fixed viewport sizing, nested scrolling, follow-output behavior, mobile controls, IME input, and voice interim-text duplication.
- Added server-assigned project creation and static preview ports, with durable registration and a public-only loopback gateway. Nginx configuration for HTTPS 8100–8119 is installed. Browser input cannot select paths, ports, or commands.
- Corrected initial app-server readiness reporting, guarded stale child-process exits, capped SSE retained history/backpressure, and stopped event delivery after session revocation/expiry.
- Fixed shutdown notification handling and restricted SQLite database/WAL/SHM permissions to the service account (`0600`).

Verification:

- TypeScript checks, 19 unit/regression tests, the separate real app-server integration test, and production build passed. `npm audit --omit=dev` reported zero known production dependency vulnerabilities.
- A real Codex turn passed through authenticated Express and SSE. The test declined the escalation request and verified that its prohibited target file was not created.
- Chromium checks passed at 1440, 768, 390, and 320px: no page overflow or task/composer overlap, no browser runtime errors, correct reset dates, preserved failed-send drafts, and preserved scroll position while output streams.
- Nginx syntax check passed. The deployed private workspace and readiness endpoint respond successfully on the server's public IP.

Outstanding external constraints:

- Public IP port 8100 times out, while the local Nginx port responds. Inbound TCP 8100–8119 must be allowed in the EC2 security group/upstream firewall. No EC2 IAM role is attached to this host, so this change could not be made from the workspace. Other allocated ports have the same requirement; public reachability must be verified after opening them.
- The current IP TLS certificate is self-signed. Browsers must trust it; it was not replaced in this audit.
- Automatic new-project previews are static assets under `public`, not an arbitrary application runtime. One registered project directory currently lacks its application source/public entry point and PHP is unavailable in the host PATH; this audit did not reconstruct that separate application or overwrite its files.
- The small root disk was nearly full. Browser testing dependencies initially failed to install. Downloaded package caches were cleared and package configuration repaired. After verification, the downloaded Chromium/FFmpeg test cache was removed (re-downloadable), leaving about 470 MB free. User projects, transcripts, uploads, and audit records were not removed. More disk capacity is needed for sustained project builds.

Protocol reference: installed `codex-cli 0.154.0` schemas regenerated under `/tmp/codex-schema`, checked against [official app-server documentation](https://learn.chatgpt.com/docs/app-server). Task completion ultimately depends on the model and project verification; the application cannot guarantee that every requested task succeeds.
