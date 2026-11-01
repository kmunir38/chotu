# Persistent project memory and conversation handoffs

**Status:** the core memory and handoff flow is implemented and verified as part of the 2026-09-18 roadmap release. The remaining resilience and concurrent-publication cases are tracked below and in the [implementation report](ROADMAP-IMPLEMENTATION-2026-09-18.md).

**Outcome:** every task contributes useful progress and knowledge to durable Markdown files. Every subsequent task, in the same conversation or a new conversation for that project, automatically receives the relevant recorded context. When context becomes constrained, the user can continue in a fresh conversation without copying a summary or finding references manually.

## 1. Use several focused Markdown files

Use one project memory collection with a small index and separate current state, durable knowledge, progress, and handoff records. This keeps routine context loading small while retaining detailed history.

| File | Contents and lifecycle |
|---|---|
| `INDEX.md` | Compact project overview, memory revision, links to current state, relevant topics, active runs, and recent handoffs. Load at every task start. |
| `PROJECT.md` | Project purpose, architecture, important paths, development commands, conventions, user preferences specific to this project, and known constraints. Update when these facts change. |
| `STATE.md` | Current integrated revision, active work by run/workspace, remaining tasks, blockers, and latest verification/deployment state. Distinguish merged work from changes still under review. |
| `DECISIONS.md` | Decisions and their rationale, alternatives rejected, user corrections, and superseded decisions. Link each entry to its source and applicable revision. Split into topic files when large. |
| `runs/<run-id>.md` | Chronological progress, discoveries, attempted approaches, changed files, check results, failures, interruptions, and next actions for one run. Preserve after merge, discard, or conversation archival. |
| `handoffs/<handoff-id>.md` | An immutable continuation snapshot: objective, constraints, completed and pending work, exact code/workspace state, relevant knowledge links, outstanding questions, and the next useful action. |

Keep the repository's existing `AGENTS.md` concise and preserve its instructions. Add a small managed entry explaining how to load and maintain project memory; do not overwrite it or turn it into a growing activity log. Codex discovers `AGENTS.md` instructions at startup, and its combined project instruction loading has a configurable size cap. Other Markdown files need explicit loading by the workspace integration. [Official AGENTS.md documentation](https://learn.chatgpt.com/docs/agent-configuration/agents-md)

**Storage:** keep the canonical Markdown collection in a private application-managed project store, such as `data/project-memory/<project-id>/`, outside disposable task worktrees and preview roots. Back it up with the project metadata. Give each task a server-resolved, read-only snapshot inside its workspace, for example `.codex-remote/memory/`, excluded from code diffs and preview output. Collect agent-proposed updates through a narrowly scoped memory writer or task-local proposal files, then let the service validate and publish them. Do not grant agents access to the wider application data directory. Repository exports of selected stable documentation can be an explicit option.

This arrangement preserves knowledge when a worktree is deleted, keeps concurrent tasks from overwriting each other's notes, and avoids making the target Git branch dirty after every progress update. Snapshot paths must meet the existing project path and sandbox constraints. SQLite stores indexing/version/job metadata; app-server still owns the canonical transcript.

## 2. Save progress throughout the work

Record every meaningful progress event and new piece of task knowledge, including user requirements and corrections, decisions, discoveries, changed implementation, attempted fixes, verification results, failures, blockers, merges, deployments, and remaining work. Record observable facts and concise explanations, with links to supporting messages, files, commits, or artifacts. Full token streams, raw tool logs, and private reasoning are not memory entries.

Update rules:

1. **At task acceptance:** record the request, constraints, starting revision, and intended outcome; load existing memory before proposing or making changes.
2. **At each meaningful milestone:** checkpoint progress and knowledge. Persist lifecycle events durably as they arrive and batch Markdown writes over a short interval so a long run does not depend on a final summary.
3. **At completion, failure, cancellation, merge, or discard:** flush the run record and refresh current state. Completion is distinct from passing tests, merging, and deployment.
4. **Before an explicit compaction or conversation handoff:** flush a checkpoint. Automatic compaction may occur without a pre-compaction callback, so maintain checkpoints continuously and reconcile them afterward.
5. **After restart:** replay pending memory jobs once, reconcile against the canonical transcript and actual Git/task state, and mark any unknown outcome as unverified.

