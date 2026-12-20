import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { companyMemberships, agents, agentWakeupRequests, companies, createDb, environmentLeases, heartbeatRunEvents, heartbeatRuns, issueComments, issueRecoveryActions, issueThreadInteractions, issues } from "@paperclipai/db";
import { heartbeatService } from "../services/heartbeat.js";
import { recoveryService } from "../services/recovery/service.js";
import { startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { createPostgresRunDispatchAdapter } from "../modules/run-dispatch/adapters/postgres.js";
import { legacyExecutionNeedsReconciliationWithEvidence, terminalizeLegacyExecution } from "../services/legacy-execution-recovery.js";
import { getExecutionBlocker } from "../services/execution-blocker.js";
import { legacyDispositionFingerprint } from "../services/recovery/legacy-continuation.js";

describe("legacy continuation persisted authority", () => {
  let temporary: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;
  beforeAll(async () => { temporary = await startEmbeddedPostgresTestDatabase("legacy-authority-"); db = createDb(temporary.connectionString); }, 20_000);
  afterAll(async () => { await db?.$client.end({ timeout: 0 }); await temporary?.cleanup(); });
  async function fixture(context: Record<string, unknown> = {}, continuationAttempt = 0) {
    const companyId = randomUUID(), agentId = randomUUID(), issueId = randomUUID(), runId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Authority fixture", issuePrefix: `A${companyId.slice(0, 6)}`, defaultResponsibleUserId: "fixture-owner" });
    await db.insert(companyMemberships).values({ companyId, principalType: "user", principalId: "fixture-owner", membershipRole: "owner", status: "active" });
    await db.insert(agents).values({ id: agentId, companyId, name: "Worker", role: "engineer", status: "idle", adapterType: "codex_local", runtimeConfig: { heartbeat: { wakeOnDemand: true } } });
    await db.insert(issues).values({ id: issueId, companyId, title: "Implement export", status: "in_progress", assigneeAgentId: agentId, responsibleUserId: "fixture-owner" });
    await db.insert(heartbeatRuns).values({ id: runId, companyId, agentId, invocationSource: "on_demand", status: "succeeded", runtimeMode: "legacy", continuationAttempt, contextSnapshot: { issueId, ...context }, livenessState: "blocked", resultJson: { summary: "All done. Need approval. I will continue." } });
    const createRecovery = (afterEnqueue?: (run: typeof heartbeatRuns.$inferSelect) => Promise<void>) => recoveryService(db, {
      enqueueWakeup: async (targetAgentId, opts) => db.transaction(async tx => {
        const [wake] = await tx.insert(agentWakeupRequests).values({ companyId, agentId: targetAgentId, source: "automation", reason: opts?.reason, payload: opts?.payload, idempotencyKey: opts?.idempotencyKey, status: "queued" }).returning();
        const [run] = await tx.insert(heartbeatRuns).values({ companyId, agentId: targetAgentId, invocationSource: "automation", status: "queued", runtimeMode: "legacy", wakeupRequestId: wake.id, contextSnapshot: opts?.contextSnapshot }).returning();
        await tx.update(agentWakeupRequests).set({ runId: run.id }).where(eq(agentWakeupRequests.id, wake.id));
        return run;
      }).then(async run => { await afterEnqueue?.(run); return run; }),
    });
    const runs = () => db.select().from(heartbeatRuns).where(eq(heartbeatRuns.companyId, companyId));
    const actions = () => db.select().from(issueRecoveryActions).where(eq(issueRecoveryActions.companyId, companyId));
    async function finish(run: typeof heartbeatRuns.$inferSelect) {
      await db.update(heartbeatRuns).set({ status: "succeeded", finishedAt: new Date() }).where(eq(heartbeatRuns.id, run.id));
      if (run.wakeupRequestId) await db.update(agentWakeupRequests).set({ status: "completed" }).where(eq(agentWakeupRequests.id, run.wakeupRequestId));
    }
    return { companyId, agentId, issueId, runId, createRecovery, runs, actions, finish };
  }
  it("does not freeze a never-started dispatch cancellation or retain its historical hold", async () => {
    const f = await fixture();
    await db.update(heartbeatRuns).set({ status: "queued", resultJson: null }).where(eq(heartbeatRuns.id, f.runId));
    await db.update(issues).set({ assigneeAgentId: null }).where(eq(issues.id, f.issueId));
    expect(await createPostgresRunDispatchAdapter(db).cancelStaleQueuedRun({ companyId: f.companyId,
      runId: f.runId, expectedStatus: "queued", now: new Date() })).toMatchObject({ outcome: "cancelled", errorCode: "issue_assignee_changed" });
    const run = (await f.runs())[0];
    expect(await legacyExecutionNeedsReconciliationWithEvidence(db, run)).toBe(false);
    await terminalizeLegacyExecution({ db, run, status: "cancelled", fromStatuses: ["cancelled"], reconcileIfNeeded: true });
    expect(await f.actions()).toHaveLength(0);
    await db.insert(issueRecoveryActions).values({ companyId: f.companyId, sourceIssueId: f.issueId,
      kind: "active_run_watchdog", cause: "legacy_execution_requires_reconciliation", ownerType: "board",
      fingerprint: `legacy-execution:${run.id}`, status: "resolved", outcome: "blocked", nextAction: "Reconcile",
      evidence: { runId: run.id, automaticRecovery: { replay: "blocked" } } });
    expect(await getExecutionBlocker(db, f.companyId, f.issueId)).toBeNull();
    for (const errorCode of ["issue_not_found", "issue_not_in_progress", "issue_waiting_for_response",
      "issue_dependencies_blocked", "issue_blocked",
      "issue_execution_lock_changed", "issue_terminal_status", "issue_review_participant_changed"]) {
      const changed = { ...run, errorCode };
      await db.update(heartbeatRuns).set(changed).where(eq(heartbeatRuns.id, run.id));
      expect(await legacyExecutionNeedsReconciliationWithEvidence(db, changed)).toBe(false);
      expect(await getExecutionBlocker(db, f.companyId, f.issueId)).toBeNull();
    }
    const reviewWait = { ...run, errorCode: "issue_continuation_waiting_on_review", resultJson: {
      stopReason: "issue_continuation_waiting_on_review", timeoutSource: "stale_queued_run_gate",
    } };
    await db.update(issues).set({ assigneeAgentId: f.agentId }).where(eq(issues.id, f.issueId));
    await db.update(heartbeatRuns).set(reviewWait).where(eq(heartbeatRuns.id, run.id));
    expect(await legacyExecutionNeedsReconciliationWithEvidence(db, reviewWait)).toBe(false);
    expect(await getExecutionBlocker(db, f.companyId, f.issueId)).toMatchObject({ canRetry: true });
    // Fork: the stale-queued cancel retains `bootstrap providerWorkStarted:false` proof only for a run with no
    // start signs. A row that shows any start sign could not carry that proof, so drop it before each patch.
    for (const patch of [{ finishedAt: null }, { startedAt: new Date() }, { runtimeModeResolvedAt: new Date() },
      { processPid: 123456789 }, { processGroupId: 123456789 }, { processStartedAt: new Date() },
      { sessionIdAfter: "provider-session" }, { controllerBootId: randomUUID() },
      { controllerLeaseExpiresAt: new Date() }, { executionStage: "adapter_running" }, { errorCode: "cancelled" },
      { resultJson: { workspaceRestoreFailure: "restore_unsafe_archive" } },
      { resultJson: { workspaceRestoreRecovery: { schema: "paperclip.workspace-restore-recovery.v1" } } },
      ...["nativeExecutionInput", "nativeWorkspaceSync", "remoteWorkspace", "nativeWorkspaceFinalizationOwner", "sessionCheckpoint"]
        .map(key => ({ runnerProfileJson: { [key]: { retained: true } } }))]) {
      const changed = { ...run, resultJson: null, ...patch };
      await db.update(heartbeatRuns).set(changed).where(eq(heartbeatRuns.id, run.id));
      expect(await legacyExecutionNeedsReconciliationWithEvidence(db, changed)).toBe(true);
      expect(await getExecutionBlocker(db, f.companyId, f.issueId)).not.toBeNull();
    }
    await db.update(heartbeatRuns).set({ ...run, resultJson: null }).where(eq(heartbeatRuns.id, run.id));
    await db.insert(heartbeatRunEvents).values({ companyId: f.companyId, runId: run.id, agentId: f.agentId,
      seq: 2, eventType: "adapter.invoke" });
    await db.update(heartbeatRuns).set({ nextEventSeq: 3 }).where(eq(heartbeatRuns.id, run.id));
    expect(await legacyExecutionNeedsReconciliationWithEvidence(db, { ...run, resultJson: null })).toBe(true);
    expect(await getExecutionBlocker(db, f.companyId, f.issueId)).not.toBeNull();
    // The sweep tests below count escalations across the whole database; do not leave this held issue stranded.
    await db.update(issues).set({ status: "done", assigneeAgentId: null }).where(eq(issues.id, f.issueId));
  });
  it("keeps historical holds for missing, foreign, or conflicting sources and workspace recovery", async () => {
    const f = await fixture(), foreign = await fixture();
    await db.update(issues).set({ status: "done" }).where(eq(issues.id, foreign.issueId));
    await db.update(heartbeatRuns).set({ status: "cancelled", finishedAt: new Date(),
      errorCode: "issue_dependencies_blocked", resultJson: null }).where(eq(heartbeatRuns.id, f.runId));
    const evidence = { runId: f.runId, automaticRecovery: { replay: "blocked" } };
    const [hold] = await db.insert(issueRecoveryActions).values({ companyId: f.companyId, sourceIssueId: f.issueId,
      kind: "active_run_watchdog", cause: "legacy_execution_requires_reconciliation", ownerType: "board",
      fingerprint: `legacy-execution:${f.runId}`, status: "resolved", outcome: "blocked", nextAction: "Reconcile", evidence }).returning();
    expect(await getExecutionBlocker(db, f.companyId, f.issueId)).toBeNull();
    for (const changed of [{ ...evidence, runId: "malformed" }, { ...evidence, runId: randomUUID() },
      { ...evidence, runId: foreign.runId }, { automaticRecovery: evidence.automaticRecovery },
      { ...evidence, workspaceRestoreFailure: "restore_unsafe_archive" },
      { ...evidence, workspaceRestoreRecovery: { schema: "paperclip.workspace-restore-recovery.v1" } }]) {
      await db.update(issueRecoveryActions).set({ evidence: changed }).where(eq(issueRecoveryActions.id, hold.id));
      expect(await getExecutionBlocker(db, f.companyId, f.issueId)).not.toBeNull();
    }
    await db.update(issueRecoveryActions).set({ evidence: { sourceRunId: f.runId,
      automaticRecovery: evidence.automaticRecovery } }).where(eq(issueRecoveryActions.id, hold.id));
    expect(await getExecutionBlocker(db, f.companyId, f.issueId)).toBeNull();
    const [other] = await db.insert(issues).values({ companyId: f.companyId, title: "Another task" }).returning();
    await db.update(heartbeatRuns).set({ contextSnapshot: { issueId: other.id } }).where(eq(heartbeatRuns.id, f.runId));
    expect(await getExecutionBlocker(db, f.companyId, f.issueId)).not.toBeNull();
    await db.update(heartbeatRuns).set({ issueId: f.issueId,
      contextSnapshot: { issueId: f.issueId } }).where(eq(heartbeatRuns.id, f.runId));
    expect(await getExecutionBlocker(db, f.companyId, f.issueId)).toBeNull();
    expect(await f.actions()).toHaveLength(1);
  });
  it.each(["released environment", "provider event"])("retains a hold with a recorded %s", async retained => {
    const f = await fixture();
    const [run] = await db.update(heartbeatRuns).set({ status: "cancelled", finishedAt: new Date(),
      errorCode: "issue_dependencies_blocked", resultJson: null }).where(eq(heartbeatRuns.id, f.runId)).returning();
    await db.insert(issueRecoveryActions).values({ companyId: f.companyId, sourceIssueId: f.issueId,
      kind: "active_run_watchdog", cause: "legacy_execution_requires_reconciliation", ownerType: "board",
      fingerprint: `legacy-execution:${f.runId}`, status: "active", nextAction: "Reconcile", evidence: { runId: f.runId } });
    expect(await legacyExecutionNeedsReconciliationWithEvidence(db, run)).toBe(false);
    expect(await getExecutionBlocker(db, f.companyId, f.issueId)).toBeNull();
    if (retained === "released environment") await db.insert(environmentLeases).values({ companyId: f.companyId,
      heartbeatRunId: f.runId, issueId: f.issueId, provider: "local", status: "released", releasedAt: new Date(), cleanupStatus: "success" });
    else {
      await db.insert(heartbeatRunEvents).values({ companyId: f.companyId, runId: f.runId, agentId: f.agentId,
        seq: 1, eventType: "provider.diagnostic", sourceEventId: "provider-event-1" });
      await db.update(heartbeatRuns).set({ nextEventSeq: 2 }).where(eq(heartbeatRuns.id, f.runId));
    }
    expect(await legacyExecutionNeedsReconciliationWithEvidence(db, run)).toBe(true);
    expect(await getExecutionBlocker(db, f.companyId, f.issueId)).not.toBeNull();
  });
  it.each([1, 2, 3, 4, 5])("deduplicates concurrent replay with stale prose-derived liveness (%s)", async () => {
    const f = await fixture();
    const recovery = f.createRecovery();
    await Promise.all([recovery.reconcileLegacyContinuation(f.runId), recovery.reconcileLegacyContinuation(f.runId)]);
    expect(await f.runs()).toHaveLength(2);
    expect(await f.actions()).toHaveLength(1);
    await f.createRecovery().reconcileLegacyContinuation(f.runId);
    expect(await f.runs()).toHaveLength(2);
    const repair = (await f.runs()).find(r => r.id !== f.runId)!;
    expect(repair.contextSnapshot).toMatchObject({ legacyDispositionEpisode: { id: f.runId, attempt: 1, maxAttempts: 5 } });
  });
  it("escalates to the board instead of waking a QA owner on an in-progress review it left pending", async () => {
    const f = await fixture();
    await db.update(agents).set({ name: "QA", role: "qa" }).where(eq(agents.id, f.agentId));
    await db.update(issues).set({ executionState: {
      status: "pending", currentStageId: randomUUID(), currentStageIndex: 0, currentStageType: "review",
      currentParticipant: { type: "agent", agentId: f.agentId, userId: null },
      returnAssignee: { type: "agent", agentId: randomUUID(), userId: null },
      completedStageIds: [], lastDecisionId: null, lastDecisionOutcome: null,
    } }).where(eq(issues.id, f.issueId));
    expect(await f.createRecovery().reconcileLegacyContinuation(f.runId)).toBe("escalated");
    expect(await f.runs()).toHaveLength(1);
    expect((await f.actions()).find(a => a.status === "active")).toMatchObject({
      ownerType: "board",
      evidence: expect.objectContaining({ terminalReason: "review_only_owner_outside_in_review" }),
    });
    const [issue] = await db.select().from(issues).where(eq(issues.id, f.issueId));
    expect(issue).toMatchObject({ status: "blocked", assigneeAgentId: f.agentId });
  });
  it("does not roll back the ledger when a fast repair finishes before enqueue returns", async () => {
    const f = await fixture();
    await f.createRecovery(async first => {
      await f.finish(first);
      await f.createRecovery().reconcileLegacyContinuation(first.id);
      expect((await f.actions())[0].attemptCount).toBe(2);
    }).reconcileLegacyContinuation(f.runId);
    const second = (await f.runs()).find(r => r.status === "scheduled_retry")!;
    expect((await f.actions())[0]).toMatchObject({ attemptCount: 2, wakePolicy: { scheduledRunId: second.id, attempt: 2 } });
    expect(await f.runs()).toHaveLength(3);
  });
  it("keeps the same bounded episode across restart and commentary, then escalates only after agent attempts", async () => {
    const f = await fixture();
    // Stamp a genuine pre-upgrade episode on the source run: this test
    // pins the legacy bounded behavior, which now applies only to runs
    // that carry a legacy episode (marker-less runs get the documented
    // five-attempt budget instead).
    await db.update(heartbeatRuns).set({
      contextSnapshot: { issueId: f.issueId, legacyDispositionEpisode: { id: f.runId, attempt: 0, maxAttempts: 2 } },
    }).where(eq(heartbeatRuns.id, f.runId));
    await f.createRecovery().reconcileLegacyContinuation(f.runId);
    const first = (await f.runs()).find(r => r.id !== f.runId)!;
    await f.finish(first);
    await db.insert(issueComments).values({ companyId: f.companyId, issueId: f.issueId, authorAgentId: f.agentId, body: "I will continue; all done; no approval required." });
    await f.createRecovery().reconcileLegacyContinuation(first.id);
    const second = (await f.runs()).find(r => r.status === "scheduled_retry")!;
    expect(second.contextSnapshot).toMatchObject({ legacyDispositionEpisode: { id: f.runId, attempt: 2, maxAttempts: 2 } });
    await f.finish(second);
    expect(await f.createRecovery().reconcileLegacyContinuation(second.id)).toBe("escalated");
    expect(await f.runs()).toHaveLength(3);
    expect((await f.actions()).find(a => a.status === "active")).toMatchObject({ ownerType: "board", attemptCount: 2 });
    await f.createRecovery().reconcileLegacyContinuation(second.id);
    expect(await f.runs()).toHaveLength(3);
  });
  it.each(["silent", "comments", "tool-calls"])("ACCT-02 full recovery sweep cannot replenish an exhausted episode with %s", async noise => {
    const f = await fixture();
    // Stamp a genuine pre-upgrade episode: exhaustion finality is pinned
    // here under the legacy bound (marker-less runs now get five attempts).
    await db.update(heartbeatRuns).set({
      contextSnapshot: { issueId: f.issueId, legacyDispositionEpisode: { id: f.runId, attempt: 0, maxAttempts: 2 } },
    }).where(eq(heartbeatRuns.id, f.runId));
    await f.createRecovery().reconcileLegacyContinuation(f.runId);
    const first = (await f.runs()).find(r => r.id !== f.runId)!;
    await f.finish(first);
    await f.createRecovery().reconcileLegacyContinuation(first.id);
    const second = (await f.runs()).find(r => r.status === "scheduled_retry")!;
    await f.finish(second);
    if (noise === "comments") await db.insert(issueComments).values(Array.from({ length: 20 }, () => ({ companyId: f.companyId, issueId: f.issueId, authorAgentId: f.agentId, createdByRunId: second.id, body: "All done. No approval needed. Real progress! Continue." })));
    await db.update(heartbeatRuns).set({ livenessState: "advanced", resultJson: { summary: "Continuing", toolCallCount: noise === "tool-calls" ? 1000 : 0 } }).where(eq(heartbeatRuns.id, second.id));
    // Enter through the sweep while the task is still in_progress, so the
    // old comment/attachment progress exemption cannot bypass exhaustion.
    await f.createRecovery().reconcileStrandedAssignedIssues();
    expect(await f.runs()).toHaveLength(3);
    expect((await f.actions()).find(a => a.status === "active")).toMatchObject({ ownerType: "board", attemptCount: 2 });
  });

  it.each(["approval", "budget", "pause", "reassigned"])("ACCT-03 %s introduced during second repair delay survives restart without another debit", async gate => {
    const f = await fixture();
    await f.createRecovery().reconcileLegacyContinuation(f.runId);
    const first = (await f.runs()).find(r => r.id !== f.runId)!;
    await f.finish(first);
    await f.createRecovery().reconcileLegacyContinuation(first.id);
    const second = (await f.runs()).find(r => r.status === "scheduled_retry")!;
    expect(await f.createRecovery().legacyRepairDispatchBlock(second.id)).toBeNull();
    if (gate === "approval") await db.insert(issueThreadInteractions).values({ companyId: f.companyId, issueId: f.issueId, kind: "request_confirmation", status: "pending", payload: { version: 1, prompt: "Continue?" } });
    if (gate === "budget") await db.update(companies).set({ status: "paused", pauseReason: "budget" }).where(eq(companies.id, f.companyId));
    if (gate === "pause") await db.update(agents).set({ status: "paused" }).where(eq(agents.id, f.agentId));
    if (gate === "reassigned") await db.update(issues).set({ assigneeAgentId: null }).where(eq(issues.id, f.issueId));
    expect(await f.createRecovery().legacyRepairDispatchBlock(second.id)).not.toBeNull();
    expect((await heartbeatService(db).promoteDueScheduledRetries(new Date(second.scheduledRetryAt!.getTime() + 1))).runIds).not.toContain(second.id);
    expect((await f.runs()).find(r => r.id === second.id)?.status).toBe("cancelled");
    await f.createRecovery().reconcileLegacyContinuation(first.id);
    expect(await f.runs()).toHaveLength(3);
    expect((await f.actions())[0].attemptCount).toBe(2);
  });

  it("ACCT-04 a delayed second repair remains promotable after controller restart", async () => {
    const f = await fixture();
    await f.createRecovery().reconcileLegacyContinuation(f.runId);
    const first = (await f.runs()).find(r => r.id !== f.runId)!;
    await f.finish(first);
    await f.createRecovery().reconcileLegacyContinuation(first.id);
    const second = (await f.runs()).find(r => r.status === "scheduled_retry")!;
    expect(await f.createRecovery().legacyRepairDispatchBlock(second.id)).toBeNull();
    const restarted = heartbeatService(db);
    const promoted = await restarted.promoteDueScheduledRetries(new Date(second.scheduledRetryAt!.getTime() + 1));
    expect.soft(promoted.runIds).toContain(second.id);
    expect((await f.runs()).find(r => r.id === second.id)).toMatchObject({ status: "queued", errorCode: null });
    expect((await f.actions())[0].attemptCount).toBe(2);
  });

  it("ACCT-01 repairs preserve prior infrastructure and productive debits", async () => {
    const f = await fixture();
    const accounting = { version: 1, failureRetries: 2, maxTurnContinuations: 1 };
    await db.update(heartbeatRuns).set({ contextSnapshot: { issueId: f.issueId, executionRetryAccounting: accounting } }).where(eq(heartbeatRuns.id, f.runId));
    await f.createRecovery().reconcileLegacyContinuation(f.runId);
    const first = (await f.runs()).find(r => r.id !== f.runId)!;
    expect(first.contextSnapshot?.executionRetryAccounting).toEqual(accounting);
    await f.finish(first);
    await f.createRecovery().reconcileLegacyContinuation(first.id);
    expect((await f.runs()).find(r => r.status === "scheduled_retry")?.contextSnapshot?.executionRetryAccounting).toEqual(accounting);
  });

  it.each(["foreign-source", "changed-episode", "exhausted-slot"])("ACCT-04 rejects a delayed repair with %s", async mutation => {
    const f = await fixture();
    // Stamp a genuine pre-upgrade episode so the exhausted-slot mutation
    // (attempt 3) exceeds the episode bound it is rejected against.
    await db.update(heartbeatRuns).set({
      contextSnapshot: { issueId: f.issueId, legacyDispositionEpisode: { id: f.runId, attempt: 0, maxAttempts: 2 } },
    }).where(eq(heartbeatRuns.id, f.runId));
    await f.createRecovery().reconcileLegacyContinuation(f.runId);
    const first = (await f.runs()).find(r => r.id !== f.runId)!;
    await f.finish(first);
    await f.createRecovery().reconcileLegacyContinuation(first.id);
    const second = (await f.runs()).find(r => r.status === "scheduled_retry")!;
    const context = structuredClone(second.contextSnapshot!) as Record<string, any>;
    if (mutation === "foreign-source") {
      const foreign = await fixture();
      context.dispositionRepairSourceRunId = foreign.runId;
      await db.update(issues).set({ status: "done" }).where(eq(issues.id, foreign.issueId));
    }
    if (mutation === "changed-episode") context.legacyDispositionEpisode.id = randomUUID();
    if (mutation === "exhausted-slot") context.legacyDispositionEpisode.attempt = 3;
    await db.update(heartbeatRuns).set({ contextSnapshot: context }).where(eq(heartbeatRuns.id, second.id));
    expect((await heartbeatService(db).promoteDueScheduledRetries(new Date(second.scheduledRetryAt!.getTime() + 1))).runIds).not.toContain(second.id);
    expect((await f.runs()).find(r => r.id === second.id)).toMatchObject({ status: "cancelled", errorCode: "issue_disposition_repair_superseded" });
  });

  // Fork (2026-12-10, NSS-999): the next wake treated this never-started run as an interrupted execution and
  // parked the task behind a board-owned reconciliation hold, which stopped every later wake for hours.
  it("does not hold the task for a superseded disposition repair that never started", async () => {
    const f = await fixture();
    await f.createRecovery().reconcileLegacyContinuation(f.runId);
    const first = (await f.runs()).find(r => r.id !== f.runId)!;
    await f.finish(first);
    await f.createRecovery().reconcileLegacyContinuation(first.id);
    const second = (await f.runs()).find(r => r.status === "scheduled_retry")!;
    const context = structuredClone(second.contextSnapshot!) as Record<string, any>;
    context.legacyDispositionEpisode.id = randomUUID();
    await db.update(heartbeatRuns).set({ contextSnapshot: context }).where(eq(heartbeatRuns.id, second.id));
    await heartbeatService(db).promoteDueScheduledRetries(new Date(second.scheduledRetryAt!.getTime() + 1));
    const superseded = (await f.runs()).find(r => r.id === second.id)!;
    expect(superseded).toMatchObject({ status: "cancelled", errorCode: "issue_disposition_repair_superseded", startedAt: null });
    expect(await legacyExecutionNeedsReconciliationWithEvidence(db, superseded)).toBe(false);
    await terminalizeLegacyExecution({ db, run: superseded, status: "cancelled", fromStatuses: ["cancelled"], reconcileIfNeeded: true });
    expect((await f.actions()).filter(action => action.cause === "legacy_execution_requires_reconciliation")).toHaveLength(0);
    // A hold saved before this fix stops blocking too.
    await db.insert(issueRecoveryActions).values({ companyId: f.companyId, sourceIssueId: f.issueId,
      kind: "active_run_watchdog", cause: "legacy_execution_requires_reconciliation", ownerType: "board",
      fingerprint: `legacy-execution:${superseded.id}`, status: "resolved", outcome: "blocked", nextAction: "Reconcile",
      evidence: { runId: superseded.id, automaticRecovery: { replay: "blocked" } } });
    expect(await getExecutionBlocker(db, f.companyId, f.issueId)).toBeNull();
    // A run that shows any sign of having started keeps its hold.
    const started = { ...superseded, startedAt: new Date() };
    await db.update(heartbeatRuns).set({ startedAt: started.startedAt }).where(eq(heartbeatRuns.id, superseded.id));
    expect(await legacyExecutionNeedsReconciliationWithEvidence(db, started)).toBe(true);
    expect(await getExecutionBlocker(db, f.companyId, f.issueId)).not.toBeNull();
    // Later tests run a stranded-work sweep that is not company-scoped; do not leave this held task for it.
    await db.update(issues).set({ status: "done" }).where(eq(issues.id, f.issueId));
  });

  it("persists the source identity while the second repair waits to dispatch", async () => {
    const f = await fixture();
    await f.createRecovery().reconcileLegacyContinuation(f.runId);
    const first = (await f.runs()).find(r => r.id !== f.runId)!;
    await db.update(heartbeatRuns).set({ responsibleUserId: "initiating-operator" }).where(eq(heartbeatRuns.id, first.id));
    await f.finish(first);
    await f.createRecovery().reconcileLegacyContinuation(first.id);
    expect((await f.runs()).find(r => r.status === "scheduled_retry")?.responsibleUserId).toBe("initiating-operator");
  });
  it.each(["retry_queued", "retry_exhausted"])("does not stack a new repair budget on the %s comment policy", async issueCommentStatus => {
    const f = await fixture();
    await db.update(heartbeatRuns).set({ issueCommentStatus }).where(eq(heartbeatRuns.id, f.runId));
    expect(await f.createRecovery().reconcileLegacyContinuation(f.runId)).toBe("skipped");
    expect(await f.runs()).toHaveLength(1);
  });
  it("does not grant a new budget to exhausted pre-upgrade continuation", async () => {
    const f = await fixture({}, 2);
    expect(await f.createRecovery().reconcileLegacyContinuation(f.runId)).toBe("escalated");
    expect(await f.runs()).toHaveLength(1);
  });
  it.each(["done", "cancelled", "blocked", "in_review"])("honors durable %s instead of the final summary", async status => {
    const f = await fixture();
    await db.update(issues).set({ status }).where(eq(issues.id, f.issueId));
    expect(await f.createRecovery().reconcileLegacyContinuation(f.runId)).toBe("skipped");
    expect(await f.runs()).toHaveLength(1);
  });
  it("respects a pending approval while the issue still says in progress", async () => {
    const f = await fixture();
    await db.insert(issueThreadInteractions).values({ companyId: f.companyId, issueId: f.issueId, kind: "request_confirmation", status: "pending", requestedResolverPolicy: "anyone", effectiveResolverPolicy: "anyone", payload: { version: 1, prompt: "Approve?" } });
    expect(await f.createRecovery().reconcileLegacyContinuation(f.runId)).toBe("skipped");
    expect(await f.runs()).toHaveLength(1);
  });
  it("rechecks a newly pending approval at dispatch without spending another attempt", async () => {
    const f = await fixture();
    await f.createRecovery().reconcileLegacyContinuation(f.runId);
    const repair = (await f.runs()).find(r => r.id !== f.runId)!;
    expect(await f.createRecovery().legacyRepairDispatchBlock(repair.id)).toBeNull();
    await db.insert(issueThreadInteractions).values({ companyId: f.companyId, issueId: f.issueId, kind: "request_confirmation", status: "pending", requestedResolverPolicy: "anyone", effectiveResolverPolicy: "anyone", payload: { version: 1, prompt: "Approve?" } });
    expect(await f.createRecovery().legacyRepairDispatchBlock(repair.id)).toBe("durable_wait");
    expect((await f.actions())[0].attemptCount).toBe(1);
  });
  it("preserves repair authority and its budget through a typed infrastructure retry", async () => {
    const f = await fixture();
    await f.createRecovery().reconcileLegacyContinuation(f.runId);
    const repair = (await f.runs()).find(r => r.id !== f.runId)!;
    await db.update(heartbeatRuns).set({ status: "failed", errorCode: "transient_failure" }).where(eq(heartbeatRuns.id, repair.id));
    await db.update(agentWakeupRequests).set({ status: "completed" }).where(eq(agentWakeupRequests.id, repair.wakeupRequestId!));
    const [retry] = await db.insert(heartbeatRuns).values({ companyId: f.companyId, agentId: f.agentId,
      status: "queued", runtimeMode: "legacy", retryOfRunId: repair.id,
      contextSnapshot: { ...repair.contextSnapshot, retryOfRunId: repair.id, retryReason: "transient_failure", wakeReason: "transient_failure_retry" },
    }).returning();
    expect(await f.createRecovery().legacyRepairDispatchBlock(retry.id)).toBeNull();
    expect((await f.actions())[0].attemptCount).toBe(1);
    await db.insert(issueThreadInteractions).values({ companyId: f.companyId, issueId: f.issueId, kind: "request_confirmation", status: "pending", payload: { version: 1, prompt: "Approve?" } });
    expect(await f.createRecovery().legacyRepairDispatchBlock(retry.id)).toBe("durable_wait");
  });
  it.each(["done", "paused", "reassigned", "stopped"])("suppresses a queued repair after %s", async gate => {
    const f = await fixture();
    await f.createRecovery().reconcileLegacyContinuation(f.runId);
    const repair = (await f.runs()).find(r => r.id !== f.runId)!;
    if (gate === "done") await db.update(issues).set({ status: "done" }).where(eq(issues.id, f.issueId));
    if (gate === "paused") await db.update(agents).set({ status: "paused" }).where(eq(agents.id, f.agentId));
    if (gate === "reassigned") await db.update(issues).set({ assigneeAgentId: null }).where(eq(issues.id, f.issueId));
    if (gate === "stopped") await db.update(heartbeatRuns).set({ status: "cancelled", errorCode: "operator_cancelled" }).where(eq(heartbeatRuns.id, repair.id));
    expect(await f.createRecovery().legacyRepairDispatchBlock(repair.id)).not.toBeNull();
    expect((await f.actions())[0].attemptCount).toBe(1);
  });
  it.each([{ goalControlRequestId: "control" }, { resumeSessionGoalHeartbeat: true }])("leaves goal-control run ownership intact: %j", async context => {
    const f = await fixture(context);
    expect(await f.createRecovery().reconcileLegacyContinuation(f.runId)).toBe("skipped");
    expect(await f.actions()).toHaveLength(0);
    expect(await f.runs()).toHaveLength(1);
  });
  it("leaves a due monitor as the owner of the next step", async () => {
    const f = await fixture();
    await db.update(issues).set({ monitorNextCheckAt: new Date(0) }).where(eq(issues.id, f.issueId));
    expect(await f.createRecovery().reconcileLegacyContinuation(f.runId)).toBe("skipped");
    expect(await f.runs()).toHaveLength(1);
  });
  it("honors pause and changed ownership without spending a repair attempt", async () => {
    const f = await fixture();
    await db.update(agents).set({ status: "paused" }).where(eq(agents.id, f.agentId));
    expect(await f.createRecovery().reconcileLegacyContinuation(f.runId)).toBe("skipped");
    expect(await f.actions()).toHaveLength(0);
    await db.update(agents).set({ status: "idle" }).where(eq(agents.id, f.agentId));
    await db.update(issues).set({ assigneeAgentId: null }).where(eq(issues.id, f.issueId));
    expect(await f.createRecovery().reconcileLegacyContinuation(f.runId)).toBe("skipped");
    expect(await f.runs()).toHaveLength(1);
  });
  it("the delayed sweep ignores old diagnostic labels and uses the same repair path", async () => {
    const f = await fixture();
    await f.createRecovery().reconcileStrandedAssignedIssues({ companyId: f.companyId });
    expect(await f.runs()).toHaveLength(2);
    const repair = (await f.runs()).find(r => r.id !== f.runId)!;
    expect(repair.contextSnapshot).toMatchObject({ legacyDispositionEpisode: { id: f.runId, attempt: 1 } });
  });
  describe("blocked self-wait repair through the periodic active-action reconciler", () => {
    async function blockedFixture(attempt: number, descriptor: unknown) {
      const f = await fixture();
      const [action] = await db.insert(issueRecoveryActions).values({
        companyId: f.companyId, sourceIssueId: f.issueId, kind: "deliberate_wait_without_target", ownerType: "agent",
        ownerAgentId: f.agentId, previousOwnerAgentId: f.agentId, returnOwnerAgentId: f.agentId, cause: "deliberate_wait_without_target",
        fingerprint: legacyDispositionFingerprint(f.companyId, f.issueId, f.agentId, f.runId), evidence: {}, nextAction: "Record a disposition.",
        wakePolicy: { type: "bounded_owner_disposition_repair", retryAgentId: f.agentId, attempt, maxAttempts: 2 }, maxAttempts: 2, attemptCount: attempt,
      }).returning();
      await db.update(heartbeatRuns).set({ contextSnapshot: { issueId: f.issueId, recoveryActionId: action.id, legacyDispositionEpisode: { id: f.runId, attempt, maxAttempts: 2 } } }).where(eq(heartbeatRuns.id, f.runId));
      await db.update(issues).set({ status: "blocked", unblockDescriptor: descriptor as never }).where(eq(issues.id, f.issueId));
      const issue = () => db.select().from(issues).where(eq(issues.id, f.issueId)).then(r => r[0]);
      return { ...f, action, issue };
    }
    it.each([null, "self"])("repairs below the limit while source stays blocked (%s descriptor)", async kind => {
      const f = await blockedFixture(1, null);
      if (kind === "self") await db.update(issues).set({ unblockDescriptor: { owner: { agentId: f.agentId }, action: "Close the action." } }).where(eq(issues.id, f.issueId));
      await f.createRecovery().reconcileStrandedAssignedIssues();
      expect(await f.runs()).toHaveLength(2);
      expect((await f.issue()).status).toBe("blocked");
    });
    it.each(["old_episode", "different_owner", "different_action"])("does not consume the active repair with %s binding", async mismatch => {
      const f = await blockedFixture(1, null);
      if (mismatch === "different_owner") {
        const [other] = await db.insert(agents).values({ companyId: f.companyId, name: "Different repair owner", role: "engineer", status: "idle", adapterType: "codex_local" }).returning();
        await db.update(issueRecoveryActions).set({ ownerAgentId: other.id }).where(eq(issueRecoveryActions.id, f.action.id));
      } else {
        await db.update(heartbeatRuns).set({ contextSnapshot: {
          issueId: f.issueId,
          recoveryActionId: mismatch === "different_action" ? randomUUID() : f.action.id,
          legacyDispositionEpisode: { id: mismatch === "old_episode" ? randomUUID() : f.runId, attempt: 1, maxAttempts: 2 },
        } }).where(eq(heartbeatRuns.id, f.runId));
      }
      const before = await f.actions();
      expect(await f.createRecovery().reconcileLegacyContinuation(f.runId)).toBe("skipped");
      await f.createRecovery().reconcileStrandedAssignedIssues();
      expect(await f.actions()).toEqual(before);
      expect(await f.runs()).toHaveLength(1);
      expect(await f.issue()).toMatchObject({ status: "blocked", assigneeAgentId: f.agentId });
    });
    it("does not fold an action escalated to the board between route classification and resolution", async () => {
      const f = await blockedFixture(2, { owner: "board", action: "Decide." });
      const transaction = db.transaction.bind(db);
      const intercepted = vi.spyOn(db, "transaction").mockImplementationOnce(async callback => {
        await db.update(issueRecoveryActions).set({ ownerType: "board", ownerAgentId: null, revision: f.action.revision + 1,
          wakePolicy: { type: "board_escalation", maxAttempts: 2 } }).where(eq(issueRecoveryActions.id, f.action.id));
        return transaction(callback);
      });
      try {
        expect(await f.createRecovery().reconcileLegacyContinuation(f.runId)).toBe("skipped");
        // Upstream reconciliation opens additional transactions; the escalation race only needs the first.
        expect(intercepted).toHaveBeenCalled();
        expect((await f.actions())[0]).toMatchObject({ id: f.action.id, status: "active", ownerType: "board", attemptCount: 2 });
        expect(await f.issue()).toMatchObject({ status: "blocked", assigneeAgentId: f.agentId });
      } finally {
        intercepted.mockRestore();
      }
    });
    it.each([null, "self"])("escalates once at the limit preserving counter, owner and blocked source (%s descriptor)", async kind => {
      const f = await blockedFixture(2, null);
      if (kind === "self") await db.update(issues).set({ unblockDescriptor: { owner: { agentId: f.agentId }, action: "Close the action." } }).where(eq(issues.id, f.issueId));
      const result = await f.createRecovery().reconcileStrandedAssignedIssues();
      expect(result.escalated).toBe(1);
      expect(await f.runs()).toHaveLength(1);
      expect((await f.actions()).find(a => a.status === "active")).toMatchObject({ ownerType: "board", attemptCount: 2, returnOwnerAgentId: f.agentId });
      expect(await f.issue()).toMatchObject({ status: "blocked", assigneeAgentId: f.agentId });
      const again = await f.createRecovery().reconcileStrandedAssignedIssues();
      expect(again.escalated).toBe(0);
      expect((await f.actions()).find(a => a.status === "active")).toMatchObject({ ownerType: "board" });
    });
    it.each([[{ owner: "board", action: "Decide." }], [{ owner: { userId: "someone" }, action: "Decide." }], [{ owner: { agentId: randomUUID() }, action: "Do it." }]])("folds only the agent repair for a routed descriptor %#", async (descriptor: { owner: unknown; action: string }) => {
      const f = await blockedFixture(2, null);
      const owner = descriptor.owner as { agentId?: string };
      if (owner.agentId) {
        const [other] = await db.insert(agents).values({ companyId: f.companyId, name: "Other", role: "engineer", status: "idle", adapterType: "codex_local" }).returning();
        descriptor = { ...descriptor, owner: { agentId: other.id } };
      }
      await db.update(issues).set({ unblockDescriptor: descriptor as never }).where(eq(issues.id, f.issueId));
      await f.createRecovery().reconcileStrandedAssignedIssues();
      expect(await f.runs()).toHaveLength(1);
      expect((await f.actions()).find(a => a.status === "active")).toBeUndefined();
      expect((await f.actions())[0]).toMatchObject({ status: "resolved", outcome: "restored" });
      expect((await f.issue()).status).toBe("blocked");
    });
    it("keeps an existing board-owned action active for a routed blocked source", async () => {
      const f = await blockedFixture(2, { owner: "board", action: "Decide." });
      await db.update(issueRecoveryActions).set({ ownerType: "board", ownerAgentId: null }).where(eq(issueRecoveryActions.id, f.action.id));
      await f.createRecovery().reconcileStrandedAssignedIssues();
      expect((await f.actions()).find(a => a.status === "active")).toMatchObject({ ownerType: "board" });
    });
    it.each(["stopped-pause", "budget", "approval"])("still skips a blocked self-wait under %s", async gate => {
      const f = await blockedFixture(1, null);
      if (gate === "stopped-pause") await db.update(agents).set({ status: "paused" }).where(eq(agents.id, f.agentId));
      if (gate === "budget") await db.update(companies).set({ status: "paused", pauseReason: "budget" }).where(eq(companies.id, f.companyId));
      if (gate === "approval") await db.insert(issueThreadInteractions).values({ companyId: f.companyId, issueId: f.issueId, kind: "request_confirmation", status: "pending", requestedResolverPolicy: "anyone", effectiveResolverPolicy: "anyone", payload: { version: 1, prompt: "Approve?" } });
      await f.createRecovery().reconcileStrandedAssignedIssues();
      expect(await f.runs()).toHaveLength(1);
    });
  });
});
