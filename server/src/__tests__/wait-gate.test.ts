import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { deliverAgentUnblockNotification, ROUTABLE_BLOCKED_ROLLOUT_AT } from "../services/routable-blocked.js";
import { evaluateWaitFor, isWaitConditionPending } from "../services/wait-gate.js";

const agentId = "00000000-0000-4000-8000-000000000001";
const blockedAt = new Date();
const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

function tempLock() {
  const dir = mkdtempSync(join(tmpdir(), "wait-gate-"));
  dirs.push(dir);
  const path = join(dir, "bench.lock");
  writeFileSync(path, "");
  return path;
}

/** Hold flock on `path` in a child process until killed. */
async function holdLock(path: string) {
  const child = spawn("flock", ["--no-fork", path, process.execPath, "-e", "console.log('locked'); process.stdin.resume()"], { stdio: ["pipe", "pipe", "inherit"] });
  await once(child.stdout, "data");
  return child;
}

function issueWith(waitFor?: unknown) {
  return {
    id: "00000000-0000-4000-8000-000000000002",
    status: "blocked",
    unblockDescriptor: { owner: { agentId }, action: "Resume", ...(waitFor ? { waitFor } : {}) } as never,
    blockedTransitionAt: blockedAt,
    blockedOwnerNotifiedAt: null,
  };
}

describe("wait gate evaluator", () => {
  it("lockFile is pending while a process holds flock and met when released", async () => {
    const path = tempLock();
    const holder = await holdLock(path);
    try {
      const waitFor = { condition: { kind: "lockFile", path } } as never;
      await expect(isWaitConditionPending({ descriptor: { waitFor }, blockedTransitionAt: new Date() })).resolves.toBe(true);
    } finally {
      holder.kill();
      await new Promise((r) => holder.on("close", r));
    }
    const waitFor = { condition: { kind: "lockFile", path } } as never;
    await expect(isWaitConditionPending({ descriptor: { waitFor }, blockedTransitionAt: new Date() })).resolves.toBe(false);
  });

  it("a missing lock file counts as free", async () => {
    const waitFor = { condition: { kind: "lockFile", path: "/nonexistent/wait-gate.lock" } } as never;
    expect((await evaluateWaitFor(waitFor, new Date())).met).toBe(true);
  });

  it("always wakes once the ceiling (maxWaitUntil) has passed", async () => {
    const path = tempLock();
    const holder = await holdLock(path);
    try {
      const waitFor = { condition: { kind: "lockFile", path }, maxWaitUntil: new Date(Date.now() - 1000).toISOString() } as never;
      const evaluation = await evaluateWaitFor(waitFor, new Date());
      expect(evaluation).toMatchObject({ met: true, ceilingReached: true });
    } finally {
      holder.kill();
    }
  });

  it("defaults the ceiling to blockedAt + 14h", async () => {
    const path = tempLock();
    const holder = await holdLock(path);
    try {
      const waitFor = { condition: { kind: "lockFile", path } } as never;
      const old = new Date(Date.now() - 15 * 3600_000);
      expect((await evaluateWaitFor(waitFor, old)).ceilingReached).toBe(true);
    } finally {
      holder.kill();
    }
  });

  it("fails open when the evaluator throws", async () => {
    const waitFor = { condition: { kind: "lockFile", path: "/x" } } as never;
    const evaluation = await evaluateWaitFor(waitFor, new Date(), {
      fileExists: async () => { throw new Error("boom"); },
    });
    expect(evaluation).toMatchObject({ met: true, failOpen: true });
  });

  it("fails open for issueDone/ghChecks without an evaluator", async () => {
    expect((await evaluateWaitFor({ condition: { kind: "issueDone", issueId: agentId } } as never, new Date())).failOpen).toBe(true);
  });

  it("quotes remote arguments passed through ssh's remote shell", async () => {
    const runCommand = vi.fn(async () => ({ code: 0, stdout: "" }));
    const waitFor = { condition: { kind: "systemdUnit", unit: "a; rm -rf /", host: "rog" } } as never;
    const evaluation = await evaluateWaitFor(waitFor, new Date(), { runCommand });
    expect(evaluation.met).toBe(false); // is-active exit 0 => still active
    expect(runCommand).toHaveBeenCalledWith("ssh",
      ["-o", "BatchMode=yes", "-o", "ConnectTimeout=5", "rog", "'systemctl' 'is-active' 'a; rm -rf /'"],
      { timeoutMs: 10_000 });
  });

  it("time condition is met only after notBefore", async () => {
    const future = new Date(Date.now() + 3600_000).toISOString();
    expect((await evaluateWaitFor({ condition: { kind: "time", notBefore: future } } as never, new Date())).met).toBe(false);
  });
});

