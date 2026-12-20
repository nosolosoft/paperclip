import type { IssueWaitFor } from "@paperclipai/shared";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { agents, companies, createDb, issueComments, issues, type Db } from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase, type EmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { waitConditionSweepService } from "../services/wait-condition-sweep.js";
import { heartbeatService } from "../services/heartbeat.ts";

const support = await getEmbeddedPostgresTestSupport();
const describeDatabase = support.supported ? describe : describe.skip;

describeDatabase("wait condition sweep and queue gate", () => {
  let db: Db;
  let database: EmbeddedPostgresTestDatabase;
  const dir = mkdtempSync(join(tmpdir(), "wait-sweep-"));
  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("paperclip-wait-sweep-");
    db = createDb(database.connectionString);
  }, 20_000);
  afterAll(async () => {
    await database?.cleanup();
    rmSync(dir, { recursive: true, force: true });
  });

  async function seed(waitFor: unknown, blockedAgeMs = 60_000) {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const issueId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Wait", issuePrefix: `WG${companyId.replace(/-/g, "").slice(0, 8)}` });
    await db.insert(agents).values({
      id: agentId, companyId, name: "Engineer", role: "engineer", status: "active",
      adapterType: "opencode_local", adapterConfig: {}, runtimeConfig: {}, permissions: {},
    });
    await db.insert(issues).values({
      id: issueId, companyId, title: "Waiting on lock", status: "blocked", assigneeAgentId: agentId, responsibleUserId: "responsible-user",
      blockedTransitionAt: new Date(Date.now() - blockedAgeMs),
      unblockDescriptor: { owner: { agentId }, action: "Resume benchmark", waitFor: waitFor as IssueWaitFor },
    });
    return { companyId, agentId, issueId };
  }
  const row = async (id: string) => (await db.select().from(issues).where(eq(issues.id, id)))[0]!;

  async function withHeldLock<T>(fn: (path: string) => Promise<T>): Promise<T> {
    const path = join(dir, `${randomUUID()}.lock`);
    writeFileSync(path, "");
    const child = spawn("flock", ["--no-fork", path, process.execPath, "-e", "console.log('locked'); process.stdin.resume()"], { stdio: ["pipe", "pipe", "inherit"] });
    await once(child.stdout, "data");
    try { return await fn(path); } finally { child.kill(); await new Promise((r) => child.on("close", r)); }
  }

  it("keeps blocked while the lock is held, then moves to todo with a system comment and wakes the assignee", async () => {
    const wakeup = vi.fn(async () => undefined);
    let now = Date.now();
    const service = waitConditionSweepService(db, { wakeup, now: () => new Date(now) });
    const { issueId, agentId, lockPath } = await withHeldLock(async (path) => {
      const seeded = await seed({ condition: { kind: "lockFile", path } });
      expect((await service.sweep()).pending).toBeGreaterThan(0);
      expect((await row(seeded.issueId)).status).toBe("blocked");
      expect(wakeup).not.toHaveBeenCalled();
      return { ...seeded, lockPath: path };
    });
    expect(lockPath).toBeTruthy();
    now += 301_000;
    expect((await service.sweep()).pending).toBe(0);
    expect((await row(issueId)).status).toBe("todo");
    expect((await row(issueId)).unblockDescriptor).toBeNull();
    const comments = await db.select().from(issueComments).where(eq(issueComments.issueId, issueId));
    expect(comments).toHaveLength(1);
    expect(comments[0]!.body).toContain("Wait condition met");
    expect(wakeup).toHaveBeenCalledTimes(1);
    expect(wakeup).toHaveBeenCalledWith(agentId, expect.objectContaining({ reason: "issue_blockers_resolved" }));
    await withHeldLock(async path => {
      const next = await seed({ condition: { kind: "lockFile", path } });
      expect((await service.sweep()).pending).toBeGreaterThan(0);
      await db.update(issues).set({ status: "todo", unblockDescriptor: null }).where(eq(issues.id, next.issueId));
    });
  });

  it("unblocks when the 14h default ceiling passes even though the lock is still held", async () => {
    const wakeup = vi.fn(async () => undefined);
    const service = waitConditionSweepService(db, { wakeup });
    await withHeldLock(async (path) => {
      const { issueId } = await seed({ condition: { kind: "lockFile", path } }, 15 * 3600_000);
      await service.sweep();
      expect((await row(issueId)).status).toBe("todo");
    });
  });

  it("fails open when the condition cannot be evaluated", async () => {
    const service = waitConditionSweepService(db, {
      wakeup: async () => undefined,
      deps: { fileExists: async () => { throw new Error("ssh down"); } },
    });
    const { issueId } = await seed({ condition: { kind: "fileExists", path: "/x", host: "rog" } });
    await service.sweep();
    expect((await row(issueId)).status).toBe("todo");
  });

  it("queue gate: automatic wake is skipped while pending, a human comment wake still runs", async () => {
    const heartbeat = heartbeatService(db);
    await withHeldLock(async (path) => {
      const { agentId, issueId } = await seed({ condition: { kind: "lockFile", path } });
      const skipped = await heartbeat.wakeup(agentId, {
        source: "automation", triggerDetail: "system", reason: "issue_continuation_needed",
        payload: { issueId }, contextSnapshot: { issueId, wakeReason: "issue_continuation_needed" },
      });
      expect(skipped).toBeNull();
      const human = await heartbeat.wakeup(agentId, {
        source: "automation", triggerDetail: "system", reason: "issue_commented",
        payload: { issueId, commentId: randomUUID() },
        contextSnapshot: { issueId, wakeReason: "issue_commented" },
        requestedByActorType: "user", requestedByActorId: "user-1",
      });
      expect(human).not.toBeNull();
    });
  });
});
