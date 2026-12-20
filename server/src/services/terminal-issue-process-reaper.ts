import fs from "node:fs/promises";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { and, eq, inArray, isNotNull, notInArray, sql } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { heartbeatRuns, issues } from "@paperclipai/db";
import { isUuidLike } from "@paperclipai/shared";
import { logActivity } from "./activity-log.js";
import { logger } from "../middleware/logger.js";

// The cleanup backstop for processes that an agent run started and never
// stopped: dev servers, headless browsers, worker brokers.
//
// A run starts such a process detached (`nohup`, `setsid`, `&`), so the process
// outlives the run. Nothing else stops it. It keeps its memory for days, and
// while its working directory is the issue worktree, the terminal workspace
// reaper defers that worktree on every sweep ("process <pid> cwd is ...").
//
// Each local adapter exports `PAPERCLIP_RUN_ID` and `PAPERCLIP_TASK_ID` to the
// agent process, and every descendant inherits them. That start environment is
// the attribution: it also covers a process whose working directory is outside
// the worktree. Because every descendant carries the same tag, the reaper
// signals each tagged process by pid. It never signals a process group: a
// detached child can share the group of the Paperclip server.
//
// A process is terminated only when all of these hold:
// - its issue is `done` or `cancelled`, and has been for the grace window;
// - no run of that issue is still live;
// - the process started before the issue became terminal;
// - the process is not a live run's process, nor a descendant of one.
// The last two rules protect a long-lived agent session whose start environment
// names an earlier issue than the one it serves now.

/** The grace window between an issue becoming terminal and its leftover
 *  processes being terminated. */
export const TERMINAL_ISSUE_PROCESS_GRACE_MS = 60 * 60 * 1000;
/** How long a process gets to exit after SIGTERM before SIGKILL. */
export const TERMINAL_ISSUE_PROCESS_FORCE_AFTER_MS = 5_000;

const TERMINAL_ISSUE_STATUSES = ["done", "cancelled"];
const TERMINAL_RUN_STATUSES = ["succeeded", "failed", "cancelled", "timed_out", "interrupted"];
// USER_HZ: the unit of the `starttime` field in /proc/<pid>/stat on every Linux
// architecture.
const LINUX_CLOCK_TICKS_PER_SECOND = 100;

/** A process that carries the start environment of an agent run. */
export interface RunTaggedProcess {
  pid: number;
  /** Kernel start time in clock ticks. With the pid it identifies one process
   *  across pid reuse. */
  startTicks: string;
  startedAt: Date;
  /** Parent chain, nearest first. */
  ancestorPids: number[];
  issueId: string;
  runId: string;
  /** Basename of argv[0] only: a full command line can carry a secret. */
  command: string;
}

export interface ReapableIssue {
  id: string;
  companyId: string;
  identifier: string | null;
  terminalAt: Date;
  /** A run of the issue is still live: its processes are not leftovers yet. */
  hasLiveRun: boolean;
}

export interface TerminalIssueProcessReaperDeps {
  listRunTaggedProcesses(): Promise<RunTaggedProcess[]>;
  /** The terminal issues among `issueIds`, with whether each still has a live run. */
  listTerminalIssues(issueIds: string[]): Promise<ReapableIssue[]>;
  /** The recorded process of every live run. */
  listLiveRunPids(): Promise<number[]>;
  /** Start ticks of a running process; null when it exited or is a zombie. */
  readStartTicks(pid: number): Promise<string | null>;
  signal(pid: number, signal: "SIGTERM" | "SIGKILL"): void;
  recordTermination(issue: ReapableIssue, processes: RunTaggedProcess[], forceKilled: number): Promise<void>;
  /** False is a dry run: the sweep reports what it would terminate. */
  terminateEnabled: boolean;
  now?: () => Date;
  sleep?: (ms: number) => Promise<void>;
  forceAfterMs?: number;
}

