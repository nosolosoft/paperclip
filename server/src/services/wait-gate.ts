import { execFile } from "node:child_process";
import { access } from "node:fs/promises";
import type { IssueWaitCondition, IssueWaitFor } from "@paperclipai/shared";

export const WAIT_GATE_SKIP_REASON = "wait_condition_pending";
export const WAIT_GATE_DEFAULT_POLL_SEC = 300;
export const WAIT_GATE_DEFAULT_MAX_WAIT_MS = 14 * 60 * 60 * 1000;
export const SELF_BLOCK_FAIL_OPEN_MS = 2 * 60 * 60 * 1000;

/** Reasons that must not wake an agent while a declared wait condition is pending. */
export const WAIT_GATED_AUTOMATIC_REASONS: Record<string, true> = {
  issue_unblock_requested: true,
  issue_disposition_repair: true,
  issue_continuation_needed: true,
  transient_failure_retry: true,
  task_retry: true,
  source_scoped_recovery_action: true,
};

export function isWaitGateEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.PAPERCLIP_WAIT_GATE !== "0";
}
export function execGhCheckRuns(repo: string, sha: string): Promise<boolean> {
  return new Promise((resolve, reject) => {
    execFile("gh", ["api", `repos/${repo}/commits/${sha}/check-runs`, "--jq", ".check_runs[].status"], { timeout: 10_000 }, (err, stdout) => {
      if (err) {
        reject(err);
        return;
      }
      const statuses = String(stdout).split(/\s+/).map((s) => s.trim()).filter(Boolean);
      resolve(statuses.some((s) => s === "in_progress" || s === "queued" || s === "pending" || s === "requested"));
    });
  });
}

export function waitForOf(descriptor: unknown): IssueWaitFor | null {
  if (!descriptor || typeof descriptor !== "object" || !("waitFor" in descriptor)) return null;
  const waitFor: unknown = descriptor.waitFor;
  if (!waitFor || typeof waitFor !== "object" || !("condition" in waitFor)) return null;
  const condition: unknown = waitFor.condition;
  if (!condition || typeof condition !== "object" || !("kind" in condition)) return null;
  return waitFor as IssueWaitFor;
}

export function waitCeilingAt(waitFor: IssueWaitFor, blockedAt: Date | null | undefined): Date {
  if (waitFor.maxWaitUntil) {
    const parsed = new Date(waitFor.maxWaitUntil);
    if (!Number.isNaN(parsed.getTime())) return parsed;
  }
  const base = blockedAt ? blockedAt.getTime() : Date.now();
  return new Date(base + WAIT_GATE_DEFAULT_MAX_WAIT_MS);
}

export function waitPollSec(waitFor: IssueWaitFor): number {
  const poll = waitFor.pollSec;
  return typeof poll === "number" && Number.isFinite(poll) && poll >= 1 ? poll : WAIT_GATE_DEFAULT_POLL_SEC;
}

export function describeWaitCondition(condition: IssueWaitCondition): string {
  switch (condition.kind) {
    case "lockFile": return `lock file ${condition.path} is free${condition.host ? ` on ${condition.host}` : ""}`;
    case "systemdUnit": return `unit ${condition.unit} is not active${condition.host ? ` on ${condition.host}` : ""}`;
    case "fileExists": return `file ${condition.path} exists${condition.host ? ` on ${condition.host}` : ""}`;
    case "ghChecks": return `all checks for ${condition.repo}@${condition.sha} finished`;
    case "issueDone": return `issue ${condition.issueId} is done`;
    case "time": return `time ${condition.notBefore} reached`;
  }
}

type CommandRunner = (file: string, args: string[], options: { timeoutMs: number }) => Promise<{ code: number; stdout: string }>;

/** execFile without a shell: every value travels as an argv element. */
const execFileRunner: CommandRunner = (file, args, { timeoutMs }) =>
  new Promise((resolve, reject) => {
    execFile(file, args, { timeout: timeoutMs, maxBuffer: 1024 * 1024 }, (err, stdout) => {
      if (err && typeof (err as { code?: unknown }).code !== "number") {
        reject(err);
        return;
      }
      resolve({ code: err ? Number((err as { code: number }).code) : 0, stdout: String(stdout ?? "") });
    });
  });

export type WaitGateDeps = {
  runCommand?: CommandRunner;
  fileExists?: (path: string, host: string | undefined, runCommand: CommandRunner) => Promise<boolean>;
  now?: () => Date;
  env?: NodeJS.ProcessEnv;
  /** DB lookup for issueDone supplied by the caller. */
  isIssueDone?: (issueId: string) => Promise<boolean>;
  ghChecksPending?: (repo: string, sha: string) => Promise<boolean>;
};