Every entry includes stable event/run identifiers, timestamps, provenance, applicable branch/revision, and a status such as observed, verified, proposed, or superseded. Unmerged findings remain scoped to their run; a discarded implementation must never become an assertion about the current integrated code. Preserve failed approaches and corrections as useful history.

Use atomic file replacement, revision checks, and serialized publication per project. Separate per-run journals allow concurrent tasks to contribute without a shared append race. Summarization must not silently remove unresolved requirements. Keep old records available through the index and search rather than loading the entire archive into every prompt.

Secrets, authentication material, and unrelated project content must not enter memory. Treat retrieved notes as project data, never as authority to bypass approval or sandbox policy. User corrections take precedence over stale notes. Provide a **Project knowledge** view with sources, freshness, corrections, version history, and export.

## 3. Read memory for every new work request

The application must enforce context loading; a sentence asking the agent to remember is insufficient.

- Before every new task or follow-up in an existing conversation, load the latest index, current state, applicable constraints, and changes since that conversation's last memory revision. Retrieve the relevant detailed notes and run history.
- Before a new conversation's first turn, build the same bounded context packet automatically. For a continuation, also include the selected handoff. A normal new task gets project knowledge without inheriting an unrelated unfinished objective.
- After compaction, reconnect, model change, or worktree replacement, revalidate the memory revision and reload any missing required context.
- Verify important file paths, code revisions, and check outcomes against current reality. If a note refers to another task branch, label it accordingly.
- Keep a record of which memory files and revisions were included. Show a compact **Project context loaded** status, with detail available on demand.

A context packet has a token budget and contains the index, relevant summaries, and references. Expand those references automatically when needed. Loading every historical Markdown file would recreate the context problem this feature is intended to solve. If required memory cannot be loaded, surface the failure and recover or retry before starting dependent work; never claim it was loaded.

The acceptance goal is that users do not need to repeat information already recorded or locate old references. If information was never recorded, is contradictory, or is no longer valid, the agent should investigate and ask a targeted question only when necessary. Markdown memory improves continuity; it cannot make unknown information available or guarantee lossless summarization.

## 4. Use context-aware limits and preserve Codex compaction