export interface TerminalIssueProcessReapResult {
  tagged: number;
  issues: number;
  terminated: number;
  forceKilled: number;
  dryRun: number;
  /** Leftover processes of terminal issues that are still in their grace period or blocked by a live run. */
  deferred: number;
  /** Earliest grace expiry among the deferred processes; null when none has one. */
  nextDeferredAt: Date | null;
}

export interface TerminalIssueProcessReaper {
  sweep(): Promise<TerminalIssueProcessReapResult>;
}

export function createTerminalIssueProcessReaper(deps: TerminalIssueProcessReaperDeps): TerminalIssueProcessReaper {
  const now = deps.now ?? (() => new Date());
  const sleep = deps.sleep ?? ((ms: number) => delay(ms));
  const forceAfterMs = deps.forceAfterMs ?? TERMINAL_ISSUE_PROCESS_FORCE_AFTER_MS;

  const isSameProcess = async (processEntry: RunTaggedProcess) =>
    (await deps.readStartTicks(processEntry.pid)) === processEntry.startTicks;

  async function terminate(processes: RunTaggedProcess[]) {
    const signalled: RunTaggedProcess[] = [];
    for (const processEntry of processes) {
      if (!(await isSameProcess(processEntry))) continue;
      try {
        deps.signal(processEntry.pid, "SIGTERM");
        signalled.push(processEntry);
      } catch {
        // The process exited between the identity check and the signal.
      }
    }
    let survivors = signalled;
    const deadline = Date.now() + forceAfterMs;
    for (;;) {
      const alive: RunTaggedProcess[] = [];
      for (const processEntry of survivors) if (await isSameProcess(processEntry)) alive.push(processEntry);
      survivors = alive;
      if (survivors.length === 0 || Date.now() >= deadline) break;
      await sleep(250);
    }
    let forceKilled = 0;
    for (const processEntry of survivors) {
      try {
        deps.signal(processEntry.pid, "SIGKILL");
        forceKilled += 1;
      } catch {
        // The process exited on its own.
      }
    }
    return { signalled, forceKilled };
  }

  async function sweep(): Promise<TerminalIssueProcessReapResult> {
    const result: TerminalIssueProcessReapResult = { tagged: 0, issues: 0, terminated: 0, forceKilled: 0, dryRun: 0, deferred: 0, nextDeferredAt: null };
    const tagged = await deps.listRunTaggedProcesses();
    result.tagged = tagged.length;
    if (tagged.length === 0) return result;

    const byIssue = new Map<string, RunTaggedProcess[]>();
    for (const processEntry of tagged) {
      const group = byIssue.get(processEntry.issueId);
      if (group) group.push(processEntry);
      else byIssue.set(processEntry.issueId, [processEntry]);
    }
    const graceBeforeMs = now().getTime() - TERMINAL_ISSUE_PROCESS_GRACE_MS;
    const reapable = await deps.listTerminalIssues([...byIssue.keys()]);
    if (reapable.length === 0) return result;
    const liveRunPids = new Set(await deps.listLiveRunPids());

    for (const issue of reapable) {
      const leftovers = (byIssue.get(issue.id) ?? []).filter((processEntry) =>
        processEntry.startedAt.getTime() < issue.terminalAt.getTime()
        && !liveRunPids.has(processEntry.pid)
        && !processEntry.ancestorPids.some((pid) => liveRunPids.has(pid)));
      if (leftovers.length === 0) continue;
      if (issue.hasLiveRun || issue.terminalAt.getTime() > graceBeforeMs) {
        result.deferred += leftovers.length;
        if (!issue.hasLiveRun) {
          const expiry = new Date(issue.terminalAt.getTime() + TERMINAL_ISSUE_PROCESS_GRACE_MS);
          if (!result.nextDeferredAt || expiry < result.nextDeferredAt) result.nextDeferredAt = expiry;
        }
        continue;
      }
      result.issues += 1;
      const fields = {
        issueId: issue.id,
        issueIdentifier: issue.identifier,
        processes: leftovers.map(({ pid, command }) => ({ pid, command })),
      };
      if (!deps.terminateEnabled) {
        result.dryRun += leftovers.length;
        logger.info(fields, "terminal issue process reaper dry-run decision");
        continue;
      }
      const { signalled, forceKilled } = await terminate(leftovers);
      if (signalled.length === 0) continue;
      result.terminated += signalled.length;
      result.forceKilled += forceKilled;
      logger.info({ ...fields, forceKilled }, "terminal issue process reaper terminated leftover processes");
      await deps.recordTermination(issue, signalled, forceKilled);
    }
    return result;
  }

  return { sweep };
}

