# Fork Features — inventory for upstream merges

This fork (`paperclip-stable-auto`, remote `fork` = nosolosoft/paperclip) carries
~178 non-merge commits on top of upstream stable tags (e.g. `v2026.1214.0`:
`git log v2026.1214.0..HEAD --no-merges`). Upstream merges have repeatedly broken
fork features **without git conflicts** — code still defined, just no longer
called, wired, or honoured. This file lists each fork feature, its entry points,
and the test that guards it. Verify every path here still exists before relying
on it; if a move/rename happens, update this file in the same change.

## On every upstream merge

```bash
pnpm test:fork                                              # fork-contract tests (fast, targeted)
node scripts/fork-merge-report.mjs <prevTag> <newTag>       # files/functions touched on BOTH sides, conflict or not → review each zone
pnpm check:fork-callsites                                   # every fork function still has a caller (script: scripts/fork-callsites.mjs)
```

Then: full suite against the pristine-tag baseline, cutover only with Manu's OK.
Fork-contract tests live in `server/src/fork-contracts/*.fork.test.ts` and
`ui/src/fork-contracts/*.fork.test.tsx` and **must fail on the pristine upstream
tag** (or with the fork fix reverted in a side worktree) and pass here.

> **Known gap:** the default **Coordinator** sidebar does not show live
> tasks/projects. `ui/src/fork-contracts/sidebar-live-tasks.fork.test.tsx` pins
> the intended behaviour with `it.fails` (live runs + project names in
> `CoordinatorSidebar`). Classic sidebar has it (`Sidebar.tsx` →
> `SidebarRecentTasks` via `heartbeatsApi.liveRunsForCompany`); Coordinator
> (`ui/src/components/CoordinatorSidebar.tsx`, `ui/src/lib/coordinator-recents.ts`)
> does not. Drop `.fails` the day it is wired.

## Wake queue & eligibility

| Feature | Purpose | Entry points | Guarding test |
|---|---|---|---|
| Blocked-issue wake eligibility (fork rules) | Specified wakes still reach a **blocked** issue: chat-completion retry, `resumeDeferred`, children-completed, blockers-resolved, `blockedInteractionWake`, source-scoped recovery, reassignment rollback, board manual wake, comment-with-id; ordinary wakes rejected | `server/src/modules/wake-queue/domain/eligibility.ts` (`decideIssueWakeEligibility`); callers `server/src/services/heartbeat/queue.ts`, `heartbeat/run-control.ts`, `modules/wake-queue/application/use-cases.ts` | `server/src/fork-contracts/wake-eligibility.fork.test.ts`; `server/src/modules/wake-queue/domain/eligibility.test.ts` |
| External wait conditions (`waitFor`) | Automatic wakes gated on a promised external condition (lock/CI/time), not fired early | `server/src/services/wait-gate.ts`, `wait-condition-sweep.ts`; sweep wired in `server/src/index.ts` | `server/src/__tests__/wait-gate.test.ts`, `wait-condition-sweep.test.ts`, `issue-unblock-condition-routes.test.ts` |
| Stale issue-wake sweep | Queued wakes for superseded state are cancelled instead of firing stale runs | `server/src/index.ts` registers `DELIVERY_QUEUES.staleIssueWakeups` → `heartbeat.cancelStaleIssueWakeups` (`heartbeat/run-control.ts`, `heartbeat/scheduling.ts`) | `server/src/fork-contracts/startup-wiring.fork.test.ts` |
| Monitor deferral parking | Deferred monitor wakes park instead of hot-looping a blocked issue | `server/src/services/heartbeat/scheduling.ts` | `server/src/__tests__/issue-monitor-deferral-parking.test.ts` |

## QA: final-QA routing, merge gate, integration QA

