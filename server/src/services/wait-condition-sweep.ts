import { and, eq, ne, sql } from "drizzle-orm";
import {
  approvals, issueApprovals, issueRelations, issueThreadInteractions, issues,
  type Db,
} from "@paperclipai/db";
import type { IssueUnblockDescriptor } from "@paperclipai/shared";
import { logger } from "../middleware/logger.js";
import { logActivity, publishActivity, type ActivityPublication } from "./activity-log.js";
import {
  executeIssuePostCommitActions, issueService, type IssuePostCommitAction,
} from "./issues.js";
import {
  QA_MERGE_GATE_SYSTEM_ACTOR_ID, type QaMergeGateWakeup,
} from "./qa-merge-gate.js";
import { deliverAgentUnblockNotification } from "./routable-blocked.js";
import {
  SELF_BLOCK_FAIL_OPEN_MS, evaluateWaitFor, execGhCheckRuns, isWaitGateEnabled, waitForOf, waitPollSec,
  type WaitGateDeps,
} from "./wait-gate.js";

export const WAIT_CONDITION_SWEEP_INTERVAL_MS = 60_000;
export const WAIT_CONDITION_SYSTEM_ACTOR_ID = "system:pull-request-merge-waits";


export function waitConditionSweepService(db: Db, opts: {
  wakeup?: QaMergeGateWakeup;
  deps?: WaitGateDeps;
  ghChecksPending?: (repo: string, sha: string) => Promise<boolean>;
  now?: () => Date;
} = {}) {
  const issuesSvc = issueService(db);
  const nowFn = opts.now ?? (() => new Date());
  const nextPoll = new Map<string, { key: string; at: number }>();

  const deps: WaitGateDeps = {
    ...opts.deps,
    now: opts.deps?.now ?? nowFn,
    isIssueDone: opts.deps?.isIssueDone ?? (async (issueId: string) => {
      const [row] = await db.select({ status: issues.status }).from(issues).where(eq(issues.id, issueId)).limit(1);
      return row?.status === "done";
    }),
    ghChecksPending: opts.ghChecksPending ?? opts.deps?.ghChecksPending ?? execGhCheckRuns,
  };

  async function sweep(): Promise<{ checked: number; resolved: number; pending: number }> {
    const result = { checked: 0, resolved: 0, pending: 0 };
    if (!isWaitGateEnabled()) return result;
    const candidates = await db.select().from(issues).where(and(
      eq(issues.status, "blocked"),
      sql`${issues.unblockDescriptor} -> 'waitFor' is not null`,
    ));
    for (const candidate of candidates) {
      try {
        const descriptor = candidate.unblockDescriptor as IssueUnblockDescriptor | null;
        const waitFor = waitForOf(descriptor);
        if (!waitFor) continue;
        result.checked += 1;
        result.pending += 1;
        const key = `${candidate.blockedTransitionAt?.toISOString()}:${JSON.stringify(waitFor)}`;
        const now = nowFn().getTime();
        const next = nextPoll.get(candidate.id);
        const ceiling = waitFor.maxWaitUntil ? new Date(waitFor.maxWaitUntil).getTime() : (candidate.blockedTransitionAt?.getTime() ?? now) + 14 * 3600_000;
        if (next?.key === key && now < next.at && now < ceiling) continue;
        nextPoll.set(candidate.id, { key, at: now + waitPollSec(waitFor) * 1000 });
        const evaluation = await evaluateWaitFor(waitFor, candidate.blockedTransitionAt, deps);
        if (!evaluation.met) continue;
        const publications: ActivityPublication[] = [];
        const postCommitActions: IssuePostCommitAction[] = [];
        const applied = await db.transaction(async (tx) => {
          const locked = await issuesSvc.getByIdForUpdate(candidate.id, tx);
          if (!locked || locked.companyId !== candidate.companyId || locked.status !== "blocked" || locked.liveRun
            || locked.updatedAt.getTime() !== candidate.updatedAt.getTime()
            || locked.assigneeAgentId !== candidate.assigneeAgentId || locked.assigneeUserId !== candidate.assigneeUserId
            || JSON.stringify(locked.unblockDescriptor) !== JSON.stringify(candidate.unblockDescriptor)) return null;
          const [blockers, interactions, pendingApprovals] = await Promise.all([
            tx.select({ id: issues.id }).from(issueRelations).innerJoin(issues, and(
              eq(issues.id, issueRelations.issueId), eq(issues.companyId, issueRelations.companyId),
            )).where(and(eq(issueRelations.companyId, locked.companyId), eq(issueRelations.relatedIssueId, locked.id),
              eq(issueRelations.type, "blocks"), ne(issues.status, "done"))).limit(1),
            tx.select({ id: issueThreadInteractions.id }).from(issueThreadInteractions).where(and(
              eq(issueThreadInteractions.companyId, locked.companyId), eq(issueThreadInteractions.issueId, locked.id),
              eq(issueThreadInteractions.status, "pending"))).limit(1),
            tx.select({ id: approvals.id }).from(issueApprovals).innerJoin(approvals, eq(issueApprovals.approvalId, approvals.id))
              .where(and(eq(issueApprovals.companyId, locked.companyId), eq(issueApprovals.issueId, locked.id),
                eq(approvals.status, "pending"))).limit(1),
          ]);
          if (blockers.length || interactions.length || pendingApprovals.length) return null;
          const updated = await issuesSvc.update(locked.id, {
            status: "todo", unblockDescriptor: null, companyGuard: locked.companyId,
          }, tx, publications, postCommitActions);
          if (!updated) return null;
          await issuesSvc.addComment(locked.id,
            `Wait condition met: ${evaluation.detail}. Unblocking.`,
            {}, { authorType: "system" }, tx);
          await logActivity(tx as unknown as Db, {
            companyId: locked.companyId, actorType: "system", actorId: QA_MERGE_GATE_SYSTEM_ACTOR_ID,
            action: "issue.wait_condition_resolved",
            entityType: "issue", entityId: locked.id, issueId: locked.id,
            details: { waitFor, detail: evaluation.detail, ceilingReached: evaluation.ceilingReached, failOpen: evaluation.failOpen },
          }, publications);
          const ownerAgentId = descriptor && typeof descriptor.owner === "object" && "agentId" in descriptor.owner
            ? descriptor.owner.agentId : null;
          return { agentId: locked.assigneeAgentId ?? ownerAgentId };
        });
        if (applied) result.pending -= 1;
        for (const publication of publications) publishActivity(publication);
        await executeIssuePostCommitActions(db, postCommitActions);
        if (!applied) continue;
        nextPoll.delete(candidate.id);
        result.resolved += 1;
        if (applied.agentId && opts.wakeup) {
          await opts.wakeup(applied.agentId, {
            source: "automation", triggerDetail: "system", reason: "issue_blockers_resolved",
            idempotencyKey: `issue-wait-condition:${candidate.id}:${candidate.blockedTransitionAt?.toISOString() ?? "unknown"}`,
            requestedByActorType: "system", requestedByActorId: WAIT_CONDITION_SYSTEM_ACTOR_ID,
            payload: { issueId: candidate.id, waitFor },
            contextSnapshot: { issueId: candidate.id, taskId: candidate.id, wakeReason: "issue_blockers_resolved", source: "issue.wait_condition_resolved" },
          });
        }
      } catch (err) {
        logger.warn({ err, issueId: candidate.id }, "Wait condition sweep failed for issue");
      }
    }
    return await failOpenStaleSelfBlocks(result);
  }

  // Measure 2 fail-open: an owner whose self-block wake was suppressed is woken
  // once the block is older than SELF_BLOCK_FAIL_OPEN_MS (no selfBlockContext).
  async function failOpenStaleSelfBlocks<T extends { pending: number }>(result: T): Promise<T> {
    if (!isWaitGateEnabled()) return result;
    const stale = await db.select().from(issues).where(and(
      eq(issues.status, "blocked"),
      sql`${issues.blockedOwnerNotifiedAt} is null`,
      sql`${issues.unblockDescriptor} is not null`,
    ));
    for (const row of stale) {
      const owner = row.unblockDescriptor?.owner;
      if (!owner || owner === "board" || !("agentId" in owner)) continue;
      if (!waitForOf(row.unblockDescriptor as IssueUnblockDescriptor | null)) result.pending += 1;
      if (!row.blockedTransitionAt || row.blockedTransitionAt.getTime() > nowFn().getTime() - SELF_BLOCK_FAIL_OPEN_MS) continue;
      try {
        let notifiedAt: Date | null = null;
        await deliverAgentUnblockNotification({
          issue: row as never,
          wakeup: (agentId, options) => (opts.wakeup ? opts.wakeup(agentId, options) : Promise.resolve()),
          markNotified: async (at) => { notifiedAt = at; },
          now: nowFn,
          waitGateDeps: deps,
        });
        if (notifiedAt) {
          await db.update(issues).set({ blockedOwnerNotifiedAt: notifiedAt }).where(eq(issues.id, row.id));
          if (!waitForOf(row.unblockDescriptor as IssueUnblockDescriptor | null)) result.pending -= 1;
        }
      } catch (err) {
        logger.warn({ err, issueId: row.id }, "Self-block fail-open wake failed for issue");
      }
    }
    return result;
  }
  return { sweep };
}