// ---------------------------------------------------------------------------
// The production runtime binding: procfs and the database.
// ---------------------------------------------------------------------------

interface ProcStat {
  parentPid: number;
  startTicks: string;
  running: boolean;
}

async function readProcStat(procRoot: string, pid: number): Promise<ProcStat | null> {
  let stat: string;
  try {
    stat = await fs.readFile(path.join(procRoot, String(pid), "stat"), "utf8");
  } catch {
    return null;
  }
  // The command field is parenthesized and can itself contain ")" or spaces.
  const commandEnd = stat.lastIndexOf(")");
  if (commandEnd < 0) return null;
  const fields = stat.slice(commandEnd + 1).trim().split(/\s+/);
  const parentPid = Number.parseInt(fields[1] ?? "", 10);
  const startTicks = fields[19];
  if (!Number.isInteger(parentPid) || !startTicks || !/^\d+$/.test(startTicks)) return null;
  return { parentPid, startTicks, running: fields[0] !== "Z" && fields[0] !== "X" };
}

async function readBootTimeMs(procRoot: string): Promise<number | null> {
  try {
    const match = /^btime\s+(\d+)$/m.exec(await fs.readFile(path.join(procRoot, "stat"), "utf8"));
    return match ? Number.parseInt(match[1]!, 10) * 1000 : null;
  } catch {
    return null;
  }
}

function readEnvironValue(environ: string, name: string): string | null {
  const prefix = `${name}=`;
  for (const entry of environ.split("\0")) {
    if (entry.startsWith(prefix)) return entry.slice(prefix.length);
  }
  return null;
}

/**
 * Lists the processes that carry an agent run's start environment. It reads
 * procfs, so it returns nothing off Linux. /proc/<pid>/environ is readable only
 * for a process of the server's own user, so another user's process is never
 * listed.
 */
export async function listRunTaggedProcesses(input: {
  procRoot?: string;
  /** The server's own task tag. A server that an agent run started hands its
   *  tag to every child, including its own long-lived children, so that issue's
   *  processes are never listed. */
  ownIssueId?: string | null;
} = {}): Promise<RunTaggedProcess[]> {
  if (process.platform !== "linux") return [];
  const procRoot = input.procRoot ?? "/proc";
  const ownIssueId = input.ownIssueId === undefined ? process.env.PAPERCLIP_TASK_ID ?? null : input.ownIssueId;
  const bootTimeMs = await readBootTimeMs(procRoot);
  if (bootTimeMs === null) return [];

  const stats = new Map<number, ProcStat | null>();
  const statOf = async (pid: number) => {
    if (!stats.has(pid)) stats.set(pid, await readProcStat(procRoot, pid));
    return stats.get(pid) ?? null;
  };

  const tagged: RunTaggedProcess[] = [];
  for (const name of await fs.readdir(procRoot)) {
    if (!/^\d+$/.test(name)) continue;
    const pid = Number.parseInt(name, 10);
    if (pid === process.pid) continue;
    let environ: string;
    try {
      environ = await fs.readFile(path.join(procRoot, name, "environ"), "utf8");
    } catch {
      continue; // Another user's process, or the process exited.
    }
    if (!environ.includes("PAPERCLIP_TASK_ID=")) continue;
    const issueId = readEnvironValue(environ, "PAPERCLIP_TASK_ID");
    const runId = readEnvironValue(environ, "PAPERCLIP_RUN_ID");
    if (!issueId || !runId || !isUuidLike(issueId) || !isUuidLike(runId) || issueId === ownIssueId) continue;
    const stat = await statOf(pid);
    if (!stat?.running) continue;

    const ancestorPids: number[] = [];
    for (let parentPid = stat.parentPid; parentPid > 1 && !ancestorPids.includes(parentPid);) {
      ancestorPids.push(parentPid);
      parentPid = (await statOf(parentPid))?.parentPid ?? 0;
    }
    let command = "";
    try {
      const argv0 = (await fs.readFile(path.join(procRoot, name, "cmdline"), "utf8")).split("\0")[0] ?? "";
      command = path.basename(argv0.split(" ")[0] ?? "");
    } catch {
      // The process exited; the identity check before the signal skips it.
    }
    tagged.push({
      pid,
      startTicks: stat.startTicks,
      startedAt: new Date(bootTimeMs + (Number(stat.startTicks) / LINUX_CLOCK_TICKS_PER_SECOND) * 1000),
      ancestorPids,
      issueId,
      runId,
      command,
    });
  }
  return tagged;
}