| Feature | Purpose | Entry points | Guarding test |
|---|---|---|---|
| Final-QA staged routing | Engineer → staged QA agents (code/browser/spec) → final QA participant per project/issue policy; QA FAIL returns to the original engineer | `server/src/services/qa-routing.ts` (`resolveQaRouting`); evidence in `packages/shared/src/qa-review-evidence.ts` | `server/src/services/qa-routing.test.ts`; `server/src/__tests__/final-qa-lifecycle-routes.test.ts` |
| Structured final-QA evidence bound to PR head(s) | PASS is bound to the exact approved head; multi-PR issues carry `handoffs[]` with per-PR `paperclip/qa` status and whole-issue invalidation | `packages/shared/src/qa-review-evidence.ts`, `server/src/services/qa-merge-gate.ts` | `server/src/__tests__/final-qa-lifecycle-routes.test.ts`, `qa-merge-gate.test.ts` |
| QA merge gate | One Decision per PR; integration checks, base watcher, conflict chains, PR-branch pins, merge waits, migration-collision checks; CEO never merges without explicit human approval | `server/src/services/qa-merge-gate.ts` (+ `-chains.ts`, `-github.ts`), `qa-base-watcher.ts`, `qa-integration-runner.ts` (+ `qa-integration-runs.ts`), `pull-request-merge-waits.ts`, `qa-migration-collisions.ts`; all constructed in `server/src/index.ts` | `server/src/__tests__/qa-merge-gate.test.ts`, `qa-merge-gate-github.test.ts`, `qa-merge-gate-status.test.ts`, `qa-base-watcher.test.ts`, `qa-integration-runner.test.ts`, `pull-request-merge-waits.test.ts`; wiring: `startup-wiring.fork.test.ts` |
| TDD gate (`tdd: required`) | Marks only: Engineer works test-first, QA gates on commit order/red-phase evidence and proof the test fails without the fix. **Process gate in agent instructions — no `tdd: required` parser in server code as of 2026-12-21 (searched); do not assume code enforcement** | Agent instruction bundles (Paperclip agent config), QA verdict flow above | NO TEST YET |

## CEO supervisor & Decisions desk

| Feature | Purpose | Entry points | Guarding test |
|---|---|---|---|
| CEO supervisor (ops-local) | Detector + playbooks: merge Decisions (one per PR, head-bound, single-use), NOT-LISTA return to Engineer restarting QA stage, integration-batch follow-up, standing issues NSS-999/NSS-1000 rest in Monitoring (never done); CEO does not merge | `ops-local/ceo-supervisor/supervisor.py`, `ops-local/ceo-supervisor/playbooks/{triaje-merge,desbloqueo,qa-integracion}.md`, `paperclip-ceo-supervisor.service` | `ops-local/ceo-supervisor/test_supervisor.py` |
| Integration-QA batch detector (iqa) | Detects merged-but-undeployed batches, respects CI re-runs, keeps batch open until post-deploy checks pass | `ops-local/ceo-supervisor/iqa.py` (+ `paperclip-iqa.{service,timer}`) | `ops-local/ceo-supervisor/test_iqa.py` |
| Academy sync (ops-local) | `develop` → `academy` sync for OppTests Academy | `ops-local/ceo-supervisor/academy_sync.py` (+ service/timer) | `ops-local/ceo-supervisor/test_academy_sync.py` |
| Decisions desk (in-product) | Owner triage queue: merge approvals, «Entendido» acknowledge for non-Decision cards, ask-agent assigns+wakes the agent | `server/src/services/decisions.ts`; `ui/src/pages/DecisionQueuePage.tsx`, `ui/src/components/DecisionResolver.tsx`, `DecisionCard.tsx`, `DecisionsToolbar.tsx`; migration `packages/db/src/migrations/0201_decisions_v1.sql` | `server/src/__tests__/decisions-service.test.ts`; `ui/src/components/DecisionCard.test.tsx`, `DecisionResolver.test.tsx` |

## Recovery & run liveness

