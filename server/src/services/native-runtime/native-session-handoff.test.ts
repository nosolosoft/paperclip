import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { sql } from "drizzle-orm";
import { MODEL_HIDDEN_RUN_ID_KEYS, withoutModelHiddenRunIds } from "@paperclipai/adapter-utils/model-facing-history";
import { agents, applyPendingMigrations, companies, createDb, documents, issueDocuments, issues, issueThreadInteractions, type Db } from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "../../__tests__/helpers/embedded-postgres.js";
import { buildNativeSessionHandoff, renderNativeSessionHandoff } from "./native-session-handoff.js";

const modelFacingHistorySources = [
  "../../../../packages/shared/src/types/execution-continuation.ts",
  "../execution-continuation.ts",
  "../source-trust.ts",
  "./child-review-outcomes.ts",
  "./native-session-handoff.ts",
];

describe("model-facing history run ids", () => {
  it("decides every run-id field in the sources that feed the continuation and fresh-session history", () => {
    const names = new Set(modelFacingHistorySources.flatMap((source) =>
      readFileSync(new URL(source, import.meta.url), "utf8").match(/\b(?:runId|[a-z][A-Za-z]*RunId)\b/g) ?? []));
    expect([...names].filter((name) => !MODEL_HIDDEN_RUN_ID_KEYS.has(name)).sort()).toEqual([]);
  });

  it("hides the reviewer run of a child review outcome", () => {
    const outcome = { id: "interaction-1", kind: "request_confirmation", status: "accepted",
      result: { sourceRunId: "run-a", reviewerRunId: "run-b", decision: "approved", resolvedAt: null } };
    expect(withoutModelHiddenRunIds(outcome)).toEqual({ id: "interaction-1", kind: "request_confirmation", status: "accepted",
      result: { decision: "approved", resolvedAt: null } });
  });
});

const swarmRunId = "5a1d0c2e-7f3b-4c41-9b0a-0d3c8e9f1a21";
const reply = "Both requested files have been created in the task folder and verified.";

describe("renderNativeSessionHandoff", () => {
  it("keeps retrievable source ids and names no run ids", () => {
    const packet = renderNativeSessionHandoff({
      issueId: "issue-48",
      generation: null,
      omittedEntriesAtLeast: 0,
      entries: [
        { kind: "original_request", id: "comment-request", body: "Create w1.txt and w2.txt.", author: "user" },
        { kind: "document", id: "document-summary", key: "continuation-summary", body: "# Continuation Summary" },
        { kind: "run_summary", id: swarmRunId, status: "succeeded", body: reply, sourceTrust: null },
        { kind: "agent_reply", id: "11171", runId: swarmRunId, body: reply, sourceTrust: {
          preset: "low_trust_review", disposition: "quarantined", sourceIssueId: "issue-48", sourceRunId: swarmRunId, sourceAgentId: "agent-1",
        } },
      ],
    });
    expect(packet).not.toContain(swarmRunId);
    expect(packet).not.toContain("11171");
    const entries = JSON.parse(packet.split("\n").at(-1)!).entries as Array<Record<string, unknown>>;
    expect(entries.map(({ kind, id }) => [kind, id])).toEqual([
      ["original_request", "comment-request"],
      ["document", "document-summary"],
      ["run_summary", undefined],
      ["agent_reply", undefined],
    ]);
    expect(entries[2]).toMatchObject({ status: "succeeded", body: reply, truncated: false });
    expect(entries[3]!.sourceTrust).toEqual({
      preset: "low_trust_review", disposition: "quarantined", sourceIssueId: "issue-48", sourceAgentId: "agent-1",
    });
  });

  it("preserves other_agent author labels alongside agent and user entries", () => {
    const packet = renderNativeSessionHandoff({
      issueId: "chat-1",
      generation: 0,
      omittedEntriesAtLeast: 0,
      entries: [
        { kind: "original_request", id: "c-user", body: "Plan the launch", author: "user" },
        { kind: "message", id: "c-peer", body: "PEER NOTE", author: "other_agent", authorAgentId: "agent-peer" },
        { kind: "message", id: "c-own", body: "OWN REPLY", author: "agent", authorAgentId: "agent-self" },
      ],
    });
    const entries = JSON.parse(packet.split("\n").at(-1)!).entries as Array<Record<string, unknown>>;
    expect(entries).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: "c-user", author: "user", body: "Plan the launch" }),
      expect.objectContaining({ id: "c-peer", author: "other_agent", authorAgentId: "agent-peer", body: "PEER NOTE" }),
      expect.objectContaining({ id: "c-own", author: "agent", authorAgentId: "agent-self", body: "OWN REPLY" }),
    ]));
  });
});

const support = await getEmbeddedPostgresTestSupport();
// Fork: SQL_ASCII multibyte-cut regression (22021); upstream removed the embedded-Postgres handoff suite.
(support.supported ? describe : describe.skip)("handoff SQL_ASCII excerpt cut", () => {
  let database: { connectionString: string; cleanup: () => Promise<void> } | undefined;
  let db: Db;
  const companyId = randomUUID(), agentId = randomUUID();
  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("paperclip-native-handoff-");
    db = createDb(database.connectionString);
  }, 120_000);
  afterAll(async () => database?.cleanup());

  it("survives a multi-byte character on the excerpt cut in a SQL_ASCII database", async () => {
    const name = `handoff_ascii_${randomUUID().replaceAll("-", "")}`;
    // SQL_ASCII counts bytes: a byte cut through "→" used to fail the read with 22021.
    // The database lives in this suite's cluster, which afterAll tears down.
    const url = new URL(database!.connectionString);
    url.pathname = `/${name}`;
    await db.execute(sql.raw(`create database ${name} encoding 'SQL_ASCII' lc_collate 'C' lc_ctype 'C' template template0`));
    await applyPendingMigrations(url.toString());
    const ascii = createDb(url.toString());
    const asciiIssueId = randomUUID(), documentId = randomUUID();
    await ascii.insert(companies).values({ id: companyId, name: "Ascii", issuePrefix: "ASC" });
    await ascii.insert(agents).values({ id: agentId, companyId, name: "Dickens", role: "general", adapterType: "paperclip_runner" });
    await ascii.insert(issues).values({ id: asciiIssueId, companyId, title: "Task", status: "in_progress", assigneeAgentId: agentId });
    await ascii.insert(documents).values({ id: documentId, companyId, latestBody: `${"a".repeat(2_899)}→${"b".repeat(2_000)}`, updatedAt: new Date(1_000) });
    await ascii.insert(issueDocuments).values({ companyId, issueId: asciiIssueId, documentId, key: "qa-report", createdAt: new Date(1_000) });
    await ascii.insert(issueThreadInteractions).values({ companyId, issueId: asciiIssueId, kind: "ask_user_questions", status: "answered",
      createdByAgentId: agentId, createdAt: new Date(1_000), resolvedAt: new Date(2_000), title: `${"t".repeat(255)}→`,
      payload: { version: 1, questions: [] }, result: { version: 1, summaryMarkdown: "Answered" } });
    const result = await buildNativeSessionHandoff({ db: ascii, companyId, issueId: asciiIssueId, agentId, before: new Date(20_000) });
    const packet = JSON.parse(result!.split("\n").at(-1)!);
    expect(packet.entries).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: "document", key: "qa-report", truncated: true,
        body: `${"a".repeat(2_899)}→\n[content omitted]\n${"b".repeat(900)}` }),
      expect.objectContaining({ kind: "resolved_interaction", title: `${"t".repeat(255)}→` }),
    ]));
  });
});