export interface ProductionTerminalIssueProcessReaperDeps {
  db: Db;
  terminateEnabled: boolean;
}

export function createProductionTerminalIssueProcessReaper(
  deps: ProductionTerminalIssueProcessReaperDeps,
): TerminalIssueProcessReaper {
  const { db } = deps;
  const liveRun = notInArray(heartbeatRuns.status, TERMINAL_RUN_STATUSES);
  const terminalAt = sql<Date | null>`case when ${issues.status} = 'done' then ${issues.completedAt} else ${issues.cancelledAt} end`;

  return createTerminalIssueProcessReaper({
    terminateEnabled: deps.terminateEnabled,
    listRunTaggedProcesses: () => listRunTaggedProcesses(),
    listTerminalIssues: async (issueIds) => {
      if (issueIds.length === 0) return [];
      const rows = await db
        .select({
          id: issues.id,
          companyId: issues.companyId,
          identifier: issues.identifier,
          terminalAt: terminalAt.mapWith(issues.completedAt),
          hasLiveRun: sql<boolean>`exists (
            select 1 from ${heartbeatRuns}
            where ${eq(heartbeatRuns.companyId, issues.companyId)}
              and ${liveRun}
              and (
                ${heartbeatRuns.id} in (${issues.checkoutRunId}, ${issues.executionRunId})
                or ${heartbeatRuns.contextSnapshot} ->> 'issueId' = ${issues.id}::text
                or ${heartbeatRuns.contextSnapshot} ->> 'taskId' = ${issues.id}::text
              )
          )`,
        })
        .from(issues)
        .where(and(
          inArray(issues.id, issueIds),
          inArray(issues.status, TERMINAL_ISSUE_STATUSES),
        ));
      return rows.flatMap((row) => (row.terminalAt ? [{ ...row, terminalAt: row.terminalAt, hasLiveRun: Boolean(row.hasLiveRun) }] : []));
    },
    listLiveRunPids: async () => {
      const rows = await db
        .select({ processPid: heartbeatRuns.processPid })
        .from(heartbeatRuns)
        .where(and(liveRun, isNotNull(heartbeatRuns.processPid)));
      return rows.flatMap((row) => (row.processPid ? [row.processPid] : []));
    },
    readStartTicks: async (pid) => {
      const stat = await readProcStat("/proc", pid);
      return stat?.running ? stat.startTicks : null;
    },
    signal: (pid, signal) => {
      process.kill(pid, signal);
    },
    recordTermination: async (issue, processes, forceKilled) => {
      await logActivity(db, {
        companyId: issue.companyId,
        actorType: "system",
        actorId: "terminal-issue-process-reaper",
        action: "issue.leftover_processes_terminated",
        entityType: "issue",
        entityId: issue.id,
        issueId: issue.id,
        details: {
          processCount: processes.length,
          forceKilled,
          processes: processes.map(({ pid, command, runId }) => ({ pid, command, runId })),
        },
      });
    },
  });
}