| Feature | Purpose | Entry points | Guarding test |
|---|---|---|---|
| Issue recovery actions / disposition repair | CAS recovery transitions, stale-action resolution, return to correct owner on restored recovery; no retention by a substituted repair that never started | `server/src/services/issue-recovery-actions.ts`, `recovery/service.ts`, `recovery/disposition-repair.ts`, `recovery/legacy-continuation.ts` | `server/src/__tests__/issue-recovery-actions.test.ts`, `disposition-repair.test.ts`, `fork-issue-recovery-dependencies.test.ts` |
| GitHub CI recovery | CI failures on a PR head are persisted atomically as recovery actions and validated before any wake | `server/src/services/github-ci-recovery.ts`, `server/src/routes/github-ci-recovery.ts` | `server/src/__tests__/github-ci-recovery-routes.test.ts` |
| Run-liveness classification | No-op heartbeats (`*_HEARTBEAT_OK` sentinels, empty summaries) classified `empty_response`, not progress | `server/src/services/run-liveness.ts` | `server/src/__tests__/run-liveness.test.ts` |
| Queue supervisor | Supervises wake-queue throughput; dry-run script for safe rollout | `server/src/services/queue-supervisor.ts`, `server/scripts/queue-supervisor-dry-run.ts` | `server/src/services/queue-supervisor.test.ts` |

## Workspaces: reaper, identity, runtime

