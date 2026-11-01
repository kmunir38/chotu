# Codex Remote Workspace: product, reliability, and scaling audit

> Historical audit. Its worktree, review, merge, and preview recommendations describe the former product. The current product intentionally uses direct project-directory work and no specialized preview or merge controls. See `README.md` for current behavior.

**Recommendation:** evolve this into a powerful personal development workspace for many projects, with a durable job scheduler, isolated execution, and a dedicated review interface. This is the user's confirmed target. Multi-user tenancy is outside the implementation roadmap. The current app has useful foundations, but its task, preview, and execution models impose limits that a cosmetic redesign cannot solve.

**Scope:** audit and recommendations, not implementation or deployment. Breaking changes are proposed where they remove structural constraints. No production projects, conversations, credentials, or configuration were changed in this audit.

**Implementation follow-up (2026-09-18):** the first roadmap release now resolves Phase 1, the daily-workspace portion of Phase 2, and the steering/queue and knowledge-browser portions of Phase 4. The findings below remain the original pre-change evidence. See the [implementation and verification report](ROADMAP-IMPLEMENTATION-2026-09-18.md) for the current state and remaining work.

**Personal-workspace priorities:** fast search and switching across projects; persistent conversations and drafts across sessions and merges; automatically maintained Markdown knowledge loaded for every task; context-aware continuation into a fresh conversation; a global view of running work and pending approvals; bounded parallel tasks in isolated workspaces; dependable reviews, previews, and scheduled maintenance. Scale registered projects independently from active compute. Keep single-user authentication and begin with a local durable queue and SQLite; add execution capacity when measured workload requires it. Team-specific findings below are conditional future considerations, not current defects or prerequisites for personal use.

## 1. What was examined

- Browsed the deployed HTTPS sign-in page.
- Browsed the current production frontend against isolated, real Express/SQLite services, using deterministic Codex metadata and transcript fixtures. Normal login, attachment storage, project creation, archival, approvals, and SSE used the real application code.
- Exercised 120 conversations, a 200-turn/400-message transcript, a long-running turn, a pending approval, failed message delivery, 20 preview allocations, and the global SSE connection limit.
- Checked desktop and 390×844, 390×500, and 320×568 layouts. The 500-pixel height simulates reduced reading space; it is not a physical-device keyboard test.
- Ran additional probes in temporary repositories for committed diffs, validation behavior, and execution confinement.
- Inspected the installed **codex-cli 0.154.0** schema, backend, frontend, service configuration, and host resource usage.
- Compared relevant capabilities with current official documentation. Existing same-conversation merge verification is documented in [the earlier audit](AUDIT-2026-09-17.md); it was not treated as a newly failing feature.

**Limits:** this was not a production throughput benchmark, a penetration test, or an authenticated tour of existing private production conversations. Fixture tests identify reproducible behavior, not a guaranteed capacity figure. Authentication was not bypassed. The user subsequently confirmed the audit's initial planning assumption: personal use with many projects.

[Machine-readable browser findings](data/scale-audit/browser-findings.json) · [Backend probe findings](data/scale-audit/backend-findings.json) · [Screenshot gallery](data/scale-audit/index.html)

## 2. Preserve these foundations

The private stdio app-server integration, canonical Codex transcript ownership, dynamically discovered models, explicit project registration, CSRF-protected mutations, opaque sessions, TOTP, and fail-closed handling of unknown server requests are worth retaining. Existing worktree-based Git tasks and streaming events are also useful foundations.

React, TypeScript, Express, and SSE remain suitable. More capability does not require replacing them. The highest-value changes are in execution boundaries, state management, navigation, and recovery.

## 3. Findings and proposed changes

Priorities: **P0** means a prerequisite before broader execution or multi-user expansion; **P1** means the next product/reliability release; **P2** means a capability expansion after those foundations. **Browser** and **Probe** indicate reproduction; **Code** indicates inspected implementation; **Host** indicates a point-in-time measurement.

