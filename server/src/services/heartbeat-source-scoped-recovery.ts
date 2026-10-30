import { and, eq, inArray } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { issueRecoveryActions, type issues } from "@paperclipai/db";
import { parseObject } from "../adapters/utils.js";

export const ACTIVE_SOURCE_SCOPED_RECOVERY_ACTION_STATUSES = ["active"] as const;
export const DEFAULT_SOURCE_SCOPED_RECOVERY_MAX_ATTEMPTS = 3;
export const STALE_SOURCE_SCOPED_RECOVERY_WAKE_MS = 15 * 60 * 1000;

function readNonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value : null;
}

/**
 * True only for a `source_scoped_recovery_action` wake whose active recovery
 * action is owned by `agentId` and (for github_ci_failure) whose head SHA,
 * fingerprint and PR evidence match the wake context.
 */
export async function isVerifiedSourceScopedRecoveryWake(input: {
  issue: Pick<typeof issues.$inferSelect, "id" | "companyId" | "status" | "assigneeAgentId">;
  agentId: string;
  reason: string | null;
  contextSnapshot: Record<string, unknown> | null | undefined;
  tx: Pick<Db, "select">;
}) {
  const wakeReason = readNonEmptyString(input.contextSnapshot?.wakeReason) ?? input.reason;
  if (wakeReason !== "source_scoped_recovery_action") return false;

  const recoveryActionId =
    readNonEmptyString(input.contextSnapshot?.recoveryActionId) ??
    readNonEmptyString(input.contextSnapshot?.action);
  const sourceIssueId = readNonEmptyString(input.contextSnapshot?.sourceIssueId);
  if (!recoveryActionId || sourceIssueId !== input.issue.id) return false;

  const matchingAction = await input.tx
    .select({
      id: issueRecoveryActions.id,
      kind: issueRecoveryActions.kind,
      cause: issueRecoveryActions.cause,
      fingerprint: issueRecoveryActions.fingerprint,
      evidence: issueRecoveryActions.evidence,
    })
    .from(issueRecoveryActions)
    .where(
      and(
        eq(issueRecoveryActions.id, recoveryActionId),
        eq(issueRecoveryActions.companyId, input.issue.companyId),
        eq(issueRecoveryActions.sourceIssueId, input.issue.id),
        eq(issueRecoveryActions.ownerAgentId, input.agentId),
        inArray(issueRecoveryActions.status, [...ACTIVE_SOURCE_SCOPED_RECOVERY_ACTION_STATUSES]),
      ),
    )
    .limit(1)
    .then((rows) => rows[0] ?? null);

  if (!matchingAction) return false;

  if (input.issue.assigneeAgentId !== input.agentId) return false;
  if (matchingAction.kind !== "github_ci_failure") return true;

  if (
    matchingAction.cause !== "github_ci_failure" ||
    input.contextSnapshot?.recoveryActionKind !== "github_ci_failure" ||
    input.contextSnapshot?.recoveryCause !== "github_ci_failure"
  ) {
    return false;
  }

  const contextHeadSha = readNonEmptyString(input.contextSnapshot?.headSha);
  const contextFingerprint = readNonEmptyString(input.contextSnapshot?.fingerprint);
  const evidence = parseObject(matchingAction.evidence);
  if (
    !contextHeadSha ||
    evidence.headSha !== contextHeadSha ||
    !contextFingerprint ||
    matchingAction.fingerprint !== contextFingerprint
  ) {
    return false;
  }

  for (const key of ["prUrl", "repository", "prNumber"] as const) {
    if (key in evidence && evidence[key] !== input.contextSnapshot?.[key]) return false;
  }
  return true;
}