| Feature | Purpose | Entry points | Guarding test |
|---|---|---|---|
| Terminal-workspace reaper | Deletes worktrees of done/cancelled issues (and orphans) once integrated; deletion env-gated (`PAPERCLIP_WORKSPACE_REAPER_DELETE_ENABLED`), cooldown `…_COOLDOWN_DAYS`; human approval required before changing it | `server/src/services/git-workspace-expiration.ts`, `execution-workspaces.ts`, env in `server/src/config.ts`; migration `packages/db/src/migrations/0232_nasty_grim_reaper.sql` | `server/src/__tests__/git-workspace-expiration.test.ts`, `workspace-reaper-cooldown-config.test.ts`, `terminal-workspace-page-batch.test.ts`, `fork-terminal-workspace-deadlines.test.ts` |
| Terminal-issue process reaper | Kills processes left running by runs of terminal issues | `server/src/services/terminal-issue-process-reaper.ts` | `server/src/services/terminal-issue-process-reaper.test.ts` |
| Reaper inventory (orphans) | Reports `.paperclip` worktrees with no execution-workspace row (reaper never sees them) | `server/scripts/reaper-inventory.ts` | NO TEST YET |
| Repo identity compare | Workspace repo URLs compared by normalized host/owner/repo (https, ssh://, scp-style all match); security checks not relaxed | `packages/shared/src/repo-url-identity.ts`, `server/src/services/repository-identity.ts` | `packages/shared/src/repo-url-identity.test.ts`; `server/src/__tests__/fork-heartbeat-project-repositories.test.ts` |
| Workspace provenance & per-agent defaults | Server-owned provenance rejected/stamped; agent-level `executionWorkspace.defaultMode` resolves above project-derived settings; low-trust `agent_default` runs force isolation; git pinned to C locale | `server/src/services/workspace-runtime.ts`, `execution-workspaces.ts`; contract in `packages/shared` workspace-runtime types | `server/src/__tests__/execution-workspace-policy.test.ts`, `workspace-runtime.test.ts` |

## UI

| Feature | Purpose | Entry points | Guarding test |
|---|---|---|---|
| Kanban project label | Every board card shows its project, even with default columns (`status,id,updated` — no project column) | `ui/src/components/IssuesList.tsx`, `LegacyIssuesList.tsx`, `KanbanBoard.tsx` | `ui/src/fork-contracts/kanban-project-label.fork.test.tsx` |
| Sidebar live tasks | Left sidebar lists tasks with live runs, each with its project. **KNOWN GAP on default Coordinator sidebar — see header** | Classic: `ui/src/components/Sidebar.tsx` → `SidebarRecentTasks.tsx`. Coordinator: `CoordinatorSidebar.tsx`, `ui/src/lib/coordinator-recents.ts` | `ui/src/fork-contracts/sidebar-live-tasks.fork.test.tsx` (`it.fails` until wired) |

## Adapters & local tooling

| Feature | Purpose | Entry points | Guarding test |
|---|---|---|---|
| `omp_local` adapter | OMP as a first-class local adapter across CLI/server/UI | `packages/adapters/omp-local/src/{server,cli,ui}/`, `ui/src/adapters/omp-local/` | `cli/src/__tests__/omp-local-commands.test.ts` |
| ACPX engine fork fixes | No client-fs ACP announcement (second-repo writes), terminals spawned with agent env (run identity not lost), refusal stop treated as transient failure | `packages/adapter-utils/src/acpx-engine/execute.ts` | `packages/adapter-utils/src/acpx-engine/execute.test.ts` |
| OpenCode engineer pilot | Orchestrated OpenCode primaries with plan validation and exact agent selection | `scripts/agent-pilots/opencode-engineer/` (bundle + orchestrator), `packages/adapters/opencode-local/` | `scripts/agent-pilots/opencode-engineer/orchestrator.test.ts`, `bundle-linter.test.ts`; `packages/adapters/opencode-local/src/server/execute.characterization.test.ts` |
| Fork updater | Local update picks the GitHub-`latest` release, syncs deps before backup, rebuilds runtime dist before restart | `scripts/update-paperclip-local.sh` | NO TEST YET |
| No-push guard | CI check that fork work never pushes to `origin` (push only to `fork`) | `scripts/check-no-git-push.mjs` | `scripts/check-no-git-push.test.mjs` |

## Startup, DB & misc hardening

| Feature | Purpose | Entry points | Guarding test |
|---|---|---|---|
| Startup wiring of fork workers | Stale-wake sweep + QA base watcher / merge gate / integration runner / merge waits are constructed **and driven** at boot (a merge can drop the wiring silently) | `server/src/index.ts` | `server/src/fork-contracts/startup-wiring.fork.test.ts` |
| Migration snapshot carries fork schema | Drizzle snapshots include fork-only tables (e.g. decisions v1, reaper) so `db:generate` does not re-emit them | `packages/db/src/migrations/meta/` | `packages/db/src/migration-snapshot-drift.test.ts` |
| SQL_ASCII-safe truncation | Native-handoff history and CEO titles cut in JS/Python, never SQL `left()/right()` (live DB is SQL_ASCII, cuts by bytes mid-UTF-8) | `server/src/services/native-runtime/native-session-handoff.ts`; `ops-local/ceo-supervisor/supervisor.py` | `server/src/services/native-runtime/native-session-handoff.test.ts`; `ops-local/ceo-supervisor/test_supervisor.py` |
| HTTP log redaction | `cookie`/`set-cookie` headers redacted in request logs | `server/src/middleware/logger.ts` | NO TEST YET |
| Fork-contract suite itself | Pins the behaviours above across upstream merges; run via `pnpm test:fork` | `server/src/fork-contracts/`, `ui/src/fork-contracts/`, `test:fork` in root `package.json` | the suite itself |

## Notes

- Fork-only commits: `git log <tag>..HEAD --no-merges` (178 at `v2026.1214.0`).
  Prefixes cluster as: `ceo-supervisor`/`ops-local` (supervisor + iqa + academy
  sync), `fix(reaper)`/`feat(reaper*)` (worktree reaper), `feat(qa*)`/`fix(qa)`
  (final QA + merge gate), `feat(recovery)`/`fix(recovery)` + `fix(run-liveness)`
  (recovery), `fix(heartbeat)` (wakes/eligibility/wait conditions),
  `feat(pilot)`/`fix(opencode*)` (OpenCode pilot), plus `fix(ui)` (Kanban label,
  Coordinator board), `fix(acpx)` (engine), `fix(cli)`/`fix(updater)`/
  `fix(update-local)` (local install/update) and `test(fork)` (this guardrail).
- Anything marked **NO TEST YET** is unguarded by design for now: when it next
  breaks on a merge, add a fork-contract test first, then the fix.