| ID | Priority / evidence | Finding and impact | Recommended change |
|---|---|---|---|
| F01 | P0 / Probe + Code | Configured validation ran successfully while writing a harmless marker **outside the task workspace**. Build/test/preview processes are spawned directly by the service; they do not inherit the Codex tool sandbox. A repository script can therefore exercise the service account’s filesystem privileges. | Run repository-controlled code in a separate, constrained worker identity with an explicit filesystem, network, environment, CPU, memory, process, and time policy. Keep authentication storage and control-plane secrets outside that worker. Treat repository install hooks as code execution. |
| F02 | P0 / Host | Host snapshot: **909 MiB RAM**, about **385 MiB swap used**, a **14 GiB root filesystem at 88%**, and only **1.7 GiB available**. The service has an 800 MiB cgroup limit shared with descendants. | Add disk/memory admission checks and alerts immediately. Expand storage and memory before increasing concurrency. Make resource limits apply per job as well as globally. No user rollouts, uploads, or unfinished work should be removed by automatic cleanup. |
| F03 | P1 / Probe | A non-Git task with a configured failing test became **completed**; the test did not run and validation results were empty. | Apply the same verification state machine to Git and non-Git projects. Distinguish “agent finished,” “checks passed,” “checks failed,” and “no checks configured.” |
| F04 | P1 / Browser | New project creates a public static starter with **no Git repository**, no default branch, and no build/test configuration. It therefore lacks the review/merge/discard protections users see in existing Git projects. | Replace creation with repository import, existing managed folder, and template flows. Default new coding projects to Git and isolated task workspaces. Make direct editing an explicit advanced mode. |
| F05 | P1 / Browser | Project **21** was rejected with “All 20 preview ports are in use.” Project creation is also coupled to public preview configuration. | Separate project creation from preview allocation. Route previews by hostname on HTTPS, allocate runtime resources on demand, and apply capacity limits to active deployments rather than the number of registered projects. |
| F06 | P1 / Code | A project permits one active turn and one unresolved task. An unfinished review blocks an unrelated task in the same repository. Simply removing these guards would introduce races. | Allow multiple isolated workspaces per project. Schedule their runs, then serialize integration into the target branch using a merge queue and a verified base revision. |
| F07 | P1 / Browser + Code | During a running turn, Send is disabled. There is no way to steer the active turn or queue a follow-up. | Offer explicit **Send now**, **Queue next**, and **Stop** behaviors. Record queued messages durably and clearly show whether an instruction is pending, accepted, or applied. |
| F08 | P1 / Browser + Code | A request permitting only `accept` and `cancel` displayed **Decline**, **Allow for session**, and **Allow once**. The server does not constrain the response to the supplied decision list. | Render and validate the exact supported choices. Preserve an approval’s process generation and turn association. Show command, reason, requested permissions, and approval scope together. Never auto-approve to avoid an interruption. |
| F09 | P1 / Browser | Switching conversations hid the pending approval; another conversation showed no approval card or global inbox. | Add a persistent “Needs your attention” inbox, sidebar badges, cross-project run status, and optional completion/approval notifications. Keep input questions distinct from permission grants. |
| F10 | P1 / Browser | Retrying one failed send increased stored attachments from **1 to 2**, while the composer still showed one selected file. | Upload once and retain its attachment ID through retries. Add request idempotency, attachment-to-message association, resumable upload state, and user-visible cleanup of abandoned uploads. A duplicate click or lost response must not create another turn. |
| F11 | P1 / Browser | Drafts survive chat switches but disappear after a page reload. Selected conversation restoration does work. | Autosave text drafts per conversation locally; optionally sync them for cross-device use. Make file persistence explicit: retain uploaded IDs or clearly request reselection after reload. |
| F12 | P1 / Browser + Code | The test rendered all **120 sidebar rows**, all **400 transcript cards**, and **4,841 DOM nodes** at once. No search box was available. The backend requests the full transcript and returns unpaginated conversation/task lists. | Add cursor pagination, a virtualized transcript, searchable/pinned conversations, and indexed state keyed by item ID. Batch token updates and avoid reparsing the entire Markdown tree on every delta. These observations show unbounded growth, not a measured maximum capacity. |
| F13 | P1 / Browser + Code | Different conversations all use `/`. There are no durable deep links, browser-history navigation between chats, or an archived conversation recovery screen. An archived fixture remained in the backend with no restore control. | Add routes for projects, conversations, runs, reviews, and settings; an archive view with restore; and native back/forward behavior. Store selection in the URL, not only localStorage. |
| F14 | P1 / Browser + Code | `webSearch`, `mcpToolCall`, and `collabAgentToolCall` completed events produced **zero cards**. Unsupported items silently disappear. | Build a typed activity renderer for supported item families, sanitized progress summaries, tool results, errors, artifacts, and child-agent status. Unknown items need a safe visible fallback. A missing renderer must not make active work look idle. |
| F15 | P1 / Probe | A committed task change appeared in the diff while `changedFiles` was empty, because the list uses working-tree status while the diff compares against the base revision. | Derive the file list and diff from the same revision comparison. Include additions, deletions, renames, staged, unstaged, and committed changes consistently. |
| F16 | P1 / Code | Closed task reviews retain a summary and check results but return an empty diff. The normal UI displays only the latest task. “Review” is primarily a large raw diff in a modal. | Keep a task timeline and immutable review artifacts tied to commit/tree hashes. Use a review route with a file tree, inline/split diff, comments, check output, and the exact revision being approved. |
| F17 | P1 / Browser + Code | The eleventh authenticated SSE connection returned **429**. Replay is an in-memory buffer of 500 events or 4 MiB, and sequence numbers reset with the process. | Keep SSE, but introduce scoped subscriptions, per-user quotas, gap detection, generation-aware cursors, and a bounded durable stream of semantic lifecycle events. Canonical transcript hydration remains the recovery source for text. |
| F18 | P1 / Code | Turn/job locks, approval correlations, build waiters, and preview ownership live in one process. Most task state updates are separate SQL operations, and long validation requests wait for completion despite returning HTTP 202. | Add a durable jobs table, short transactions, leases, attempt records, cancellation, and reconciliation. Return a job ID promptly. Do not blindly retry a possibly-started agent turn or a partially-completed merge. |
| F19 | P1 / Code | One supervised app-server and its loaded threads share a failure boundary. There is no visible global agent concurrency limit or idle thread eviction; build concurrency alone does not cap agent runs or previews. | Add global and per-project admission control, fair scheduling, preview TTLs, idle thread unloading, and worker health. Add additional app-server workers only when isolation or measured throughput requires them. |
| F20 | P1 / Browser | The new-project modal stayed open after Escape and Tab moved focus behind it. At a simulated **390×500** viewport, only **86 pixels** remained for the transcript. | Use an accessible dialog primitive with focus trapping/restoration and Escape support. Collapse mobile model controls and task details, reduce permanent header chrome, and provide a dedicated approval sheet. |
| F21 | P0 before team use / Code | Authentication is single-user, and project/task APIs have no membership authorization. SSE broadcasts across the application. Adding another login would not create isolated workspaces. | Before inviting another user, introduce workspace ownership, membership roles, authorization on every object and event subscription, separate execution credentials, and cross-tenant isolation tests. |
| F22 | P1 / Code + Host | Readiness reports database/app-server availability, not queue age, disk pressure, stuck work, validation lag, or preview capacity. Protocol stderr is reduced to byte counts, which protects data but limits diagnosis. | Add structured, redacted job diagnostics and metrics for queue delay, time to first output, failures, OOMs, disk usage, and orphan processes. Add tested backup/restore procedures covering metadata, projects, artifacts, and canonical transcript storage while excluding authentication material. |