describe("deliverAgentUnblockNotification with waitFor", () => {
  it("skips the automatic wake while a lockFile is held and leaves it un-notified", async () => {
    const path = tempLock();
    const holder = await holdLock(path);
    try {
      const wakeup = vi.fn(async () => undefined);
      const markNotified = vi.fn(async () => undefined);
      const delivered = await deliverAgentUnblockNotification({
        issue: issueWith({ condition: { kind: "lockFile", path } }), wakeup, markNotified,
      });
      expect(delivered).toBe(false);
      expect(wakeup).not.toHaveBeenCalled();
      expect(markNotified).not.toHaveBeenCalled();
    } finally {
      holder.kill();
    }
  });

  it("wakes when the lock is free", async () => {
    const wakeup = vi.fn(async () => undefined);
    const delivered = await deliverAgentUnblockNotification({
      issue: issueWith({ condition: { kind: "lockFile", path: "/nonexistent/x.lock" } }),
      wakeup, markNotified: async () => undefined,
    });
    expect(delivered).toBe(true);
    expect(wakeup).toHaveBeenCalledTimes(1);
  });

  it("flag off restores the old behaviour even with a pending lock", async () => {
    const path = tempLock();
    const holder = await holdLock(path);
    try {
      const wakeup = vi.fn(async () => undefined);
      const delivered = await deliverAgentUnblockNotification({
        issue: issueWith({ condition: { kind: "lockFile", path } }), wakeup,
        markNotified: async () => undefined, env: { PAPERCLIP_WAIT_GATE: "0" },
      });
      expect(delivered).toBe(true);
      expect(wakeup).toHaveBeenCalledTimes(1);
    } finally {
      holder.kill();
    }
  });
});

describe("measure 2: self-block suppression", () => {
  const now = new Date("2026-12-18T12:00:00.000Z");
  const base = { issue: issueWith(), wakeup: vi.fn(async () => undefined), markNotified: vi.fn(async () => undefined), now: () => now };

  it("does not wake the owner for a block it set itself with no external event", async () => {
    const wakeup = vi.fn(async () => undefined);
    const delivered = await deliverAgentUnblockNotification({
      ...base, wakeup,
      selfBlockContext: { blockedByAgentId: agentId, blockedByRunFinishedAt: now, hasExternalEventSinceBlock: false },
    });
    expect(delivered).toBe(false);
    expect(wakeup).not.toHaveBeenCalled();
  });

  it("wakes when a foreign comment or other external event occurred", async () => {
    const wakeup = vi.fn(async () => undefined);
    const delivered = await deliverAgentUnblockNotification({
      ...base, wakeup,
      selfBlockContext: { blockedByAgentId: agentId, blockedByRunFinishedAt: now, hasExternalEventSinceBlock: true },
    });
    expect(delivered).toBe(true);
    expect(wakeup).toHaveBeenCalledTimes(1);
  });

  it("wakes when the block was set by a different actor", async () => {
    const wakeup = vi.fn(async () => undefined);
    const delivered = await deliverAgentUnblockNotification({
      ...base, wakeup,
      selfBlockContext: { blockedByAgentId: "other-agent", blockedByRunFinishedAt: now },
    });
    expect(delivered).toBe(true);
  });

  it("fails open after 2h", async () => {
    const wakeup = vi.fn(async () => undefined);
    const delivered = await deliverAgentUnblockNotification({
      ...base, wakeup,
      selfBlockContext: { blockedByAgentId: agentId, blockedByRunFinishedAt: new Date(now.getTime() - 2 * 3600_000 - 1) },
    });
    expect(delivered).toBe(true);
  });

  it("flag off restores the old behaviour", async () => {
    const wakeup = vi.fn(async () => undefined);
    const delivered = await deliverAgentUnblockNotification({
      ...base, wakeup, env: { PAPERCLIP_WAIT_GATE: "0" },
      selfBlockContext: { blockedByAgentId: agentId, blockedByRunFinishedAt: now },
    });
    expect(delivered).toBe(true);
  });
});
