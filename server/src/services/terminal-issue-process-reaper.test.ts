import { spawn } from "node:child_process";
import { once } from "node:events";
import { describe, expect, it } from "vitest";
import {
  createTerminalIssueProcessReaper,
  listRunTaggedProcesses,
  type ReapableIssue,
  type RunTaggedProcess,
  type TerminalIssueProcessReaperDeps,
} from "./terminal-issue-process-reaper.js";

const NOW = new Date("2026-11-12T18:00:00.000Z");
const DONE_ISSUE = "11111111-1111-4111-8111-111111111111";
const OPEN_ISSUE = "22222222-2222-4222-8222-222222222222";
const RUN = "33333333-3333-4333-8333-333333333333";
const TERMINAL_AT = new Date("2026-11-10T12:00:00.000Z");

function taggedProcess(pid: number, overrides: Partial<RunTaggedProcess> = {}): RunTaggedProcess {
  return {
    pid,
    startTicks: String(pid * 10),
    startedAt: new Date("2026-11-10T09:00:00.000Z"),
    ancestorPids: [],
    issueId: DONE_ISSUE,
    runId: RUN,
    command: "node",
    ...overrides,
  };
}

function createHarness(processes: RunTaggedProcess[], overrides: Partial<TerminalIssueProcessReaperDeps> = {}) {
  const alive = new Map(processes.map((entry) => [entry.pid, entry.startTicks]));
  const signals: Array<[number, string]> = [];
  const recorded: Array<{ issueId: string; pids: number[]; forceKilled: number }> = [];
  const reaper = createTerminalIssueProcessReaper({
    terminateEnabled: true,
    now: () => NOW,
    sleep: async () => undefined,
    forceAfterMs: 0,
    listRunTaggedProcesses: async () => processes,
    listTerminalIssues: async (issueIds): Promise<ReapableIssue[]> => issueIds.includes(DONE_ISSUE)
      ? [{ id: DONE_ISSUE, companyId: "company", identifier: "NSS-1", terminalAt: TERMINAL_AT, hasLiveRun: false }]
      : [],
    listLiveRunPids: async () => [],
    readStartTicks: async (pid) => alive.get(pid) ?? null,
    signal: (pid, signal) => {
      signals.push([pid, signal]);
      alive.delete(pid);
    },
    recordTermination: async (issue, terminated, forceKilled) => {
      recorded.push({ issueId: issue.id, pids: terminated.map((entry) => entry.pid), forceKilled });
    },
    ...overrides,
  });
  return { reaper, signals, recorded, alive };
}

