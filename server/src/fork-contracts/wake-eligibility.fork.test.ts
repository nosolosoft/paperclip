// Fork contract: wakes that must keep reaching a BLOCKED issue. Upstream merges
// have silently dropped these before (1202); do not weaken without a decision.
import { describe, expect, it } from "vitest";
import {
  decideIssueWakeEligibility,
  type IssueWakeEligibilityInput,
} from "../modules/wake-queue/domain/eligibility.js";

const BLOCKED: IssueWakeEligibilityInput = {
  agent: { id: "engineer", name: "Engineer", role: "engineer" },
  issue: {
    id: "issue",
    status: "blocked",
    assigneeAgentId: "engineer",
    projectId: "project",
    projectWorkspaceId: null,
    executionWorkspaceId: null,
  },
  source: "automation",
  triggerDetail: "system",
  reason: "issue_assigned",
  contextSnapshot: {},
};

const allowed = (patch: Partial<IssueWakeEligibilityInput>) =>
  decideIssueWakeEligibility({ ...BLOCKED, ...patch });

describe("fork contract: wake eligibility on blocked issues", () => {
  it("rejects an ordinary wake on a blocked issue (baseline)", () => {
    expect(allowed({})).toEqual({ allowed: false, reason: "issue_status_blocked" });
  });

  it("admits the chat-completion delivery to the assignee, and only with delivery ids", () => {
    const ctx = { wakeReason: "chat_task_completed", chatCompletionDeliveryIds: ["d1"] };
    expect(allowed({ reason: "chat_task_completed", contextSnapshot: ctx })).toEqual({ allowed: true });
    expect(allowed({ reason: "chat_task_completed", contextSnapshot: { wakeReason: "chat_task_completed" } }))
      .toEqual({ allowed: false, reason: "issue_status_blocked" });
    expect(allowed({ reason: "chat_task_completed", contextSnapshot: ctx, triggerDetail: "manual" }))
      .toEqual({ allowed: false, reason: "issue_status_blocked" });
  });

  it("admits the children-completed wake for the assignee only", () => {
    const ctx = { wakeReason: "issue_children_completed" };
    expect(allowed({ reason: "issue_children_completed", contextSnapshot: ctx })).toEqual({ allowed: true });
    expect(allowed({
      reason: "issue_children_completed",
      contextSnapshot: ctx,
      issue: { ...BLOCKED.issue, assigneeAgentId: "other" },
    })).toEqual({ allowed: false, reason: "issue_status_blocked" });
  });

  it("admits the blockers-resolved wake", () => {
    expect(allowed({ reason: "issue_blockers_resolved", contextSnapshot: { wakeReason: "issue_blockers_resolved" } }))
      .toEqual({ allowed: true });
  });

  it("admits host-verified resume, native-status and execution-continuation wakes", () => {
    expect(allowed({ isAuthorizedResumeControl: true })).toEqual({ allowed: true });
    expect(allowed({ isAuthorizedNativeStatusWake: true })).toEqual({ allowed: true });
    expect(allowed({ isAuthorizedExecutionContinuation: true })).toEqual({ allowed: true });
  });

  it("admits a verified blocked source-scoped recovery wake", () => {
    expect(allowed({
      reason: "source_scoped_recovery_action",
      allowBlockedSourceScopedRecoveryWake: true,
    })).toEqual({ allowed: true });
  });

  it("admits the reassignment-rollback wake", () => {
    expect(allowed({
      reason: "issue_reassignment_rolled_back",
      contextSnapshot: { wakeReason: "issue_reassignment_rolled_back" },
    })).toEqual({ allowed: true });
  });

  it("admits a manual monitor wake from the board", () => {
    expect(allowed({
      source: "on_demand",
      triggerDetail: "manual",
      reason: "issue_monitor_due",
      contextSnapshot: { wakeReason: "issue_monitor_due" },
    })).toEqual({ allowed: true });
  });
  it("admits a comment wake that carries a comment id", () => {
    expect(allowed({
      reason: "issue_commented",
      contextSnapshot: { wakeReason: "issue_commented", commentId: "c1" },
    })).toEqual({ allowed: true });
  });

  it("lets a QA-style agent receive recovery wakes on a blocked issue", () => {
    expect(allowed({
      agent: { id: "engineer", name: "Browser QA", role: "qa" },
      reason: "issue_children_completed",
      contextSnapshot: { wakeReason: "issue_children_completed" },
    })).toEqual({ allowed: true });
  });
});