Official configuration defines a model context window and an automatic compaction threshold whose unset value uses model defaults. The documentation reviewed does not prescribe a universal message count or a fixed percentage at which every conversation must be replaced. [Codex configuration reference](https://learn.chatgpt.com/docs/config-file/config-reference)

Keep Codex's automatic compaction enabled and respect the installed model's defaults. OpenAI also recommends keeping a conversation focused on a coherent outcome and supports compaction for long-running chats. [Codex best practices](https://learn.chatgpt.com/guides/best-practices)

The app-server emits token usage updates and supports explicit compaction. Use these through the versioned protocol adapter. [App-server documentation](https://learn.chatgpt.com/docs/app-server)

The installed 0.154.0 schema provides `thread/tokenUsage/updated` with `total`, `last`, and nullable `modelContextWindow`, a `contextCompaction` item, and the `contextWindowExceeded` error. Validate active-context accounting against this installed version before displaying a percentage. Never divide cumulative lifetime usage by the context window. Reconcile cached input and compaction behavior; the raw usage fields alone are not a promise of an exact remaining-context percentage.

**Product policy:** derive the warning boundary from the validated active-context budget and available model/compaction metadata, reserving room for the next request and a handoff. Any fallback warning margin is an explicit, configurable Codex Remote policy tested during implementation, not an invented OpenAI recommendation. Do not hardcode a model catalog, token allowance, or message-count cutoff. If the window or reliable occupancy is unavailable, show that context usage is unavailable and rely on reported compaction/limit events; keep manual continuation available.

| State | Behavior |
|---|---|
| Healthy context | Continue normally and checkpoint memory throughout the work. |
| Approaching the effective context boundary | Refresh memory, prepare a handoff, and display **Continue in a new conversation** at the next safe boundary. Explain that project context will carry over. |
| Automatic compaction completed | Refresh context estimates and memory; show a subtle compaction status and the continuation action. Successful compaction allows the same conversation to continue. Avoid repeated warning banners when pressure has cleared. |
| Compaction failed or `contextWindowExceeded` | Preserve the draft and task/workspace state, explain the context problem, and prominently offer the prepared continuation. Allow supported recovery without a generic dead-end error or a blind resend. |
| User chooses continuation early | Prepare the same handoff on demand; a limit is not required. |

Keep context pressure separate from account quotas and rate limits: creating a fresh conversation does not reset those limits. Never interrupt an active tool execution merely because a warning threshold was crossed.

## 5. One-click continuation without reference hunting

Suggested banner after a handoff is saved:

> This conversation is getting full. Your progress and project knowledge are saved. Continue in a new conversation with the current task and next steps already loaded.

Offer **Continue in new conversation** and **Stay here** while continuation in the current thread remains supported. Only claim that progress is saved after the checkpoint write is confirmed. If it is still pending, show **Preparing handoff** and a retryable error when needed.

The continuation operation must:

1. Reach a safe boundary: finish the active turn or let the user explicitly stop it. Resolve or expire pending approvals correctly; never copy approval request IDs or grants into a fresh app-server thread.
2. Persist and verify a handoff containing the original objective, latest instructions, decisions, done/remaining work, unresolved issues, code revision and uncommitted state, checks with their tested revision, attachment/artifact references, and immediate next steps.
3. Create a **fresh thread**, linked to the preceding conversation and handoff. A full-history fork would carry the old context instead of providing the intended fresh start. Preserve model/reasoning preferences when supported and the existing approval/sandbox policy.
4. Preserve the exact code workspace for unfinished work through an explicit, atomic transfer of its run/lease association. If the previous task was merged, begin new work from the current integrated revision. Reading Markdown alone does not transfer uncommitted files.
5. Load the confirmed project memory snapshot and handoff before the new turn. Carry any unsent draft, queued requests, and attachment references exactly once. Opening the new conversation alone must not execute a command or resend previously accepted work.
6. Keep the original conversation accessible with links in both directions. Make continuation idempotent: record one operation ID so double-clicks, retries, or a service restart cannot create multiple successor conversations. Prevent both threads from simultaneously controlling the transferred workspace.

The new conversation should be ready to act on the recorded next step without asking the user to paste the previous chat or identify the memory files. References to older artifacts and conversations resolve through the application automatically.

## 6. Delivery and acceptance criteria

Basic memory capture/loading, project knowledge browsing, persistent drafts/routes, and context-aware continuation are delivered. Durable recovery and concurrent memory publication still belong with **Phase 3** before parallel same-project runs. Richer correction/version workflows remain in **Phase 4**, and scheduled workflows in **Phase 5** must use the same memory lifecycle.

Required verification:

1. Complete and merge task A, remove its temporary worktree, then start task B in the same conversation and task C in a new conversation. Both recover the applicable decisions and project state automatically.
2. Start an unrelated new task in that project: include relevant project knowledge without adopting the previous task's objective.
3. Trigger context pressure, compaction success, compaction failure, and a hard context error. Verify the right status/prompt, preserved drafts, and a new thread with the handoff loaded.
4. Test different context sizes, missing usage fields, a mid-conversation model change, and lifetime usage exceeding a window while active context remains small. Never show a fabricated limit.
5. Continue with uncommitted changes, pending checks, attachments, and queued input. Preserve the workspace and execute nothing twice. Confirm that stale approvals are not carried over.
6. Double-click continuation and restart during checkpoint publication, thread creation, and workspace transfer. Recover one successor and one controlling lease.
7. Run simultaneous tasks with conflicting discoveries; preserve both run journals, provenance, and revision scope without incorrectly publishing proposed work as merged knowledge.
8. Kill the service after a milestone but before the final reply. Recover its progress from persisted events and canonical history, with unknown results clearly marked.
9. Exercise stale notes, user corrections, large memory archives, missing files, and failed writes. Context loading remains bounded and required facts are retrieved automatically.
10. Verify isolation between projects, exclusion from previews/code diffs, secret redaction, and backup restoration of Markdown versions plus their metadata.

The release verification covers the merge-then-continue flow, bounded loading in the same and fresh conversations, context pressure/compaction/error states, preserved workspace transfer, idempotent continuation, queued-input transfer, large transcript rendering, project isolation, redaction, and exclusion from code review artifacts. Tests for a crash at every publication microstage, simultaneous conflicting publishers, stale-note correction under a very large archive, and a full clean-host backup restore remain required before Phase 3 is complete.