describe("terminal issue process reaper", () => {
  it("terminates only the processes a terminal issue left behind", async () => {
    const { reaper, signals, recorded } = createHarness([
      taggedProcess(100),
      taggedProcess(101, { ancestorPids: [100] }),
      taggedProcess(200, { issueId: OPEN_ISSUE }),
      // Started after the issue became terminal: a long-lived session that now serves another issue.
      taggedProcess(300, { startedAt: new Date("2026-11-11T09:00:00.000Z") }),
      taggedProcess(400),
      taggedProcess(401, { ancestorPids: [9, 400] }),
    ], { listLiveRunPids: async () => [400] });

    const result = await reaper.sweep();

    expect(signals).toEqual([[100, "SIGTERM"], [101, "SIGTERM"]]);
    expect(recorded).toEqual([{ issueId: DONE_ISSUE, pids: [100, 101], forceKilled: 0 }]);
    expect(result).toEqual({ tagged: 6, issues: 1, terminated: 2, forceKilled: 0, dryRun: 0, deferred: 0, nextDeferredAt: null });
  });

  it("defers processes of an issue still in its grace period and reports the earliest expiry", async () => {
    const terminalAt = new Date("2026-11-12T17:30:00.000Z");
    const { reaper, signals } = createHarness([taggedProcess(100), taggedProcess(101)], {
      listTerminalIssues: async () => [{ id: DONE_ISSUE, companyId: "company", identifier: "NSS-1", terminalAt, hasLiveRun: false }],
    });

    const result = await reaper.sweep();

    expect(signals).toEqual([]);
    expect(result).toMatchObject({ terminated: 0, deferred: 2, nextDeferredAt: new Date("2026-11-12T18:30:00.000Z") });
  });

  it("defers processes of a terminal issue that still has a live run without an expiry", async () => {
    const { reaper, signals } = createHarness([taggedProcess(100)], {
      listTerminalIssues: async () => [{ id: DONE_ISSUE, companyId: "company", identifier: "NSS-1", terminalAt: TERMINAL_AT, hasLiveRun: true }],
    });

    const result = await reaper.sweep();

    expect(signals).toEqual([]);
    expect(result).toMatchObject({ deferred: 1, nextDeferredAt: null });
  });

  it("does not count processes of open issues as deferred", async () => {
    const { reaper } = createHarness([taggedProcess(200, { issueId: OPEN_ISSUE })]);

    expect(await reaper.sweep()).toMatchObject({ deferred: 0, nextDeferredAt: null });
  });

  it("signals nothing in a dry run", async () => {
    const { reaper, signals, recorded } = createHarness([taggedProcess(100)], { terminateEnabled: false });

    const result = await reaper.sweep();

    expect(signals).toEqual([]);
    expect(recorded).toEqual([]);
    expect(result).toMatchObject({ terminated: 0, dryRun: 1 });
  });

  it("does not signal a pid that another process reused", async () => {
    const { reaper, signals, alive } = createHarness([taggedProcess(100), taggedProcess(101)]);
    alive.set(100, "999999");

    await reaper.sweep();

    expect(signals).toEqual([[101, "SIGTERM"]]);
  });

  it("kills a process that ignores SIGTERM", async () => {
    const signals: Array<[number, string]> = [];
    const { reaper, recorded } = createHarness([taggedProcess(100), taggedProcess(101)], {
      readStartTicks: async (pid) => (signals.some(([signalled, signal]) => signalled === pid && (pid === 101 || signal === "SIGKILL")) ? null : String(pid * 10)),
      signal: (pid, signal) => { signals.push([pid, signal]); },
    });

    const result = await reaper.sweep();

    expect(signals).toEqual([[100, "SIGTERM"], [101, "SIGTERM"], [100, "SIGKILL"]]);
    expect(recorded).toEqual([{ issueId: DONE_ISSUE, pids: [100, 101], forceKilled: 1 }]);
    expect(result).toMatchObject({ terminated: 2, forceKilled: 1 });
  });
});

describe.runIf(process.platform === "linux")("run-tagged process listing", () => {
  it("finds a detached child by its run environment and skips the server's own task", async () => {
    const child = spawn("sleep", ["60"], {
      detached: true,
      stdio: "ignore",
      env: { PATH: process.env.PATH, PAPERCLIP_TASK_ID: DONE_ISSUE, PAPERCLIP_RUN_ID: RUN },
    });
    try {
      await once(child, "spawn");
      // The environment is the child's own only after exec replaces the forked image.
      let found: RunTaggedProcess | undefined;
      await expect.poll(async () => {
        found = (await listRunTaggedProcesses({ ownIssueId: null })).find((entry) => entry.pid === child.pid);
        return found?.command;
      }).toBe("sleep");

      expect(found).toMatchObject({ issueId: DONE_ISSUE, runId: RUN });
      expect(found!.ancestorPids[0]).toBe(process.pid);
      expect(Math.abs(found!.startedAt.getTime() - Date.now())).toBeLessThan(60_000);
      expect((await listRunTaggedProcesses({ ownIssueId: DONE_ISSUE })).some((entry) => entry.pid === child.pid)).toBe(false);
    } finally {
      child.kill("SIGKILL");
    }
  });
});