## 4. What the product should become

### Workspace navigation

Use a persistent navigation structure: **Projects, Runs, Needs attention, Search, Settings**. A project has **Overview, Conversations, Changes, Checks, Previews, Files, Activity, Settings**. A conversation is a durable place to work, not a task lifecycle boundary.

Desktop should have a searchable project/conversation sidebar, the conversation in the center, and an optional inspector for changed files, plans, checks, and artifacts. Review should have its own route so a 30-file change is usable. On mobile, conversation, review, and approvals should be distinct focused views; permanent model and quota controls should not consume most of the keyboard-visible screen.

Add a command palette, keyboard shortcuts, read-only file browsing, file/line references in prompts, attachment history, and a useful empty state. A full embedded IDE is optional; a reliable diff/file inspector has much higher initial value.

### More capable Codex interactions

| Capability | User benefit | Implementation boundary |
|---|---|---|
| Steering and queued follow-ups | Correct direction without abandoning a running task | Use the active turn precondition; queue later work separately and durably |
| Plan / implement / review flows | Inspect intent before execution and request a dedicated review | Expose supported modes through a versioned adapter, not prompt labels that imply unavailable behavior |
| Fork a conversation | Explore alternatives without losing context | A conversation fork also needs an explicit code revision/workspace choice |
| Task checkpoints and recovery | Return to a known code state and compare attempts | Conversation history operations and Git file restoration are separate actions |
| Skills and integrations panel | Discover available tools and understand missing capabilities | Scope discovery to the project, redact sensitive configuration, and preserve explicit tool permissions |
| Visible agent activity | Understand tool calls, pending questions, and child work | Render supported structured events and correlate child activity to its parent |
| Context/usage information | Understand compaction, model choices, and remaining quota | Show actual returned metadata; token counts are not necessarily a billing statement |
| Reusable task templates | Repeat audits, tests, dependency maintenance, and release checks | Version the prompt and verification rules; show required permissions before execution |
| Bounded goals and scheduled runs | Continue substantial work across sessions and automate routine maintenance | Explicit opt-in, resource/time budgets, cancellation, review gates, and durable recovery |

