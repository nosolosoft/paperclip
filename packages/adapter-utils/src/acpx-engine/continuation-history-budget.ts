import type { ExecutionContinuationEnvelope } from "@paperclipai/shared";

type ContinuationMessage = ExecutionContinuationEnvelope["messages"][number];

/**
 * Fork: opt-in byte budget for the task history embedded in a wake prompt.
 *
 * A standing supervision issue accumulates hundreds of comments, and the wake
 * payload repeats all of them on every run. With `continuationHistoryMaxBytes`
 * set in the agent's adapter config, the prompt keeps the messages that woke
 * the run and the objective's source message, then fills the remaining budget
 * with the newest messages. The omitted count is stated in the envelope so the
 * agent knows the thread is longer and can fetch it through the API.
 * Server verified human answers (`humanResponses`) are never trimmed.
 */
export function applyContinuationHistoryBudget(
  context: Record<string, unknown>,
  maxBytes: number,
): Record<string, unknown> {
  if (!Number.isFinite(maxBytes) || maxBytes <= 0) return context;
  const wake = context.paperclipWake;
  if (!wake || typeof wake !== "object") return context;
  const envelope = (wake as Record<string, unknown>).executionContinuation as ExecutionContinuationEnvelope | undefined;
  if (!envelope || envelope.version !== 1 || !Array.isArray(envelope.messages)) return context;
  const messages = envelope.messages;
  const size = (message: ContinuationMessage) => Buffer.byteLength(JSON.stringify(message), "utf8");
  if (messages.reduce((total, message) => total + size(message), 0) <= maxBytes) return context;

  const pinned = new Set([...envelope.originCommentIds, ...(envelope.objectiveSource ? [envelope.objectiveSource.id] : [])]);
  const kept = new Set<number>();
  let used = 0;
  messages.forEach((message, index) => {
    if (!pinned.has(message.id)) return;
    kept.add(index);
    used += size(message);
  });
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    if (kept.has(index)) continue;
    const bytes = size(messages[index]!);
    if (used + bytes > maxBytes) break;
    kept.add(index);
    used += bytes;
  }
  const trimmed = messages.filter((_message, index) => kept.has(index));
  return {
    ...context,
    paperclipWake: {
      ...(wake as Record<string, unknown>),
      executionContinuation: {
        ...envelope,
        messages: trimmed,
        omittedEarlierMessages: {
          count: messages.length - trimmed.length,
          note: "Older task comments were left out of this prompt to fit the configured history budget. Fetch the issue comments through the API only if you need them.",
        },
      },
    },
  };
}
