# Roadmap implementation and verification — 2026-09-18

> Historical release record. The worktree/review/merge and managed-preview flow described below was removed later on 2026-09-18. The current product edits registered project directories directly and accepts build, deploy, Git, and merge instructions only through the normal prompt and approval flow. See `README.md` for current behavior.

This release turns the scalability audit's first implementation tranche into the working Codex Remote Workspace. It preserves the private stdio app-server integration, single-user security boundary, existing conversations, and canonical Codex transcript history.

## Delivered

- **Continue working after a merge:** a new task workspace can start in the same conversation and Codex thread after the previous task is merged or discarded.
- **Durable project knowledge:** each project has application-owned `INDEX.md`, `PROJECT.md`, `STATE.md`, `DECISIONS.md`, run journals, and immutable handoffs. Writes are atomic and redacted. A bounded, revisioned context packet is loaded before every turn in existing and new conversations.
- **Fresh conversation handoff:** model-reported context pressure, compaction, or a context-window error exposes an idempotent continuation action. The successor gets a fresh Codex thread, predecessor links, preserved unfinished workspace ownership, queued requests, and the confirmed handoff automatically.
- **Active-turn control:** the composer can stop, steer the current turn through `turn/steer`, or durably queue follow-ups. Queued work survives restart, executes once at the next safe project boundary, exposes retry/cancel state, and removes prompt text from SQLite after acceptance or cancellation.
- **Reliable task/review flow:** Git and non-Git work use consistent checks; diffs and changed-file lists use the same base; review artifacts and integrated revisions remain inspectable; target branches are configured rather than assumed.
- **Safe configured commands:** production validation and previews run under Bubblewrap with a minimal visible filesystem, workspace-only writes, an allowlisted environment, resource limits, and validation networking disabled. The application data directory, home directories, and control-plane secrets are unavailable.
- **Scalable workspace UI:** stable URLs, search, pins, archive/restore, bounded sidebar and transcript pagination, persistent drafts and attachment IDs, structured activity rendering, a global attention inbox, project knowledge browsing, accessible dialogs, and compact mobile layouts.
- **Capacity controls:** project creation no longer depends on a free preview port. Readiness and request admission include free-disk state. Message, upload, and continuation operations use stable operation IDs and recover accepted outcomes.

## Verification evidence

- Unit and integration tests cover message recovery, attachment idempotency, exact approval choices, non-Git checks, review artifacts, memory context injection, handoff transfer, active steering, durable queue execution, and queue cancellation.
- The roadmap browser harness exercises 1,000 conversations and a 10,000-item transcript while keeping rendered rows bounded. It verifies routes, search, archive/restore, drafts, attachment retry, two-task continuity, knowledge, context pressure, fresh-thread handoff, structured activity, approvals, and 390×500 mobile use.
- The production confinement probe proves a repository command cannot read a controlled outside secret, write outside its workspace, inherit `SESSION_SECRET`, or access the network during validation; a managed preview still starts and serves through its allowed network path.
- The real app-server Express/SSE test requests an escalation and rejects it with the exact choice offered by app-server, proving the installed Codex protocol and approval path remain compatible.

Final results on the release revision:

| Check | Result |
|---|---|
| `npm run typecheck` | Passed for server and client |
| `npm test` | 12 files passed and 1 opt-in file skipped; 36 tests passed and 1 skipped |
| `npm run build` | Passed; production client and server emitted successfully |
| `npm audit --omit=dev` | 0 vulnerabilities |
| Real Codex Express/SSE approval test | Passed against `codex-cli 0.154.0`; the offered rejecting choice interrupted the turn and the denied command did not run |
| Production Bubblewrap probe | Outside reads/writes, validation network, and inherited application secrets blocked; managed preview served successfully |
| Roadmap browser test | Passed with 1,000 conversations and 10,000 transcript items; initial rendered sidebar/transcript counts remained 100/100 |
| Workflow browser test | Passed login, streaming, review, merge, a follow-up task in the same conversation/thread, and the second merge |
| Browser audit and smoke matrix | Passed 1440, 768, 390, and 320 widths; active steering/queue and the structured command-policy approval passed; 390×500 retained 139 px of transcript space; no overflow or runtime errors |
| Live HTTPS verification | Desktop and mobile returned 200 with the release asset hashes, ready Codex/database/storage state, no overflow or page errors, and one canonical security-header set |

Browser screenshots and machine-readable findings are under `data/roadmap-verification`, `data/audit-screenshots`, and `data/scale-audit`.

## Audit disposition

| Audit findings | Release disposition |
|---|---|
| F01, F03, F05, F07–F15, F20 | Resolved in this release and covered by regression tests |
| F02 | Disk admission and visibility delivered; the current small host still limits safe execution concurrency |
| F04 | New projects are Git-backed and independent of preview capacity; repository import and selectable templates remain |
| F06 | One unresolved task per project remains until the Phase 3 scheduler and merge queue exist |
| F16 | Immutable review data and integrated revisions are retained; a dedicated full-page review experience remains |
| F17 | Transcript recovery and bounded UI pagination are delivered; a durable semantic event stream and scoped subscriptions remain |
| F18–F19 | Operation IDs, durable follow-up queueing, restart reconciliation, build limits, and storage admission are delivered; general job leases, worker budgets, and multiple app-server workers remain |
| F21 | Intentionally out of scope because the product remains a private single-user workspace |
| F22 | Storage readiness, redacted diagnostics, an online database backup, and integrity checks are delivered; full metrics and a clean-host restore drill remain |

## Deployment

The production service was migrated in place after an online SQLite backup. Existing project, conversation, task, approval, and audit counts were preserved; `integrity_check` returned `ok` and `foreign_key_check` returned no violations. The private memory root is `/var/lib/codex-remote/project-memory` with mode `0700`; Markdown files use mode `0600`, and an exact-value scan found no configured application secret. The service and Codex app-server returned ready after restart. Nginx was reloaded after deduplicating upstream security headers, and the live HTTPS browser check passed afterward.

## Remaining roadmap

Phase 3 remains the next structural change: multiple concurrent isolated tasks in one project, durable worker leases/reconciliation, per-run budgets, and a serialized merge queue. Phase 4 still needs a dedicated review route with richer file navigation, revision checkpoints, framework preview presets, durable downloadable artifacts, and skill/integration discovery. Phase 5 adds scheduled workflows, reusable task templates, and bounded long-running goals.

Those features should build on the current idempotent operations, Markdown lifecycle, and constrained runner. Parallel same-project execution should stay disabled until leases, concurrent memory publication, and merge serialization are complete.