The installed schema exposes steering, forks, review, skills, integrations, compaction, and history operations that the current UI does not expose. Current documentation marks turn/item pagination experimental, while rollback is deprecated. Introduce capability checks and versioned contract tests before adopting these methods; do not claim that changing conversation history restores files. [Official app-server documentation](https://learn.chatgpt.com/docs/app-server)

### Persistent project knowledge and conversation handoffs

**Added user requirements:** continuously record progress and knowledge in Markdown, load the relevant records for every task in both existing and new conversations, and offer a fresh conversation when context becomes constrained. The new conversation must automatically receive its project context and continuation state.

Use a small `INDEX.md`, durable `PROJECT.md` and `DECISIONS.md`, current `STATE.md`, individual run journals, and immutable handoff files. Store canonical records outside disposable worktrees, project them safely into task workspaces, and preserve source/revision information. Update after milestones and lifecycle changes, including failures and merges. Load a bounded context packet before each task and retrieve further detail automatically; do not inject the whole accumulated archive every time.

Use the selected model's supported context and compaction signals. Preserve automatic compaction and display **Continue in a new conversation** before a supported limit becomes a dead end. Save the handoff before claiming it is ready, preserve unfinished code and drafts, start a fresh thread with the memory loaded, and link back to the original conversation. Existing recorded information must not require manual reference hunting. Missing or contradictory information still needs investigation.

The full specification covers Markdown ownership, capture/loading rules, model-dependent limits, one-click handoff, crash recovery, and acceptance tests: [Persistent memory and handoff roadmap](MEMORY-AND-HANDOFF-ROADMAP.md). Its core memory and handoff flow was subsequently implemented; the original findings above intentionally remain unchanged as audit evidence.

### Repository and review workflow

New projects should start from a template, an explicitly selected repository, or an existing registered folder. Detect build tools and suggest commands; the user/server policy should approve the command configuration. Store configurations with versions so a changed test script cannot quietly inherit old verification results.

Replace the hardcoded `staging` assumption with **configured target branches and protected-branch rules**. Keep the existing staging-only policy as the migrated default. Support the user's repository conventions deliberately, including trunk-based development, without automatically switching or pushing branches.

Concurrent tasks should each have isolated workspaces. A merge queue checks the current target SHA, updates or rebases the change in isolation, reruns checks, and requires review of the resulting revision. GitHub/GitLab pull request creation and status checks can be a later narrow integration. A browser-supplied generic shell endpoint is not a prerequisite.

Approval of a change should reference a particular code revision. If files change after verification or approval, the relevant checks/review become stale. Retain merge commit IDs and review snapshots, so earlier work can still be inspected after the temporary branch is removed.

### Preview and artifact workflow

Projects must exist independently of previews. Use a separate preview hostname/domain boundary and allocate previews per change or deployment, not permanently per project. Prefer authenticated previews by default, with deliberate, expiring sharing for external reviewers. The current Nginx template already strips cookies and authorization on preview proxying; preserve that protection.

Add framework presets for static apps, Node services, and other supported runtimes. Store browser screenshots, build logs, test reports, and downloadable outputs as artifacts associated with a run/revision. Runtime previews need resource limits, idle shutdown, health, restart, and clear “starting / ready / failed / expired” states.

## 5. Architecture I recommend

Start with a **modular application and a separate execution worker**. Keep one codebase and clear service boundaries. Scale workers independently once resource measurements justify it.

```mermaid
flowchart TD
    Browser[Web UI: projects, conversations, reviews] --> API[Authenticated API and SSE]
    API --> Metadata[Metadata, jobs, leases, semantic events]
    API --> Artifacts[Private artifacts and review snapshots]
    Metadata --> Scheduler[Scheduler and recovery reconciler]
    Scheduler --> Worker[Execution worker with resource limits]
    Worker --> Codex[Private Codex app-server over stdio]
    Worker --> Workspaces[Isolated project workspaces]
    Worker --> Checks[Constrained build and test runner]
    Workspaces --> Merge[Serialized integration queue]
    Worker --> Preview[Preview supervisor and separate gateway]
    Codex --> History[Canonical Codex transcript storage]
```

**Data model:** retain projects and conversations, but give runs, workspace leases, changesets, validation attempts, preview deployments, artifacts, approvals, and jobs their own identifiers and lifecycle. A task can span multiple agent turns; a conversation can span multiple tasks; a reviewed changeset identifies an immutable revision.

**Job execution:** accept a request with a client operation ID, persist the intent, acquire a lease, run with bounded resources, record the external turn/process identity, publish status, and reconcile on interruption. Job retries require idempotency and an understanding of prior side effects. A timed-out response does not prove a merge or agent turn never started.

**Events:** persist semantic lifecycle events and small state snapshots. Keep high-volume token streaming bounded, with replay-gap signals and canonical history recovery. Do not turn SQLite into a duplicate store of full Codex transcripts. A search index can contain derived summaries, titles, file references, and links to canonical messages.

**Project memory:** add a project-scoped Markdown store, a bounded context loader, durable memory update jobs, and versioned handoffs. Store only memory indexing/version metadata in SQLite. Conversation continuation needs a predecessor link, handoff version, idempotent operation ID, and explicit workspace/run ownership transfer. Preserve canonical app-server transcripts separately.

**Execution:** retain private stdio between the worker and app-server. Separate trusted control-plane storage from repository execution. On a larger personal host, constrained Linux workers can be sufficient; for untrusted multi-user workloads, evaluate container or VM isolation as a separately designed execution boundary. This would intentionally change the current one-process/no-container architecture, not weaken the existing sandbox.

**Database choice:** SQLite remains reasonable for a personal deployment on one host with short write transactions. Move to PostgreSQL when multiple worker/API hosts, distributed leases, or substantial concurrent writes become requirements. Avoid sharing a SQLite file over network storage. That recommendation follows SQLite's own deployment guidance. [SQLite deployment guidance](https://sqlite.org/whentouse.html)

For a PostgreSQL deployment, a jobs table with leases and transactional claims can be the first queue. PostgreSQL documents `SKIP LOCKED` for queue-like consumers; adopting that does not remove the need for fencing, retries, cancellation, and recovery. Redis can be added if measured fan-out or queue latency warrants it. [PostgreSQL locking documentation](https://www.postgresql.org/docs/current/sql-select.html)

## 6. Breaking changes worth making

| Current contract | Proposed replacement | Migration requirement |
|---|---|---|
| One unresolved task per project | Multiple isolated workspaces with controlled scheduling and serialized integration | Preserve old task/thread IDs; existing tasks retain their current workspace until resolved |
| New project means public static directory | Git-backed project import/template/setup | Existing non-Git folders need an explicit baseline and mode selection; never erase existing files |
| Project requires a reserved port | Project registration independent of preview; hostname routing | Preserve old links with a transition period or redirects |
| A single broad task status | Separate execution, verification, review, merge, and deployment states | Map each old state and retain the old record for traceability |
| Entire transcript and sidebar loaded at once | Paginated APIs and virtualized views | Version APIs and provide a tested fallback for unsupported app-server pagination |
| Selection stored only in browser state | Stable project/conversation/run URLs | Keep existing selection preferences as a migration convenience |
| Process-local job ownership | Durable operation IDs, leases, and attempt records | Drain or reconcile active work before cutover |
| One shared identity if more logins are added | Explicit workspace memberships and worker credential boundaries | Complete authorization and event isolation before enabling additional users |

## 7. Capacity and operations

The host is the first physical constraint. More simultaneous agent turns and builds on the current machine would contend for memory and disk even after software improvements.

For planning, I would start a larger personal deployment around **4 vCPU, 8 GiB RAM, and 80–100 GiB storage**, then measure actual repositories. This is an engineering starting point, not a benchmark, hardware guarantee, or price quote. Initially cap heavy builds at one and agent runs around two; tune from measured memory, CPU, and quota pressure. Large dependency graphs, native builds, browser tests, or multiple runtime previews may require substantially more.

A team deployment should separate the control plane from execution capacity and size workers by workload. More registered projects mainly require storage and navigation; more simultaneous builds require compute; multiple users require authorization; multiple hosts require durable coordination. These are different scaling dimensions.

Operational essentials:

- Disk usage and inode alerts; pause admission before storage exhaustion.
- Per-job memory/CPU/process/time budgets and graceful cancellation of the full process tree.
- Cache quotas and retention policies for reproducible build caches, with explicit retention of user work.
- Queue length/age, active runs, pending approvals, worker heartbeats, preview health, and resource consumption.
- Redacted error details correlated by project, conversation, run, job, and request IDs.
- Backups and restoration tests for metadata, repositories, run artifacts, and canonical transcript data. Authentication material needs separate handling and must not be sent to the browser.
- Deployment draining/recovery, migration versioning, and rollback plans. Never treat an active approval ID as valid after an app-server restart.

## 8. Implementation sequence

These are ordered work packages, not calendar promises.

| Phase | Deliverable | Exit criteria |
|---|---|---|
| 1. Correctness and safety | Constrained repository runner, consistent checks, accurate diff/review, exact approval decisions, idempotent send/upload, attention inbox, storage alerts | An outside-workspace write is blocked; configured failing tests cannot produce a passed/completed verification state; retries do not duplicate attachments/turns; approvals use only permitted decisions |
| 2. Useful daily workspace | Stable routes, archive/restore, persistent drafts, project Markdown memory capture/loading, context-aware conversation handoff, search/pins, paginated/virtualized history, activity renderers, mobile/dialog redesign, Git-aware project setup | Every task loads relevant memory; continuation retains code state and loads its handoff without manual references; context warnings respect model/compaction signals; 1,000 conversations and a 10,000-item test transcript stay bounded in rendered DOM; route reload/back works; drafts survive refresh |
| 3. Durable parallel execution | Jobs, leases, workspace isolation, global budgets, worker lifecycle, reconciliation, merge queue, concurrent memory publication and handoff recovery | Two independent tasks work in one project without sharing changes or overwriting knowledge; process loss produces an accurate recoverable state; handoff retries create one successor and one controlling lease; simultaneous integration attempts cannot double-apply or race |
| 4. Rich development workflow | Steering, queued prompts, review routes, checkpoints, revision-bound checks, framework previews, run artifacts, skills/integration discovery, project knowledge browsing and retrieval | Steering targets the correct active turn; queued work survives restart; reviewed revision matches merged revision; project 21 is registerable without a port reservation; memory sources and corrections are inspectable |
| 5. Personal automation | Bounded goals, scheduled tasks, review agents, reusable per-project workflows, and remote execution profiles when needed | Automation has budgets, cancellation, and review gates; schedules survive restarts without duplicate runs; each run retains its project, revision, configuration, and results |

The 2026-09-18 release implements this first tranche, including full handoffs, bounded pagination, steering, and a durable follow-up queue. The scheduler and merge queue still precede safe same-project parallelism.

## 9. Acceptance and regression tests to add

1. Simulate loss of the message HTTP response after acceptance: recover the existing turn without resending it.
2. Restart the API/app-server during sending, approval, checking, preview startup, and integration. Reconcile each state and expire stale approvals.
3. Kill a worker after Git integration but before final metadata persistence; recover from commit/ref evidence without merging twice.
4. Run two isolated changes from the same base; merge one, then ensure the other is revalidated against the changed target.
5. Validate committed, staged, unstaged, renamed, deleted, binary, and unusually named files; file counts and displayed diffs must agree.
6. Prove repository-controlled builds cannot write outside the workspace, access control-plane secrets, or leave orphan child processes after cancellation.
7. Reconnect after replay buffer exhaustion and process-generation change; recover state without missing or duplicating transcript items.
8. Retry failed uploads/messages; maintain stable attachment IDs and correct quota accounting.
9. Exercise approval choices and input schemas that differ from today's defaults, including unknown request types.
10. Test large transcripts and many projects, keyboard-only modals, narrow screens, reduced viewport height, and screen-reader announcements. Modal focus and Escape behavior should follow the [W3C dialog pattern](https://www.w3.org/WAI/ARIA/apg/patterns/dialog-modal/).
11. For multi-user mode, attempt cross-workspace reads, writes, event subscriptions, artifact downloads, previews, and permission decisions.
12. Restore a backup onto a clean host and verify conversation/thread mappings, projects, unfinished task recovery, and artifact availability.
13. Complete and merge work, remove its temporary workspace, then continue in the same conversation and start a new one. Both must automatically load applicable project knowledge and distinguish merged facts from unrelated unfinished work.
14. Exercise context pressure, successful/failed compaction, unknown usage, model changes, and hard context errors. Verify accurate prompts and an idempotent fresh-thread handoff that preserves code, drafts, and references without stale approvals. See the [detailed memory and handoff acceptance criteria](MEMORY-AND-HANDOFF-ROADMAP.md#6-delivery-and-acceptance-criteria).

## 10. Evidence map

| Area | Main implementation locations |
|---|---|
| Browser flow and state | [App.tsx](src/App.tsx), [feed.ts](src/feed.ts), [ApprovalCard.tsx](src/ApprovalCard.tsx), [NewProject.tsx](src/NewProject.tsx) |
| Uploads, API locks, SSE cap, authorization boundary | [server/app.ts](server/app.ts) |
| Full-history reads, turn serialization, approval choices | [workspace.ts](server/services/workspace.ts) |
| Validation, process spawning, diff listing, integration | [tasks.ts](server/services/tasks.ts) |
| Project creation and preview allocation | [registry.ts](server/projects/registry.ts) |
| Event buffering and replay | [event-hub.ts](server/services/event-hub.ts) |
| Database and deployment limits | [database.ts](server/db/database.ts), [service configuration](deploy/codex-remote-workspace.service) |
| Reproducible audit harnesses | [browser audit](test/browser-audit.mts), [backend probes](test/audit-backend-probes.mts) |

The harnesses use temporary data and deterministic Codex responses; they do not require a production login or send prompts to a real Codex account. The backend confinement probe writes only a harmless marker inside its own temporary audit directory.
