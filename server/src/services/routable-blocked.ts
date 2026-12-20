import type { IssueUnblockDescriptor } from "@paperclipai/shared";
import {
  SELF_BLOCK_FAIL_OPEN_MS, evaluateWaitFor, isWaitGateEnabled, waitForOf,
  type WaitGateDeps,
} from "./wait-gate.js";

export const ROUTABLE_BLOCKED_ROLLOUT_AT = new Date("2026-07-23T18:13:03.000Z");

/** Facts about the blocked transition and any external event since it. */
export type SelfBlockContext = {
  /** Agent id whose latest run made this blocked transition, if known. */
  blockedByAgentId?: string | null;
  /** When that run finished (its own block), if known. */
  blockedByRunFinishedAt?: Date | null;
  /** True when an external event (foreign comment, blocker change, PR merge, decision) occurred since. */
  hasExternalEventSinceBlock?: boolean;
};

type RoutableBlockedIssue = {
  id: string;
  status: string;
  unblockDescriptor?: IssueUnblockDescriptor | null;
  blockedTransitionAt?: Date | null;
  blockedOwnerNotifiedAt?: Date | null;
};

type ProspectiveBlockedIssue = RoutableBlockedIssue & {
  status: "blocked";
  blockedTransitionAt: Date;
};

export function isProspectiveBlockedTransition(issue: RoutableBlockedIssue): issue is ProspectiveBlockedIssue {
  return issue.status === "blocked" &&
    Boolean(issue.blockedTransitionAt && issue.blockedTransitionAt >= ROUTABLE_BLOCKED_ROLLOUT_AT);
}

/**
 * Measure 2: suppress waking the descriptor owner for a block it just set
 * itself in its latest run, with no external event since. Fails open after 2h
 * so a legitimately stranded owner is eventually woken by a later sweep pass.
 */
export function isSelfBlockWithoutExternalEvent(input: {
  ownerAgentId: string;
  context: SelfBlockContext;
  now: Date;
  env?: NodeJS.ProcessEnv;
}): boolean {
  if (!isWaitGateEnabled(input.env ?? process.env)) return false;
  const { context, ownerAgentId } = input;
  if (!context.blockedByAgentId || context.blockedByAgentId !== ownerAgentId) return false;
  if (context.hasExternalEventSinceBlock) return false;
  const ref = context.blockedByRunFinishedAt;
  if (ref && input.now.getTime() - ref.getTime() >= SELF_BLOCK_FAIL_OPEN_MS) return false;
  return true;
}

export type DeliverAgentUnblockResult =
  | { delivered: true }
  | { delivered: false; reason: "wait_condition_pending" | "self_block_suppressed" | "not_applicable" | "delivery_failed" };

export async function deliverAgentUnblockNotification(input: {
  issue: RoutableBlockedIssue;
  wakeup: (agentId: string, options: {
    source: "automation";
    triggerDetail: "system";
    reason: "issue_unblock_requested";
    idempotencyKey: string;
    payload: { issueId: string; action: string };
    contextSnapshot: { wakeReason: "issue_unblock_requested"; issueId: string; taskId: string };
  }) => Promise<unknown>;
  markNotified: (notifiedAt: Date) => Promise<unknown>;
  onError?: (error: unknown) => Promise<unknown>;
  now?: () => Date;
  env?: NodeJS.ProcessEnv;
  waitGateDeps?: WaitGateDeps;
  selfBlockContext?: SelfBlockContext;
}): Promise<boolean> {
  const result = await deliverAgentUnblockNotificationDetailed(input);
  return result.delivered;
}

export async function deliverAgentUnblockNotificationDetailed(input: {
  issue: RoutableBlockedIssue;
  wakeup: (agentId: string, options: {
    source: "automation";
    triggerDetail: "system";
    reason: "issue_unblock_requested";
    idempotencyKey: string;
    payload: { issueId: string; action: string };
    contextSnapshot: { wakeReason: "issue_unblock_requested"; issueId: string; taskId: string };
  }) => Promise<unknown>;
  markNotified: (notifiedAt: Date) => Promise<unknown>;
  /** When provided, delivery failures are reported here instead of thrown. */
  onError?: (error: unknown) => Promise<unknown>;
  now?: () => Date;
  env?: NodeJS.ProcessEnv;
  waitGateDeps?: WaitGateDeps;
  selfBlockContext?: SelfBlockContext;
}): Promise<DeliverAgentUnblockResult> {
  const { issue } = input;
  const nowFn = input.now ?? (() => new Date());
  const env = input.env ?? process.env;
  if (!isProspectiveBlockedTransition(issue) || !issue.unblockDescriptor || issue.blockedOwnerNotifiedAt) {
    return { delivered: false, reason: "not_applicable" };
  }

  const owner = issue.unblockDescriptor.owner;
  if (owner === "board" || !("agentId" in owner)) return { delivered: false, reason: "not_applicable" };

  if (isWaitGateEnabled(env)) {
    // Measure 1: a pending machine-checkable wait condition suppresses the wake;
    // blockedOwnerNotifiedAt stays null so the sweeper can retry later.
    const waitFor = waitForOf(issue.unblockDescriptor);
    if (waitFor) {
      const deps: WaitGateDeps = { ...input.waitGateDeps, env, now: input.waitGateDeps?.now ?? nowFn };
      const evaluation = await evaluateWaitFor(waitFor, issue.blockedTransitionAt, deps);
      if (!evaluation.met) return { delivered: false, reason: "wait_condition_pending" };
    }
    // Measure 2: the owner just blocked itself and nothing external changed.
    if (input.selfBlockContext && isSelfBlockWithoutExternalEvent({
      ownerAgentId: owner.agentId, context: input.selfBlockContext, now: nowFn(), env,
    })) {
      return { delivered: false, reason: "self_block_suppressed" };
    }
  }

  try {
    await input.wakeup(owner.agentId, {
      source: "automation",
      triggerDetail: "system",
      reason: "issue_unblock_requested",
      idempotencyKey: `issue-unblock:${issue.id}:${issue.blockedTransitionAt.toISOString()}`,
      payload: { issueId: issue.id, action: issue.unblockDescriptor.action },
      contextSnapshot: { wakeReason: "issue_unblock_requested", issueId: issue.id, taskId: issue.id },
    });
    await input.markNotified(nowFn());
  } catch (error) {
    // Wake failures must not fail the caller; blockedOwnerNotifiedAt stays unset so a later sweep retries.
    if (!input.onError) throw error;
    await input.onError(error);
    return { delivered: false, reason: "delivery_failed" };
  }
  return { delivered: true };
}
