import { describe, expect, it } from "vitest";
import { renderPaperclipWakePrompt } from "../server-utils.js";
import { applyContinuationHistoryBudget } from "./continuation-history-budget.js";

const message = (id: string, body: string) => ({
  id, authorType: id.startsWith("owner") ? "user" : "agent", authorId: null, body,
  createdAt: "2026-12-16T00:00:00.000Z", updatedAt: "2026-12-16T00:00:00.000Z", deleted: false, sourceTrust: null,
});

function wakeContext(messageCount: number) {
  const messages = [message("owner-objective", "Supervise the merge queue."),
    ...Array.from({ length: messageCount }, (_unused, index) => message(`pass-${index}`, `detector pass ${index} ${"x".repeat(2000)}`)),
    message("wake", "New signal: NSS-1 ready for merge triage.")];
  return {
    paperclipWake: {
      issue: { id: "issue-1", identifier: "NSS-999", title: "Merge triage", status: "todo" },
      executionContinuation: {
        version: 1, companyId: "company-1", issueId: "issue-1",
        trigger: { reason: "issue_commented", interactionId: null, sourceRunId: null },
        originCommentIds: ["wake"], objective: "Supervise the merge queue.",
        objectiveSource: { kind: "comment", id: "owner-objective", revision: "2026-12-16T00:00:00.000Z" },
        messages,
        humanResponses: [{ id: "answer-1", kind: "request_confirmation", status: "accepted", resolvedByUserId: "owner", resolvedAt: "2026-12-16T00:00:00.000Z", result: { choice: "merge" } }],
        interactionOutcomes: [], completedWork: null, unresolvedInteractionIds: [],
        coverage: { kind: "full_task_history", throughCommentId: "wake", summaryThroughCommentId: null },
      },
    },
  };
}

describe("applyContinuationHistoryBudget", () => {
  it("keeps the waking comment, the objective and the newest history within the budget", () => {
    const context = wakeContext(300);
    const fullPrompt = renderPaperclipWakePrompt(context.paperclipWake);
    const budgeted = applyContinuationHistoryBudget(context, 20_000);
    const prompt = renderPaperclipWakePrompt(budgeted.paperclipWake);

    expect(Buffer.byteLength(fullPrompt)).toBeGreaterThan(600_000);
    expect(Buffer.byteLength(prompt)).toBeLessThan(30_000);
    expect(prompt).toContain("New signal: NSS-1 ready for merge triage.");
    expect(prompt).toContain("Supervise the merge queue.");
    expect(prompt).toContain("detector pass 299");
    expect(prompt).not.toContain("detector pass 0 ");
    expect(prompt).toContain('"choice":"merge"');
    expect(prompt).toContain("omittedEarlierMessages");
  });

  it("leaves short histories and agents without a budget unchanged", () => {
    const context = wakeContext(3);
    expect(applyContinuationHistoryBudget(context, 1_000_000)).toBe(context);
    expect(applyContinuationHistoryBudget(wakeContext(300), 0).paperclipWake).toEqual(wakeContext(300).paperclipWake);
  });
});