async function runRemote(host: string, argv: string[], run: CommandRunner): Promise<{ code: number; stdout: string }> {
  // OpenSSH joins command arguments for the remote shell, so quote every argument.
  if (host.startsWith("-")) throw new Error("invalid SSH host");
  const command = argv.map((arg) => `'${arg.replace(/'/g, `'\\''`)}'`).join(" ");
  return run("ssh", ["-o", "BatchMode=yes", "-o", "ConnectTimeout=5", host, command], { timeoutMs: 10_000 });
}

async function defaultFileExists(path: string, host: string | undefined, run: CommandRunner): Promise<boolean> {
  if (host) {
    const { code } = await runRemote(host, ["test", "-e", path], run);
    return code === 0;
  }
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

async function evaluateCondition(
  condition: IssueWaitCondition,
  deps: Required<Pick<WaitGateDeps, "runCommand" | "fileExists" | "now">> & WaitGateDeps,
): Promise<boolean> {
  const run = deps.runCommand;
  switch (condition.kind) {
    case "lockFile": {
      const exists = await deps.fileExists(condition.path, condition.host, run);
      if (!exists) return true;
      const argv = ["flock", "-n", condition.path, "-c", "true"];
      const { code } = condition.host ? await runRemote(condition.host, argv, run) : await run(argv[0], argv.slice(1), { timeoutMs: 10_000 });
      return code === 0;
    }
    case "systemdUnit": {
      const argv = ["systemctl", "is-active", condition.unit];
      const { code } = condition.host ? await runRemote(condition.host, argv, run) : await run(argv[0], argv.slice(1), { timeoutMs: 10_000 });
      return code !== 0;
    }
    case "fileExists":
      return deps.fileExists(condition.path, condition.host, run);
    case "ghChecks": {
      if (!deps.ghChecksPending) throw new Error("ghChecks evaluator not configured");
      return !(await deps.ghChecksPending(condition.repo, condition.sha));
    }
    case "issueDone": {
      if (!deps.isIssueDone) throw new Error("issueDone evaluator not configured");
      return deps.isIssueDone(condition.issueId);
    }
    case "time":
      return deps.now().getTime() >= new Date(condition.notBefore).getTime();
    default:
      throw new Error("unknown wait condition kind");
  }
}

export type WaitEvaluation = {
  met: boolean;
  /** True when evaluation failed and the gate fails open (condition treated as met). */
  failOpen: boolean;
  ceilingReached: boolean;
  detail: string;
};

/**
 * Evaluates a pending waitFor. Any evaluator error fails open (met), and the
 * hard ceiling (maxWaitUntil or blockedAt + 14h) always wakes.
 */
export async function evaluateWaitFor(
  waitFor: IssueWaitFor,
  blockedAt: Date | null | undefined,
  deps: WaitGateDeps = {},
): Promise<WaitEvaluation> {
  const nowFn = deps.now ?? (() => new Date());
  const now = nowFn();
  const ceiling = waitCeilingAt(waitFor, blockedAt);
  const ceilingReached = now.getTime() >= ceiling.getTime();
  const resolved: Required<Pick<WaitGateDeps, "runCommand" | "fileExists" | "now">> & WaitGateDeps = {
    ...deps,
    runCommand: deps.runCommand ?? execFileRunner,
    fileExists: deps.fileExists ?? defaultFileExists,
    now: nowFn,
  };
  try {
    const met = await evaluateCondition(waitFor.condition, resolved);
    return {
      met: met || ceilingReached,
      failOpen: false,
      ceilingReached,
      detail: met ? describeWaitCondition(waitFor.condition) : `wait ceiling ${ceiling.toISOString()} not reached`,
    };
  } catch (err) {
    return {
      met: true,
      failOpen: true,
      ceilingReached,
      detail: `wait evaluation failed (${err instanceof Error ? err.message : String(err)}); failing open`,
    };
  }
}

export type PendingWaitContext = {
  descriptor: unknown;
  blockedTransitionAt?: Date | null;
};

/** True when the issue is blocked with a waitFor whose condition is still pending. */
export async function isWaitConditionPending(
  input: PendingWaitContext,
  deps: WaitGateDeps = {},
): Promise<boolean> {
  if (!isWaitGateEnabled(deps.env ?? process.env)) return false;
  const waitFor = waitForOf(input.descriptor);
  if (!waitFor) return false;
  const evaluation = await evaluateWaitFor(waitFor, input.blockedTransitionAt ?? null, deps);
  return !evaluation.met;
}
