import { resolveExternalTestDatabaseUrl } from "./helpers/external-test-database.js";
import * as localServiceSupervisor from "../services/local-service-supervisor.js";
import { EMBEDDED_POSTGRES_TEST_TIMEOUT_MS } from "@paperclipai/db";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { promisify } from "node:util";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { and, eq, inArray, sql } from "drizzle-orm";
import {
  activityLog,
  applyPendingMigrations,
  agents,
  companies,
  createDb,
  executionWorkspaceRuntimeLeases,
  databaseWorkPending,
  executionWorkspaces,
  heartbeatRuns,
  issueComments,
  issueReferenceMentions,
  issueRecoveryActions,
  issueWorkProducts,
  issues,
  projectWorkspaces,
  projects,
  subscribeDatabaseWork,
  workspaceRuntimeServices,
} from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import {
  EXECUTION_WORKSPACE_LIFECYCLE_GENERATION_METADATA_KEY,
  EXECUTION_WORKSPACE_REOPEN_PENDING_METADATA_KEY,
  EXECUTION_WORKSPACE_REOPEN_PENDING_SINCE_METADATA_KEY,
  executionWorkspaceService,
  deriveExecutionWorkspaceDeliveryState,
  mergeExecutionWorkspaceConfig,
  metadataHasReopenPendingConsumption,
  readExecutionWorkspaceConfig,
  readMetadataReopenPendingConsumptionSince,
} from "../services/execution-workspaces.ts";
import { issueService } from "../services/issues.ts";
import { workProductService } from "../services/work-products.js";
import { DELIVERY_QUEUES } from "../services/delivery-work-notifications.js";
import {
  startRuntimeServicesForWorkspaceControl,
  stopRuntimeServicesForExecutionWorkspace,
} from "../services/workspace-runtime.ts";
import { workspaceGitOperationScheduler } from "../services/workspace-git-operation-scheduler.ts";
import { inspectExternalWorkspaceUse } from "../services/workspace-external-use.ts";

const execFileAsync = promisify(execFile);

describe("execution workspace delivery state", () => {
  it.each([
    [{ sourceIssueTerminal: true, mergedPullRequest: true, pullRequestStateUnknown: false, isMergedIntoBase: false }, "merged_via_pr"],
    [{ sourceIssueTerminal: false, mergedPullRequest: false, pullRequestStateUnknown: false, isMergedIntoBase: true }, "merged_by_ancestry"],
    [{ sourceIssueTerminal: true, mergedPullRequest: false, pullRequestStateUnknown: false, isMergedIntoBase: false }, "unmerged"],
    [{ sourceIssueTerminal: true, mergedPullRequest: false, pullRequestStateUnknown: true, isMergedIntoBase: false }, "unknown"],
  ] as const)("derives %s as %s", (input, expected) => {
    expect(deriveExecutionWorkspaceDeliveryState(input)).toBe(expected);
  });
});

describe("execution workspace config helpers", () => {
  it("reads typed config from persisted metadata", () => {
    expect(readExecutionWorkspaceConfig({
      source: "project_primary",
      config: {
        environmentId: "32e0464c-2a0b-4ce9-886d-2cc99e6f3e7b",
        provisionCommand: "bash ./scripts/provision-worktree.sh",
        runtimeProvisionCommand: "bash ./scripts/provision-runtime.sh",
        teardownCommand: "bash ./scripts/teardown-worktree.sh",
        cleanupCommand: "pkill -f vite || true",
        workspaceRuntime: {
          services: [{ name: "web", command: "pnpm dev", port: 3100 }],
        },
      },
    })).toEqual({
      environmentId: "32e0464c-2a0b-4ce9-886d-2cc99e6f3e7b",
      provisionCommand: "bash ./scripts/provision-worktree.sh",
      runtimeProvisionCommand: "bash ./scripts/provision-runtime.sh",
      teardownCommand: "bash ./scripts/teardown-worktree.sh",
      cleanupCommand: "pkill -f vite || true",
      desiredState: null,
      serviceStates: null,
      workspaceRuntime: {
        services: [{ name: "web", command: "pnpm dev", port: 3100 }],
      },
    });
  });

  it("merges config patches without dropping unrelated metadata", () => {
    expect(mergeExecutionWorkspaceConfig(
      {
        source: "project_primary",
        createdByRuntime: false,
        config: {
          environmentId: "32e0464c-2a0b-4ce9-886d-2cc99e6f3e7b",
          provisionCommand: "bash ./scripts/provision-worktree.sh",
          runtimeProvisionCommand: "bash ./scripts/provision-runtime.sh",
          cleanupCommand: "pkill -f vite || true",
        },
      },
      {
        environmentId: "6286d5a9-9ea7-42b9-98b3-18ee904c26d7",
        teardownCommand: "bash ./scripts/teardown-worktree.sh",
        workspaceRuntime: {
          services: [{ name: "web", command: "pnpm dev" }],
        },
      },
    )).toEqual({
      source: "project_primary",
      createdByRuntime: false,
      config: {
        environmentId: "6286d5a9-9ea7-42b9-98b3-18ee904c26d7",
        provisionCommand: "bash ./scripts/provision-worktree.sh",
        runtimeProvisionCommand: "bash ./scripts/provision-runtime.sh",
        teardownCommand: "bash ./scripts/teardown-worktree.sh",
        cleanupCommand: "pkill -f vite || true",
        desiredState: null,
        serviceStates: null,
        workspaceRuntime: {
          services: [{ name: "web", command: "pnpm dev" }],
        },
      },
    });
  });

  it("clears a persisted environment selection when patching it to null", () => {
    expect(mergeExecutionWorkspaceConfig(
      {
        source: "project_primary",
        config: {
          environmentId: "32e0464c-2a0b-4ce9-886d-2cc99e6f3e7b",
        },
      },
      {
        environmentId: null,
      },
    )).toEqual({
      source: "project_primary",
    });
  });

  it("clears the nested config block when requested", () => {
    expect(mergeExecutionWorkspaceConfig(
      {
        source: "project_primary",
        config: {
          provisionCommand: "bash ./scripts/provision-worktree.sh",
        },
      },
      null,
    )).toEqual({
      source: "project_primary",
    });
  });
});

const externalUrl = resolveExternalTestDatabaseUrl("PAPERCLIP_EXECUTION_WORKSPACES_TEST_DATABASE_URL");
const embeddedPostgresSupport = externalUrl ? { supported: true, reason: undefined } : await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

if (!embeddedPostgresSupport.supported) {
  console.warn(
    `Skipping embedded Postgres execution workspace service tests on this host: ${embeddedPostgresSupport.reason ?? "unsupported environment"}`,
  );
}

async function runGit(cwd: string, args: string[]) {
  await execFileAsync("git", ["-C", cwd, ...args], { cwd });
}

async function readGit(cwd: string, args: string[]) {
  const output = await execFileAsync("git", ["-C", cwd, ...args], { cwd });
  return output.stdout.trim() || null;
}

async function createTempRepo() {
  const repoRoot = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-execution-workspace-"));
  await runGit(repoRoot, ["init"]);
  await runGit(repoRoot, ["config", "core.hooksPath", "/dev/null"]);
  await runGit(repoRoot, ["config", "user.name", "Paperclip Test"]);
  await runGit(repoRoot, ["config", "user.email", "test@paperclip.local"]);
  await fs.writeFile(path.join(repoRoot, "README.md"), "# Test repo\n", "utf8");
  await runGit(repoRoot, ["add", "README.md"]);
  await runGit(repoRoot, ["commit", "-m", "Initial commit"]);
  await runGit(repoRoot, ["branch", "-M", "main"]);
  const originPath = path.join(repoRoot, ".git", "test-origin.git");
  await runGit(repoRoot, ["clone", "--bare", repoRoot, originPath]);
  await runGit(repoRoot, ["remote", "add", "origin", originPath]);
  await runGit(repoRoot, ["fetch", "origin"]);
  return repoRoot;
}

async function waitForPath(filePath: string, timeoutMs = 5_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      await fs.access(filePath);
      return;
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  }
  throw new Error(`Timed out waiting for ${filePath}`);
}

function stableStringifyForTest(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map((entry) => stableStringifyForTest(entry)).join(",")}]`;
  }
  if (value && typeof value === "object") {
    const rec = value as Record<string, unknown>;
    return `{${Object.keys(rec).sort().map((key) => `${JSON.stringify(key)}:${stableStringifyForTest(rec[key])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

async function fingerprintWorkspaceBranchIncoherenceForTest(input: {
  repoRoot: string;
  worktreePath: string;
  sourceIssueId: string;
  executionWorkspaceId: string;
  expectedBranch: string;
  actualBranch: string | null;
}) {
  const status = await execFileAsync("git", ["-C", input.worktreePath, "status", "--porcelain", "--untracked-files=all"], {
    cwd: input.worktreePath,
  }).then((output) => output.stdout).catch(() => null);
  const expectedHeadSha = await readGit(input.repoRoot, ["rev-parse", "--verify", `refs/heads/${input.expectedBranch}^{commit}`])
    .catch(() => null);
  const actualHeadSha = await readGit(input.worktreePath, ["rev-parse", "HEAD"]).catch(() => null);
  const cleanliness = status === null ? "unknown" : status.trim().length > 0 ? "dirty" : "clean";
  const digest = createHash("sha256")
    .update(stableStringifyForTest({
      version: 1,
      reason: "git_worktree_branch_incoherence",
      sourceIssueId: input.sourceIssueId,
      executionWorkspaceId: input.executionWorkspaceId,
      worktreePath: path.resolve(input.worktreePath),
      expectedBranch: input.expectedBranch,
      actualBranch: input.actualBranch,
      cleanliness,
      expectedHeadSha,
      actualHeadSha,
    }))
    .digest("hex");
  return `workspace_incoherence:v1:sha256:${digest}`;
}

describeEmbeddedPostgres("executionWorkspaceService.getCloseReadiness", () => {
  let db!: ReturnType<typeof createDb>;
  let svc!: ReturnType<typeof executionWorkspaceService>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  const tempDirs = new Set<string>();
  const pullRequestDetailsByKey = new Map<string, {
    state: "merged" | "open" | "unknown";
    headRef: string | null;
    headSha: string | null;
  }>();

  beforeAll(async () => {
    if (externalUrl) await applyPendingMigrations(externalUrl);
    else tempDb = await startEmbeddedPostgresTestDatabase("paperclip-execution-workspaces-service-");
    db = createDb(externalUrl ?? tempDb!.connectionString);
    await resetDatabase();
    svc = executionWorkspaceService(db, {
      workspaceReaperDeleteEnabled: true,
      inspectExternalWorkspaceUse: async () => ({ busy: false, reason: null }),
      resolvePullRequestDetails: vi.fn(async (companyId, reference) =>
        pullRequestDetailsByKey.get(`${companyId}:${reference.number}`)
        ?? { state: "unknown" as const, headRef: null, headSha: null }
      ),
      // Disable the reaper cooldown for the delivery, terminal, race, and
      // cleanup tests. They assert immediate reaping. The cooldown gets its own
      // tests further down.
      workspaceReaperCooldownDays: 0,
    });
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);

  async function resetDatabase() {
    await db.delete(executionWorkspaceRuntimeLeases);
    await db.delete(workspaceRuntimeServices);
    await db.delete(activityLog);
    await db.delete(issueRecoveryActions);
    await db.delete(issueWorkProducts);
    await db.delete(issueReferenceMentions);
    await db.delete(issueComments);
    await db.delete(issues);
    await db.delete(executionWorkspaces);
    await db.delete(projectWorkspaces);
    await db.delete(projects);
    await db.delete(heartbeatRuns);
    await db.delete(agents);
    await db.delete(companies);
  }

  afterEach(async () => {
    await resetDatabase();
    pullRequestDetailsByKey.clear();

    for (const dir of tempDirs) {
      await fs.rm(dir, { recursive: true, force: true });
    }
    tempDirs.clear();
  });

  afterAll(async () => {
    await db?.$client.end({ timeout: 1 });
    await tempDb?.cleanup();
  });

  function insertBlockedSourceTask(issueId: string, companyId: string, projectId: string) {
    return db.insert(issues).values({
      id: issueId,
      companyId,
      projectId,
      title: "Source task",
      status: "blocked",
      priority: "medium",
    });
  }

  function insertBoardWorkspaceRecovery(companyId: string, issueId: string, fingerprint: string) {
    return db.insert(issueRecoveryActions).values({
      companyId,
      sourceIssueId: issueId,
      kind: "workspace_validation",
      status: "active",
      ownerType: "board",
      cause: "workspace_validation_failed",
      fingerprint,
      evidence: {
        workspaceValidation: {
          fingerprint,
        },
      },
      nextAction: "Repair the source issue workspace link.",
    });
  }

  function insertMissingRecordedBranchWorkspace(executionWorkspaceId: string, companyId: string, projectId: string, issueId: string, worktreePath: string) {
    return db.insert(executionWorkspaces).values({
      id: executionWorkspaceId,
      companyId,
      projectId,
      sourceIssueId: issueId,
      mode: "isolated_workspace",
      strategyType: "git_worktree",
      name: "feature/never-created",
      status: "idle",
      providerType: "git_worktree",
      cwd: worktreePath,
      providerRef: worktreePath,
      branchName: "feature/never-created",
      baseRef: "main",
    });
  }

  function insertRecordedBranchWorkspace(executionWorkspaceId: string, companyId: string, projectId: string, projectWorkspaceId: string, issueId: string, worktreePath: string) {
    return db.insert(executionWorkspaces).values({
      id: executionWorkspaceId,
      companyId,
      projectId,
      projectWorkspaceId,
      sourceIssueId: issueId,
      mode: "isolated_workspace",
      strategyType: "git_worktree",
      name: "feature/recorded",
      status: "active",
      providerType: "git_worktree",
      cwd: worktreePath,
      providerRef: worktreePath,
      branchName: "feature/recorded",
      baseRef: "main",
    });
  }

  function insertRunningWorkspaceService(runtimeServiceId: string, companyId: string, projectId: string, executionWorkspaceId: string, issueId: string, worktreePath: string) {
    return db.insert(workspaceRuntimeServices).values({
      id: runtimeServiceId,
      companyId,
      projectId,
      executionWorkspaceId,
      issueId,
      scopeType: "execution_workspace",
      serviceName: "web",
      status: "running",
      lifecycle: "shared",
      command: "pnpm dev",
      cwd: worktreePath,
      provider: "local_process",
      healthStatus: "healthy",
    });
  }

  function insertActiveCodexCoder(agentId: string, companyId: string) {
    return db.insert(agents).values({
      id: agentId,
      companyId,
      name: "Codex Coder",
      role: "engineer",
      status: "active",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    });
  }

  async function seedTerminalWorkspace(options: {
    mergedPr?: boolean;
    activeRun?: boolean;
    childStatus?: "done" | "todo";
  } = {}) {
    const companyId = randomUUID();
    const projectId = randomUUID();
    const executionWorkspaceId = randomUUID();
    const sourceIssueId = randomUUID();
    const issuePrefix = `P${companyId.slice(0, 8).toUpperCase()}`;
    const identifier = `${issuePrefix}-1`;
    const repoRoot = await createTempRepo();
    const worktreePath = path.join(repoRoot, ".paperclip", "worktrees", "PAP-16015-delivery");
    await fs.mkdir(path.dirname(worktreePath), { recursive: true });
    tempDirs.add(repoRoot);
    tempDirs.add(worktreePath);
    await runGit(repoRoot, ["branch", "PAP-16015-delivery"]);
    await runGit(repoRoot, ["worktree", "add", worktreePath, "PAP-16015-delivery"]);
    await fs.writeFile(path.join(worktreePath, "delivered.txt"), "delivered\n", "utf8");
    await runGit(worktreePath, ["add", "delivered.txt"]);
    await runGit(worktreePath, ["commit", "-m", "Delivered change"]);
    const headSha = await readGit(worktreePath, ["rev-parse", "HEAD"]);
    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix,
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(projects).values({
      id: projectId,
      companyId,
      name: "Terminal workspaces",
      status: "in_progress",
    });
    await db.insert(executionWorkspaces).values({
      id: executionWorkspaceId,
      companyId,
      projectId,
      mode: "isolated_workspace",
      strategyType: "git_worktree",
      name: identifier,
      status: "active",
      cwd: worktreePath,
      providerRef: worktreePath,
      providerType: "git_worktree",
      repoUrl: "https://github.com/paperclipai/paperclip.git",
      baseRef: "main",
      branchName: "PAP-16015-delivery",
      metadata: { createdByRuntime: true, gitBranchOwnershipVersion: 1 },
    });
    await db.insert(issues).values({
      id: sourceIssueId,
      companyId,
      projectId,
      identifier,
      title: "Delivered source issue",
      status: "done",
      priority: "medium",
      executionWorkspaceId,
    });
    await db
      .update(executionWorkspaces)
      // Keep delivery eligibility independent of the sweep's JavaScript clock
      // boundary; database defaultNow() can be a few microseconds newer.
      .set({ sourceIssueId, updatedAt: new Date("2020-01-01T00:00:00Z") })
      .where(eq(executionWorkspaces.id, executionWorkspaceId));
    if (options.childStatus) {
      await db.insert(issues).values({
        id: randomUUID(),
        companyId,
        projectId,
        parentId: sourceIssueId,
        title: "Descendant",
        status: options.childStatus,
        priority: "medium",
      });
    }
    if (options.mergedPr) {
      await db.insert(issueWorkProducts).values({
        companyId,
        issueId: sourceIssueId,
        executionWorkspaceId,
        type: "pull_request",
        provider: "github",
        title: "Delivered PR",
        url: "https://github.com/paperclipai/paperclip/pull/10623",
        status: "merged",
      });
    }
    pullRequestDetailsByKey.set(`${companyId}:10623`, {
      state: "merged",
      headRef: "PAP-16015-delivery",
      headSha,
    });
    pullRequestDetailsByKey.set(`${companyId}:10624`, {
      state: "merged",
      headRef: "unrelated-delivery",
      headSha,
    });
    pullRequestDetailsByKey.set(`${companyId}:10625`, {
      state: "merged",
      headRef: "descendant-delivery",
      headSha,
    });
    if (options.activeRun) {
      const agentId = randomUUID();
      const runId = randomUUID();
      await db.insert(agents).values({
        id: agentId,
        companyId,
        name: "Coder",
        role: "engineer",
        status: "active",
        adapterType: "codex_local",
        adapterConfig: {},
        runtimeConfig: {},
        permissions: {},
      });
      await db.insert(heartbeatRuns).values({
        id: runId,
        companyId,
        agentId,
        status: "running",
      });
      await db.update(issues).set({ checkoutRunId: runId }).where(eq(issues.id, sourceIssueId));
    }
    return { companyId, projectId, executionWorkspaceId, sourceIssueId, identifier, repoRoot, worktreePath, headSha };
  }

  it("skips nonterminal trees, cooldowns, and active runs without a Git scan", async () => {
    await seedTerminalWorkspace({ childStatus: "todo" });
    const recent = await seedTerminalWorkspace({ mergedPr: true });
    const running = await seedTerminalWorkspace({ activeRun: true });
    await db.update(issues).set({ completedAt: new Date("2020-01-01") }).where(eq(issues.id, running.sourceIssueId));
    await db.update(issues).set({ completedAt: new Date() }).where(eq(issues.id, recent.sourceIssueId));
    const service = executionWorkspaceService(db, { workspaceReaperCooldownDays: 7 });
    const scan = vi.spyOn(workspaceGitOperationScheduler, "run");
    try {
      expect(await service.sweepTerminalWorkspaces()).toMatchObject({
        archived: 0, skippedNonTerminalTree: 1, skippedCooldown: 1, skippedActiveRun: 1,
      });
      expect(scan).not.toHaveBeenCalled();
    } finally { scan.mockRestore(); }
  });

  it("derives cooldown deadlines from the full company-scoped terminal tree", async () => {
    const seed = await seedTerminalWorkspace({ childStatus: "done" });
    const [child] = await db.select().from(issues).where(eq(issues.parentId, seed.sourceIssueId));
    const sourceDone = new Date("2026-01-01T00:00:00Z"), childCancelled = new Date("2026-01-02T00:00:00Z");
    await db.update(issues).set({ completedAt: sourceDone }).where(eq(issues.id, seed.sourceIssueId));
    await db.update(issues).set({ status: "cancelled", cancelledAt: childCancelled }).where(eq(issues.id, child!.id));
    const unrelated = await seedTerminalWorkspace();
    await db.update(issues).set({ parentId: seed.sourceIssueId, status: "todo" }).where(eq(issues.id, unrelated.sourceIssueId));
    const service = executionWorkspaceService(db, {
      workspaceReaperCooldownDays: 7, now: () => new Date("2026-01-03T00:00:00Z"),
    });
    await service.sweepTerminalWorkspaces();
    const select = vi.spyOn(db, "select");
    try {
      expect(await service.nextTerminalWorkspaceSweepAt()).toBe(childCancelled.getTime() + 7 * 86_400_000);
      expect(await service.nextTerminalWorkspaceSweepAt()).toBe(childCancelled.getTime() + 7 * 86_400_000);
      expect(select).not.toHaveBeenCalled();
    } finally { select.mockRestore(); }
    await db.update(issues).set({ status: "todo" }).where(eq(issues.id, child!.id));
    await service.sweepTerminalWorkspaces();
    expect(await service.nextTerminalWorkspaceSweepAt()).toBeNull();
    await db.update(issues).set({ status: "done", completedAt: null, updatedAt: sourceDone }).where(eq(issues.id, child!.id));
    await service.sweepTerminalWorkspaces();
    expect(await service.nextTerminalWorkspaceSweepAt()).toBe(sourceDone.getTime() + 7 * 86_400_000);
  });

  it("checks current Git state before removal after a metadata read", async () => {
    const seed = await seedTerminalWorkspace({ mergedPr: true });
    await svc.getById(seed.executionWorkspaceId);
    await fs.writeFile(path.join(seed.worktreePath, "unsaved.txt"), "keep this work\n");
    // Fork: a dirty worktree fails the cleanup preflight, so the row moves to cleanup_failed and nothing is deleted.
    expect(await svc.sweepTerminalWorkspaces()).toMatchObject({ archived: 0, cleanupFailed: 1 });
    expect(await fs.readFile(path.join(seed.worktreePath, "unsaved.txt"), "utf8")).toBe("keep this work\n");
  });

  it("shares compatible Git inspections within a batch while keeping branch and company decisions separate", async () => {
    const first = await seedTerminalWorkspace();
    const otherCompany = await seedTerminalWorkspace();
    const [original] = await db.select().from(executionWorkspaces)
      .where(eq(executionWorkspaces.id, first.executionWorkspaceId));
    await db.insert(executionWorkspaces).values([
      { ...original!, id: randomUUID(), name: "Same directory", updatedAt: new Date("2020-01-01") },
      { ...original!, id: randomUUID(), name: "Different base", baseRef: "other-base", updatedAt: new Date("2020-01-01") },
    ]);
    await db.update(executionWorkspaces).set({
      cwd: first.worktreePath,
      providerRef: first.worktreePath,
      branchName: original!.branchName,
      baseRef: original!.baseRef,
    }).where(eq(executionWorkspaces.id, otherCompany.executionWorkspaceId));
    const service = executionWorkspaceService(db, { workspaceReaperCooldownDays: 0 });
    const scan = vi.spyOn(workspaceGitOperationScheduler, "run");
    const select = vi.spyOn(db, "select");
    try {
      expect(await service.sweepTerminalWorkspaces()).toMatchObject({ checked: 4, archived: 0 });
      expect(scan.mock.calls.filter(([input]) => input.operation === "execution_workspaces.close_readiness_status"))
        .toHaveLength(3);
      expect(select.mock.calls.filter(([fields]) => fields && "completedAt" in fields && "cancelledAt" in fields))
        // Batched page tree read replaces per-workspace tree queries.
        .toHaveLength(1);
    } finally {
      scan.mockRestore();
      select.mockRestore();
    }
  });

  it("backs off unchanged terminal candidates while unrelated commits wake the worker", async () => {
    await seedTerminalWorkspace();
    let clock = Date.now();
    const service = executionWorkspaceService(db, {
      workspaceReaperCooldownDays: 0, terminalWorkspaceInspectionBackoffMs: 300_000,
      now: () => new Date(clock),
    });
    const scan = vi.spyOn(workspaceGitOperationScheduler, "run");
    try {
      expect(await service.sweepTerminalWorkspaces()).toMatchObject({ archived: 0, skippedUndelivered: 1 });
      const initial = scan.mock.calls.length;
      expect(initial).toBeGreaterThan(0);
      service.terminalWorkspaceWorkSettled(new Set(["issue:unrelated"]));
      expect(await service.sweepTerminalWorkspaces()).toMatchObject({ skippedBackoff: 1 });
      expect(scan).toHaveBeenCalledTimes(initial);
      clock += 240_000;
      expect(await service.nextTerminalWorkspaceSweepAt()).toBe(clock + 60_000);
      clock += 60_000;
      await service.sweepTerminalWorkspaces();
      expect(scan).toHaveBeenCalledTimes(initial * 2);
    } finally { scan.mockRestore(); }
  });

  it("invalidates a candidate backoff after its real PR producer commits", async () => {
    const seed = await seedTerminalWorkspace();
    // Fork: the first sweep runs as a dry run (deletion switch off), because a live sweep
    // marks an undelivered workspace cleanup_failed and removes it from the candidates.
    let deleteEnabled = false;
    const service = executionWorkspaceService(db, {
      get workspaceReaperDeleteEnabled() { return deleteEnabled; },
      workspaceReaperCooldownDays: 0, terminalWorkspaceInspectionBackoffMs: 300_000,
      resolvePullRequestDetails: async () => ({ state: "merged", headRef: "PAP-16015-delivery", headSha: seed.headSha }),
    });
    expect(await service.sweepTerminalWorkspaces()).toMatchObject({ archived: 0, skippedUndelivered: 1 });
    deleteEnabled = true;
    const unsubscribe = subscribeDatabaseWork(db, DELIVERY_QUEUES.terminalWorkspaces, (event, hints) => {
      if (event === "settled") service.terminalWorkspaceWorkSettled(hints);
    });
    try {
      await workProductService(db).createForIssue(seed.sourceIssueId, seed.companyId, {
        type: "pull_request", provider: "github", title: "PR", status: "merged",
        url: "https://github.com/paperclipai/paperclip/pull/10623", executionWorkspaceId: seed.executionWorkspaceId,
      });
      expect(await service.sweepTerminalWorkspaces()).toMatchObject({ archived: 1 });
      await expect(fs.access(seed.worktreePath)).rejects.toMatchObject({ code: "ENOENT" });
    } finally { unsubscribe(); }
  });

  it("rescans committed changes that arrive behind a bounded recovery cursor", async () => {
    const seed = await seedTerminalWorkspace();
    // Fork: the first sweep runs as a dry run (deletion switch off), because a live sweep
    // marks an undelivered workspace cleanup_failed and removes it from the candidates.
    let deleteEnabled = false;
    const service = executionWorkspaceService(db, {
      get workspaceReaperDeleteEnabled() { return deleteEnabled; },
      workspaceReaperCooldownDays: 0,
      resolvePullRequestDetails: async () => ({ state: "merged", headRef: "PAP-16015-delivery", headSha: seed.headSha }),
    });
    expect(await service.sweepTerminalWorkspaces(1)).toMatchObject({ checked: 1, skippedUndelivered: 1 });
    deleteEnabled = true;
    await workProductService(db).createForIssue(seed.sourceIssueId, seed.companyId, {
      type: "pull_request", provider: "github", title: "PR", status: "merged",
      url: "https://github.com/paperclipai/paperclip/pull/10623",
    });
    service.terminalWorkspaceWorkSettled(new Set([`issue:${seed.sourceIssueId}`]));
    expect(await service.sweepTerminalWorkspaces(1)).toMatchObject({ checked: 0 });
    expect(service.hasTerminalWorkspaceSweepContinuation()).toBe(true);
    expect(await service.sweepTerminalWorkspaces(2)).toMatchObject({ checked: 1, archived: 1 });
    expect(service.hasTerminalWorkspaceSweepContinuation()).toBe(false);
    expect(await service.nextTerminalWorkspaceSweepAt()).toBeNull();
  });

  it("inspects only the workspaces a hint reaches, however many trees stay open", async () => {
    const open = [await seedTerminalWorkspace({ childStatus: "todo" }), await seedTerminalWorkspace({ childStatus: "todo" }),
      await seedTerminalWorkspace({ childStatus: "todo" })];
    const seed = await seedTerminalWorkspace({ mergedPr: true, childStatus: "done" });
    const [child] = await db.select().from(issues).where(eq(issues.parentId, seed.sourceIssueId));
    const service = executionWorkspaceService(db, {
      workspaceReaperDeleteEnabled: true, // Fork: deletion/archive is gated on the reaper switch.
      workspaceReaperCooldownDays: 0,
      resolvePullRequestDetails: async () => ({ state: "merged", headRef: "PAP-16015-delivery", headSha: seed.headSha }),
    });
    const original = db.select.bind(db);
    let treeReads = 0;
    const select = vi.spyOn(db, "select").mockImplementation(((fields: any) => {
      if (fields?.completedAt && fields?.cancelledAt) treeReads += 1;
      return original(fields);
    }) as typeof db.select);
    try {
      expect(await service.sweepTerminalWorkspaces(50, undefined, { targets: { workspaceIds: [], issueIds: [child!.id] } }))
        .toMatchObject({ checked: 1, archived: 1 });
      expect(treeReads).toBe(1);
      expect(await service.sweepTerminalWorkspaces(50, undefined, {
        targets: { workspaceIds: [open[0]!.executionWorkspaceId], issueIds: [] } })).toMatchObject({ checked: 1, skippedNonTerminalTree: 1 });
      expect(treeReads).toBe(2);
    } finally { select.mockRestore(); }
  });

  it("hints the former parent and workspace when a task moves or is removed", async () => {
    const seed = await seedTerminalWorkspace({ childStatus: "todo" });
    const [child] = await db.select().from(issues).where(eq(issues.parentId, seed.sourceIssueId));
    await db.update(issues).set({ executionWorkspaceId: seed.executionWorkspaceId }).where(eq(issues.id, child!.id));
    const hints: string[] = [];
    const unsubscribe = subscribeDatabaseWork(db, DELIVERY_QUEUES.terminalWorkspaces, (event, values) => {
      if (event === "settled") hints.push(...values ?? []);
    });
    try {
      await issueService(db).update(child!.id, { parentId: null });
      expect(hints).toEqual(expect.arrayContaining([`issue:${child!.id}`, `issue:${seed.sourceIssueId}`]));
      await db.update(issues).set({ parentId: seed.sourceIssueId }).where(eq(issues.id, child!.id));
      hints.length = 0;
      await issueService(db).remove(child!.id);
      expect(hints).toEqual(expect.arrayContaining([`issue:${child!.id}`, `issue:${seed.sourceIssueId}`,
        `workspace:${seed.executionWorkspaceId}`]));
    } finally { unsubscribe(); }
  });

  it("retries unread rows from a failed full page before it can park recovery", async () => {
    const seed = await seedTerminalWorkspace({ mergedPr: true });
    await seedTerminalWorkspace({ childStatus: "todo" });
    await db.update(executionWorkspaces).set({ updatedAt: new Date("2019-01-01") })
      .where(eq(executionWorkspaces.id, seed.executionWorkspaceId));
    const service = executionWorkspaceService(db, {
      workspaceReaperDeleteEnabled: true, // Fork: deletion/archive is gated on the reaper switch.
      workspaceReaperCooldownDays: 0,
      resolvePullRequestDetails: async () => ({ state: "merged", headRef: "PAP-16015-delivery", headSha: seed.headSha }),
    });
    const original = db.select.bind(db);
    let fail = true;
    const select = vi.spyOn(db, "select").mockImplementation(((fields: any) => {
      if (fail && fields?.completedAt && fields?.cancelledAt) {
        fail = false;
        throw new Error("task tree read failed");
      }
      return original(fields);
    }) as typeof db.select);
    try {
      await expect(service.sweepTerminalWorkspaces(1)).rejects.toThrow("task tree read failed");
      expect(service.hasTerminalWorkspaceSweepContinuation()).toBe(true);
      expect(await service.sweepTerminalWorkspaces(1)).toMatchObject({ checked: 1, archived: 1 });
      expect(await service.sweepTerminalWorkspaces(1)).toMatchObject({ checked: 1, skippedNonTerminalTree: 1 });
      expect(await service.sweepTerminalWorkspaces(1)).toMatchObject({ checked: 0 });
      expect(service.hasTerminalWorkspaceSweepContinuation()).toBe(false);
      expect(await service.nextTerminalWorkspaceSweepAt()).toBeNull();
      await expect(fs.access(seed.worktreePath)).rejects.toMatchObject({ code: "ENOENT" });
    } finally { select.mockRestore(); }
  });

  it("signals real issue producers before writes and waits for the outer transaction", async () => {
    const seed = await seedTerminalWorkspace();
    const events: string[] = [];
    const unsubscribe = subscribeDatabaseWork(db, DELIVERY_QUEUES.terminalWorkspaces, event => events.push(event));
    try {
      await db.transaction(async tx => {
        await issueService(db).update(seed.sourceIssueId, { status: "cancelled" }, tx);
        expect(events).toEqual(["intent"]);
        expect(databaseWorkPending(db, DELIVERY_QUEUES.terminalWorkspaces)).toBe(true);
        const [outside] = await db.select().from(issues).where(eq(issues.id, seed.sourceIssueId));
        expect(outside?.status).toBe("done");
      });
      expect(events).toEqual(["intent", "settled"]);
      expect(databaseWorkPending(db, DELIVERY_QUEUES.terminalWorkspaces)).toBe(false);
      await workProductService(db).createForIssue(seed.sourceIssueId, seed.companyId, {
        type: "pull_request", provider: "github", title: "PR", status: "merged", url: "https://github.com/paperclipai/paperclip/pull/10623",
      });
      expect(events.slice(-2)).toEqual(["intent", "settled"]);
      await svc.update(seed.executionWorkspaceId, { status: "idle" });
      expect(events).toHaveLength(6);
    } finally { unsubscribe(); }
  });

  it("reports a squash cross-branch delivery as merged_via_pr and suppresses the ancestry warning", async () => {
    const seeded = await seedTerminalWorkspace();
    await db.update(executionWorkspaces).set({
      cwd: seeded.worktreePath,
      providerRef: seeded.worktreePath,
      providerType: "git_worktree",
      baseRef: "main",
      repoUrl: "https://github.com/paperclipai/paperclip.git",
      branchName: "PAP-16015-delivery",
    }).where(eq(executionWorkspaces.id, seeded.executionWorkspaceId));
    await db.insert(issueWorkProducts).values({
      companyId: seeded.companyId,
      issueId: seeded.sourceIssueId,
      type: "pull_request",
      provider: "github",
      title: "Cross-branch delivery",
      url: "https://github.com/paperclipai/paperclip/pull/10623",
      status: "merged",
    });

    const readiness = await svc.getCloseReadiness(seeded.executionWorkspaceId);

    expect(readiness?.deliveryState).toBe("merged_via_pr");
    expect(readiness?.git?.isMergedIntoBase).toBe(false);
    expect(readiness?.warnings).not.toContain(
      "This workspace is 1 commit ahead of main and is not merged.",
    );

    const sweep = await svc.sweepTerminalWorkspaces();
    const archived = await db
      .select({
        status: executionWorkspaces.status,
        cleanupEligibleAt: executionWorkspaces.cleanupEligibleAt,
        cleanupReason: executionWorkspaces.cleanupReason,
      })
      .from(executionWorkspaces)
      .where(eq(executionWorkspaces.id, seeded.executionWorkspaceId))
      .then((rows) => rows[0]);

    expect(archived?.cleanupReason).toBe("issue_terminal");
    expect(sweep.archived).toBe(1);
    expect(archived).toMatchObject({ status: "archived", cleanupReason: "issue_terminal" });
    expect(archived?.cleanupEligibleAt).toBeInstanceOf(Date);
  }, 20_000);

  describe("delivery reads after a pooled disconnect", () => {
    const issueTreeFields = "id,status,completedAt,cancelledAt,updatedAt";
    const pullRequestProductFields = "id,url,externalId,title,summary,metadata";

    function disconnected() {
      return new Error("Failed query", {
        cause: Object.assign(new Error("write CONNECTION_CLOSED"), { code: "CONNECTION_CLOSED" }),
      });
    }

    // Fails the first `failuresPerRead` awaits of each delivery read, like a
    // stale pooled socket, and counts every attempt by projection. Each
    // attempt builds a fresh query, so recovery must rebuild the read.
    function flakyDeliveryDb(failuresPerRead: number) {
      const attempts = new Map<string, number>();
      const errors: Error[] = [];
      function failingQuery<T extends object>(query: T, key: string): T {
        return new Proxy(query, {
          get(target, prop, receiver) {
            const value = Reflect.get(target, prop, target);
            if (typeof value !== "function") return value;
            if (prop === "then") {
              return (resolve: (rows: unknown) => unknown, reject: (error: unknown) => unknown) => {
                const attempt = attempts.get(key) ?? 0;
                attempts.set(key, attempt + 1);
                if (attempt >= failuresPerRead) return value.call(target, resolve, reject);
                const error = disconnected();
                errors.push(error);
                return Promise.reject(error).then(resolve, reject);
              };
            }
            return (...args: unknown[]) => {
              const result = value.apply(target, args);
              return result === target ? receiver : result;
            };
          },
        });
      }
      const flaky = new Proxy(db, {
        get(target, prop, receiver) {
          if (prop !== "select") return Reflect.get(target, prop, receiver);
          return (fields?: Record<string, unknown>) => {
            const builder = target.select(fields as never);
            const key = fields ? Object.keys(fields).join(",") : "";
            if (key !== issueTreeFields && key !== pullRequestProductFields) return builder;
            return new Proxy(builder, {
              get(inner, builderProp) {
                const value = Reflect.get(inner, builderProp, inner);
                if (builderProp !== "from" || typeof value !== "function") return value;
                return (...args: unknown[]) => failingQuery(value.apply(inner, args) as object, key);
              },
            });
          };
        },
      });
      return { db: flaky, attempts, errors };
    }

    function serviceFor(flakyDb: typeof db) {
      return executionWorkspaceService(flakyDb, {
        resolvePullRequestDetails: vi.fn(async (companyId, reference) =>
          pullRequestDetailsByKey.get(`${companyId}:${reference.number}`)
          ?? { state: "unknown" as const, headRef: null, headSha: null }
        ),
        workspaceReaperCooldownDays: 0,
      });
    }

    it("rebuilds the issue tree and pull request reads in close readiness", async () => {
      const seeded = await seedTerminalWorkspace({ mergedPr: true });
      const expected = await svc.getCloseReadiness(seeded.executionWorkspaceId);
      const flaky = flakyDeliveryDb(1);

      const readiness = await serviceFor(flaky.db).getCloseReadiness(seeded.executionWorkspaceId);

      expect(readiness).toEqual(expected);
      expect(readiness?.deliveryState).toBe("merged_via_pr");
      expect(flaky.errors).toHaveLength(2);
      expect(flaky.attempts.get(issueTreeFields)).toBe(2);
      expect(flaky.attempts.get(pullRequestProductFields)).toBe(2);
    }, 20_000);

    it("propagates a persistent disconnect after three issue tree attempts", async () => {
      const seeded = await seedTerminalWorkspace({ mergedPr: true });
      const flaky = flakyDeliveryDb(3);

      const failure = await serviceFor(flaky.db).getCloseReadiness(seeded.executionWorkspaceId)
        .then(() => null, (error: unknown) => error);
      expect(flaky.errors).toHaveLength(3);
      expect(failure).toBe(flaky.errors[2]);
      expect(flaky.attempts.get(issueTreeFields)).toBe(3);
      expect(flaky.attempts.get(pullRequestProductFields)).toBeUndefined();
    }, 20_000);
  });

  async function seedAncestryTerminalWorkspace(overrides: { updatedAt?: Date } = {}) {
    // Build a worktree whose HEAD equals the base ref, so HEAD is an ancestor
    // of the base. This workspace landed by ancestry and carries no tracked
    // pull request, so delivery derives to merged_by_ancestry.
    const repoRoot = await createTempRepo();
    tempDirs.add(repoRoot);
    const worktreePath = path.join(repoRoot, ".paperclip", "worktrees", `ancestry-${randomUUID()}`);
    await fs.mkdir(path.dirname(worktreePath), { recursive: true });
    tempDirs.add(worktreePath);
    const branchName = `ancestry-${randomUUID().slice(0, 8)}`;
    await runGit(repoRoot, ["branch", branchName]);
    await runGit(repoRoot, ["worktree", "add", worktreePath, branchName]);

    const companyId = randomUUID();
    const projectId = randomUUID();
    const executionWorkspaceId = randomUUID();
    const sourceIssueId = randomUUID();
    const issuePrefix = `P${companyId.slice(0, 8).toUpperCase()}`;
    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix,
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(projects).values({
      id: projectId,
      companyId,
      name: "Ancestry delivery",
      status: "in_progress",
    });
    await db.insert(executionWorkspaces).values({
      id: executionWorkspaceId,
      companyId,
      projectId,
      mode: "isolated_workspace",
      strategyType: "git_worktree",
      name: `${issuePrefix}-1`,
      status: "active",
      cwd: worktreePath,
      providerRef: worktreePath,
      providerType: "git_worktree",
      repoUrl: "https://github.com/paperclipai/paperclip.git",
      baseRef: "main",
      branchName,
      metadata: { createdByRuntime: true, gitBranchOwnershipVersion: 1 },
    });
    await db.insert(issues).values({
      id: sourceIssueId,
      companyId,
      projectId,
      identifier: `${issuePrefix}-1`,
      title: "Delivered by ancestry",
      status: "done",
      priority: "medium",
      executionWorkspaceId,
    });
    await db
      .update(executionWorkspaces)
      .set({ sourceIssueId, ...(overrides.updatedAt ? { updatedAt: overrides.updatedAt } : {}) })
      .where(eq(executionWorkspaces.id, executionWorkspaceId));
    return { companyId, projectId, executionWorkspaceId, sourceIssueId, worktreePath };
  }

  it("archives a terminal workspace delivered by ancestry with no pull request", async () => {
    const seeded = await seedAncestryTerminalWorkspace();

    const readiness = await svc.getCloseReadiness(seeded.executionWorkspaceId);
    expect(readiness?.deliveryState).toBe("merged_by_ancestry");
    expect(readiness?.blockingReasons).toEqual([]);

    const sweep = await svc.sweepTerminalWorkspaces();
    const [workspace] = await db
      .select({ status: executionWorkspaces.status, cleanupReason: executionWorkspaces.cleanupReason })
      .from(executionWorkspaces)
      .where(eq(executionWorkspaces.id, seeded.executionWorkspaceId));

    expect(workspace?.cleanupReason).toBe("issue_terminal");
    expect(sweep).toMatchObject({ archived: 1, cleanupFailed: 0 });
    expect(workspace).toMatchObject({ status: "archived", cleanupReason: "issue_terminal" });
  }, 20_000);

  async function readReaperWorkspace(id: string) {
    const [row] = await db.select().from(executionWorkspaces).where(eq(executionWorkspaces.id, id));
    return row;
  }

  it("removes the branch by tip despite a stale upstream when origin/main contains HEAD", async () => {
    const seeded = await seedAncestryTerminalWorkspace();
    const row = await readReaperWorkspace(seeded.executionWorkspaceId);
    const repoRoot = path.resolve(seeded.worktreePath, "../../..");
    await runGit(seeded.worktreePath, ["push", "-u", "origin", row.branchName!]);
    await fs.writeFile(path.join(seeded.worktreePath, "published.txt"), "delivered\n");
    await runGit(seeded.worktreePath, ["add", "published.txt"]);
    await runGit(seeded.worktreePath, ["commit", "-m", "Published delivery"]);
    const head = await readGit(seeded.worktreePath, ["rev-parse", "HEAD"]);
    await runGit(repoRoot, ["merge", "--ff-only", row.branchName!]);
    await runGit(repoRoot, ["push", "origin", "main"]);
    expect(await readGit(repoRoot, ["rev-parse", `refs/remotes/origin/${row.branchName}`])).not.toBe(head);

    expect(await svc.sweepTerminalWorkspaces()).toMatchObject({ archived: 1, cleanupFailed: 0 });
    expect(await readGit(repoRoot, ["branch", "--list", row.branchName!])).toBeNull();
    await expect(fs.access(seeded.worktreePath)).rejects.toThrow();
  });

  it("retains an unpublished branch even when local main contains its tip", async () => {
    const seeded = await seedAncestryTerminalWorkspace();
    const row = await readReaperWorkspace(seeded.executionWorkspaceId);
    const repoRoot = path.resolve(seeded.worktreePath, "../../..");
    await fs.writeFile(path.join(seeded.worktreePath, "unpublished.txt"), "not pushed\n");
    await runGit(seeded.worktreePath, ["add", "unpublished.txt"]);
    await runGit(seeded.worktreePath, ["commit", "-m", "Local-only delivery"]);
    const head = await readGit(seeded.worktreePath, ["rev-parse", "HEAD"]);
    await runGit(repoRoot, ["merge", "--ff-only", row.branchName!]);

    expect(await svc.sweepTerminalWorkspaces()).toMatchObject({ archived: 0, cleanupFailed: 1 });
    expect(await readGit(repoRoot, ["rev-parse", `refs/heads/${row.branchName}`])).toBe(head);
    await expect(fs.access(seeded.worktreePath)).resolves.toBeUndefined();
  });

  it.each([false, true])("prunes regenerable directories with dirty=%s while preserving code", async (dirty) => {
    const seeded = await seedAncestryTerminalWorkspace();
    const exclude = await readGit(seeded.worktreePath, ["rev-parse", "--git-path", "info/exclude"]);
    const excludePath = path.resolve(seeded.worktreePath, exclude!);
    await fs.mkdir(path.dirname(excludePath), { recursive: true });
    const directories = [".venv", "node_modules", ".tokensave", "coverage"];
    await fs.appendFile(excludePath, `\n${directories.map((name) => `${name}/`).join("\n")}\n`);
    for (const directory of directories) {
      await fs.mkdir(path.join(seeded.worktreePath, directory));
      await fs.writeFile(path.join(seeded.worktreePath, directory, "cache"), "regenerable\n");
    }
    if (dirty) await fs.writeFile(path.join(seeded.worktreePath, "README.md"), "keep local code\n");

    expect(await svc.sweepTerminalWorkspaces()).toMatchObject({ archived: dirty ? 0 : 1, cleanupFailed: dirty ? 1 : 0 });
    for (const directory of directories) await expect(fs.access(path.join(seeded.worktreePath, directory))).rejects.toThrow();
    if (dirty) {
      await expect(fs.readFile(path.join(seeded.worktreePath, "README.md"), "utf8")).resolves.toBe("keep local code\n");
      expect((await readReaperWorkspace(seeded.executionWorkspaceId)).status).toBe("cleanup_failed");
    } else {
      await expect(fs.access(seeded.worktreePath)).rejects.toThrow();
    }
  });

  it("retains the branch when its registered worktree is missing", async () => {
    const seeded = await seedAncestryTerminalWorkspace();
    const row = await readReaperWorkspace(seeded.executionWorkspaceId);
    const repoRoot = path.resolve(seeded.worktreePath, "../../..");
    const head = await readGit(repoRoot, ["rev-parse", `refs/heads/${row.branchName}`]);
    await fs.rm(seeded.worktreePath, { recursive: true });

    expect(await svc.sweepTerminalWorkspaces()).toMatchObject({ archived: 0, cleanupFailed: 1 });
    expect((await readReaperWorkspace(row.id)).status).toBe("cleanup_failed");
    expect(await readGit(repoRoot, ["rev-parse", `refs/heads/${row.branchName}`])).toBe(head);
  });

  it("keeps inspection errors non-destructive when deletion is disabled", async () => {
    const seeded = await seedAncestryTerminalWorkspace();
    const service = executionWorkspaceService(db, {
      inspectExternalWorkspaceUse: async () => { throw new Error("inspection unavailable"); },
    });

    expect(await service.sweepTerminalWorkspaces()).toMatchObject({ archived: 0, cleanupFailed: 0 });
    expect(await readReaperWorkspace(seeded.executionWorkspaceId)).toMatchObject({ status: "active", closedAt: null, cleanupReason: null, cleanupEligibleAt: null });
    await expect(fs.access(seeded.worktreePath)).resolves.toBeUndefined();
  });

  it("restores an active workspace when external use starts at the final cleanup fence", async () => {
    const seeded = await seedTerminalWorkspace({ mergedPr: true });
    let busy = false;
    const service = executionWorkspaceService(db, {
      workspaceReaperDeleteEnabled: true,
      inspectExternalWorkspaceUse: async () => ({ busy, reason: busy ? "External process started" : null }),
      resolvePullRequestDetails: async (companyId, reference) =>
        pullRequestDetailsByKey.get(`${companyId}:${reference.number}`)
        ?? { state: "unknown", headRef: null, headSha: null },
      beforeTerminalWorkspaceCleanup: async () => { busy = true; },
    });

    expect(await service.sweepTerminalWorkspaces()).toMatchObject({ archived: 0, cleanupFailed: 0, skippedDeferred: 1 });
    expect(busy).toBe(true);
    expect(await readReaperWorkspace(seeded.executionWorkspaceId)).toMatchObject({ status: "active", closedAt: null });
    await expect(fs.access(seeded.worktreePath)).resolves.toBeUndefined();
    expect(await readGit(seeded.repoRoot, ["rev-parse", "refs/heads/PAP-16015-delivery"])).toBe(seeded.headSha);
  });

  it("defaults to eligibility-only without removing the tree or branch", async () => {
    const seeded = await seedAncestryTerminalWorkspace();
    const service = executionWorkspaceService(db, {
      inspectExternalWorkspaceUse: async () => ({ busy: false, reason: null }),
    });

    const sweep = await service.sweepTerminalWorkspaces();
    const row = await readReaperWorkspace(seeded.executionWorkspaceId);

    expect(sweep).toMatchObject({ archived: 0, cleanupFailed: 0 });
    expect(row).toMatchObject({ status: "active", closedAt: null, cleanupReason: "issue_terminal", cleanupEligibleAt: expect.any(Date) });
    await expect(fs.access(seeded.worktreePath)).resolves.toBeUndefined();
    expect(await readGit(seeded.worktreePath, ["rev-parse", `refs/heads/${row.branchName}`])).toBeTruthy();
  });

  async function snapshotReaperRows() {
    const rows = await db.select().from(executionWorkspaces).orderBy(executionWorkspaces.id);
    return JSON.stringify(rows);
  }

  async function countActivity() {
    const [row] = await db.select({ count: sql<number>`count(*)::int` }).from(activityLog);
    return row?.count ?? 0;
  }

  async function ignoreInWorktrees(worktreePath: string, pattern: string) {
    const repoRoot = path.resolve(worktreePath, "../../..");
    const excludePath = path.join(repoRoot, ".git", "info", "exclude");
    await fs.mkdir(path.dirname(excludePath), { recursive: true });
    await fs.appendFile(excludePath, `${pattern}\n`, "utf8");
  }

  function reaperService(options: {
    deleteEnabled: boolean;
    inspect?: (workspacePath: string) => Promise<{ busy: boolean; reason: string | null }>;
  }) {
    return executionWorkspaceService(db, {
      workspaceReaperDeleteEnabled: options.deleteEnabled,
      workspaceReaperCooldownDays: 0,
      inspectExternalWorkspaceUse: options.inspect ?? (async () => ({ busy: false, reason: null })),
    });
  }

  it("fails a non-owned local_fs workspace once without any git or external-use inspection", async () => {
    const seeded = await seedAncestryTerminalWorkspace();
    await db.update(executionWorkspaces)
      .set({ providerType: "local_fs", metadata: { createdByRuntime: true } })
      .where(eq(executionWorkspaces.id, seeded.executionWorkspaceId));
    const inspectExternal = vi.fn(async () => ({ busy: false, reason: null }));
    const inspectGit = vi.fn(async () => ({ git: null, warnings: [] as string[], statusInspectionSucceeded: true }));
    const service = executionWorkspaceService(db, {
      workspaceReaperDeleteEnabled: true,
      workspaceReaperCooldownDays: 0,
      inspectExternalWorkspaceUse: inspectExternal,
      inspectGitCloseReadiness: inspectGit,
    });
    const gitSpy = vi.spyOn(workspaceGitOperationScheduler, "run");

    try {
      expect(await service.sweepTerminalWorkspaces()).toMatchObject({ archived: 0, cleanupFailed: 1, skippedDeferred: 0, skippedReopened: 0 });
      const failed = await readReaperWorkspace(seeded.executionWorkspaceId);
      expect(failed).toMatchObject({ status: "cleanup_failed", cleanupReason: "Workspace was not created by the runtime as a git worktree" });
      expect(inspectExternal).not.toHaveBeenCalled();
      expect(inspectGit).not.toHaveBeenCalled();
      expect(gitSpy).not.toHaveBeenCalled();

      expect(await service.sweepTerminalWorkspaces()).toMatchObject({ checked: 0, cleanupFailed: 0, skippedDeferred: 0 });
      expect(await readReaperWorkspace(seeded.executionWorkspaceId)).toMatchObject({ status: "cleanup_failed", cleanupReason: failed.cleanupReason });
      expect(inspectExternal).not.toHaveBeenCalled();
      await expect(fs.access(seeded.worktreePath)).resolves.toBeUndefined();
    } finally {
      gitSpy.mockRestore();
    }
  });

  it("defers without writes when the external-use inspector throws", async () => {
    const seeded = await seedAncestryTerminalWorkspace();
    const service = reaperService({
      deleteEnabled: true,
      inspect: async () => { throw new Error("docker daemon unreachable"); },
    });

    const sweep = await service.sweepTerminalWorkspaces();
    const row = await readReaperWorkspace(seeded.executionWorkspaceId);

    expect(sweep).toMatchObject({ archived: 0, cleanupFailed: 0, skippedDeferred: 1 });
    expect(row).toMatchObject({ status: "active", closedAt: null });
    await expect(fs.access(seeded.worktreePath)).resolves.toBeUndefined();
  });

  it("defers without cleanup_failed when the inspector reports inspection_failed", async () => {
    const seeded = await seedAncestryTerminalWorkspace();
    const service = reaperService({
      deleteEnabled: true,
      inspect: async () => ({ busy: true, reason: "inspection_failed: docker CLI missing" }),
    });

    expect(await service.sweepTerminalWorkspaces()).toMatchObject({ archived: 0, cleanupFailed: 0, skippedDeferred: 1 });
    expect(await readReaperWorkspace(seeded.executionWorkspaceId)).toMatchObject({ status: "active", closedAt: null });
    await expect(fs.access(seeded.worktreePath)).resolves.toBeUndefined();
  });

  it("writes nothing (no marker, no activity) when the inspector reports inspection_failed", async () => {
    const seeded = await seedAncestryTerminalWorkspace();
    const service = reaperService({
      deleteEnabled: true,
      inspect: async () => ({ busy: true, reason: "inspection_failed: docker CLI missing" }),
    });
    const before = await snapshotReaperRows();
    const activityBefore = await countActivity();

    await service.sweepTerminalWorkspaces();

    expect(await snapshotReaperRows()).toBe(before);
    expect(await countActivity()).toBe(activityBefore);
    expect((await readReaperWorkspace(seeded.executionWorkspaceId)).cleanupEligibleAt).toBeNull();
  });

  it("restores active (not cleanup_failed) when the publication fetch fails transiently", async () => {
    const seeded = await seedAncestryTerminalWorkspace();
    const service = executionWorkspaceService(db, {
      workspaceReaperDeleteEnabled: true,
      workspaceReaperCooldownDays: 0,
      inspectExternalWorkspaceUse: async () => ({ busy: false, reason: null }),
      beforeTerminalWorkspaceCleanup: async (workspace) => {
        await runGit(workspace.cwd!, ["remote", "set-url", "origin", path.join(workspace.cwd!, "does-not-exist.git")]);
      },
    });

    const sweep = await service.sweepTerminalWorkspaces();

    expect(sweep).toMatchObject({ archived: 0, cleanupFailed: 0, skippedDeferred: 1 });
    expect(await readReaperWorkspace(seeded.executionWorkspaceId)).toMatchObject({ status: "active", closedAt: null });
    await expect(fs.access(seeded.worktreePath)).resolves.toBeUndefined();
  }, 20_000);

  it("keeps the worktree and marks cleanup_failed when an ignored .env appears during cleanup", async () => {
    const seeded = await seedAncestryTerminalWorkspace();
    await ignoreInWorktrees(seeded.worktreePath, ".env");
    const service = executionWorkspaceService(db, {
      workspaceReaperDeleteEnabled: true,
      workspaceReaperCooldownDays: 0,
      inspectExternalWorkspaceUse: async () => ({ busy: false, reason: null }),
      beforeTerminalWorkspaceCleanup: async (workspace) => {
        await fs.writeFile(path.join(workspace.cwd!, ".env"), "SECRET=1\n", "utf8");
      },
    });

    const sweep = await service.sweepTerminalWorkspaces();

    expect(sweep).toMatchObject({ archived: 0, cleanupFailed: 1 });
    expect(await readReaperWorkspace(seeded.executionWorkspaceId)).toMatchObject({ status: "cleanup_failed" });
    await expect(fs.access(path.join(seeded.worktreePath, ".env"))).resolves.toBeUndefined();
  }, 20_000);

  it("dry-run writes only the eligibility marker and activity", async () => {
    const seeded = await seedAncestryTerminalWorkspace();
    await fs.writeFile(path.join(seeded.worktreePath, "README.md"), "dirty\n", "utf8");
    await fs.mkdir(path.join(seeded.worktreePath, "node_modules"), { recursive: true });
    await fs.writeFile(path.join(seeded.worktreePath, "node_modules", "pkg.js"), "x\n", "utf8");
    await ignoreInWorktrees(seeded.worktreePath, "node_modules");
    const service = reaperService({ deleteEnabled: false });
    const before = await readReaperWorkspace(seeded.executionWorkspaceId);
    const activityBefore = await countActivity();

    const sweep = await service.sweepTerminalWorkspaces();
    const after = await readReaperWorkspace(seeded.executionWorkspaceId);

    expect(sweep).toMatchObject({ archived: 0, cleanupFailed: 0 });
    const { cleanupEligibleAt: _beforeEligible, cleanupReason: _beforeReason, ...beforeRest } = before;
    const { cleanupEligibleAt: _afterEligible, cleanupReason: _afterReason, ...afterRest } = after;
    expect(afterRest).toEqual(beforeRest);
    expect(after.cleanupReason).toBe("issue_terminal");
    expect(after.cleanupEligibleAt).toBeInstanceOf(Date);
    expect(await countActivity()).toBe(activityBefore + 1);
    await expect(fs.access(path.join(seeded.worktreePath, "node_modules"))).resolves.toBeUndefined();
    await expect(fs.access(seeded.worktreePath)).resolves.toBeUndefined();
  });

  it("prunes regenerable directories outside a transaction only when delete is enabled", async () => {
    const seeded = await seedAncestryTerminalWorkspace();
    await fs.writeFile(path.join(seeded.worktreePath, "README.md"), "dirty\n", "utf8");
    await fs.mkdir(path.join(seeded.worktreePath, "node_modules"), { recursive: true });
    await fs.writeFile(path.join(seeded.worktreePath, "node_modules", "pkg.js"), "x\n", "utf8");
    await ignoreInWorktrees(seeded.worktreePath, "node_modules");

    expect(await reaperService({ deleteEnabled: false }).sweepTerminalWorkspaces()).toMatchObject({ cleanupFailed: 0 });
    await expect(fs.access(path.join(seeded.worktreePath, "node_modules"))).resolves.toBeUndefined();

    expect(await reaperService({ deleteEnabled: true }).sweepTerminalWorkspaces()).toMatchObject({ cleanupFailed: 1 });
    await expect(fs.access(path.join(seeded.worktreePath, "node_modules"))).rejects.toThrow();
    await expect(fs.access(path.join(seeded.worktreePath, "README.md"))).resolves.toBeUndefined();
    expect(await readReaperWorkspace(seeded.executionWorkspaceId)).toMatchObject({ status: "cleanup_failed" });
  });

  it("archives a cleanup_failed row once a merged PR head descends from the worktree HEAD", async () => {
    const seeded = await seedTerminalWorkspace({ mergedPr: true });
    // A squash/rebase merge leaves a PR head that is a descendant of the worktree HEAD.
    const descendant = (await readGit(seeded.repoRoot, [
      "commit-tree", `${seeded.headSha}^{tree}`, "-p", seeded.headSha!, "-m", "later PR head",
    ]))!;
    pullRequestDetailsByKey.set(`${seeded.companyId}:10623`, {
      state: "merged", headRef: "PAP-16015-delivery", headSha: descendant,
    });
    await db.update(executionWorkspaces)
      .set({ status: "cleanup_failed", cleanupReason: "Workspace has unpublished or undelivered commits" })
      .where(eq(executionWorkspaces.id, seeded.executionWorkspaceId));

    expect(await svc.sweepTerminalWorkspaces()).toMatchObject({ archived: 1 });
    expect(await readReaperWorkspace(seeded.executionWorkspaceId)).toMatchObject({ status: "archived" });
    await expect(fs.access(seeded.worktreePath)).rejects.toThrow();
  }, 30_000);

  it("prunes regenerable dirs beside unknown ignored data, stays cleanup_failed and does not repeat activity", async () => {
    const seeded = await seedAncestryTerminalWorkspace();
    const root = seeded.worktreePath;
    await ignoreInWorktrees(root, "node_modules");
    await ignoreInWorktrees(root, ".angular");
    await ignoreInWorktrees(root, "notes.txt");
    await fs.mkdir(path.join(root, "node_modules"), { recursive: true });
    await fs.writeFile(path.join(root, "node_modules", "pkg.js"), "x\n");
    await fs.mkdir(path.join(root, "opptests-app", ".angular", "cache"), { recursive: true });
    await fs.writeFile(path.join(root, "opptests-app", "tracked.txt"), "t\n");
    await runGit(root, ["add", "opptests-app/tracked.txt"]);
    await runGit(root, ["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-m", "track"]);
    await runGit(path.resolve(root, "../../.."), ["merge", "--ff-only", (await readGit(root, ["rev-parse", "HEAD"]))!]);
    await fs.writeFile(path.join(root, "opptests-app", ".angular", "cache", "a.json"), "{}\n");
    await fs.writeFile(path.join(root, "notes.txt"), "keep\n");
    const service = reaperService({ deleteEnabled: true });
    const failedActivity = async () => {
      const rows = await db.select({ id: activityLog.id }).from(activityLog).where(and(
        eq(activityLog.entityId, seeded.executionWorkspaceId),
        eq(activityLog.action, "execution_workspace.cleanup_failed"),
      ));
      return rows.length;
    };

    expect(await service.sweepTerminalWorkspaces()).toMatchObject({ archived: 0, cleanupFailed: 1 });
    await expect(fs.access(path.join(root, "node_modules"))).rejects.toThrow();
    await expect(fs.access(path.join(root, "opptests-app", ".angular"))).rejects.toThrow();
    await expect(fs.readFile(path.join(root, "notes.txt"), "utf8")).resolves.toBe("keep\n");
    expect(await readReaperWorkspace(seeded.executionWorkspaceId)).toMatchObject({ status: "cleanup_failed" });
    expect(await failedActivity()).toBe(1);

    expect(await service.sweepTerminalWorkspaces()).toMatchObject({ archived: 0, cleanupFailed: 0 });
    expect(await readReaperWorkspace(seeded.executionWorkspaceId)).toMatchObject({ status: "cleanup_failed" });
    expect(await failedActivity()).toBe(1);
  }, 30_000);

  it("treats a top-level data/ of only dev databases as disposable and blocks other data", async () => {
    const disposable = await seedAncestryTerminalWorkspace();
    await ignoreInWorktrees(disposable.worktreePath, "data");
    await fs.mkdir(path.join(disposable.worktreePath, "data"), { recursive: true });
    for (const name of ["pathtimes.development.db", "pathtimes.development.db-wal", "pathtimes.development.db-shm"]) {
      await fs.writeFile(path.join(disposable.worktreePath, "data", name), "x");
    }
    expect(await inventoryEntryFor(disposable.executionWorkspaceId)).toMatchObject({ decision: "delete_tree" });

    const valuable = await seedAncestryTerminalWorkspace();
    await ignoreInWorktrees(valuable.worktreePath, "data");
    await fs.mkdir(path.join(valuable.worktreePath, "data"), { recursive: true });
    await fs.writeFile(path.join(valuable.worktreePath, "data", "pathtimes.development.db"), "x");
    await fs.writeFile(path.join(valuable.worktreePath, "data", "private-places.sqlite"), "x");
    const entry = await inventoryEntryFor(valuable.executionWorkspaceId);
    expect(entry).toMatchObject({ decision: "blocked" });
    expect(entry?.reason).toContain("Valuable or unknown ignored data: data");
  });

  it("proves ancestry against origin/<base> when the local base branch is stale", async () => {
    const seeded = await seedAncestryTerminalWorkspace();
    const row = await readReaperWorkspace(seeded.executionWorkspaceId);
    const repoRoot = path.resolve(seeded.worktreePath, "../../..");
    await runGit(repoRoot, ["branch", "develop", "main"]);
    await fs.writeFile(path.join(seeded.worktreePath, "feature.txt"), "f\n");
    await runGit(seeded.worktreePath, ["add", "feature.txt"]);
    await runGit(seeded.worktreePath, ["commit", "-m", "Feature"]);
    await runGit(repoRoot, ["push", "origin", `${row.branchName}:refs/heads/develop`]);
    await runGit(repoRoot, ["fetch", "origin"]);
    await db.update(executionWorkspaces).set({ baseRef: "develop" }).where(eq(executionWorkspaces.id, seeded.executionWorkspaceId));

    expect((await svc.getCloseReadiness(seeded.executionWorkspaceId))?.deliveryState).toBe("merged_by_ancestry");
  }, 30_000);

  it("inventories terminal workspaces with zero database writes and the specified decisions", async () => {
    const clean = await seedAncestryTerminalWorkspace();
    const dirty = await seedAncestryTerminalWorkspace();
    await fs.writeFile(path.join(dirty.worktreePath, "README.md"), "dirty\n", "utf8");
    const envFile = await seedAncestryTerminalWorkspace();
    await fs.writeFile(path.join(envFile.worktreePath, ".env"), "SECRET=1\n", "utf8");
    await ignoreInWorktrees(envFile.worktreePath, ".env");
    const prunable = await seedAncestryTerminalWorkspace();
    await fs.writeFile(path.join(prunable.worktreePath, "README.md"), "dirty\n", "utf8");
    await fs.mkdir(path.join(prunable.worktreePath, "node_modules"), { recursive: true });
    await fs.writeFile(path.join(prunable.worktreePath, "node_modules", "pkg.js"), "x\n", "utf8");
    await ignoreInWorktrees(prunable.worktreePath, "node_modules");
    const protectedWorkspace = await seedAncestryTerminalWorkspace();
    const [protectedRow] = await db.select().from(executionWorkspaces).where(eq(executionWorkspaces.id, protectedWorkspace.executionWorkspaceId));
    await db.update(executionWorkspaces)
      .set({ metadata: { ...(protectedRow!.metadata ?? {}), cleanupProtected: true } })
      .where(eq(executionWorkspaces.id, protectedWorkspace.executionWorkspaceId));
    const busyWorkspace = await seedAncestryTerminalWorkspace();
    const busyPath = await fs.realpath(busyWorkspace.worktreePath);
    const service = reaperService({
      deleteEnabled: true,
      inspect: async (workspacePath) => {
        const resolved = await fs.realpath(workspacePath);
        return resolved === busyPath ? { busy: true, reason: "inspection_failed: docker unreachable" } : { busy: false, reason: null };
      },
    });
    const rowsBefore = await snapshotReaperRows();
    const activityBefore = await countActivity();

    const inventory = await service.inventoryTerminalWorkspaces();

    expect(await snapshotReaperRows()).toBe(rowsBefore);
    expect(await countActivity()).toBe(activityBefore);
    const byId = new Map(inventory.map((entry) => [entry.id, entry]));
    expect(inventory).toHaveLength(6);
    expect(byId.get(clean.executionWorkspaceId)).toMatchObject({ decision: "delete_tree", reason: null });
    expect(byId.get(clean.executionWorkspaceId)?.sizeBytes).toBeGreaterThan(0);
    expect(byId.get(dirty.executionWorkspaceId)).toMatchObject({ decision: "blocked", reason: "Workspace has local code changes" });
    expect(byId.get(envFile.executionWorkspaceId)).toMatchObject({ decision: "blocked" });
    expect(byId.get(envFile.executionWorkspaceId)?.reason).toContain(".env");
    expect(byId.get(prunable.executionWorkspaceId)).toMatchObject({ decision: "prune_regenerable" });
    expect(byId.get(protectedWorkspace.executionWorkspaceId)).toMatchObject({ decision: "deferred" });
    expect(byId.get(busyWorkspace.executionWorkspaceId)).toMatchObject({ decision: "deferred" });
    expect(byId.get(busyWorkspace.executionWorkspaceId)?.reason).toContain("inspection_failed");
    await expect(fs.access(path.join(prunable.worktreePath, "node_modules"))).resolves.toBeUndefined();
  });

  async function inventoryEntryFor(executionWorkspaceId: string) {
    const inventory = await reaperService({ deleteEnabled: true }).inventoryTerminalWorkspaces();
    return inventory.find((entry) => entry.id === executionWorkspaceId);
  }

  it.each([false, true])("treats top-level runtime/build/coverage/log/upload directories as prunable with dirty=%s", async (dirty) => {
    const seeded = await seedAncestryTerminalWorkspace();
    const directories = [".paperclip-runtime", ".paperclip", ".gstack", ".smoke", "dist", "test-results", "coverage_html", "htmlcov", "logs", "uploads"];
    for (const directory of directories) {
      await ignoreInWorktrees(seeded.worktreePath, directory);
      await fs.mkdir(path.join(seeded.worktreePath, directory), { recursive: true });
      await fs.writeFile(path.join(seeded.worktreePath, directory, "artifact.txt"), "regenerable\n");
    }
    if (dirty) await fs.writeFile(path.join(seeded.worktreePath, "README.md"), "keep local code\n");

    expect(await inventoryEntryFor(seeded.executionWorkspaceId)).toMatchObject({
      decision: dirty ? "prune_regenerable" : "delete_tree",
    });
    for (const directory of directories) {
      await expect(fs.access(path.join(seeded.worktreePath, directory))).resolves.toBeUndefined();
    }

    expect(await reaperService({ deleteEnabled: true }).sweepTerminalWorkspaces()).toMatchObject({
      archived: dirty ? 0 : 1,
      cleanupFailed: dirty ? 1 : 0,
    });
    if (dirty) {
      for (const directory of directories) {
        await expect(fs.access(path.join(seeded.worktreePath, directory))).rejects.toThrow();
      }
      await expect(fs.access(path.join(seeded.worktreePath, "README.md"))).resolves.toBeUndefined();
    } else {
      await expect(fs.access(seeded.worktreePath)).rejects.toThrow();
    }
  });

  it.each([false, true])("treats Python caches as prunable at any depth with dirty=%s", async (dirty) => {
    const seeded = await seedAncestryTerminalWorkspace();
    await fs.mkdir(path.join(seeded.worktreePath, "sub"));
    await fs.writeFile(path.join(seeded.worktreePath, "sub", "tracked.txt"), "tracked\n");
    await runGit(seeded.worktreePath, ["add", "sub/tracked.txt"]);
    await runGit(seeded.worktreePath, ["commit", "-m", "Track cache parent"]);
    const repoRoot = path.resolve(seeded.worktreePath, "../../..");
    await runGit(repoRoot, ["merge", "--ff-only", (await readGit(seeded.worktreePath, ["rev-parse", "HEAD"]))!]);
    await runGit(repoRoot, ["push", "origin", "main"]);
    const directories = [".pytest_cache", "__pycache__", ".mypy_cache", ".ruff_cache"];
    for (const directory of directories) {
      await ignoreInWorktrees(seeded.worktreePath, directory);
      for (const parent of ["", "sub"]) {
        const cachePath = path.join(seeded.worktreePath, parent, directory);
        await fs.mkdir(cachePath);
        await fs.writeFile(path.join(cachePath, "artifact.txt"), "regenerable\n");
      }
    }
    if (dirty) await fs.writeFile(path.join(seeded.worktreePath, "README.md"), "keep local code\n");

    expect(await inventoryEntryFor(seeded.executionWorkspaceId)).toMatchObject({
      decision: dirty ? "prune_regenerable" : "delete_tree",
    });
    expect(await reaperService({ deleteEnabled: true }).sweepTerminalWorkspaces()).toMatchObject({
      archived: dirty ? 0 : 1,
      cleanupFailed: dirty ? 1 : 0,
    });
    for (const directory of directories) {
      for (const parent of ["", "sub"]) {
        await expect(fs.access(path.join(seeded.worktreePath, parent, directory))).rejects.toThrow();
      }
    }
    if (dirty) await expect(fs.readFile(path.join(seeded.worktreePath, "sub", "tracked.txt"), "utf8")).resolves.toBe("tracked\n");
  });

  it.each(["logs", "uploads", ".smoke"])("blocks nested sub/%s as valuable or unknown ignored data", async (directory) => {
    const seeded = await seedAncestryTerminalWorkspace();
    await ignoreInWorktrees(seeded.worktreePath, directory);
    await fs.mkdir(path.join(seeded.worktreePath, "sub", directory), { recursive: true });
    await fs.writeFile(path.join(seeded.worktreePath, "sub", "tracked.txt"), "tracked\n");
    await runGit(seeded.worktreePath, ["add", "sub/tracked.txt"]);
    await runGit(seeded.worktreePath, ["commit", "-m", "Track ignored parent"]);
    const repoRoot = path.resolve(seeded.worktreePath, "../../..");
    await runGit(repoRoot, ["merge", "--ff-only", (await readGit(seeded.worktreePath, ["rev-parse", "HEAD"]))!]);
    await runGit(repoRoot, ["push", "origin", "main"]);
    await fs.writeFile(path.join(seeded.worktreePath, "sub", directory, "valuable.txt"), "keep\n");

    const entry = await inventoryEntryFor(seeded.executionWorkspaceId);
    expect(entry).toMatchObject({ decision: "blocked" });
    expect(entry?.reason).toContain("Valuable or unknown ignored data");
    expect(entry?.reason).toContain(`sub/${directory}`);
  });

  it.each(["db.sqlite-shm", "db.sqlite-wal"])("preserves top-level .smoke with an open %s descriptor", async (filename) => {
    const seeded = await seedAncestryTerminalWorkspace();
    await ignoreInWorktrees(seeded.worktreePath, ".smoke");
    await fs.mkdir(path.join(seeded.worktreePath, ".smoke"));
    const handle = await fs.open(path.join(seeded.worktreePath, ".smoke", filename), "w+");
    try {
      const service = reaperService({
        deleteEnabled: true,
        inspect: (cwd) => inspectExternalWorkspaceUse(cwd, {
          // Scan real descriptors of this process, without unrelated host processes.
          readdir: (directory) => directory === "/proc" ? Promise.resolve([String(process.pid)]) : fs.readdir(directory),
          docker: async () => "[]",
        }),
      });
      const inventory = await service.inventoryTerminalWorkspaces();
      expect(inventory.find((entry) => entry.id === seeded.executionWorkspaceId)).toMatchObject({
        decision: "deferred",
        reason: expect.stringContaining("fd "),
      });
      expect(await service.sweepTerminalWorkspaces()).toMatchObject({ archived: 0, cleanupFailed: 0 });
      await expect(fs.access(path.join(seeded.worktreePath, ".smoke", filename))).resolves.toBeUndefined();
    } finally {
      await handle.close();
    }
  });

  it("preserves tracked smoke changes even after verified delivery", async () => {
    const seeded = await seedAncestryTerminalWorkspace();
    await fs.mkdir(path.join(seeded.worktreePath, ".smoke"));
    const databasePath = path.join(seeded.worktreePath, ".smoke", "db.sqlite-shm");
    await fs.writeFile(databasePath, "tracked smoke state\n");
    await runGit(seeded.worktreePath, ["add", ".smoke/db.sqlite-shm"]);
    await runGit(seeded.worktreePath, ["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-m", "Track smoke state"]);
    const repoRoot = path.resolve(seeded.worktreePath, "../../..");
    await runGit(repoRoot, ["merge", "--ff-only", (await readGit(seeded.worktreePath, ["rev-parse", "HEAD"]))!]);
    await runGit(repoRoot, ["push", "origin", "main"]);
    await fs.writeFile(databasePath, "local smoke state\n");

    expect(await inventoryEntryFor(seeded.executionWorkspaceId)).toMatchObject({
      decision: "blocked", reason: "Workspace has local code changes",
    });
    expect(await reaperService({ deleteEnabled: true }).sweepTerminalWorkspaces()).toMatchObject({ archived: 0, cleanupFailed: 1 });
    expect(await fs.readFile(databasePath, "utf8")).toBe("local smoke state\n");
    expect(await inventoryEntryFor(seeded.executionWorkspaceId)).toMatchObject({
      status: "cleanup_failed", decision: "blocked", reason: "Workspace has local code changes",
    });
  });

  async function seedTrackedLogsWorkspace(ignorePatterns: string[]) {
    const seeded = await seedAncestryTerminalWorkspace();
    for (const pattern of ignorePatterns) await ignoreInWorktrees(seeded.worktreePath, pattern);
    await fs.mkdir(path.join(seeded.worktreePath, "logs"), { recursive: true });
    await fs.writeFile(path.join(seeded.worktreePath, "logs", "keep.txt"), "tracked\n");
    await runGit(seeded.worktreePath, ["add", "-f", "logs/keep.txt"]);
    await runGit(seeded.worktreePath, ["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-m", "Track logs file"]);
    const repoRoot = path.resolve(seeded.worktreePath, "../../..");
    await runGit(repoRoot, ["merge", "--ff-only", (await readGit(seeded.worktreePath, ["rev-parse", "HEAD"]))!]);
    await runGit(repoRoot, ["push", "origin", "main"]);
    return seeded;
  }

  it.each([false, true])("allows individually listed ignored logs/*.log|jsonl files beside tracked files with dirty=%s", async (dirty) => {
    const seeded = await seedTrackedLogsWorkspace(["logs/*"]);
    const jsonlPath = path.join(seeded.worktreePath, "logs", "exam_generation.jsonl");
    const logPath = path.join(seeded.worktreePath, "logs", "json_recovery.log");
    await fs.writeFile(jsonlPath, "x".repeat(4096));
    await fs.writeFile(logPath, "y".repeat(4096));
    if (dirty) await fs.writeFile(path.join(seeded.worktreePath, "README.md"), "keep local code\n");

    const entry = await inventoryEntryFor(seeded.executionWorkspaceId);
    expect(entry).toMatchObject({ decision: dirty ? "prune_regenerable" : "delete_tree" });
    expect(entry?.sizeBytes).toBeGreaterThanOrEqual(8192);
    await expect(fs.access(jsonlPath)).resolves.toBeUndefined();

    expect(await reaperService({ deleteEnabled: true }).sweepTerminalWorkspaces()).toMatchObject({
      archived: dirty ? 0 : 1,
      cleanupFailed: dirty ? 1 : 0,
    });
    if (dirty) {
      await expect(fs.access(jsonlPath)).rejects.toThrow();
      await expect(fs.access(logPath)).rejects.toThrow();
      await expect(fs.readFile(path.join(seeded.worktreePath, "logs", "keep.txt"), "utf8")).resolves.toBe("tracked\n");
      await expect(fs.access(path.join(seeded.worktreePath, "README.md"))).resolves.toBeUndefined();
    } else {
      await expect(fs.access(seeded.worktreePath)).rejects.toThrow();
    }
  });

  it.each([
    ["logs/foo.txt", false],
    ["logs/x/y.log", false],
    [".env", false],
    ["data.db", false],
    ["logs/link.log", true],
  ])("still blocks %s beside allowlisted logs files and leaves files untouched", async (rel, isSymlink) => {
    const seeded = await seedTrackedLogsWorkspace(["logs/*", ".env", "*.db"]);
    const root = seeded.worktreePath;
    const okPath = path.join(root, "logs", "exam_generation.jsonl");
    await fs.writeFile(okPath, "ok\n");
    const target = path.join(root, rel);
    await fs.mkdir(path.dirname(target), { recursive: true });
    if (isSymlink) await fs.symlink("../README.md", target);
    else await fs.writeFile(target, "data\n");

    const entry = await inventoryEntryFor(seeded.executionWorkspaceId);
    // The allowlisted log is still prunable, but the unknown data blocks tree deletion.
    expect(entry).toMatchObject({ decision: "prune_regenerable" });
    expect(entry?.reason).toMatch(/Valuable or unknown ignored data|symlink/i);

    expect(await reaperService({ deleteEnabled: true }).sweepTerminalWorkspaces()).toMatchObject({ archived: 0 });
    await expect(fs.access(okPath)).rejects.toThrow();
    await expect(fs.access(root)).resolves.toBeUndefined();
    if (isSymlink) await expect(fs.readlink(target)).resolves.toBe("../README.md");
    else await expect(fs.readFile(target, "utf8")).resolves.toBe("data\n");
  });

  it.each([false, true])("allows internal upload snapshot symlinks with dirty=%s", async (dirty) => {
    const seeded = await seedAncestryTerminalWorkspace();
    await ignoreInWorktrees(seeded.worktreePath, "uploads");
    const cachePath = path.join(seeded.worktreePath, "uploads", "model_cache");
    await fs.mkdir(path.join(cachePath, "snapshots", "x"), { recursive: true });
    await fs.mkdir(path.join(cachePath, "blobs"));
    await fs.writeFile(path.join(cachePath, "blobs", "abc"), "cached model\n");
    await fs.symlink("../../blobs/abc", path.join(cachePath, "snapshots", "x", "file"));
    const outsideDir = await fs.mkdtemp(path.join(path.dirname(seeded.worktreePath), "outside-"));
    const outsideTarget = path.join(outsideDir, "keep.txt");
    await fs.writeFile(outsideTarget, "outside sentinel\n");
    if (dirty) await fs.writeFile(path.join(seeded.worktreePath, "README.md"), "keep local code\n");

    expect(await inventoryEntryFor(seeded.executionWorkspaceId)).toMatchObject({
      decision: dirty ? "prune_regenerable" : "delete_tree",
    });
    expect(await reaperService({ deleteEnabled: true }).sweepTerminalWorkspaces()).toMatchObject({
      archived: dirty ? 0 : 1,
      cleanupFailed: dirty ? 1 : 0,
    });
    await expect(fs.access(path.join(seeded.worktreePath, "uploads"))).rejects.toThrow();
    await expect(fs.readFile(outsideTarget, "utf8")).resolves.toBe("outside sentinel\n");
  });

  it.each([
    { directory: "uploads", kind: "absolute" },
    { directory: "uploads", kind: "relative" },
    { directory: ".smoke", kind: "absolute" },
    { directory: ".smoke", kind: "relative" },
  ])("blocks $kind $directory symlinks escaping the workspace during inventory and sweep", async ({ directory, kind }) => {
    const seeded = await seedAncestryTerminalWorkspace();
    await ignoreInWorktrees(seeded.worktreePath, directory);
    const cachePath = path.join(seeded.worktreePath, directory, "model_cache");
    await fs.mkdir(cachePath, { recursive: true });
    const outsideDir = await fs.mkdtemp(path.join(path.dirname(seeded.worktreePath), "outside-"));
    const outsideTarget = kind === "absolute"
      ? path.join(outsideDir, "keep.txt")
      : path.join(path.dirname(seeded.worktreePath), "outside");
    await fs.writeFile(outsideTarget, "outside sentinel\n");
    const linkPath = path.join(cachePath, "file");
    await fs.symlink(kind === "absolute" ? outsideTarget : "../../../outside", linkPath);
    await fs.writeFile(path.join(seeded.worktreePath, "README.md"), "keep local code\n");

    const entry = await inventoryEntryFor(seeded.executionWorkspaceId);
    expect(entry).toMatchObject({ decision: "blocked" });
    expect(entry?.reason).toContain("Ignored symlink escapes workspace");
    expect(await reaperService({ deleteEnabled: true }).sweepTerminalWorkspaces()).toMatchObject({ archived: 0 });
    await expect(fs.access(path.join(seeded.worktreePath, directory))).resolves.toBeUndefined();
    await expect(fs.readlink(linkPath)).resolves.toBe(kind === "absolute" ? outsideTarget : "../../../outside");
    await expect(fs.readFile(outsideTarget, "utf8")).resolves.toBe("outside sentinel\n");
  });

  it("treats a nested sub/dist as regenerable but still blocks tree deletion on unknown data", async () => {
    const seeded = await seedAncestryTerminalWorkspace();
    await ignoreInWorktrees(seeded.worktreePath, "dist");
    await fs.mkdir(path.join(seeded.worktreePath, "sub", "dist"), { recursive: true });
    await fs.writeFile(path.join(seeded.worktreePath, "sub", "tracked.txt"), "t\n");
    await runGit(seeded.worktreePath, ["add", "sub/tracked.txt"]);
    await runGit(seeded.worktreePath, ["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-m", "track"]);
    await fs.writeFile(path.join(seeded.worktreePath, "sub", "dist", "out.js"), "x\n");
    await fs.writeFile(path.join(seeded.worktreePath, "secret.bin"), "x\n");
    await ignoreInWorktrees(seeded.worktreePath, "secret.bin");

    const entry = await inventoryEntryFor(seeded.executionWorkspaceId);
    expect(entry).toMatchObject({ decision: "prune_regenerable" });
    expect(entry?.reason).toContain("Valuable or unknown ignored data");
  });

  it("still allows a nested .venv anywhere", async () => {
    const seeded = await seedAncestryTerminalWorkspace();
    await ignoreInWorktrees(seeded.worktreePath, ".venv");
    // Track a file in sub/deep so git reports the nested .venv itself, not a collapsed `sub/`.
    await fs.mkdir(path.join(seeded.worktreePath, "sub", "deep", ".venv"), { recursive: true });
    await fs.writeFile(path.join(seeded.worktreePath, "sub", "deep", "tracked.txt"), "t\n");
    await runGit(seeded.worktreePath, ["add", "sub/deep/tracked.txt"]);
    await runGit(seeded.worktreePath, ["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-m", "track"]);
    await fs.writeFile(path.join(seeded.worktreePath, "sub", "deep", ".venv", "pyvenv.cfg"), "x\n");
    await fs.writeFile(path.join(seeded.worktreePath, "README.md"), "keep local code\n");
    const venvEntry = await inventoryEntryFor(seeded.executionWorkspaceId);
    expect(venvEntry).toMatchObject({ decision: "prune_regenerable" });
  });

  describe(".paperclip-repositories", () => {
    const gitIdentity = ["-c", "user.name=Test", "-c", "user.email=test@example.com"];

    async function seedRepositories(
      worktreePath: string,
      mutateRepoB?: (repoB: string) => Promise<void>,
      options: { repoBAsFile?: boolean } = {},
    ) {
      await ignoreInWorktrees(worktreePath, ".paperclip-repositories");
      const root = path.join(worktreePath, ".paperclip-repositories");
      await fs.mkdir(root, { recursive: true });
      const makeRepo = async (name: string) => {
        const repo = path.join(root, name);
        await fs.mkdir(repo, { recursive: true });
        await runGit(repo, ["init", "-b", "main"]);
        await fs.writeFile(path.join(repo, "tracked.txt"), "one\n");
        await runGit(repo, ["add", "tracked.txt"]);
        await runGit(repo, [...gitIdentity, "commit", "-m", "init"]);
        await runGit(repo, ["update-ref", "refs/remotes/origin/main", "HEAD"]);
        return repo;
      };
      await makeRepo("repo-a");
      if (options.repoBAsFile) {
        await fs.writeFile(path.join(root, "repo-b"), "loose\n");
      } else {
        const repoB = await makeRepo("repo-b");
        await mutateRepoB?.(repoB);
      }
    }

    it("prunes when every nested repository is clean and published, then sweeps", async () => {
      const seeded = await seedAncestryTerminalWorkspace();
      await seedRepositories(seeded.worktreePath);
      await fs.writeFile(path.join(seeded.worktreePath, "README.md"), "keep local code\n");

      expect(await inventoryEntryFor(seeded.executionWorkspaceId)).toMatchObject({ decision: "prune_regenerable" });
      expect(await reaperService({ deleteEnabled: true }).sweepTerminalWorkspaces()).toMatchObject({ archived: 0, cleanupFailed: 1 });
      await expect(fs.access(path.join(seeded.worktreePath, ".paperclip-repositories"))).rejects.toThrow();
      await expect(fs.access(path.join(seeded.worktreePath, "README.md"))).resolves.toBeUndefined();
    });

    it("lets a clean worktree with only clean nested repositories be deleted entirely", async () => {
      const seeded = await seedAncestryTerminalWorkspace();
      await seedRepositories(seeded.worktreePath);

      expect(await reaperService({ deleteEnabled: true }).sweepTerminalWorkspaces()).toMatchObject({ archived: 1, cleanupFailed: 0 });
      await expect(fs.access(seeded.worktreePath)).rejects.toThrow();
    });

    const blockedCases: Array<[string, (repoB: string) => Promise<void>, { repoBAsFile?: boolean }?]> = [
      ["an uncommitted file", async (repoB) => { await fs.writeFile(path.join(repoB, "new.txt"), "wip\n"); }],
      ["an ahead commit", async (repoB) => {
        await fs.writeFile(path.join(repoB, "tracked.txt"), "two\n");
        await runGit(repoB, ["add", "tracked.txt"]);
        await runGit(repoB, [...gitIdentity, "commit", "-m", "ahead"]);
      }],
      ["a stash", async (repoB) => {
        await fs.writeFile(path.join(repoB, "tracked.txt"), "stashed\n");
        await runGit(repoB, [...gitIdentity, "stash", "push"]);
      }],
      ["a MERGE_HEAD file", async (repoB) => {
        const head = await readGit(repoB, ["rev-parse", "HEAD"]);
        await fs.writeFile(path.join(repoB, ".git", "MERGE_HEAD"), `${head}\n`);
      }],
      ["a loose file child", async () => undefined, { repoBAsFile: true }],
      ["a failing git command", async (repoB) => {
        await fs.rm(path.join(repoB, ".git"), { recursive: true, force: true });
        await fs.writeFile(path.join(repoB, ".git"), "gitdir: /nonexistent/gitdir\n");
      }],
    ];

    it.each(blockedCases)("blocks when repo-b has %s", async (_label, mutate, options) => {
      const seeded = await seedAncestryTerminalWorkspace();
      await seedRepositories(seeded.worktreePath, mutate, options);

      const entry = await inventoryEntryFor(seeded.executionWorkspaceId);
      expect(entry).toMatchObject({ decision: "blocked" });
      expect(entry?.reason).toContain("nested repository repo-b has unpublished work");
      await expect(fs.access(path.join(seeded.worktreePath, ".paperclip-repositories", "repo-a"))).resolves.toBeUndefined();
    });
  });

  it("cleanupTerminalWorkspaceArtifacts removes a clean published worktree and refuses a dirty one", async () => {
    const clean = await seedAncestryTerminalWorkspace();
    const service = reaperService({ deleteEnabled: true });
    await service.cleanupTerminalWorkspaceArtifacts(clean.executionWorkspaceId);
    await expect(fs.access(clean.worktreePath)).rejects.toThrow();

    const dirty = await seedAncestryTerminalWorkspace();
    await fs.writeFile(path.join(dirty.worktreePath, "README.md"), "dirty\n", "utf8");
    await expect(service.cleanupTerminalWorkspaceArtifacts(dirty.executionWorkspaceId)).rejects.toThrow();
    await expect(fs.access(dirty.worktreePath)).resolves.toBeUndefined();
    await expect(fs.access(path.join(dirty.worktreePath, "README.md"))).resolves.toBeUndefined();
  });

  it("backfills historical eligibility once without changing the pagination timestamp", async () => {
    const updatedAt = new Date("2020-01-01T00:00:00Z");
    const seeded = await seedAncestryTerminalWorkspace({ updatedAt });
    const service = executionWorkspaceService(db, {
      inspectExternalWorkspaceUse: async () => ({ busy: false, reason: null }),
    });

    await service.sweepTerminalWorkspaces();
    const first = await readReaperWorkspace(seeded.executionWorkspaceId);
    await service.sweepTerminalWorkspaces();
    const second = await readReaperWorkspace(seeded.executionWorkspaceId);

    expect(first.cleanupEligibleAt).toBeInstanceOf(Date);
    expect(second.cleanupEligibleAt).toEqual(first.cleanupEligibleAt);
    expect(second.updatedAt).toEqual(updatedAt);
    expect(second.status).toBe("active");
    const events = await db.select().from(activityLog).where(eq(activityLog.entityId, seeded.executionWorkspaceId));
    expect(events.filter((event) => event.action === "execution_workspace.marked_cleanup_eligible")).toHaveLength(1);
  });

  it.each([".env", "local.db"])("blocks cleanup of ignored valuable file %s", async (filename) => {
    const seeded = await seedAncestryTerminalWorkspace();
    const exclude = await readGit(seeded.worktreePath, ["rev-parse", "--git-path", "info/exclude"]);
    expect(exclude).toBeTruthy();
    const excludePath = path.resolve(seeded.worktreePath, exclude!);
    await fs.mkdir(path.dirname(excludePath), { recursive: true });
    await fs.appendFile(excludePath, `\n${filename}\n`);
    await fs.writeFile(path.join(seeded.worktreePath, filename), "valuable local data\n");

    const sweep = await svc.sweepTerminalWorkspaces();
    const row = await readReaperWorkspace(seeded.executionWorkspaceId);

    expect(sweep).toMatchObject({ archived: 0, cleanupFailed: 1 });
    expect(row.status).toBe("cleanup_failed");
    expect(row.cleanupReason).toContain("ignored");
    await expect(fs.readFile(path.join(seeded.worktreePath, filename), "utf8")).resolves.toBe("valuable local data\n");
  });

  it("leaves cleanupProtected workspaces active and intact", async () => {
    const seeded = await seedAncestryTerminalWorkspace();
    await db.update(executionWorkspaces).set({ metadata: { createdByRuntime: true, cleanupProtected: true } })
      .where(eq(executionWorkspaces.id, seeded.executionWorkspaceId));

    expect(await svc.sweepTerminalWorkspaces()).toMatchObject({ archived: 0, cleanupFailed: 0 });
    expect(await readReaperWorkspace(seeded.executionWorkspaceId)).toMatchObject({ status: "active", closedAt: null });
    await expect(fs.access(seeded.worktreePath)).resolves.toBeUndefined();
  });

  it("leaves externally busy workspaces active and intact", async () => {
    const seeded = await seedAncestryTerminalWorkspace();
    const inspect = vi.fn(async () => ({ busy: true, reason: "Process uses this workspace" }));
    const service = executionWorkspaceService(db, { workspaceReaperDeleteEnabled: true, inspectExternalWorkspaceUse: inspect });

    expect(await service.sweepTerminalWorkspaces()).toMatchObject({ archived: 0, cleanupFailed: 0 });
    expect(inspect).toHaveBeenCalledWith(seeded.worktreePath, {}, { useProcessCache: false });
    expect(await readReaperWorkspace(seeded.executionWorkspaceId)).toMatchObject({ status: "active", closedAt: null });
    await expect(fs.access(seeded.worktreePath)).resolves.toBeUndefined();
  });

  it("defers instead of failing when external-use inspection throws", async () => {
    const seeded = await seedAncestryTerminalWorkspace();
    const service = executionWorkspaceService(db, {
      workspaceReaperDeleteEnabled: true,
      inspectExternalWorkspaceUse: async () => { throw new Error("external inspection unavailable"); },
    });

    expect(await service.sweepTerminalWorkspaces()).toMatchObject({ archived: 0, cleanupFailed: 0, skippedDeferred: 1 });
    expect(await readReaperWorkspace(seeded.executionWorkspaceId)).toMatchObject({ status: "active", closedAt: null });
    await expect(fs.access(seeded.worktreePath)).resolves.toBeUndefined();
  });

  it("preserves a workspace with an unexpired runtime lease", async () => {
    const seeded = await seedAncestryTerminalWorkspace();
    await db.insert(executionWorkspaceRuntimeLeases).values({
      companyId: seeded.companyId, executionWorkspaceId: seeded.executionWorkspaceId,
      ownerKey: `issue:${seeded.sourceIssueId}`, ownerIssueId: seeded.sourceIssueId,
      lastAction: "test", expiresAt: new Date(Date.now() + 60_000),
    });

    expect(await svc.sweepTerminalWorkspaces()).toMatchObject({ archived: 0, cleanupFailed: 0 });
    expect((await readReaperWorkspace(seeded.executionWorkspaceId)).status).toBe("active");
    await expect(fs.access(seeded.worktreePath)).resolves.toBeUndefined();
  });

  it.each(["provisioning", "starting", "running"])("preserves a %s runtime service without stopping it", async (status) => {
    const seeded = await seedAncestryTerminalWorkspace();
    const serviceId = randomUUID();
    await db.insert(workspaceRuntimeServices).values({
      id: serviceId, companyId: seeded.companyId, projectId: seeded.projectId,
      executionWorkspaceId: seeded.executionWorkspaceId, scopeType: "execution_workspace",
      scopeId: seeded.executionWorkspaceId, serviceName: "preview", status,
      lifecycle: "shared", provider: "local_process", cwd: seeded.worktreePath,
    });

    expect(await svc.sweepTerminalWorkspaces()).toMatchObject({ archived: 0, cleanupFailed: 0 });
    expect((await readReaperWorkspace(seeded.executionWorkspaceId)).status).toBe("active");
    const [service] = await db.select().from(workspaceRuntimeServices).where(eq(workspaceRuntimeServices.id, serviceId));
    expect(service.status).toBe(status);
    await expect(fs.access(seeded.worktreePath)).resolves.toBeUndefined();
  });

  it("preserves a workspace used by another open linked issue", async () => {
    const seeded = await seedAncestryTerminalWorkspace();
    await db.insert(issues).values({
      companyId: seeded.companyId, projectId: seeded.projectId, title: "Still working here",
      status: "todo", priority: "medium", executionWorkspaceId: seeded.executionWorkspaceId,
    });

    expect(await svc.sweepTerminalWorkspaces()).toMatchObject({ archived: 0, cleanupFailed: 0 });
    expect((await readReaperWorkspace(seeded.executionWorkspaceId)).status).toBe("active");
    await expect(fs.access(seeded.worktreePath)).resolves.toBeUndefined();
  });

  it("reads workspace details and company-scoped execution configuration without live Git inspection", async () => {
    const seed = await seedAncestryTerminalWorkspace();
    const service = executionWorkspaceService(db, {
      inspectGitCloseReadiness: async () => { throw new Error("Git inspection unavailable"); },
    });
    const config = { provisionCommand: "echo prepare", environmentId: randomUUID() };
    await db.update(executionWorkspaces).set({ metadata: { config } })
      .where(eq(executionWorkspaces.id, seed.executionWorkspaceId));

    expect(await service.getStoredById(seed.companyId, seed.executionWorkspaceId)).toMatchObject({
      id: seed.executionWorkspaceId, companyId: seed.companyId,
      cwd: seed.worktreePath, baseRef: "main", config,
      deliveryState: "unknown", runtimeServices: [],
    });
    const runtimeServiceId = randomUUID();
    const [workspace] = await db.select().from(executionWorkspaces).where(eq(executionWorkspaces.id, seed.executionWorkspaceId));
    await insertRunningWorkspaceService(runtimeServiceId, seed.companyId, workspace!.projectId!, seed.executionWorkspaceId, workspace!.sourceIssueId!, seed.worktreePath);
    expect(await service.getStoredById(seed.companyId, seed.executionWorkspaceId, { includeRuntimeServices: true })).toMatchObject({
      deliveryState: "unknown", runtimeServices: [{ id: runtimeServiceId, status: "running", healthStatus: "healthy" }],
    });
    await expect(service.getStoredById(randomUUID(), seed.executionWorkspaceId, { includeRuntimeServices: true }))
      .rejects.toThrow("Task workspace access is no longer available");
    await expect(service.getStoredById(randomUUID(), seed.executionWorkspaceId))
      .rejects.toThrow("Task workspace access is no longer available");
    expect(await service.getStoredById(seed.companyId, randomUUID())).toBeNull();
    await expect(service.getById(seed.executionWorkspaceId)).resolves.toMatchObject({
      id: seed.executionWorkspaceId, deliveryState: "unknown", config,
      runtimeServices: [{ id: runtimeServiceId, status: "running" }],
    });
    await expect(service.getCloseReadiness(seed.executionWorkspaceId)).rejects.toThrow("Git inspection unavailable");
  });

  it("derives ancestry from the existing comparison and stays unknown for an invalid base", async () => {
    const seed = await seedAncestryTerminalWorkspace();
    const traceDir = await fs.mkdtemp(path.join(os.tmpdir(), "workspace-git-trace-"));
    tempDirs.add(traceDir);
    const tracePath = path.join(traceDir, "git.trace");
    const previousTrace = process.env.GIT_TRACE;
    process.env.GIT_TRACE = tracePath;
    try {
      const merged = await svc.getCloseReadiness(seed.executionWorkspaceId);
      expect(merged?.git).toMatchObject({ aheadCount: 0, behindCount: 0, isMergedIntoBase: true });
      expect(await fs.readFile(tracePath, "utf8")).not.toContain("merge-base");

      await fs.writeFile(path.join(seed.worktreePath, "new.txt"), "Undelivered work\n");
      await runGit(seed.worktreePath, ["add", "new.txt"]);
      await runGit(seed.worktreePath, ["commit", "-m", "Undelivered work"]);
      const ahead = await svc.getCloseReadiness(seed.executionWorkspaceId);
      expect(ahead?.git).toMatchObject({ aheadCount: 1, behindCount: 0, isMergedIntoBase: false });
      expect(ahead?.deliveryState).toBe("unmerged");

      await db.update(executionWorkspaces).set({ baseRef: "missing-base" })
        .where(eq(executionWorkspaces.id, seed.executionWorkspaceId));
      const unknown = await svc.getCloseReadiness(seed.executionWorkspaceId);
      expect(unknown?.git).toMatchObject({ aheadCount: null, behindCount: null, isMergedIntoBase: null });
      expect(unknown?.deliveryState).toBe("unknown");
      // Fork: an unknown delivery state fails the delivery proof and marks cleanup_failed (worktree kept).
      expect(await svc.sweepTerminalWorkspaces()).toMatchObject({ archived: 0, cleanupFailed: 1 });
      await expect(fs.access(seed.worktreePath)).resolves.toBeUndefined();
    } finally {
      if (previousTrace === undefined) delete process.env.GIT_TRACE;
      else process.env.GIT_TRACE = previousTrace;
    }
  });
  it("fails closed before archive when git status inspection is unavailable", async () => {
    const seeded = await seedAncestryTerminalWorkspace();
    const statusSpy = vi.spyOn(workspaceGitOperationScheduler, "run")
      .mockRejectedValue(new Error("scan queue unavailable"));

    try {
      const readiness = await svc.getCloseReadiness(seeded.executionWorkspaceId);
      expect(readiness).toMatchObject({
        state: "blocked",
        isDestructiveCloseAllowed: false,
        blockingReasons: [
          "Paperclip could not verify the workspace git status. Retry before destructive cleanup.",
        ],
      });

      const sweep = await svc.sweepTerminalWorkspaces();
      expect(sweep).toMatchObject({ archived: 0, cleanupFailed: 0, skippedDeferred: 1 });
      const [workspace] = await db
        .select({ status: executionWorkspaces.status })
        .from(executionWorkspaces)
        .where(eq(executionWorkspaces.id, seeded.executionWorkspaceId));
      expect(workspace?.status).toBe("active");
      await expect(fs.access(seeded.worktreePath)).resolves.toBeUndefined();
    } finally {
      statusSpy.mockRestore();
    }
  }, 20_000);

  it("fails the final cleanup fence when a later git status scan is unavailable", async () => {
    const seeded = await seedAncestryTerminalWorkspace();
    const originalRun = workspaceGitOperationScheduler.run.bind(workspaceGitOperationScheduler);
    let statusScanCount = 0;
    const statusSpy = vi.spyOn(workspaceGitOperationScheduler, "run")
      .mockImplementation(async (input) => {
        statusScanCount += 1;
        if (statusScanCount > 1) throw new Error("scan timed out");
        return originalRun(input);
      });

    try {
      const sweep = await svc.sweepTerminalWorkspaces();
      expect(sweep).toMatchObject({ archived: 0, cleanupFailed: 0, skippedDeferred: 1 });
      expect(await readReaperWorkspace(seeded.executionWorkspaceId)).toMatchObject({ status: "active", closedAt: null });
      await expect(fs.access(seeded.worktreePath)).resolves.toBeUndefined();
    } finally {
      statusSpy.mockRestore();
    }
  }, 20_000);

  it("skips a sweep that starts while another sweep runs", async () => {
    // The scheduler can start a second sweep before the first one finishes. The
    // sweeps share the cursor and the boundary. A concurrent sweep must skip
    // instead of running, so it cannot corrupt the shared rotation state.
    const seeded = await seedAncestryTerminalWorkspace();

    // Start the first sweep and do not wait. An async function runs its body up
    // to the first await, so the in-progress flag is set before the second call
    // starts. The second call sees the flag and returns without a scan.
    const firstSweepPromise = svc.sweepTerminalWorkspaces();
    const concurrentSweep = await svc.sweepTerminalWorkspaces();
    const firstSweep = await firstSweepPromise;

    // The concurrent sweep inspected no candidate and changed no state.
    expect(concurrentSweep).toMatchObject({ checked: 0, archived: 0, eligible: 0 });
    // The first sweep archived the eligible workspace.
    expect(firstSweep.archived).toBe(1);

    const [workspace] = await db
      .select({ status: executionWorkspaces.status })
      .from(executionWorkspaces)
      .where(eq(executionWorkspaces.id, seeded.executionWorkspaceId));
    expect(workspace?.status).toBe("archived");

    // The flag resets after the first sweep, so a later sweep runs its scan.
    const laterSweep = await svc.sweepTerminalWorkspaces();
    expect(laterSweep).toMatchObject({ archived: 0 });
  }, 20_000);

  it("archives an eligible workspace behind a full page of skipped candidates", async () => {
    // Seed more skipped candidates than the sweep page holds, each older than
    // the eligible workspace. A skipped candidate keeps its updatedAt, so a
    // sweep that always reads the oldest page never reaches the eligible
    // workspace. The reaper must rotate its scan window across sweeps.
    const companyId = randomUUID();
    const projectId = randomUUID();
    const issuePrefix = `P${companyId.slice(0, 8).toUpperCase()}`;
    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix,
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(projects).values({
      id: projectId,
      companyId,
      name: "Starved reaper",
      status: "in_progress",
    });
    // Two open-issue workspaces that the reaper always skips. Their older
    // updatedAt keeps them at the front of the ordered candidate set.
    const skippedWorkspaceIds: string[] = [];
    for (let index = 0; index < 2; index += 1) {
      const workspaceId = randomUUID();
      const openIssueId = randomUUID();
      skippedWorkspaceIds.push(workspaceId);
      await db.insert(executionWorkspaces).values({
        id: workspaceId,
        companyId,
        projectId,
        mode: "isolated_workspace",
        strategyType: "local_fs",
        name: `${issuePrefix}-skip-${index}`,
        status: "active",
        providerType: "local_fs",
        updatedAt: new Date(Date.UTC(2020, 0, index + 1)),
      });
      await db.insert(issues).values({
        id: openIssueId,
        companyId,
        projectId,
        title: `Open ${index}`,
        status: "in_progress",
        priority: "medium",
        executionWorkspaceId: workspaceId,
      });
      await db
        .update(executionWorkspaces)
        .set({ sourceIssueId: openIssueId, updatedAt: new Date(Date.UTC(2020, 0, index + 1)) })
        .where(eq(executionWorkspaces.id, workspaceId));
    }
    await db.execute(sql`update execution_workspaces set updated_at = updated_at + interval '456 microseconds'
      where id in (${sql.join(skippedWorkspaceIds.map(id => sql`${id}::uuid`), sql`, `)})`);
    // The eligible workspace is newest, so it sorts after the whole skipped page.
    const eligible = await seedAncestryTerminalWorkspace({ updatedAt: new Date(Date.UTC(2020, 0, 9)) });

    // A fresh service starts with an empty scan cursor, so each call inspects
    // one row and advances. A single-row page never lands on the eligible
    // workspace first.
    const service = executionWorkspaceService(db, {
      workspaceReaperDeleteEnabled: true,
      inspectExternalWorkspaceUse: async () => ({ busy: false, reason: null }),
      resolvePullRequestDetails: async () => ({ state: "unknown", headRef: null, headSha: null }),
      workspaceReaperCooldownDays: 0,
    });

    const firstSweep = await service.sweepTerminalWorkspaces(1);
    expect(firstSweep).toMatchObject({ checked: 1, archived: 0, skippedNonTerminalTree: 1 });
    const [afterFirst] = await db
      .select({ status: executionWorkspaces.status })
      .from(executionWorkspaces)
      .where(eq(executionWorkspaces.id, eligible.executionWorkspaceId));
    expect(afterFirst?.status).toBe("active");

    let archivedSweep: Awaited<ReturnType<typeof service.sweepTerminalWorkspaces>> | null = null;
    for (let attempt = 0; attempt < 4 && !archivedSweep; attempt += 1) {
      const sweep = await service.sweepTerminalWorkspaces(1);
      if (sweep.archived > 0) archivedSweep = sweep;
    }

    expect(archivedSweep).toMatchObject({ archived: 1 });
    const workspaces = await db
      .select({ id: executionWorkspaces.id, status: executionWorkspaces.status })
      .from(executionWorkspaces)
      .where(inArray(executionWorkspaces.id, [eligible.executionWorkspaceId, ...skippedWorkspaceIds]));
    const byId = new Map(workspaces.map((row) => [row.id, row.status]));
    expect(byId.get(eligible.executionWorkspaceId)).toBe("archived");
    for (const skippedId of skippedWorkspaceIds) {
      expect(byId.get(skippedId)).toBe("active");
    }
  }, 20_000);

  it("revisits an eligible workspace behind the cursor despite continuous newer churn", async () => {
    // Reproduce the rotation-starvation case. The scan cursor advances past a
    // workspace while it is not eligible. The workspace then becomes eligible
    // but keeps its old updatedAt, so it stays behind the cursor. Meanwhile a
    // steady stream of newer candidates keeps every page full. Without a frozen
    // per-rotation upper bound, the cursor never reaches the end, never resets,
    // and never revisits the eligible workspace. The bound makes each rotation
    // cover a finite set, so the cursor resets and the workspace is archived.
    let clockMs = Date.UTC(2021, 6, 1);
    const service = executionWorkspaceService(db, {
      workspaceReaperDeleteEnabled: true,
      inspectExternalWorkspaceUse: async () => ({ busy: false, reason: null }),
      resolvePullRequestDetails: async () => ({ state: "unknown", headRef: null, headSha: null }),
      now: () => new Date(clockMs),
      workspaceReaperCooldownDays: 0,
    });

    // An eligible ancestry workspace with an old updatedAt. Its source issue
    // starts non-terminal, so the first sweeps skip it and pass the cursor.
    const eligible = await seedAncestryTerminalWorkspace({ updatedAt: new Date(Date.UTC(2021, 0, 2)) });
    await db
      .update(issues)
      .set({ status: "in_progress" })
      .where(eq(issues.id, eligible.sourceIssueId));

    // One older skipped candidate. With a single-row page it sorts before the
    // eligible workspace, so the first sweep advances the cursor onto it.
    const olderSkippedId = randomUUID();
    const olderOpenIssueId = randomUUID();
    await db.insert(executionWorkspaces).values({
      id: olderSkippedId,
      companyId: eligible.companyId,
      projectId: eligible.projectId,
      mode: "isolated_workspace",
      strategyType: "local_fs",
      name: "skip-older",
      status: "active",
      providerType: "local_fs",
      updatedAt: new Date(Date.UTC(2021, 0, 1)),
    });
    await db.insert(issues).values({
      id: olderOpenIssueId,
      companyId: eligible.companyId,
      projectId: eligible.projectId,
      title: "Older open",
      status: "in_progress",
      priority: "medium",
      executionWorkspaceId: olderSkippedId,
    });
    await db
      .update(executionWorkspaces)
      .set({ sourceIssueId: olderOpenIssueId, updatedAt: new Date(Date.UTC(2021, 0, 1)) })
      .where(eq(executionWorkspaces.id, olderSkippedId));

    // Sweep once per row so the cursor lands on the eligible workspace while it
    // is still non-terminal.
    await service.sweepTerminalWorkspaces(1); // reads olderSkipped
    await service.sweepTerminalWorkspaces(1); // reads eligible, still non-terminal

    const [afterSkip] = await db
      .select({ status: executionWorkspaces.status })
      .from(executionWorkspaces)
      .where(eq(executionWorkspaces.id, eligible.executionWorkspaceId));
    expect(afterSkip?.status).toBe("active");

    // The workspace becomes eligible now. Its updatedAt stays old, so it is
    // behind the cursor.
    await db
      .update(issues)
      .set({ status: "done" })
      .where(eq(issues.id, eligible.sourceIssueId));

    // Drive continuous churn. Each sweep, advance the clock and add a newer
    // skipped candidate ahead of the cursor. Without the frozen bound the cursor
    // would chase this churn forever and never revisit the eligible workspace.
    let archived = false;
    for (let attempt = 0; attempt < 8 && !archived; attempt += 1) {
      clockMs += 24 * 60 * 60 * 1000;
      const churnId = randomUUID();
      const churnIssueId = randomUUID();
      await db.insert(executionWorkspaces).values({
        id: churnId,
        companyId: eligible.companyId,
        projectId: eligible.projectId,
        mode: "isolated_workspace",
        strategyType: "local_fs",
        name: `churn-${attempt}`,
        status: "active",
        providerType: "local_fs",
        updatedAt: new Date(clockMs),
      });
      await db.insert(issues).values({
        id: churnIssueId,
        companyId: eligible.companyId,
        projectId: eligible.projectId,
        title: `Churn ${attempt}`,
        status: "in_progress",
        priority: "medium",
        executionWorkspaceId: churnId,
      });
      await db
        .update(executionWorkspaces)
        .set({ sourceIssueId: churnIssueId, updatedAt: new Date(clockMs) })
        .where(eq(executionWorkspaces.id, churnId));

      const sweep = await service.sweepTerminalWorkspaces(1);
      if (sweep.archived > 0) archived = true;
    }

    expect(archived).toBe(true);
    const [finalState] = await db
      .select({ status: executionWorkspaces.status })
      .from(executionWorkspaces)
      .where(eq(executionWorkspaces.id, eligible.executionWorkspaceId));
    expect(finalState?.status).toBe("archived");
  }, 30_000);

  describe("reaper cooldown", () => {
    const DAY_MS = 24 * 60 * 60 * 1000;
    const nowMs = Date.UTC(2026, 5, 1);

    function cooldownService(cooldownDays: number) {
      return executionWorkspaceService(db, {
        workspaceReaperDeleteEnabled: true,
        inspectExternalWorkspaceUse: async () => ({ busy: false, reason: null }),
        resolvePullRequestDetails: async (companyId, reference) =>
          pullRequestDetailsByKey.get(`${companyId}:${reference.number}`)
          ?? { state: "unknown" as const, headRef: null, headSha: null },
        now: () => new Date(nowMs),
        workspaceReaperCooldownDays: cooldownDays,
      });
    }

    async function statusOf(executionWorkspaceId: string) {
      const [row] = await db
        .select({ status: executionWorkspaces.status })
        .from(executionWorkspaces)
        .where(eq(executionWorkspaces.id, executionWorkspaceId));
      return row?.status ?? null;
    }

    it("skips a terminal tree that is younger than the cooldown", async () => {
      const seeded = await seedTerminalWorkspace({ mergedPr: true });
      // Keep the workspace inside the sweep boundary that the fixed clock sets.
      await db
        .update(executionWorkspaces)
        .set({ updatedAt: new Date(nowMs - DAY_MS) })
        .where(eq(executionWorkspaces.id, seeded.executionWorkspaceId));
      // The issue became terminal one day ago. A cooldown of seven days is not
      // over yet.
      await db
        .update(issues)
        .set({ completedAt: new Date(nowMs - DAY_MS) })
        .where(eq(issues.id, seeded.sourceIssueId));

      const sweep = await cooldownService(7).sweepTerminalWorkspaces();

      expect(sweep).toMatchObject({ archived: 0, skippedCooldown: 1 });
      expect(await statusOf(seeded.executionWorkspaceId)).toBe("active");
    }, 20_000);

    it("archives a terminal tree that is older than the cooldown", async () => {
      const seeded = await seedTerminalWorkspace({ mergedPr: true });
      await db
        .update(executionWorkspaces)
        .set({ updatedAt: new Date(nowMs - DAY_MS) })
        .where(eq(executionWorkspaces.id, seeded.executionWorkspaceId));
      // The issue became terminal ten days ago. The seven-day cooldown is over.
      await db
        .update(issues)
        .set({ completedAt: new Date(nowMs - 10 * DAY_MS) })
        .where(eq(issues.id, seeded.sourceIssueId));

      const sweep = await cooldownService(7).sweepTerminalWorkspaces();

      expect((await readReaperWorkspace(seeded.executionWorkspaceId)).cleanupReason).toBe("issue_terminal");
      expect(sweep).toMatchObject({ archived: 1, skippedCooldown: 0 });
      expect(await statusOf(seeded.executionWorkspaceId)).toBe("archived");
    }, 20_000);

    it("archives immediately when the cooldown is zero", async () => {
      const seeded = await seedTerminalWorkspace({ mergedPr: true });
      await db
        .update(executionWorkspaces)
        .set({ updatedAt: new Date(nowMs - DAY_MS) })
        .where(eq(executionWorkspaces.id, seeded.executionWorkspaceId));
      // The issue became terminal now. A cooldown of zero disables the wait.
      await db
        .update(issues)
        .set({ completedAt: new Date(nowMs) })
        .where(eq(issues.id, seeded.sourceIssueId));

      const sweep = await cooldownService(0).sweepTerminalWorkspaces();

      expect((await readReaperWorkspace(seeded.executionWorkspaceId)).cleanupReason).toBe("issue_terminal");
      expect(sweep).toMatchObject({ archived: 1, skippedCooldown: 0 });
      expect(await statusOf(seeded.executionWorkspaceId)).toBe("archived");
    }, 20_000);

    it("falls back to updatedAt when completedAt is null and gates the archive", async () => {
      const seeded = await seedTerminalWorkspace({ mergedPr: true });
      // The done issue has no completedAt. The anchor falls back to updatedAt.
      // Set updatedAt two days ago, inside the seven-day cooldown, so the sweep
      // must skip.
      await db
        .update(executionWorkspaces)
        .set({ updatedAt: new Date(nowMs - 2 * DAY_MS) })
        .where(eq(executionWorkspaces.id, seeded.executionWorkspaceId));
      await db
        .update(issues)
        .set({ completedAt: null, updatedAt: new Date(nowMs - 2 * DAY_MS) })
        .where(eq(issues.id, seeded.sourceIssueId));

      const sweep = await cooldownService(7).sweepTerminalWorkspaces();

      expect(sweep).toMatchObject({ archived: 0, skippedCooldown: 1 });
      expect(await statusOf(seeded.executionWorkspaceId)).toBe("active");
    }, 20_000);
  });

  it("does not treat an unrelated inbound issue mention as delivery evidence", async () => {
    const seeded = await seedTerminalWorkspace();
    const unrelatedIssueId = randomUUID();
    await db.insert(issues).values({
      id: unrelatedIssueId,
      companyId: seeded.companyId,
      projectId: seeded.projectId,
      title: `Investigate ${seeded.identifier} follow-up`,
      status: "done",
      priority: "medium",
    });
    await db.insert(issueReferenceMentions).values({
      companyId: seeded.companyId,
      sourceIssueId: unrelatedIssueId,
      targetIssueId: seeded.sourceIssueId,
      sourceKind: "title",
      sourceRecordId: null,
      documentKey: null,
      matchedText: seeded.identifier,
    });
    await db.insert(issueWorkProducts).values({
      companyId: seeded.companyId,
      issueId: unrelatedIssueId,
      type: "pull_request",
      provider: "github",
      title: "Unrelated merged PR",
      url: "https://github.com/paperclipai/paperclip/pull/10624",
      status: "merged",
    });

    const readiness = await svc.getCloseReadiness(seeded.executionWorkspaceId);
    const sweep = await svc.sweepTerminalWorkspaces();
    const [workspace] = await db
      .select({
        status: executionWorkspaces.status,
        cleanupEligibleAt: executionWorkspaces.cleanupEligibleAt,
        cleanupReason: executionWorkspaces.cleanupReason,
      })
      .from(executionWorkspaces)
      .where(eq(executionWorkspaces.id, seeded.executionWorkspaceId));

    expect(readiness?.deliveryState).toBe("unmerged");
    expect(sweep).toMatchObject({ archived: 0, cleanupFailed: 1 });
    expect(workspace).toMatchObject({ status: "cleanup_failed", cleanupEligibleAt: expect.any(Date) });
    expect(workspace?.cleanupReason).toBeTruthy();
  });

  it("does not trust directly linked merged products for a different repository or branch", async () => {
    const seeded = await seedTerminalWorkspace();
    await db.insert(issueWorkProducts).values([
      {
        companyId: seeded.companyId,
        issueId: seeded.sourceIssueId,
        executionWorkspaceId: seeded.executionWorkspaceId,
        type: "pull_request",
        provider: "github",
        title: "Wrong branch merged PR",
        url: "https://github.com/paperclipai/paperclip/pull/10624",
        status: "merged",
      },
      {
        companyId: seeded.companyId,
        issueId: seeded.sourceIssueId,
        executionWorkspaceId: seeded.executionWorkspaceId,
        type: "pull_request",
        provider: "github",
        title: "Wrong repository merged PR",
        url: "https://github.com/unrelated/paperclip/pull/10623",
        status: "merged",
      },
    ]);

    const readiness = await svc.getCloseReadiness(seeded.executionWorkspaceId);
    const sweep = await svc.sweepTerminalWorkspaces();
    const [workspace] = await db
      .select({ status: executionWorkspaces.status })
      .from(executionWorkspaces)
      .where(eq(executionWorkspaces.id, seeded.executionWorkspaceId));

    expect(readiness?.deliveryState).toBe("unmerged");
    expect(sweep).toMatchObject({ archived: 0, cleanupFailed: 1 });
    expect(workspace?.status).toBe("cleanup_failed");
  });

  it("does not trust a previously merged PR after new workspace commits", async () => {
    const seeded = await seedTerminalWorkspace({ mergedPr: true });
    await fs.writeFile(path.join(seeded.worktreePath, "new-work.txt"), "not delivered\n", "utf8");
    await runGit(seeded.worktreePath, ["add", "new-work.txt"]);
    await runGit(seeded.worktreePath, ["commit", "-m", "New undelivered work"]);

    const readiness = await svc.getCloseReadiness(seeded.executionWorkspaceId);
    const sweep = await svc.sweepTerminalWorkspaces();
    const [workspace] = await db
      .select({ status: executionWorkspaces.status })
      .from(executionWorkspaces)
      .where(eq(executionWorkspaces.id, seeded.executionWorkspaceId));

    expect(readiness?.deliveryState).toBe("unmerged");
    expect(readiness?.warnings).toContain(
      "This workspace is 2 commits ahead of main and is not merged.",
    );
    expect(sweep).toMatchObject({ archived: 0, cleanupFailed: 1 });
    expect(workspace?.status).toBe("cleanup_failed");
  });

  it("does not reap uncommitted work after the workspace HEAD was delivered", async () => {
    const seeded = await seedTerminalWorkspace({ mergedPr: true });
    await fs.writeFile(path.join(seeded.worktreePath, "uncommitted.txt"), "not delivered\n", "utf8");

    const readiness = await svc.getCloseReadiness(seeded.executionWorkspaceId);
    const sweep = await svc.sweepTerminalWorkspaces();
    const [workspace] = await db
      .select({ status: executionWorkspaces.status })
      .from(executionWorkspaces)
      .where(eq(executionWorkspaces.id, seeded.executionWorkspaceId));

    expect(readiness?.deliveryState).toBe("merged_via_pr");
    expect(readiness?.warnings).toContain("The workspace has 1 untracked file.");
    expect(sweep).toMatchObject({ archived: 0, cleanupFailed: 1 });
    expect(workspace?.status).toBe("cleanup_failed");
  });

  it("counts large untracked worktrees without allowing destructive cleanup", async () => {
    const seeded = await seedTerminalWorkspace({ mergedPr: true });
    const directory = path.join(seeded.worktreePath, ".worktrees", "task-retry");
    await fs.mkdir(directory, { recursive: true });
    for (let offset = 0; offset < 5_000; offset += 100) {
      await Promise.all(Array.from({ length: 100 }, (_, index) =>
        fs.writeFile(path.join(directory, `${offset + index}-${"source".repeat(32)}.ts`), "uncommitted\n"),
      ));
    }

    const status = await execFileAsync(
      "git",
      ["-C", seeded.worktreePath, "status", "--porcelain", "--untracked-files=all"],
      { maxBuffer: 2 * 1024 * 1024 },
    );
    expect(Buffer.byteLength(status.stdout, "utf8")).toBeGreaterThan(1024 * 1024);

    const readiness = await svc.getCloseReadiness(seeded.executionWorkspaceId);
    expect(readiness?.git).toMatchObject({ hasUntrackedFiles: true, untrackedEntryCount: 5_000 });
    expect(readiness?.warnings).toContain("The workspace has 5000 untracked files.");
    expect(readiness?.blockingReasons).not.toContain(
      "Paperclip could not verify the workspace git status. Retry before destructive cleanup.",
    );
    expect(await svc.sweepTerminalWorkspaces()).toMatchObject({ archived: 0, cleanupFailed: 1 });
    await expect(fs.access(seeded.worktreePath)).resolves.toBeUndefined();
  }, 20_000);

  it("refuses cleanup when the worktree changes after delivery assessment", async () => {
    const seeded = await seedTerminalWorkspace({ mergedPr: true });
    await db.update(executionWorkspaces).set({
      metadata: {
        createdByRuntime: true,
        config: { cleanupCommand: "rm -f late-work.txt" },
      },
    }).where(eq(executionWorkspaces.id, seeded.executionWorkspaceId));
    const racingService = executionWorkspaceService(db, {
      workspaceReaperDeleteEnabled: true,
      inspectExternalWorkspaceUse: async () => ({ busy: false, reason: null }),
      resolvePullRequestDetails: async (_companyId, reference) =>
        pullRequestDetailsByKey.get(`${seeded.companyId}:${reference.number}`) ?? { state: "unknown" as const, headRef: null, headSha: null },
      workspaceReaperCooldownDays: 0,
      beforeTerminalWorkspaceCleanup: async () => {
        await fs.writeFile(path.join(seeded.worktreePath, "late-work.txt"), "not delivered\n", "utf8");
      },
    });

    const sweep = await racingService.sweepTerminalWorkspaces();
    const [workspace] = await db
      .select({ status: executionWorkspaces.status, cleanupReason: executionWorkspaces.cleanupReason })
      .from(executionWorkspaces)
      .where(eq(executionWorkspaces.id, seeded.executionWorkspaceId));

    expect(sweep).toMatchObject({ archived: 0, cleanupFailed: 1 });
    expect(workspace?.status).toBe("cleanup_failed");
    expect(workspace?.cleanupReason).toContain("git worktree changed after delivery was verified");
    await expect(fs.readFile(path.join(seeded.worktreePath, "late-work.txt"), "utf8"))
      .resolves.toBe("not delivered\n");
  });

  it("does not write stale cleanup-failure state onto a newer archive lifecycle", async () => {
    // Reproduce the cleanup-failure race. The reaper archives the workspace at one
    // generation and captures it. The cleanup then throws. Before the catch handler
    // writes the cleanup-failed status, a reopen and a fresh archive raise the
    // generation. The catch handler must skip its write, so the stale failure never
    // overwrites the newer archive lifecycle.
    const seeded = await seedTerminalWorkspace({ mergedPr: true });
    const newerReason = "newer_archive_lifecycle_marker";
    const racingService = executionWorkspaceService(db, {
      workspaceReaperDeleteEnabled: true,
      inspectExternalWorkspaceUse: async () => ({ busy: false, reason: null }),
      resolvePullRequestDetails: async (_companyId, reference) =>
        pullRequestDetailsByKey.get(`${seeded.companyId}:${reference.number}`) ?? { state: "unknown" as const, headRef: null, headSha: null },
      workspaceReaperCooldownDays: 0,
      beforeTerminalWorkspaceCleanup: async (workspace) => {
        // Stand in for a reopen and a fresh archive that ran after this sweep
        // captured the generation. Raise the generation past the captured value,
        // keep the row closed, then force the cleanup to throw.
        await db
          .update(executionWorkspaces)
          .set({
            status: "archived",
            cleanupReason: newerReason,
            metadata: { [EXECUTION_WORKSPACE_LIFECYCLE_GENERATION_METADATA_KEY]: 2 },
            updatedAt: new Date(),
          })
          .where(eq(executionWorkspaces.id, workspace.id));
        throw new Error("forced cleanup failure");
      },
    });

    const sweep = await racingService.sweepTerminalWorkspaces();
    const [workspace] = await db
      .select({
        status: executionWorkspaces.status,
        cleanupReason: executionWorkspaces.cleanupReason,
        metadata: executionWorkspaces.metadata,
      })
      .from(executionWorkspaces)
      .where(eq(executionWorkspaces.id, seeded.executionWorkspaceId));

    expect(sweep).toMatchObject({ cleanupFailed: 1 });
    // The fenced write saw the raised generation and skipped, so the newer
    // lifecycle state survives untouched.
    expect(workspace?.status).toBe("archived");
    expect(workspace?.cleanupReason).toBe(newerReason);
    expect(
      (workspace?.metadata as Record<string, unknown> | null)?.[EXECUTION_WORKSPACE_LIFECYCLE_GENERATION_METADATA_KEY],
    ).toBe(2);
  });

  it("archives terminal workspaces without running configured cleanup hooks", async () => {
    const seeded = await seedTerminalWorkspace({ mergedPr: true });
    const cleanupMarker = path.join(path.dirname(seeded.worktreePath), `cleanup-marker-${randomUUID()}`);
    tempDirs.add(cleanupMarker);
    await db.update(executionWorkspaces).set({
      metadata: {
        createdByRuntime: true,
        config: { cleanupCommand: `touch ${cleanupMarker}` },
      },
    }).where(eq(executionWorkspaces.id, seeded.executionWorkspaceId));

    const sweep = await svc.sweepTerminalWorkspaces();
    const [workspace] = await db
      .select({ status: executionWorkspaces.status })
      .from(executionWorkspaces)
      .where(eq(executionWorkspaces.id, seeded.executionWorkspaceId));

    expect((await readReaperWorkspace(seeded.executionWorkspaceId)).cleanupReason).toBe("issue_terminal");
    expect(sweep).toMatchObject({ archived: 1, cleanupFailed: 0 });
    expect(workspace?.status).toBe("archived");
    await expect(fs.access(seeded.worktreePath)).rejects.toThrow();
    await expect(fs.access(cleanupMarker)).rejects.toThrow();
  });

  it("does not reap a reopened workspace while the source issue is still terminal", async () => {
    // Reproduce the reverse-ordering race. A resume reopens the archived
    // workspace and publishes it active, but the route has not yet changed the
    // source issue out of the terminal state. The sweep must not archive and
    // destroy the rebuilt worktree in this window.
    const seeded = await seedTerminalWorkspace({ mergedPr: true });
    await db
      .update(executionWorkspaces)
      .set({
        status: "active",
        closedAt: null,
        cleanupReason: null,
        cleanupEligibleAt: null,
        metadata: {
          createdByRuntime: true,
          [EXECUTION_WORKSPACE_LIFECYCLE_GENERATION_METADATA_KEY]: 4,
          [EXECUTION_WORKSPACE_REOPEN_PENDING_METADATA_KEY]: true,
          // A fresh timestamp marks the reopen as in flight, so the sweep skips it.
          [EXECUTION_WORKSPACE_REOPEN_PENDING_SINCE_METADATA_KEY]: new Date().toISOString(),
        },
      })
      .where(eq(executionWorkspaces.id, seeded.executionWorkspaceId));

    const sweep = await svc.sweepTerminalWorkspaces();
    const [workspace] = await db
      .select({ status: executionWorkspaces.status, metadata: executionWorkspaces.metadata })
      .from(executionWorkspaces)
      .where(eq(executionWorkspaces.id, seeded.executionWorkspaceId));

    expect(sweep).toMatchObject({ archived: 0, skippedReopened: 1 });
    expect(workspace?.status).toBe("active");
    // The reopen flag stays until the source issue leaves the terminal state.
    expect(metadataHasReopenPendingConsumption(workspace?.metadata as Record<string, unknown> | null)).toBe(true);
    // The rebuilt worktree is intact.
    await expect(fs.access(seeded.worktreePath)).resolves.toBeUndefined();
  });

  it("clears a stranded reopen flag whose consumer never ran, then reaps on a later sweep", async () => {
    // A reopen published the workspace active and set the flag, but the consuming
    // request never moved the source issue out of the terminal state, and the
    // response-end clear never landed. The flag is older than the grace period.
    // The first sweep clears the stranded flag; a later sweep archives the row.
    const seeded = await seedTerminalWorkspace({ mergedPr: true });
    const strandedSince = new Date(Date.now() - 10 * 60 * 1000).toISOString();
    await db
      .update(executionWorkspaces)
      .set({
        status: "active",
        closedAt: null,
        cleanupReason: null,
        cleanupEligibleAt: null,
        metadata: {
          createdByRuntime: true,
          [EXECUTION_WORKSPACE_LIFECYCLE_GENERATION_METADATA_KEY]: 4,
          [EXECUTION_WORKSPACE_REOPEN_PENDING_METADATA_KEY]: true,
          [EXECUTION_WORKSPACE_REOPEN_PENDING_SINCE_METADATA_KEY]: strandedSince,
        },
      })
      .where(eq(executionWorkspaces.id, seeded.executionWorkspaceId));

    const firstSweep = await svc.sweepTerminalWorkspaces();
    const [afterClear] = await db
      .select({ status: executionWorkspaces.status, metadata: executionWorkspaces.metadata })
      .from(executionWorkspaces)
      .where(eq(executionWorkspaces.id, seeded.executionWorkspaceId));

    // The first sweep clears the stranded flag but keeps the row active, so a
    // retried resume can still reuse the rebuilt worktree.
    expect(firstSweep).toMatchObject({ archived: 0, clearedStaleReopenPending: 1 });
    expect(afterClear?.status).toBe("active");
    expect(metadataHasReopenPendingConsumption(afterClear?.metadata as Record<string, unknown> | null)).toBe(false);
    await expect(fs.access(seeded.worktreePath)).resolves.toBeUndefined();

    // A later sweep archives the reclaimed workspace through the normal path.
    const secondSweep = await svc.sweepTerminalWorkspaces();
    const [afterArchive] = await db
      .select({ status: executionWorkspaces.status })
      .from(executionWorkspaces)
      .where(eq(executionWorkspaces.id, seeded.executionWorkspaceId));

    expect(secondSweep).toMatchObject({ archived: 1 });
    expect(afterArchive?.status).toBe("archived");
  });

  it("keeps the reopen fence for a request that outruns the grace period", async () => {
    // A reopen published the workspace active and set the flag. The consuming
    // request still runs, but it outran the grace period, so the flag looks
    // stale by age. A live run owns the fence, so the sweep must not clear it.
    // If the sweep cleared it, a later sweep could archive and destroy the
    // rebuilt worktree under the running request.
    const seeded = await seedTerminalWorkspace({ mergedPr: true, activeRun: true });
    const staleSince = new Date(Date.now() - 10 * 60 * 1000).toISOString();
    await db
      .update(executionWorkspaces)
      .set({
        status: "active",
        closedAt: null,
        cleanupReason: null,
        cleanupEligibleAt: null,
        metadata: {
          createdByRuntime: true,
          [EXECUTION_WORKSPACE_LIFECYCLE_GENERATION_METADATA_KEY]: 4,
          [EXECUTION_WORKSPACE_REOPEN_PENDING_METADATA_KEY]: true,
          [EXECUTION_WORKSPACE_REOPEN_PENDING_SINCE_METADATA_KEY]: staleSince,
        },
      })
      .where(eq(executionWorkspaces.id, seeded.executionWorkspaceId));

    const sweep = await svc.sweepTerminalWorkspaces();
    const [workspace] = await db
      .select({ status: executionWorkspaces.status, metadata: executionWorkspaces.metadata })
      .from(executionWorkspaces)
      .where(eq(executionWorkspaces.id, seeded.executionWorkspaceId));

    // The live run holds the fence, so the sweep skips the workspace and keeps
    // the flag. It clears nothing.
    // Fork: the early active-run gate reports the live fence as skippedReopened.
    expect(sweep).toMatchObject({ archived: 0, skippedDeferred: 0, skippedReopened: 1, clearedStaleReopenPending: 0 });
    expect(workspace?.status).toBe("active");
    expect(metadataHasReopenPendingConsumption(workspace?.metadata as Record<string, unknown> | null)).toBe(true);
    // The rebuilt worktree is intact.
    await expect(fs.access(seeded.worktreePath)).resolves.toBeUndefined();
  });

  it("refreshes the reopen fence for an in-flight request, so a later sweep keeps it", async () => {
    // The consuming request is an HTTP request, not a heartbeat run, so the sweep
    // cannot see it through the active-run check. The request re-stamps the flag on
    // an interval below the grace period. This test drives one re-stamp on a flag
    // that already looks stale by age. After the re-stamp the flag looks fresh, so
    // the sweep skips the workspace and clears nothing, even with no active run.
    const seeded = await seedTerminalWorkspace({ mergedPr: true });
    const staleSince = new Date(Date.now() - 10 * 60 * 1000).toISOString();
    await db
      .update(executionWorkspaces)
      .set({
        status: "active",
        closedAt: null,
        cleanupReason: null,
        cleanupEligibleAt: null,
        metadata: {
          createdByRuntime: true,
          [EXECUTION_WORKSPACE_LIFECYCLE_GENERATION_METADATA_KEY]: 4,
          [EXECUTION_WORKSPACE_REOPEN_PENDING_METADATA_KEY]: true,
          [EXECUTION_WORKSPACE_REOPEN_PENDING_SINCE_METADATA_KEY]: staleSince,
        },
      })
      .where(eq(executionWorkspaces.id, seeded.executionWorkspaceId));

    const result = await svc.refreshReopenPendingConsumption({
      workspaceId: seeded.executionWorkspaceId,
      expectedGeneration: 4,
    });
    expect(result).toEqual({ refreshed: true });

    const [afterRefresh] = await db
      .select({ metadata: executionWorkspaces.metadata })
      .from(executionWorkspaces)
      .where(eq(executionWorkspaces.id, seeded.executionWorkspaceId));
    const refreshedSince = readMetadataReopenPendingConsumptionSince(
      afterRefresh?.metadata as Record<string, unknown> | null,
    );
    // The re-stamp moved the timestamp forward, so the flag no longer looks stale.
    expect(refreshedSince).not.toBeNull();
    expect(refreshedSince!.getTime()).toBeGreaterThan(new Date(staleSince).getTime());

    const sweep = await svc.sweepTerminalWorkspaces();
    const [workspace] = await db
      .select({ status: executionWorkspaces.status, metadata: executionWorkspaces.metadata })
      .from(executionWorkspaces)
      .where(eq(executionWorkspaces.id, seeded.executionWorkspaceId));

    // The fresh flag keeps the fence, so the sweep skips the workspace and clears
    // nothing, even though no heartbeat run owns it.
    expect(sweep).toMatchObject({ archived: 0, skippedReopened: 1, clearedStaleReopenPending: 0 });
    expect(workspace?.status).toBe("active");
    expect(metadataHasReopenPendingConsumption(workspace?.metadata as Record<string, unknown> | null)).toBe(true);
    await expect(fs.access(seeded.worktreePath)).resolves.toBeUndefined();
  });

  it("does not refresh the reopen fence when a newer generation owns it", async () => {
    // A newer reopen or an archive raised the generation, so the flag belongs to a
    // new owner. A stale caller must not re-stamp another owner's fence. The
    // refresh reports refreshed=false and leaves the timestamp unchanged.
    const seeded = await seedTerminalWorkspace({ mergedPr: true });
    const since = new Date(Date.now() - 60 * 1000).toISOString();
    await db
      .update(executionWorkspaces)
      .set({
        status: "active",
        closedAt: null,
        cleanupReason: null,
        cleanupEligibleAt: null,
        metadata: {
          createdByRuntime: true,
          [EXECUTION_WORKSPACE_LIFECYCLE_GENERATION_METADATA_KEY]: 7,
          [EXECUTION_WORKSPACE_REOPEN_PENDING_METADATA_KEY]: true,
          [EXECUTION_WORKSPACE_REOPEN_PENDING_SINCE_METADATA_KEY]: since,
        },
      })
      .where(eq(executionWorkspaces.id, seeded.executionWorkspaceId));

    const result = await svc.refreshReopenPendingConsumption({
      workspaceId: seeded.executionWorkspaceId,
      expectedGeneration: 4,
    });
    expect(result).toEqual({ refreshed: false });

    const [afterRefresh] = await db
      .select({ metadata: executionWorkspaces.metadata })
      .from(executionWorkspaces)
      .where(eq(executionWorkspaces.id, seeded.executionWorkspaceId));
    const unchangedSince = readMetadataReopenPendingConsumptionSince(
      afterRefresh?.metadata as Record<string, unknown> | null,
    );
    expect(unchangedSince?.toISOString()).toBe(since);
  });

  it("does not refresh the reopen fence when the flag is already clear", async () => {
    // The response-end clear already removed the flag. A late keepalive tick must
    // not revive it. The refresh reports refreshed=false and adds no flag.
    const seeded = await seedTerminalWorkspace({ mergedPr: true });
    await db
      .update(executionWorkspaces)
      .set({
        status: "active",
        closedAt: null,
        cleanupReason: null,
        cleanupEligibleAt: null,
        metadata: {
          createdByRuntime: true,
          [EXECUTION_WORKSPACE_LIFECYCLE_GENERATION_METADATA_KEY]: 4,
        },
      })
      .where(eq(executionWorkspaces.id, seeded.executionWorkspaceId));

    const result = await svc.refreshReopenPendingConsumption({
      workspaceId: seeded.executionWorkspaceId,
      expectedGeneration: 4,
    });
    expect(result).toEqual({ refreshed: false });

    const [afterRefresh] = await db
      .select({ metadata: executionWorkspaces.metadata })
      .from(executionWorkspaces)
      .where(eq(executionWorkspaces.id, seeded.executionWorkspaceId));
    expect(metadataHasReopenPendingConsumption(afterRefresh?.metadata as Record<string, unknown> | null)).toBe(false);
  });

  it("clears the reopen flag once the source issue leaves the terminal state", async () => {
    // The resume transition committed, so the source issue is non-terminal. The
    // sweep clears the stale reopen flag so a later terminal cycle can reap the
    // workspace normally.
    const seeded = await seedTerminalWorkspace({ mergedPr: true });
    await db
      .update(executionWorkspaces)
      .set({
        metadata: {
          createdByRuntime: true,
          [EXECUTION_WORKSPACE_LIFECYCLE_GENERATION_METADATA_KEY]: 4,
          [EXECUTION_WORKSPACE_REOPEN_PENDING_METADATA_KEY]: true,
        },
      })
      .where(eq(executionWorkspaces.id, seeded.executionWorkspaceId));
    await db
      .update(issues)
      .set({ status: "in_progress" })
      .where(eq(issues.id, seeded.sourceIssueId));

    const sweep = await svc.sweepTerminalWorkspaces();
    const [workspace] = await db
      .select({ status: executionWorkspaces.status, metadata: executionWorkspaces.metadata })
      .from(executionWorkspaces)
      .where(eq(executionWorkspaces.id, seeded.executionWorkspaceId));

    expect(sweep).toMatchObject({ archived: 0, skippedNonTerminalTree: 1 });
    expect(workspace?.status).toBe("active");
    expect(metadataHasReopenPendingConsumption(workspace?.metadata as Record<string, unknown> | null)).toBe(false);
    await expect(fs.access(seeded.worktreePath)).resolves.toBeUndefined();
  });

  it("refuses to archive a reopen-pending workspace and leaves the row unchanged", async () => {
    // Close the second destructive path. The archive route calls
    // archiveWorkspaceUnderLifecycleLock. A reopen published this row active with
    // the reopen-pending flag while the source issue is still terminal. The
    // archive must not close or clear the flag, so the destruction fence never
    // removes the rebuilt worktree during the reopen consumption window.
    const seeded = await seedTerminalWorkspace({ mergedPr: true });
    await db
      .update(executionWorkspaces)
      .set({
        status: "active",
        closedAt: null,
        cleanupReason: null,
        cleanupEligibleAt: null,
        metadata: {
          createdByRuntime: true,
          [EXECUTION_WORKSPACE_LIFECYCLE_GENERATION_METADATA_KEY]: 4,
          [EXECUTION_WORKSPACE_REOPEN_PENDING_METADATA_KEY]: true,
        },
      })
      .where(eq(executionWorkspaces.id, seeded.executionWorkspaceId));

    const result = await svc.archiveWorkspaceUnderLifecycleLock({
      id: seeded.executionWorkspaceId,
      patch: {},
      closedAt: new Date(),
    });

    expect(result).toEqual({ outcome: "reopen_pending" });

    const [workspace] = await db
      .select({
        status: executionWorkspaces.status,
        closedAt: executionWorkspaces.closedAt,
        metadata: executionWorkspaces.metadata,
      })
      .from(executionWorkspaces)
      .where(eq(executionWorkspaces.id, seeded.executionWorkspaceId));

    // The row stays active, keeps the flag, and keeps its generation.
    expect(workspace?.status).toBe("active");
    expect(workspace?.closedAt).toBeNull();
    expect(metadataHasReopenPendingConsumption(workspace?.metadata as Record<string, unknown> | null)).toBe(true);
    expect(
      (workspace?.metadata as Record<string, unknown> | null)?.[EXECUTION_WORKSPACE_LIFECYCLE_GENERATION_METADATA_KEY],
    ).toBe(4);
    // The rebuilt worktree is intact.
    await expect(fs.access(seeded.worktreePath)).resolves.toBeUndefined();
  });

  it("does not overwrite a newer archive when a stale cleanup failure lands late", async () => {
    // The archive route records a cleanup failure through the generation-fenced
    // write after the destructive cleanup throws. Simulate a reopen and a fresh
    // archive that raised the generation before the stale failure lands. The
    // generation guard skips the stale write, so the newer archive keeps its own
    // closedAt, cleanupReason, and status.
    const seeded = await seedTerminalWorkspace({ mergedPr: true });
    const staleClosedAt = new Date(Date.now() - 60_000);
    // The first archive closed the row at generation 2.
    await db
      .update(executionWorkspaces)
      .set({
        status: "archived",
        closedAt: staleClosedAt,
        metadata: {
          createdByRuntime: true,
          [EXECUTION_WORKSPACE_LIFECYCLE_GENERATION_METADATA_KEY]: 2,
        },
      })
      .where(eq(executionWorkspaces.id, seeded.executionWorkspaceId));

    // A resume reopened the row and a fresh archive raised the generation to 3.
    const newerClosedAt = new Date();
    await db
      .update(executionWorkspaces)
      .set({
        status: "archived",
        closedAt: newerClosedAt,
        cleanupReason: "newer archive",
        metadata: {
          createdByRuntime: true,
          [EXECUTION_WORKSPACE_LIFECYCLE_GENERATION_METADATA_KEY]: 3,
        },
      })
      .where(eq(executionWorkspaces.id, seeded.executionWorkspaceId));

    // The first archive's cleanup failure lands late at the captured generation 2.
    const skipped = await svc.applyClosedWorkspaceCleanupOutcome({
      id: seeded.executionWorkspaceId,
      closedAt: staleClosedAt,
      capturedGeneration: 2,
      cleanupReason: "stale teardown boom",
      markCleanupFailed: true,
    });
    expect(skipped).toBeNull();

    const [row] = await db
      .select({
        status: executionWorkspaces.status,
        closedAt: executionWorkspaces.closedAt,
        cleanupReason: executionWorkspaces.cleanupReason,
      })
      .from(executionWorkspaces)
      .where(eq(executionWorkspaces.id, seeded.executionWorkspaceId));
    // The newer archive survives; the stale failure did not overwrite it.
    expect(row?.status).toBe("archived");
    expect(row?.cleanupReason).toBe("newer archive");
    expect(row?.closedAt?.getTime()).toBe(newerClosedAt.getTime());
  });

  it("applies the cleanup outcome only while the row is still closed at the captured generation", async () => {
    // The archive route records the cleanup outcome after the destruction fence
    // returns. While the row is still closed at the captured generation, the
    // guarded write records the warnings and the cleanup_failed status. After a
    // resume reopened the row and raised the generation, the guard skips the write
    // so a stale patch does not overwrite the rebuilt worktree's active state.
    const seeded = await seedTerminalWorkspace({ mergedPr: true });
    await db
      .update(executionWorkspaces)
      .set({
        status: "archived",
        closedAt: new Date(),
        metadata: {
          createdByRuntime: true,
          [EXECUTION_WORKSPACE_LIFECYCLE_GENERATION_METADATA_KEY]: 2,
        },
      })
      .where(eq(executionWorkspaces.id, seeded.executionWorkspaceId));

    const closedAt = new Date();
    const applied = await svc.applyClosedWorkspaceCleanupOutcome({
      id: seeded.executionWorkspaceId,
      closedAt,
      capturedGeneration: 2,
      cleanupReason: "teardown warning",
      markCleanupFailed: true,
    });
    expect(applied?.status).toBe("cleanup_failed");
    expect(applied?.cleanupReason).toBe("teardown warning");

    // Simulate a resume that reopened the row and raised the generation after the
    // destruction fence returned.
    await db
      .update(executionWorkspaces)
      .set({
        status: "active",
        closedAt: null,
        cleanupReason: null,
        metadata: {
          createdByRuntime: true,
          [EXECUTION_WORKSPACE_LIFECYCLE_GENERATION_METADATA_KEY]: 3,
        },
      })
      .where(eq(executionWorkspaces.id, seeded.executionWorkspaceId));

    const skipped = await svc.applyClosedWorkspaceCleanupOutcome({
      id: seeded.executionWorkspaceId,
      closedAt: new Date(),
      capturedGeneration: 2,
      cleanupReason: "stale teardown warning",
      markCleanupFailed: true,
    });
    expect(skipped).toBeNull();

    const [row] = await db
      .select({ status: executionWorkspaces.status, cleanupReason: executionWorkspaces.cleanupReason })
      .from(executionWorkspaces)
      .where(eq(executionWorkspaces.id, seeded.executionWorkspaceId));
    // The reopened active row survives; the stale cleanup patch did not land.
    expect(row?.status).toBe("active");
    expect(row?.cleanupReason).toBeNull();
  });

  it("routes every terminal-workspace write through one generation-fenced gateway that skips a stale generation", async () => {
    // One gateway gates every destructive terminal-workspace write. This test
    // raises the lifecycle generation past the value each writer captured, then
    // drives all four refactored writers. Each writer must skip, because the one
    // gateway sees the newer generation. This proves the single choke-point.

    // Writer 1 (clearReopenPendingConsumptionUnderLock), reached through
    // clearReopenPendingConsumptionForUnconsumedReopen. A reopen published the row
    // active at generation 5 and set the flag. A newer reopen then raised the
    // generation to 6. A clear that presents the stale generation 5 must skip.
    const clearSeed = await seedTerminalWorkspace({ mergedPr: true });
    const clearSince = new Date(Date.now() - 60_000).toISOString();
    await db
      .update(executionWorkspaces)
      .set({
        status: "active",
        closedAt: null,
        cleanupReason: null,
        cleanupEligibleAt: null,
        metadata: {
          createdByRuntime: true,
          [EXECUTION_WORKSPACE_LIFECYCLE_GENERATION_METADATA_KEY]: 6,
          [EXECUTION_WORKSPACE_REOPEN_PENDING_METADATA_KEY]: true,
          [EXECUTION_WORKSPACE_REOPEN_PENDING_SINCE_METADATA_KEY]: clearSince,
        },
      })
      .where(eq(executionWorkspaces.id, clearSeed.executionWorkspaceId));
    const clearResult = await svc.clearReopenPendingConsumptionForUnconsumedReopen({
      workspaceId: clearSeed.executionWorkspaceId,
      issue: { id: clearSeed.sourceIssueId, companyId: clearSeed.companyId },
      actor: { agentId: null, actorType: "user" },
      expectedGeneration: 5,
    });
    expect(clearResult).toEqual({ cleared: false });
    const [afterClear] = await db
      .select({ metadata: executionWorkspaces.metadata })
      .from(executionWorkspaces)
      .where(eq(executionWorkspaces.id, clearSeed.executionWorkspaceId));
    // The newer owner keeps its flag, so the stale clear did not touch the fence.
    expect(metadataHasReopenPendingConsumption(afterClear?.metadata as Record<string, unknown> | null)).toBe(true);

    // Writer 2 (refreshReopenPendingConsumptionUnderLock), reached through
    // refreshReopenPendingConsumption. A refresh that presents the stale
    // generation 5 must skip and leave the timestamp unchanged.
    const refreshResult = await svc.refreshReopenPendingConsumption({
      workspaceId: clearSeed.executionWorkspaceId,
      expectedGeneration: 5,
    });
    expect(refreshResult).toEqual({ refreshed: false });
    const [afterRefresh] = await db
      .select({ metadata: executionWorkspaces.metadata })
      .from(executionWorkspaces)
      .where(eq(executionWorkspaces.id, clearSeed.executionWorkspaceId));
    expect(
      readMetadataReopenPendingConsumptionSince(afterRefresh?.metadata as Record<string, unknown> | null)?.toISOString(),
    ).toBe(clearSince);

    // Writer 3 (cleanupTerminalWorkspace) runs its destructive cleanup through the
    // same gateway call as fenceClosedWorkspaceDestruction, with the same
    // closed-status guard. The row is closed at generation 3, but the caller
    // captured generation 2, so the gateway skips and never runs the destroy body.
    const destroySeed = await seedTerminalWorkspace({ mergedPr: true });
    await db
      .update(executionWorkspaces)
      .set({
        status: "archived",
        closedAt: new Date(),
        metadata: {
          createdByRuntime: true,
          [EXECUTION_WORKSPACE_LIFECYCLE_GENERATION_METADATA_KEY]: 3,
        },
      })
      .where(eq(executionWorkspaces.id, destroySeed.executionWorkspaceId));
    const destroy = vi.fn(async () => "destroyed");
    const destroyResult = await svc.fenceClosedWorkspaceDestruction({
      workspaceId: destroySeed.executionWorkspaceId,
      capturedGeneration: 2,
      destroy,
    });
    expect(destroyResult).toEqual({ skippedReopened: true });
    expect(destroy).not.toHaveBeenCalled();

    // Writer 4 (markTerminalCleanupFailedFenced). The reaper archives the row at
    // one generation and captures it. The cleanup then throws. Before the catch
    // handler writes cleanup_failed, a reopen and a fresh archive raise the
    // generation. The fenced write must skip, so the newer archive survives.
    const failSeed = await seedTerminalWorkspace({ mergedPr: true });
    const newerReason = "newer_archive_lifecycle_marker";
    const racingService = executionWorkspaceService(db, {
      workspaceReaperDeleteEnabled: true,
      inspectExternalWorkspaceUse: async () => ({ busy: false, reason: null }),
      resolvePullRequestDetails: async (_companyId, reference) =>
        pullRequestDetailsByKey.get(`${failSeed.companyId}:${reference.number}`) ?? { state: "unknown" as const, headRef: null, headSha: null },
      workspaceReaperCooldownDays: 0,
      beforeTerminalWorkspaceCleanup: async (workspace) => {
        await db
          .update(executionWorkspaces)
          .set({
            status: "archived",
            cleanupReason: newerReason,
            metadata: { [EXECUTION_WORKSPACE_LIFECYCLE_GENERATION_METADATA_KEY]: 2 },
            updatedAt: new Date(),
          })
          .where(eq(executionWorkspaces.id, workspace.id));
        throw new Error("forced cleanup failure");
      },
    });
    const sweep = await racingService.sweepTerminalWorkspaces();
    expect(sweep).toMatchObject({ cleanupFailed: 1 });
    const [afterFail] = await db
      .select({
        status: executionWorkspaces.status,
        cleanupReason: executionWorkspaces.cleanupReason,
        metadata: executionWorkspaces.metadata,
      })
      .from(executionWorkspaces)
      .where(eq(executionWorkspaces.id, failSeed.executionWorkspaceId));
    // The fenced write saw the raised generation and skipped, so the newer
    // lifecycle state survives untouched.
    expect(afterFail?.status).toBe("archived");
    expect(afterFail?.cleanupReason).toBe(newerReason);
    expect(
      (afterFail?.metadata as Record<string, unknown> | null)?.[EXECUTION_WORKSPACE_LIFECYCLE_GENERATION_METADATA_KEY],
    ).toBe(2);
  });

  it("holds Git index and ref locks across terminal cleanup", async () => {
    const seeded = await seedTerminalWorkspace({ mergedPr: true });
    await db.update(executionWorkspaces).set({
      metadata: {
        createdByRuntime: true,
        gitBranchOwnershipVersion: 1,
      },
    }).where(eq(executionWorkspaces.id, seeded.executionWorkspaceId));
    let commitFailure = "";
    let refUpdateFailure = "";
    const lockingService = executionWorkspaceService(db, {
      workspaceReaperDeleteEnabled: true,
      inspectExternalWorkspaceUse: async () => ({ busy: false, reason: null }),
      resolvePullRequestDetails: async (_companyId, reference) =>
        pullRequestDetailsByKey.get(`${seeded.companyId}:${reference.number}`) ?? { state: "unknown" as const, headRef: null, headSha: null },
      workspaceReaperCooldownDays: 0,
      beforeTerminalWorkspaceCleanup: async () => {
        try {
          await runGit(seeded.worktreePath, ["commit", "--allow-empty", "-m", "Late commit"]);
        } catch (error) {
          commitFailure = error instanceof Error ? error.message : String(error);
        }
        try {
          await runGit(seeded.worktreePath, ["update-ref", "HEAD", seeded.headSha!]);
        } catch (error) {
          refUpdateFailure = error instanceof Error ? error.message : String(error);
        }
      },
    });

    const sweep = await lockingService.sweepTerminalWorkspaces();
    const [workspace] = await db
      .select({ status: executionWorkspaces.status, cleanupReason: executionWorkspaces.cleanupReason })
      .from(executionWorkspaces)
      .where(eq(executionWorkspaces.id, seeded.executionWorkspaceId));

    expect(commitFailure).toContain("index.lock");
    expect(refUpdateFailure).toMatch(/HEAD\.lock|refs\/heads\/PAP-16015-delivery\.lock/);
    expect(sweep).toMatchObject({ archived: 1, cleanupFailed: 0 });
    expect(workspace).toMatchObject({ status: "archived", cleanupReason: "issue_terminal" });
    await expect(fs.access(seeded.worktreePath)).rejects.toThrow();
    expect(await readGit(seeded.repoRoot, ["branch", "--list", "PAP-16015-delivery"])).toBeNull();
  });

  it("does not treat a descendant PR on the shared workspace as parent delivery evidence", async () => {
    const seeded = await seedTerminalWorkspace();
    const descendantIssueId = randomUUID();
    await db.insert(issues).values({
      id: descendantIssueId,
      companyId: seeded.companyId,
      projectId: seeded.projectId,
      parentId: seeded.sourceIssueId,
      title: "Delivered descendant",
      status: "done",
      priority: "medium",
      executionWorkspaceId: seeded.executionWorkspaceId,
    });
    await db.insert(issueWorkProducts).values({
      companyId: seeded.companyId,
      issueId: descendantIssueId,
      executionWorkspaceId: seeded.executionWorkspaceId,
      type: "pull_request",
      provider: "github",
      title: "Descendant delivery",
      url: "https://github.com/paperclipai/paperclip/pull/10625",
      status: "merged",
    });

    const readiness = await svc.getCloseReadiness(seeded.executionWorkspaceId);
    const sweep = await svc.sweepTerminalWorkspaces();
    const [parentWorkspace] = await db
      .select({ status: executionWorkspaces.status })
      .from(executionWorkspaces)
      .where(eq(executionWorkspaces.id, seeded.executionWorkspaceId));

    expect(readiness?.deliveryState).toBe("unmerged");
    expect(sweep).toMatchObject({ archived: 0, cleanupFailed: 1 });
    expect(parentWorkspace?.status).toBe("cleanup_failed");
  });

  it("reaps only fully-terminal delivered workspaces without active checkout runs", async () => {
    const eligible = await seedTerminalWorkspace({ mergedPr: true, childStatus: "done" });
    const activeRun = await seedTerminalWorkspace({ mergedPr: true, activeRun: true });
    const openDescendant = await seedTerminalWorkspace({ mergedPr: true, childStatus: "todo" });
    const undelivered = await seedTerminalWorkspace();

    const result = await svc.sweepTerminalWorkspaces();
    const rows = await db
      .select({ id: executionWorkspaces.id, status: executionWorkspaces.status, cleanupEligibleAt: executionWorkspaces.cleanupEligibleAt, cleanupReason: executionWorkspaces.cleanupReason })
      .from(executionWorkspaces)
      .where(inArray(executionWorkspaces.id, [
        eligible.executionWorkspaceId,
        activeRun.executionWorkspaceId,
        openDescendant.executionWorkspaceId,
        undelivered.executionWorkspaceId,
      ]));
    const byId = new Map(rows.map((row) => [row.id, row]));

    // Fork: the early active-run gate reports the active checkout run as skippedActiveRun.
    expect(result).toMatchObject({ archived: 1, cleanupFailed: 1, skippedActiveRun: 1, skippedDeferred: 0, skippedReopened: 0, skippedNonTerminalTree: 1 });
    expect(byId.get(eligible.executionWorkspaceId)).toMatchObject({ status: "archived", cleanupReason: "issue_terminal" });
    expect(byId.get(eligible.executionWorkspaceId)?.cleanupEligibleAt).toBeInstanceOf(Date);
    expect(byId.get(activeRun.executionWorkspaceId)?.status).toBe("active");
    expect(byId.get(openDescendant.executionWorkspaceId)?.status).toBe("active");
    expect(byId.get(undelivered.executionWorkspaceId)?.status).toBe("cleanup_failed");

    const second = await svc.sweepTerminalWorkspaces();
    expect(second.archived).toBe(0);
    expect((await db.select().from(executionWorkspaces).where(eq(executionWorkspaces.id, eligible.executionWorkspaceId)))[0]?.status).toBe("archived");

    await issueService(db).update(eligible.sourceIssueId, {
      status: "todo",
      actorUserId: "local-board",
    });
    const reopenedWorkspace = await db
      .select({ status: executionWorkspaces.status })
      .from(executionWorkspaces)
      .where(eq(executionWorkspaces.id, eligible.executionWorkspaceId))
      .then((rows) => rows[0]);
    const reopenActivities = await db
      .select({ action: activityLog.action })
      .from(activityLog)
      .where(eq(activityLog.entityId, eligible.executionWorkspaceId));
    expect(reopenedWorkspace?.status).toBe("archived");
    expect(reopenActivities).toContainEqual({ action: "execution_workspace.source_issue_reopened" });
  }, 20_000);

  it("allows archiving shared workspace sessions with warnings even when issues are still open", async () => {
    const companyId = randomUUID();
    const projectId = randomUUID();
    const projectWorkspaceId = randomUUID();
    const executionWorkspaceId = randomUUID();

    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix: "PAP",
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(projects).values({
      id: projectId,
      companyId,
      name: "Workspaces",
      status: "in_progress",
      executionWorkspacePolicy: {
        enabled: true,
      },
    });
    await db.insert(projectWorkspaces).values({
      id: projectWorkspaceId,
      companyId,
      projectId,
      name: "Primary",
      sourceType: "local_path",
      isPrimary: true,
      cwd: "/tmp/paperclip-primary",
    });
    await db.insert(executionWorkspaces).values({
      id: executionWorkspaceId,
      companyId,
      projectId,
      projectWorkspaceId,
      mode: "shared_workspace",
      strategyType: "project_primary",
      name: "Shared workspace",
      status: "active",
      providerType: "local_fs",
      cwd: "/tmp/paperclip-primary",
      metadata: {
        config: {
          teardownCommand: "bash ./scripts/teardown.sh",
        },
      },
    });
    await db.insert(issues).values({
      id: randomUUID(),
      companyId,
      projectId,
      title: "Still working",
      status: "todo",
      priority: "medium",
      executionWorkspaceId,
    });

    const readiness = await svc.getCloseReadiness(executionWorkspaceId);

    expect(readiness).toMatchObject({
      workspaceId: executionWorkspaceId,
      deliveryState: "unknown",
      state: "ready_with_warnings",
      isSharedWorkspace: true,
      isProjectPrimaryWorkspace: true,
      isDestructiveCloseAllowed: true,
    });
    expect(readiness?.blockingReasons).toEqual([]);
    expect(readiness?.warnings).toEqual(expect.arrayContaining([
      "This workspace is still linked to an open issue. Archiving it will detach this shared workspace session from those issues, but keep the underlying project workspace available.",
      "This shared workspace session points at project workspace infrastructure. Archiving it only removes the session record.",
    ]));
  });

  async function seedSharedLocalWorkspace(cwd: string, options: { metadata?: Record<string, unknown> } = {}) {
    const companyId = randomUUID();
    const projectId = randomUUID();
    const projectWorkspaceId = randomUUID();
    const executionWorkspaceId = randomUUID();
    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix: "PAP",
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(projects).values({
      id: projectId,
      companyId,
      name: "Workspaces",
      status: "in_progress",
      executionWorkspacePolicy: { enabled: true },
    });
    await db.insert(projectWorkspaces).values({
      id: projectWorkspaceId,
      companyId,
      projectId,
      name: "Primary",
      sourceType: "local_path",
      isPrimary: true,
      cwd,
    });
    await db.insert(executionWorkspaces).values({
      id: executionWorkspaceId,
      companyId,
      projectId,
      projectWorkspaceId,
      mode: "shared_workspace",
      strategyType: "project_primary",
      name: "Shared workspace",
      status: "active",
      providerType: "local_fs",
      cwd,
      metadata: options.metadata ?? null,
    });
    return { executionWorkspaceId };
  }

  it("treats an existing workspace directory that is not a git repository as ready", async () => {
    const workspaceDir = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-non-git-workspace-"));
    tempDirs.add(workspaceDir);
    await fs.writeFile(path.join(workspaceDir, "notes.txt"), "plain files\n", "utf8");
    const { executionWorkspaceId } = await seedSharedLocalWorkspace(workspaceDir);

    const readiness = await svc.getCloseReadiness(executionWorkspaceId);

    expect(readiness).toMatchObject({
      state: "ready_with_warnings",
      isDestructiveCloseAllowed: true,
      git: { repoRoot: null, hasDirtyTrackedFiles: false, hasUntrackedFiles: false },
    });
    expect(readiness?.blockingReasons).toEqual([]);
    expect(readiness?.warnings.some((warning) => warning.startsWith("Could not inspect git status"))).toBe(false);
  });

  it("plans removal of a runtime-created plain workspace directory", async () => {
    const parentDir = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-non-git-runtime-"));
    tempDirs.add(parentDir);
    const workspaceDir = path.join(parentDir, "task");
    await fs.mkdir(workspaceDir);
    const { executionWorkspaceId } = await seedSharedLocalWorkspace(workspaceDir, {
      metadata: { createdByRuntime: true },
    });
    await db.update(projectWorkspaces).set({ cwd: path.join(parentDir, "primary") })
      .where(eq(projectWorkspaces.cwd, workspaceDir));

    const readiness = await svc.getCloseReadiness(executionWorkspaceId);

    expect(readiness?.blockingReasons).toEqual([]);
    expect(readiness?.git).toMatchObject({ repoRoot: null, createdByRuntime: true });
    expect(readiness?.plannedActions.map((action) => action.kind)).toContain("remove_local_directory");
  });

  it("still blocks close when an ancestor directory holds an unreadable .git marker", async () => {
    const parentDir = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-ancestor-git-workspace-"));
    tempDirs.add(parentDir);
    await fs.writeFile(path.join(parentDir, ".git"), `gitdir: ${path.join(parentDir, "missing-git-dir")}\n`, "utf8");
    const workspaceDir = path.join(parentDir, "nested", "task");
    await fs.mkdir(workspaceDir, { recursive: true });
    const { executionWorkspaceId } = await seedSharedLocalWorkspace(workspaceDir);

    const readiness = await svc.getCloseReadiness(executionWorkspaceId);

    expect(readiness).toMatchObject({ state: "blocked", isDestructiveCloseAllowed: false });
    expect(readiness?.blockingReasons).toContain(
      "Paperclip could not verify the workspace git status. Retry before destructive cleanup.",
    );
  });

  it("still blocks close when the workspace .git marker is a dangling symlink", async () => {
    const workspaceDir = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-dangling-git-workspace-"));
    tempDirs.add(workspaceDir);
    await fs.symlink(path.join(workspaceDir, "unmounted-repo", ".git"), path.join(workspaceDir, ".git"));
    const { executionWorkspaceId } = await seedSharedLocalWorkspace(workspaceDir);

    const readiness = await svc.getCloseReadiness(executionWorkspaceId);

    expect(readiness).toMatchObject({ state: "blocked", isDestructiveCloseAllowed: false });
    expect(readiness?.blockingReasons).toContain(
      "Paperclip could not verify the workspace git status. Retry before destructive cleanup.",
    );
  });

  it("still blocks close when a workspace git repository cannot be inspected", async () => {
    const workspaceDir = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-broken-git-workspace-"));
    tempDirs.add(workspaceDir);
    // A worktree-style .git pointer whose git dir is missing: git refuses to read it.
    await fs.writeFile(path.join(workspaceDir, ".git"), `gitdir: ${path.join(workspaceDir, "missing-git-dir")}\n`, "utf8");
    const { executionWorkspaceId } = await seedSharedLocalWorkspace(workspaceDir);

    const readiness = await svc.getCloseReadiness(executionWorkspaceId);

    expect(readiness).toMatchObject({ state: "blocked", isDestructiveCloseAllowed: false });
    expect(readiness?.blockingReasons).toContain(
      "Paperclip could not verify the workspace git status. Retry before destructive cleanup.",
    );
  });

  it("clears matching environment selections transactionally without touching other workspaces", async () => {
    const companyId = randomUUID();
    const projectId = randomUUID();
    const matchingWorkspaceId = randomUUID();
    const otherWorkspaceId = randomUUID();
    const untouchedWorkspaceId = randomUUID();
    const environmentId = randomUUID();

    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix: "PAP",
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(projects).values({
      id: projectId,
      companyId,
      name: "Workspace cleanup",
      status: "in_progress",
      executionWorkspacePolicy: {
        enabled: true,
      },
    });
    await db.insert(executionWorkspaces).values([
      {
        id: matchingWorkspaceId,
        companyId,
        projectId,
        mode: "isolated_workspace",
        strategyType: "directory",
        name: "Matching workspace",
        status: "active",
        providerType: "local_fs",
        cwd: "/tmp/workspace-a",
        metadata: {
          source: "manual",
          config: {
            environmentId,
            cleanupCommand: "echo clean",
          },
        },
      },
      {
        id: otherWorkspaceId,
        companyId,
        projectId,
        mode: "isolated_workspace",
        strategyType: "directory",
        name: "Different environment",
        status: "active",
        providerType: "local_fs",
        cwd: "/tmp/workspace-b",
        metadata: {
          source: "manual",
          config: {
            environmentId: randomUUID(),
          },
        },
      },
      {
        id: untouchedWorkspaceId,
        companyId,
        projectId,
        mode: "isolated_workspace",
        strategyType: "directory",
        name: "No environment",
        status: "active",
        providerType: "local_fs",
        cwd: "/tmp/workspace-c",
        metadata: {
          source: "manual",
        },
      },
    ]);

    const cleared = await svc.clearEnvironmentSelection(companyId, environmentId);

    expect(cleared).toBe(1);

    const rows = await db
      .select({
        id: executionWorkspaces.id,
        metadata: executionWorkspaces.metadata,
      })
      .from(executionWorkspaces)
      .where(inArray(executionWorkspaces.id, [matchingWorkspaceId, otherWorkspaceId, untouchedWorkspaceId]));

    const byId = new Map(rows.map((row) => [row.id, row.metadata as Record<string, unknown> | null]));
    expect(readExecutionWorkspaceConfig(byId.get(matchingWorkspaceId) ?? null)).toMatchObject({
      environmentId: null,
      cleanupCommand: "echo clean",
    });
    expect(readExecutionWorkspaceConfig(byId.get(otherWorkspaceId) ?? null)).toMatchObject({
      environmentId: expect.any(String),
    });
    expect(readExecutionWorkspaceConfig(byId.get(untouchedWorkspaceId) ?? null)).toBeNull();
  });

  it("limits reusable summaries to open non-shared execution workspaces", async () => {
    const companyId = randomUUID();
    const projectId = randomUUID();
    const openWorkspaceId = randomUUID();
    const sharedWorkspaceId = randomUUID();
    const closedWorkspaceId = randomUUID();

    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix: "PAP",
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(projects).values({
      id: projectId,
      companyId,
      name: "Reusable workspaces",
      status: "in_progress",
      executionWorkspacePolicy: {
        enabled: true,
      },
    });
    await db.insert(executionWorkspaces).values([
      {
        id: openWorkspaceId,
        companyId,
        projectId,
        mode: "isolated_workspace",
        strategyType: "git_worktree",
        name: "Open isolated workspace",
        status: "idle",
        providerType: "git_worktree",
        cwd: "/tmp/open-workspace",
        branchName: "paperclip/open",
      },
      {
        id: sharedWorkspaceId,
        companyId,
        projectId,
        mode: "shared_workspace",
        strategyType: "project_primary",
        name: "Shared session",
        status: "active",
        providerType: "local_fs",
        cwd: "/tmp/project-primary",
      },
      {
        id: closedWorkspaceId,
        companyId,
        projectId,
        mode: "isolated_workspace",
        strategyType: "git_worktree",
        name: "Closed isolated workspace",
        status: "active",
        providerType: "git_worktree",
        cwd: "/tmp/closed-workspace",
        closedAt: new Date("2026-05-23T20:00:00.000Z"),
      },
    ]);

    const summaries = await svc.listSummaries(companyId, {
      projectId,
      reuseEligible: true,
    });

    expect(summaries).toEqual([
      expect.objectContaining({
        id: openWorkspaceId,
        name: "Open isolated workspace",
        mode: "isolated_workspace",
        status: "idle",
        cwd: "/tmp/open-workspace",
        branchName: "paperclip/open",
      }),
    ]);
  });

  it("limits summaries to the requested ids while keeping company scope and the read condition", async () => {
    const companyId = randomUUID();
    const otherCompanyId = randomUUID();
    const projectId = randomUUID();
    const otherProjectId = randomUUID();
    const requestedId = randomUUID();
    const hiddenId = randomUUID();
    const unrequestedId = randomUUID();
    const otherCompanyWorkspaceId = randomUUID();

    await db.insert(companies).values([
      { id: companyId, name: "Paperclip", issuePrefix: `I${companyId.slice(0, 5).toUpperCase()}`, requireBoardApprovalForNewAgents: false },
      { id: otherCompanyId, name: "Other", issuePrefix: `O${otherCompanyId.slice(0, 5).toUpperCase()}`, requireBoardApprovalForNewAgents: false },
    ]);
    await db.insert(projects).values([
      { id: projectId, companyId, name: "Ids", status: "in_progress" },
      { id: otherProjectId, companyId: otherCompanyId, name: "Other ids", status: "in_progress" },
    ]);
    const workspace = (id: string, owner: string, project: string, name: string) => ({
      id,
      companyId: owner,
      projectId: project,
      mode: "isolated_workspace",
      strategyType: "git_worktree",
      name,
      status: "active",
      providerType: "git_worktree",
      cwd: `/tmp/${id}`,
    });
    await db.insert(executionWorkspaces).values([
      workspace(requestedId, companyId, projectId, "Requested"),
      workspace(hiddenId, companyId, projectId, "Hidden by read condition"),
      workspace(unrequestedId, companyId, projectId, "Not requested"),
      workspace(otherCompanyWorkspaceId, otherCompanyId, otherProjectId, "Other company"),
    ]);

    const summaries = await svc.listSummaries(companyId, {
      ids: [requestedId, hiddenId, otherCompanyWorkspaceId],
      readCondition: sql<boolean>`${executionWorkspaces.id} <> ${hiddenId}`,
    });

    expect(summaries.map((summary) => summary.id)).toEqual([requestedId]);
  });

  it("reconciles a forward branch record, comments on the source issue, and resolves matching workspace recovery", async () => {
    const repoRoot = await createTempRepo();
    tempDirs.add(repoRoot);
    const worktreePath = path.join(path.dirname(repoRoot), `paperclip-reconcile-${randomUUID()}`);
    tempDirs.add(worktreePath);

    await runGit(repoRoot, ["branch", "feature/recorded"]);
    await runGit(repoRoot, ["branch", "feature/current", "feature/recorded"]);
    await runGit(repoRoot, ["worktree", "add", worktreePath, "feature/current"]);
    await fs.writeFile(path.join(worktreePath, "feature.txt"), "current branch\n", "utf8");
    await runGit(worktreePath, ["add", "feature.txt"]);
    await runGit(worktreePath, ["commit", "-m", "Current branch work"]);

    const companyId = randomUUID();
    const projectId = randomUUID();
    const issueId = randomUUID();
    const executionWorkspaceId = randomUUID();
    const actualBranch = await readGit(worktreePath, ["symbolic-ref", "--quiet", "--short", "HEAD"]);
    const fingerprint = await fingerprintWorkspaceBranchIncoherenceForTest({
      repoRoot,
      worktreePath,
      sourceIssueId: issueId,
      executionWorkspaceId,
      expectedBranch: "feature/recorded",
      actualBranch,
    });

    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix: "PAP",
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(projects).values({
      id: projectId,
      companyId,
      name: "Branch reconcile",
      status: "in_progress",
    });
    await db.insert(issues).values({
      id: issueId,
      companyId,
      projectId,
      title: "Source task",
      identifier: "PAP-123",
      status: "blocked",
      priority: "medium",
    });
    await db.insert(executionWorkspaces).values({
      id: executionWorkspaceId,
      companyId,
      projectId,
      sourceIssueId: issueId,
      mode: "isolated_workspace",
      strategyType: "git_worktree",
      name: "feature/recorded",
      status: "idle",
      providerType: "git_worktree",
      cwd: worktreePath,
      providerRef: worktreePath,
      branchName: "feature/recorded",
      baseRef: "main",
    });
    await insertBoardWorkspaceRecovery(companyId, issueId, fingerprint);

    const result = await svc.reconcileExecutionWorkspaceBranch(executionWorkspaceId, {
      mode: "forward",
      reason: null,
      actor: {
        actorType: "user",
        actorId: "local-board",
        agentId: null,
        runId: null,
      },
    });

    expect(result.workspace.branchName).toBe("feature/current");
    expect(result.workspace.name).toBe("feature/current");
    expect(result.inspection).toMatchObject({
      fromBranch: "feature/recorded",
      toBranch: "feature/current",
      ancestryVerdict: "ancestor",
      fingerprint,
    });
    expect(result.recoveryAction).toMatchObject({
      kind: "workspace_validation",
      status: "resolved",
      outcome: "restored",
      fingerprint,
    });

    const [comment] = await db
      .select()
      .from(issueComments)
      .where(eq(issueComments.issueId, issueId));
    expect(comment).toMatchObject({
      companyId,
      issueId,
      authorType: "user",
      authorUserId: "local-board",
    });
    expect(comment?.body).toContain("Execution workspace branch reconciled.");
    expect(comment?.body).toContain("- Mode: `forward`");
    expect(comment?.body).toContain("- From branch: `feature/recorded`");
    expect(comment?.body).toContain("- To branch: `feature/current`");
    expect(comment?.body).toContain(`- Fingerprint: \`${fingerprint}\``);
    expect(comment?.body).toContain(`- Recovery action: \`${result.recoveryAction?.id}\``);

    const [recoveryAction] = await db
      .select()
      .from(issueRecoveryActions)
      .where(eq(issueRecoveryActions.sourceIssueId, issueId));
    expect(recoveryAction).toMatchObject({
      status: "resolved",
      outcome: "restored",
      resolutionNote: "Execution workspace branch record reconciled from \"feature/recorded\" to \"feature/current\".",
    });
  }, 20_000);

  it("reconciles forward when the recorded branch has no resolvable commit and the worktree is clean", async () => {
    const repoRoot = await createTempRepo();
    tempDirs.add(repoRoot);
    const worktreePath = path.join(path.dirname(repoRoot), `paperclip-missing-recorded-${randomUUID()}`);
    tempDirs.add(worktreePath);

    await runGit(repoRoot, ["worktree", "add", "-b", "feature/current", worktreePath, "HEAD"]);
    await fs.writeFile(path.join(worktreePath, "feature.txt"), "current branch\n", "utf8");
    await runGit(worktreePath, ["add", "feature.txt"]);
    await runGit(worktreePath, ["commit", "-m", "Current branch work"]);

    const companyId = randomUUID();
    const projectId = randomUUID();
    const issueId = randomUUID();
    const executionWorkspaceId = randomUUID();

    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix: "PAP",
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(projects).values({
      id: projectId,
      companyId,
      name: "Missing recorded branch",
      status: "in_progress",
    });
    await db.insert(issues).values({
      id: issueId,
      companyId,
      projectId,
      title: "Source task",
      identifier: "PAP-124",
      status: "blocked",
      priority: "medium",
    });
    await insertMissingRecordedBranchWorkspace(executionWorkspaceId, companyId, projectId, issueId, worktreePath);

    const result = await svc.reconcileExecutionWorkspaceBranch(executionWorkspaceId, {
      mode: "forward",
      reason: null,
      actor: {
        actorType: "user",
        actorId: "local-board",
        agentId: null,
        runId: null,
      },
    });

    expect(result.workspace.branchName).toBe("feature/current");
    expect(result.workspace.name).toBe("feature/current");
    expect(result.inspection).toMatchObject({
      fromBranch: "feature/never-created",
      toBranch: "feature/current",
      fromSha: null,
      ancestryVerdict: "unknown",
      cleanliness: "clean",
    });

    const [comment] = await db
      .select()
      .from(issueComments)
      .where(eq(issueComments.issueId, issueId));
    expect(comment?.body).toContain("Execution workspace branch reconciled.");
    expect(comment?.body).toContain("- From branch: `feature/never-created`");
    expect(comment?.body).toContain("- To branch: `feature/current`");
  }, 20_000);

  it("keeps forward reconciliation fail-closed when the recorded branch is missing but the worktree is dirty", async () => {
    const repoRoot = await createTempRepo();
    tempDirs.add(repoRoot);
    const worktreePath = path.join(path.dirname(repoRoot), `paperclip-missing-recorded-dirty-${randomUUID()}`);
    tempDirs.add(worktreePath);

    await runGit(repoRoot, ["worktree", "add", "-b", "feature/current", worktreePath, "HEAD"]);
    await fs.writeFile(path.join(worktreePath, "uncommitted.txt"), "dirty work\n", "utf8");

    const companyId = randomUUID();
    const projectId = randomUUID();
    const issueId = randomUUID();
    const executionWorkspaceId = randomUUID();

    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix: "PAP",
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(projects).values({
      id: projectId,
      companyId,
      name: "Missing recorded branch dirty",
      status: "in_progress",
    });
    await db.insert(issues).values({
      id: issueId,
      companyId,
      projectId,
      title: "Source task",
      identifier: "PAP-125",
      status: "blocked",
      priority: "medium",
    });
    await insertMissingRecordedBranchWorkspace(executionWorkspaceId, companyId, projectId, issueId, worktreePath);

    await expect(svc.reconcileExecutionWorkspaceBranch(executionWorkspaceId, {
      mode: "forward",
      reason: null,
      actor: {
        actorType: "user",
        actorId: "local-board",
        agentId: null,
        runId: null,
      },
    })).rejects.toMatchObject({
      status: 422,
      message: expect.stringContaining("requires the recorded branch to be an ancestor"),
    });
  }, 20_000);

  it("keeps forward reconciliation fail-closed when the checked-out branch ref does not resolve either", async () => {
    const repoRoot = await createTempRepo();
    tempDirs.add(repoRoot);
    const worktreePath = path.join(path.dirname(repoRoot), `paperclip-missing-both-refs-${randomUUID()}`);
    tempDirs.add(worktreePath);

    // An empty tree keeps the worktree clean even after its branch ref is
    // deleted, so this exercises the adoption gate rather than cleanliness.
    const emptyTreeSha = (await readGit(repoRoot, ["hash-object", "-t", "tree", "/dev/null"]))!;
    const emptyCommitSha = (await readGit(repoRoot, ["commit-tree", emptyTreeSha, "-m", "empty base"]))!;
    await runGit(repoRoot, ["branch", "empty-base", emptyCommitSha]);
    await runGit(repoRoot, ["worktree", "add", "-b", "feature/current", worktreePath, "empty-base"]);
    // Deleting the local ref while it is checked out leaves symbolic-ref still
    // reporting the branch name even though nothing resolves to a commit.
    await runGit(repoRoot, ["update-ref", "-d", "refs/heads/feature/current"]);

    const companyId = randomUUID();
    const projectId = randomUUID();
    const issueId = randomUUID();
    const executionWorkspaceId = randomUUID();

    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix: "PAP",
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(projects).values({
      id: projectId,
      companyId,
      name: "Missing both branch refs",
      status: "in_progress",
    });
    await db.insert(issues).values({
      id: issueId,
      companyId,
      projectId,
      title: "Source task",
      identifier: "PAP-126",
      status: "blocked",
      priority: "medium",
    });
    await insertMissingRecordedBranchWorkspace(executionWorkspaceId, companyId, projectId, issueId, worktreePath);

    await expect(svc.reconcileExecutionWorkspaceBranch(executionWorkspaceId, {
      mode: "forward",
      reason: null,
      actor: {
        actorType: "user",
        actorId: "local-board",
        agentId: null,
        runId: null,
      },
    })).rejects.toMatchObject({
      status: 422,
      message: expect.stringContaining("requires the recorded branch to be an ancestor"),
    });
  }, 20_000);

  it("quarantine_restore rescues dirty live-branch work, resolves recovery, and returns the source issue to todo", async () => {
    const repoRoot = await createTempRepo();
    tempDirs.add(repoRoot);
    const worktreePath = path.join(path.dirname(repoRoot), `paperclip-quarantine-restore-${randomUUID()}`);
    tempDirs.add(worktreePath);

    await runGit(repoRoot, ["branch", "feature/recorded"]);
    await runGit(repoRoot, ["worktree", "add", "-b", "feature/live", worktreePath, "feature/recorded"]);
    await fs.appendFile(path.join(worktreePath, "README.md"), "dirty tracked work\n", "utf8");
    await fs.writeFile(path.join(worktreePath, "untracked.txt"), "dirty untracked work\n", "utf8");

    const companyId = randomUUID();
    const agentId = randomUUID();
    const projectId = randomUUID();
    const projectWorkspaceId = randomUUID();
    const issueId = randomUUID();
    const executionWorkspaceId = randomUUID();
    const actualBranch = await readGit(worktreePath, ["symbolic-ref", "--quiet", "--short", "HEAD"]);
    const fingerprint = await fingerprintWorkspaceBranchIncoherenceForTest({
      repoRoot,
      worktreePath,
      sourceIssueId: issueId,
      executionWorkspaceId,
      expectedBranch: "feature/recorded",
      actualBranch,
    });

    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix: "PAP",
      requireBoardApprovalForNewAgents: false,
    });
    await insertActiveCodexCoder(agentId, companyId);
    await db.insert(projects).values({
      id: projectId,
      companyId,
      name: "Branch reconcile",
      status: "in_progress",
    });
    await db.insert(projectWorkspaces).values({
      id: projectWorkspaceId,
      companyId,
      projectId,
      name: "Primary",
      cwd: repoRoot,
      isPrimary: true,
    });
    await db.insert(issues).values({
      id: issueId,
      companyId,
      projectId,
      projectWorkspaceId,
      title: "Source task",
      identifier: "PAP-124",
      status: "blocked",
      priority: "medium",
      assigneeAgentId: agentId,
    });
    await insertRecordedBranchWorkspace(executionWorkspaceId, companyId, projectId, projectWorkspaceId, issueId, worktreePath);
    await insertBoardWorkspaceRecovery(companyId, issueId, fingerprint);

    const result = await svc.reconcileExecutionWorkspaceBranch(executionWorkspaceId, {
      mode: "quarantine_restore",
      reason: "rescue dirty work and restore recorded branch",
      actor: {
        actorType: "user",
        actorId: "local-board",
        agentId: null,
        runId: null,
      },
    });

    expect(result.workspace.branchName).toBe("feature/recorded");
    expect(result.inspection).toMatchObject({
      fromBranch: "feature/recorded",
      toBranch: "feature/live",
      cleanliness: "dirty",
      fingerprint,
    });
    expect(result.rescueRef).toMatchObject({
      branchName: expect.stringMatching(/^paperclip\/rescue\/PAP-124\/\d{8}T\d{6}Z$/),
      fileCount: 2,
    });
    expect(result.restoredSourceIssue).toMatchObject({
      id: issueId,
      status: "todo",
      assigneeAgentId: agentId,
    });
    expect(result.sourceIssueStatusChanged).toBe(true);
    expect(result.recoveryAction).toMatchObject({
      kind: "workspace_validation",
      status: "resolved",
      outcome: "restored",
      fingerprint,
    });

    const rescueRef = result.rescueRef!.branchName;
    await expect(readGit(worktreePath, ["branch", "--show-current"])).resolves.toBe("feature/recorded");
    await expect(readGit(worktreePath, ["status", "--porcelain", "--untracked-files=all"])).resolves.toBeNull();
    await expect(readGit(repoRoot, ["show", `${rescueRef}:untracked.txt`])).resolves.toBe("dirty untracked work");

    const [sourceIssue] = await db.select().from(issues).where(eq(issues.id, issueId));
    expect(sourceIssue).toMatchObject({
      status: "todo",
      checkoutRunId: null,
      executionRunId: null,
    });

    const [recoveryAction] = await db
      .select()
      .from(issueRecoveryActions)
      .where(eq(issueRecoveryActions.sourceIssueId, issueId));
    expect(recoveryAction).toMatchObject({
      status: "resolved",
      outcome: "restored",
      resolutionNote: `Execution workspace dirty worktree quarantined on "${rescueRef}" and restored recorded branch "feature/recorded".`,
    });

    const comments = await db
      .select()
      .from(issueComments)
      .where(eq(issueComments.issueId, issueId))
      .orderBy(issueComments.createdAt);
    expect(comments).toHaveLength(2);
    expect(comments[0]?.body).toContain("Execution workspace dirty worktree quarantined before restore.");
    expect(comments[0]?.body).toContain(`Rescue branch: \`${rescueRef}\``);
    expect(comments[1]?.body).toContain("Execution workspace branch reconciled.");
    expect(comments[1]?.body).toContain("- Mode: `quarantine_restore`");
    expect(comments[1]?.body).toContain(`- Rescue ref: \`${rescueRef}\``);
  }, 20_000);

  it("quarantine_restore rejects active runtime services before creating a rescue branch", async () => {
    const repoRoot = await createTempRepo();
    tempDirs.add(repoRoot);
    const worktreePath = path.join(path.dirname(repoRoot), `paperclip-quarantine-running-${randomUUID()}`);
    tempDirs.add(worktreePath);

    await runGit(repoRoot, ["branch", "feature/recorded"]);
    await runGit(repoRoot, ["worktree", "add", "-b", "feature/live", worktreePath, "feature/recorded"]);
    await fs.appendFile(path.join(worktreePath, "README.md"), "dirty tracked work\n", "utf8");

    const companyId = randomUUID();
    const projectId = randomUUID();
    const issueId = randomUUID();
    const executionWorkspaceId = randomUUID();
    const runtimeServiceId = randomUUID();

    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix: "PAP",
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(projects).values({
      id: projectId,
      companyId,
      name: "Branch reconcile",
      status: "in_progress",
    });
    await db.insert(issues).values({
      id: issueId,
      companyId,
      projectId,
      title: "Source task",
      identifier: "PAP-125",
      status: "blocked",
      priority: "medium",
    });
    await db.insert(executionWorkspaces).values({
      id: executionWorkspaceId,
      companyId,
      projectId,
      sourceIssueId: issueId,
      mode: "isolated_workspace",
      strategyType: "git_worktree",
      name: "feature/recorded",
      status: "active",
      providerType: "git_worktree",
      cwd: worktreePath,
      providerRef: worktreePath,
      branchName: "feature/recorded",
      baseRef: "main",
    });
    await insertRunningWorkspaceService(runtimeServiceId, companyId, projectId, executionWorkspaceId, issueId, worktreePath);

    await expect(svc.reconcileExecutionWorkspaceBranch(executionWorkspaceId, {
      mode: "quarantine_restore",
      actor: {
        actorType: "user",
        actorId: "local-board",
        agentId: null,
        runId: null,
      },
    })).rejects.toMatchObject({
      status: 422,
      message: "Execution workspace branch reconciliation requires all runtime services to be stopped",
      details: {
        inspection: expect.objectContaining({
          cleanliness: "dirty",
          fromBranch: "feature/recorded",
          toBranch: "feature/live",
        }),
        runtimeServices: [
          {
            id: runtimeServiceId,
            serviceName: "web",
            status: "running",
          },
        ],
      },
    });

    await expect(readGit(worktreePath, ["branch", "--show-current"])).resolves.toBe("feature/live");
    await expect(readGit(
      repoRoot,
      ["for-each-ref", "--format=%(refname:short)", "refs/heads/paperclip/rescue"],
    )).resolves.toBeNull();
    const comments = await db.select().from(issueComments).where(eq(issueComments.issueId, issueId));
    expect(comments).toHaveLength(0);
  }, 20_000);

  it.each(["review", "approval"] as const)(
    "quarantine_restore preserves pending execution-%s semantics on the source issue",
    async (stageType) => {
    const repoRoot = await createTempRepo();
    tempDirs.add(repoRoot);
    const worktreePath = path.join(path.dirname(repoRoot), `paperclip-quarantine-${stageType}-${randomUUID()}`);
    tempDirs.add(worktreePath);

    await runGit(repoRoot, ["branch", "feature/recorded"]);
    await runGit(repoRoot, ["worktree", "add", "-b", "feature/live", worktreePath, "feature/recorded"]);
    await fs.appendFile(path.join(worktreePath, "README.md"), "dirty tracked review work\n", "utf8");

    const companyId = randomUUID();
    const coderAgentId = randomUUID();
    const reviewerAgentId = randomUUID();
    const projectId = randomUUID();
    const projectWorkspaceId = randomUUID();
    const issueId = randomUUID();
    const executionWorkspaceId = randomUUID();
    const reviewStageId = randomUUID();
    const actualBranch = await readGit(worktreePath, ["symbolic-ref", "--quiet", "--short", "HEAD"]);
    const fingerprint = await fingerprintWorkspaceBranchIncoherenceForTest({
      repoRoot,
      worktreePath,
      sourceIssueId: issueId,
      executionWorkspaceId,
      expectedBranch: "feature/recorded",
      actualBranch,
    });

    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix: "PAP",
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(agents).values([
      {
        id: coderAgentId,
        companyId,
        name: "Codex Coder",
        role: "engineer",
        status: "active",
        adapterType: "codex_local",
        adapterConfig: {},
        runtimeConfig: {},
        permissions: {},
      },
      {
        id: reviewerAgentId,
        companyId,
        name: "QA Reviewer",
        role: "qa",
        status: "active",
        adapterType: "codex_local",
        adapterConfig: {},
        runtimeConfig: {},
        permissions: {},
      },
    ]);
    await db.insert(projects).values({
      id: projectId,
      companyId,
      name: "Branch reconcile",
      status: "in_progress",
    });
    await db.insert(projectWorkspaces).values({
      id: projectWorkspaceId,
      companyId,
      projectId,
      name: "Primary",
      cwd: repoRoot,
      isPrimary: true,
    });
    await db.insert(issues).values({
      id: issueId,
      companyId,
      projectId,
      projectWorkspaceId,
      title: "Source task awaiting review",
      identifier: "PAP-125",
      status: "blocked",
      priority: "medium",
      assigneeAgentId: coderAgentId,
      executionPolicy: {
        stages: [
          {
            id: reviewStageId,
            type: stageType,
            participants: [{ type: "agent", agentId: reviewerAgentId }],
          },
        ],
      },
      executionState: {
        status: "pending",
        currentStageId: reviewStageId,
        currentStageIndex: 0,
        currentStageType: stageType,
        currentParticipant: { type: "agent", agentId: reviewerAgentId },
        returnAssignee: { type: "agent", agentId: coderAgentId },
        reviewRequest: null,
        completedStageIds: [],
        lastDecisionId: null,
        lastDecisionOutcome: null,
      },
    });
    await insertRecordedBranchWorkspace(executionWorkspaceId, companyId, projectId, projectWorkspaceId, issueId, worktreePath);
    await insertBoardWorkspaceRecovery(companyId, issueId, fingerprint);

    const result = await svc.reconcileExecutionWorkspaceBranch(executionWorkspaceId, {
      mode: "quarantine_restore",
      reason: "rescue dirty work and restore recorded branch",
      actor: {
        actorType: "user",
        actorId: "local-board",
        agentId: null,
        runId: null,
      },
    });

    expect(result.restoredSourceIssue).toMatchObject({
      id: issueId,
      status: "in_review",
      assigneeAgentId: reviewerAgentId,
    });
    expect(result.sourceIssueStatusChanged).toBe(true);

    const [sourceIssue] = await db.select().from(issues).where(eq(issues.id, issueId));
    expect(sourceIssue).toMatchObject({
      status: "in_review",
      assigneeAgentId: reviewerAgentId,
      assigneeUserId: null,
      checkoutRunId: null,
      executionRunId: null,
    });
    expect(sourceIssue?.executionState).toMatchObject({
      status: "pending",
      currentStageId: reviewStageId,
      currentStageType: stageType,
      currentParticipant: { type: "agent", agentId: reviewerAgentId },
      returnAssignee: { type: "agent", agentId: coderAgentId },
    });
  }, 20_000);

  it.each([
    {
      claimantLabel: "active",
      claimantIssueIdentifier: "PAP-126",
      claimantHasActiveRun: true,
      expectedReason: "active run",
    },
    {
      claimantLabel: "idle",
      claimantIssueIdentifier: "PAP-127",
      claimantHasActiveRun: false,
      expectedReason: "no active run",
    },
  ])(
    "quarantine_restore refuses dirty repair when the live branch has a $claimantLabel claimant",
    async ({ claimantIssueIdentifier, claimantHasActiveRun, expectedReason }) => {
      const repoRoot = await createTempRepo();
      tempDirs.add(repoRoot);
      const worktreePath = path.join(path.dirname(repoRoot), `paperclip-quarantine-claimant-${randomUUID()}`);
      tempDirs.add(worktreePath);

      await runGit(repoRoot, ["branch", "feature/recorded"]);
      await runGit(repoRoot, ["worktree", "add", "-b", "feature/live", worktreePath, "feature/recorded"]);
      await fs.appendFile(path.join(worktreePath, "README.md"), "dirty tracked work\n", "utf8");
      await fs.writeFile(path.join(worktreePath, "untracked.txt"), "dirty untracked work\n", "utf8");

      const companyId = randomUUID();
      const agentId = randomUUID();
      const projectId = randomUUID();
      const projectWorkspaceId = randomUUID();
      const issueId = randomUUID();
      const claimantIssueId = randomUUID();
      const executionWorkspaceId = randomUUID();
      const claimantWorkspaceId = randomUUID();
      const claimantRunId = claimantHasActiveRun ? randomUUID() : null;
      const claimantWorkspacePath = path.join(path.dirname(repoRoot), `paperclip-claimant-${randomUUID()}`);
      const now = new Date();

      await db.insert(companies).values({
        id: companyId,
        name: "Paperclip",
        issuePrefix: "PAP",
        requireBoardApprovalForNewAgents: false,
      });
      await insertActiveCodexCoder(agentId, companyId);
      await db.insert(projects).values({
        id: projectId,
        companyId,
        name: "Branch reconcile",
        status: "in_progress",
      });
      await db.insert(projectWorkspaces).values({
        id: projectWorkspaceId,
        companyId,
        projectId,
        name: "Primary",
        cwd: repoRoot,
        isPrimary: true,
      });
      if (claimantRunId) {
        await db.insert(heartbeatRuns).values({
          id: claimantRunId,
          companyId,
          agentId,
          invocationSource: "manual",
          status: "running",
          startedAt: now,
          updatedAt: now,
        });
      }
      await db.insert(issues).values([
        {
          id: issueId,
          companyId,
          projectId,
          projectWorkspaceId,
          title: "Source task",
          identifier: "PAP-125",
          status: "blocked",
          priority: "medium",
          assigneeAgentId: agentId,
        },
        {
          id: claimantIssueId,
          companyId,
          projectId,
          projectWorkspaceId,
          title: claimantHasActiveRun ? "Active claimant" : "Idle claimant",
          identifier: claimantIssueIdentifier,
          status: "in_progress",
          priority: "medium",
          assigneeAgentId: agentId,
          executionRunId: claimantRunId,
        },
      ]);
      await db.insert(executionWorkspaces).values([
        {
          id: executionWorkspaceId,
          companyId,
          projectId,
          projectWorkspaceId,
          sourceIssueId: issueId,
          mode: "isolated_workspace",
          strategyType: "git_worktree",
          name: "feature/recorded",
          status: "active",
          providerType: "git_worktree",
          cwd: worktreePath,
          providerRef: worktreePath,
          branchName: "feature/recorded",
          baseRef: "main",
        },
        {
          id: claimantWorkspaceId,
          companyId,
          projectId,
          projectWorkspaceId,
          sourceIssueId: claimantIssueId,
          mode: "isolated_workspace",
          strategyType: "git_worktree",
          name: "feature/live",
          status: "active",
          providerType: "git_worktree",
          cwd: claimantWorkspacePath,
          providerRef: claimantWorkspacePath,
          branchName: "feature/live",
          baseRef: "main",
          lastUsedAt: new Date(now.getTime() + 1_000),
          updatedAt: new Date(now.getTime() + 1_000),
        },
      ]);
      await db
        .update(issues)
        .set({ executionWorkspaceId: claimantWorkspaceId })
        .where(eq(issues.id, claimantIssueId));

      await expect(svc.reconcileExecutionWorkspaceBranch(executionWorkspaceId, {
        mode: "quarantine_restore",
        reason: "should refuse branch claimant",
        actor: {
          actorType: "user",
          actorId: "local-board",
          agentId: null,
          runId: null,
        },
      })).rejects.toMatchObject({
        status: 422,
        details: {
          code: "workspace_validation_failed",
          workspaceValidation: expect.objectContaining({
            cleanliness: "dirty",
            contention: expect.objectContaining({
              claimedByWorkspaceId: claimantWorkspaceId,
              claimedByIssueIdentifier: claimantIssueIdentifier,
              activeRun: claimantRunId
                ? expect.objectContaining({
                    id: claimantRunId,
                    status: "running",
                  })
                : null,
            }),
            safeRepair: expect.objectContaining({
              eligible: false,
              succeeded: false,
              reason: expect.stringContaining(expectedReason),
            }),
          }),
        },
      });

      await expect(readGit(worktreePath, ["branch", "--show-current"])).resolves.toBe("feature/live");
      await expect(readGit(worktreePath, ["status", "--porcelain", "--untracked-files=all"])).resolves.not.toBeNull();
    },
    20_000,
  );

  it("rejects branch reconciliation when the worktree is dirty", async () => {
    const repoRoot = await createTempRepo();
    tempDirs.add(repoRoot);
    const worktreePath = path.join(path.dirname(repoRoot), `paperclip-dirty-reconcile-${randomUUID()}`);
    tempDirs.add(worktreePath);

    await runGit(repoRoot, ["branch", "feature/recorded"]);
    await runGit(repoRoot, ["branch", "feature/current", "feature/recorded"]);
    await runGit(repoRoot, ["worktree", "add", worktreePath, "feature/current"]);
    await fs.writeFile(path.join(worktreePath, "feature.txt"), "current branch\n", "utf8");
    await runGit(worktreePath, ["add", "feature.txt"]);
    await runGit(worktreePath, ["commit", "-m", "Current branch work"]);
    await fs.writeFile(path.join(worktreePath, "dirty.txt"), "not safe to mutate\n", "utf8");

    const companyId = randomUUID();
    const projectId = randomUUID();
    const issueId = randomUUID();
    const executionWorkspaceId = randomUUID();

    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix: "PAP",
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(projects).values({
      id: projectId,
      companyId,
      name: "Branch reconcile",
      status: "in_progress",
    });
    await insertBlockedSourceTask(issueId, companyId, projectId);
    await db.insert(executionWorkspaces).values({
      id: executionWorkspaceId,
      companyId,
      projectId,
      sourceIssueId: issueId,
      mode: "isolated_workspace",
      strategyType: "git_worktree",
      name: "Dirty workspace",
      status: "idle",
      providerType: "git_worktree",
      cwd: worktreePath,
      providerRef: worktreePath,
      branchName: "feature/recorded",
      baseRef: "main",
    });

    await expect(svc.reconcileExecutionWorkspaceBranch(executionWorkspaceId, {
      mode: "override",
      reason: "operator override still requires idle clean workspace",
      actor: {
        actorType: "user",
        actorId: "local-board",
        agentId: null,
        runId: null,
      },
    })).rejects.toMatchObject({
      status: 422,
      message: "Execution workspace branch reconciliation requires a clean worktree",
      details: {
        inspection: expect.objectContaining({
          cleanliness: "dirty",
          statusEntryCount: 1,
          fromBranch: "feature/recorded",
          toBranch: "feature/current",
        }),
      },
    });

    const [workspace] = await db
      .select()
      .from(executionWorkspaces)
      .where(eq(executionWorkspaces.id, executionWorkspaceId));
    expect(workspace?.branchName).toBe("feature/recorded");
    const comments = await db.select().from(issueComments).where(eq(issueComments.issueId, issueId));
    expect(comments).toHaveLength(0);
  }, 20_000);

  it("rejects branch reconciliation while the workspace lifecycle is active", async () => {
    const repoRoot = await createTempRepo();
    tempDirs.add(repoRoot);
    const worktreePath = path.join(path.dirname(repoRoot), `paperclip-active-reconcile-${randomUUID()}`);
    tempDirs.add(worktreePath);

    await runGit(repoRoot, ["branch", "feature/recorded"]);
    await runGit(repoRoot, ["branch", "feature/current", "feature/recorded"]);
    await runGit(repoRoot, ["worktree", "add", worktreePath, "feature/current"]);
    await fs.writeFile(path.join(worktreePath, "feature.txt"), "current branch\n", "utf8");
    await runGit(worktreePath, ["add", "feature.txt"]);
    await runGit(worktreePath, ["commit", "-m", "Current branch work"]);

    const companyId = randomUUID();
    const projectId = randomUUID();
    const issueId = randomUUID();
    const executionWorkspaceId = randomUUID();

    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix: "PAP",
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(projects).values({
      id: projectId,
      companyId,
      name: "Branch reconcile",
      status: "in_progress",
    });
    await insertBlockedSourceTask(issueId, companyId, projectId);
    await db.insert(executionWorkspaces).values({
      id: executionWorkspaceId,
      companyId,
      projectId,
      sourceIssueId: issueId,
      mode: "isolated_workspace",
      strategyType: "git_worktree",
      name: "Active workspace",
      status: "active",
      providerType: "git_worktree",
      cwd: worktreePath,
      providerRef: worktreePath,
      branchName: "feature/recorded",
      baseRef: "main",
    });

    await expect(svc.reconcileExecutionWorkspaceBranch(executionWorkspaceId, {
      mode: "override",
      reason: "operator override still requires idle workspace",
      actor: {
        actorType: "user",
        actorId: "local-board",
        agentId: null,
        runId: null,
      },
    })).rejects.toMatchObject({
      status: 422,
      message: "Execution workspace branch reconciliation requires the workspace to be idle",
      details: {
        workspaceStatus: "active",
        inspection: expect.objectContaining({
          cleanliness: "clean",
          fromBranch: "feature/recorded",
          toBranch: "feature/current",
        }),
      },
    });

    const [workspace] = await db
      .select()
      .from(executionWorkspaces)
      .where(eq(executionWorkspaces.id, executionWorkspaceId));
    expect(workspace?.branchName).toBe("feature/recorded");
    const comments = await db.select().from(issueComments).where(eq(issueComments.issueId, issueId));
    expect(comments).toHaveLength(0);
  }, 20_000);

  it("rejects branch reconciliation if the workspace becomes active before the branch record update", async () => {
    const repoRoot = await createTempRepo();
    tempDirs.add(repoRoot);
    const worktreePath = path.join(path.dirname(repoRoot), `paperclip-race-reconcile-${randomUUID()}`);
    tempDirs.add(worktreePath);

    await runGit(repoRoot, ["branch", "feature/recorded"]);
    await runGit(repoRoot, ["branch", "feature/current", "feature/recorded"]);
    await runGit(repoRoot, ["worktree", "add", worktreePath, "feature/current"]);
    await fs.writeFile(path.join(worktreePath, "feature.txt"), "current branch\n", "utf8");
    await runGit(worktreePath, ["add", "feature.txt"]);
    await runGit(worktreePath, ["commit", "-m", "Current branch work"]);

    const companyId = randomUUID();
    const projectId = randomUUID();
    const issueId = randomUUID();
    const executionWorkspaceId = randomUUID();

    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix: "PAP",
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(projects).values({
      id: projectId,
      companyId,
      name: "Branch reconcile",
      status: "in_progress",
    });
    await insertBlockedSourceTask(issueId, companyId, projectId);
    await db.insert(executionWorkspaces).values({
      id: executionWorkspaceId,
      companyId,
      projectId,
      sourceIssueId: issueId,
      mode: "isolated_workspace",
      strategyType: "git_worktree",
      name: "Race workspace",
      status: "idle",
      providerType: "git_worktree",
      cwd: worktreePath,
      providerRef: worktreePath,
      branchName: "feature/recorded",
      baseRef: "main",
    });

    const originalTransaction = db.transaction.bind(db);
    const transactionSpy = vi.spyOn(db, "transaction").mockImplementation(
      (async (...args: Parameters<typeof db.transaction>) => {
        await db
          .update(executionWorkspaces)
          .set({ status: "active", updatedAt: new Date() })
          .where(eq(executionWorkspaces.id, executionWorkspaceId));
        return originalTransaction(...args);
      }) as typeof db.transaction,
    );

    try {
      await expect(svc.reconcileExecutionWorkspaceBranch(executionWorkspaceId, {
        mode: "override",
        reason: "operator override still requires idle workspace at write time",
        actor: {
          actorType: "user",
          actorId: "local-board",
          agentId: null,
          runId: null,
        },
      })).rejects.toMatchObject({
        status: 422,
        message: "Execution workspace branch reconciliation requires the workspace to be idle",
        details: {
          workspaceStatus: "active",
          inspection: expect.objectContaining({
            cleanliness: "clean",
            fromBranch: "feature/recorded",
            toBranch: "feature/current",
          }),
        },
      });
    } finally {
      transactionSpy.mockRestore();
    }

    const [workspace] = await db
      .select()
      .from(executionWorkspaces)
      .where(eq(executionWorkspaces.id, executionWorkspaceId));
    expect(workspace).toMatchObject({
      status: "active",
      branchName: "feature/recorded",
    });
    const comments = await db.select().from(issueComments).where(eq(issueComments.issueId, issueId));
    expect(comments).toHaveLength(0);
  }, 20_000);

  it("rejects branch reconciliation while runtime services are active", async () => {
    const repoRoot = await createTempRepo();
    tempDirs.add(repoRoot);
    const worktreePath = path.join(path.dirname(repoRoot), `paperclip-running-reconcile-${randomUUID()}`);
    tempDirs.add(worktreePath);

    await runGit(repoRoot, ["branch", "feature/recorded"]);
    await runGit(repoRoot, ["branch", "feature/current", "feature/recorded"]);
    await runGit(repoRoot, ["worktree", "add", worktreePath, "feature/current"]);
    await fs.writeFile(path.join(worktreePath, "feature.txt"), "current branch\n", "utf8");
    await runGit(worktreePath, ["add", "feature.txt"]);
    await runGit(worktreePath, ["commit", "-m", "Current branch work"]);

    const companyId = randomUUID();
    const projectId = randomUUID();
    const issueId = randomUUID();
    const executionWorkspaceId = randomUUID();
    const runtimeServiceId = randomUUID();

    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix: "PAP",
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(projects).values({
      id: projectId,
      companyId,
      name: "Branch reconcile",
      status: "in_progress",
    });
    await insertBlockedSourceTask(issueId, companyId, projectId);
    await db.insert(executionWorkspaces).values({
      id: executionWorkspaceId,
      companyId,
      projectId,
      sourceIssueId: issueId,
      mode: "isolated_workspace",
      strategyType: "git_worktree",
      name: "Runtime workspace",
      status: "idle",
      providerType: "git_worktree",
      cwd: worktreePath,
      providerRef: worktreePath,
      branchName: "feature/recorded",
      baseRef: "main",
    });
    await insertRunningWorkspaceService(runtimeServiceId, companyId, projectId, executionWorkspaceId, issueId, worktreePath);

    await expect(svc.reconcileExecutionWorkspaceBranch(executionWorkspaceId, {
      mode: "override",
      reason: "operator override still requires stopped services",
      actor: {
        actorType: "user",
        actorId: "local-board",
        agentId: null,
        runId: null,
      },
    })).rejects.toMatchObject({
      status: 422,
      message: "Execution workspace branch reconciliation requires all runtime services to be stopped",
      details: {
        inspection: expect.objectContaining({
          cleanliness: "clean",
          fromBranch: "feature/recorded",
          toBranch: "feature/current",
        }),
        runtimeServices: [
          {
            id: runtimeServiceId,
            serviceName: "web",
            status: "running",
          },
        ],
      },
    });

    const [workspace] = await db
      .select()
      .from(executionWorkspaces)
      .where(eq(executionWorkspaces.id, executionWorkspaceId));
    expect(workspace?.branchName).toBe("feature/recorded");
    const comments = await db.select().from(issueComments).where(eq(issueComments.issueId, issueId));
    expect(comments).toHaveLength(0);
  }, 20_000);

  it("rejects branch reconciliation when a runtime service starts before the locked update", async () => {
    const repoRoot = await createTempRepo();
    tempDirs.add(repoRoot);
    const worktreePath = path.join(path.dirname(repoRoot), `paperclip-raced-service-reconcile-${randomUUID()}`);
    tempDirs.add(worktreePath);

    await runGit(repoRoot, ["branch", "feature/recorded"]);
    await runGit(repoRoot, ["branch", "feature/current", "feature/recorded"]);
    await runGit(repoRoot, ["worktree", "add", worktreePath, "feature/current"]);
    await fs.writeFile(path.join(worktreePath, "feature.txt"), "current branch\n", "utf8");
    await runGit(worktreePath, ["add", "feature.txt"]);
    await runGit(worktreePath, ["commit", "-m", "Current branch work"]);

    const companyId = randomUUID();
    const projectId = randomUUID();
    const issueId = randomUUID();
    const executionWorkspaceId = randomUUID();
    const runtimeServiceId = randomUUID();

    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix: "PAP",
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(projects).values({
      id: projectId,
      companyId,
      name: "Branch reconcile",
      status: "in_progress",
    });
    await insertBlockedSourceTask(issueId, companyId, projectId);
    await db.insert(executionWorkspaces).values({
      id: executionWorkspaceId,
      companyId,
      projectId,
      sourceIssueId: issueId,
      mode: "isolated_workspace",
      strategyType: "git_worktree",
      name: "Runtime race workspace",
      status: "idle",
      providerType: "git_worktree",
      cwd: worktreePath,
      providerRef: worktreePath,
      branchName: "feature/recorded",
      baseRef: "main",
    });

    let releaseBlockingTransaction = null as (() => void) | null;
    const releaseBlockingTransactionPromise = new Promise<void>((resolve) => {
      releaseBlockingTransaction = resolve;
    });
    let blockingTransactionReadyResolve: (() => void) | null = null;
    const blockingTransactionReady = new Promise<void>((resolve) => {
      blockingTransactionReadyResolve = resolve;
    });

    const blockingTransaction = db.transaction(async (tx) => {
      await tx.execute(sql`select id from ${executionWorkspaces} where ${executionWorkspaces.id} = ${executionWorkspaceId} for update`);
      await tx.insert(workspaceRuntimeServices).values({
        id: runtimeServiceId,
        companyId,
        projectId,
        executionWorkspaceId,
        issueId,
        scopeType: "execution_workspace",
        serviceName: "web",
        status: "running",
        lifecycle: "shared",
        command: "pnpm dev",
        cwd: worktreePath,
        provider: "local_process",
        healthStatus: "healthy",
      });
      blockingTransactionReadyResolve?.();
      await releaseBlockingTransactionPromise;
    });

    await blockingTransactionReady;

    const reconcileExpectation = expect(svc.reconcileExecutionWorkspaceBranch(executionWorkspaceId, {
      mode: "override",
      reason: "operator override still requires stopped services",
      actor: {
        actorType: "user",
        actorId: "local-board",
        agentId: null,
        runId: null,
      },
    })).rejects.toMatchObject({
      status: 422,
      message: "Execution workspace branch reconciliation requires all runtime services to be stopped",
      details: {
        inspection: expect.objectContaining({
          cleanliness: "clean",
          fromBranch: "feature/recorded",
          toBranch: "feature/current",
        }),
        runtimeServices: [
          {
            id: runtimeServiceId,
            serviceName: "web",
            status: "running",
          },
        ],
      },
    });

    await new Promise((resolve) => setTimeout(resolve, 250));
    releaseBlockingTransaction?.();
    await reconcileExpectation;
    await blockingTransaction;

    const [workspace] = await db
      .select()
      .from(executionWorkspaces)
      .where(eq(executionWorkspaces.id, executionWorkspaceId));
    expect(workspace?.branchName).toBe("feature/recorded");
    const comments = await db.select().from(issueComments).where(eq(issueComments.issueId, issueId));
    expect(comments).toHaveLength(0);
  }, 20_000);

  it("rejects branch reconciliation when runtime service activation is already spawning", async () => {
    const repoRoot = await createTempRepo();
    tempDirs.add(repoRoot);
    const worktreePath = path.join(path.dirname(repoRoot), `paperclip-spawning-service-reconcile-${randomUUID()}`);
    tempDirs.add(worktreePath);

    await runGit(repoRoot, ["branch", "feature/recorded"]);
    await runGit(repoRoot, ["branch", "feature/current", "feature/recorded"]);
    await runGit(repoRoot, ["worktree", "add", worktreePath, "feature/current"]);
    await fs.writeFile(path.join(worktreePath, "feature.txt"), "current branch\n", "utf8");
    await runGit(worktreePath, ["add", "feature.txt"]);
    await runGit(worktreePath, ["commit", "-m", "Current branch work"]);

    const companyId = randomUUID();
    const projectId = randomUUID();
    const issueId = randomUUID();
    const executionWorkspaceId = randomUUID();
    const runtimeStartedMarker = path.join(os.tmpdir(), `paperclip-runtime-started-${randomUUID()}.marker`);

    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix: "PAP",
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(projects).values({
      id: projectId,
      companyId,
      name: "Branch reconcile",
      status: "in_progress",
    });
    await insertBlockedSourceTask(issueId, companyId, projectId);
    await db.insert(executionWorkspaces).values({
      id: executionWorkspaceId,
      companyId,
      projectId,
      sourceIssueId: issueId,
      mode: "isolated_workspace",
      strategyType: "git_worktree",
      name: "Runtime activation race workspace",
      status: "idle",
      providerType: "git_worktree",
      cwd: worktreePath,
      providerRef: worktreePath,
      branchName: "feature/recorded",
      baseRef: "main",
    });

    const serverScript = [
      `require("node:fs").writeFileSync(${JSON.stringify(runtimeStartedMarker)}, "started");`,
      "setTimeout(() => {",
      "  require(\"node:http\")",
      "    .createServer((_req, res) => { res.end(\"ok\"); })",
      "    .listen(Number(process.env.PORT), \"127.0.0.1\");",
      "}, 600);",
      "setInterval(() => {}, 1000);",
    ].join(" ");
    const command = `${JSON.stringify(process.execPath)} -e ${JSON.stringify(serverScript)}`;

    const portOwner = vi.spyOn(localServiceSupervisor, "readLocalServicePortOwner").mockResolvedValue(null);
    const adoption = vi.spyOn(localServiceSupervisor, "findAdoptableLocalService").mockResolvedValue(null);
    const runtimeOutput: string[] = [];
    let startedServices: Awaited<ReturnType<typeof startRuntimeServicesForWorkspaceControl>> = [];
    try {
      const startPromise = startRuntimeServicesForWorkspaceControl({
        db,
        invocationId: randomUUID(),
        actor: {
          id: null,
          name: "Board",
          companyId,
        },
        issue: {
          id: issueId,
          identifier: null,
          title: "Source task",
        },
        workspace: {
          baseCwd: worktreePath,
          source: "task_session",
          projectId,
          workspaceId: null,
          repoUrl: null,
          repoRef: "main",
          strategy: "git_worktree",
          cwd: worktreePath,
          branchName: "feature/current",
          worktreePath,
          branchCreatedByRuntime: false,
          warnings: [],
          created: false,
        },
        executionWorkspaceId,
        config: {
          workspaceRuntime: {
            services: [
              {
                name: "web",
                command,
                lifecycle: "shared",
                reuseScope: "execution_workspace",
                port: { type: "auto", envKey: "PORT" },
                expose: { urlTemplate: "http://127.0.0.1:{{port}}" },
                readiness: { type: "http", intervalMs: 50, timeoutSec: 10 },
              },
            ],
          },
        },
        adapterEnv: {},
        onLog: async (stream, chunk) => { runtimeOutput.push(`${stream}: ${chunk}`); },
      });

      try {
        await Promise.race([
        waitForPath(runtimeStartedMarker),
        startPromise.then(
          () => {
            throw new Error("Runtime service activation finished before the process-start marker was observed");
          },
          (error) => {
            throw error;
          },
        ),
        ]);
      } catch (error) {
        const activity = await db.execute(sql`select state, wait_event_type, wait_event,
          left(query, 240) as query from pg_stat_activity
          where datname = current_database() and pid <> pg_backend_pid()`);
        throw new Error(`Runtime activation did not reach its process marker. Output: ${runtimeOutput.join("") || "<none>"}. Database activity: ${JSON.stringify(activity)}`, { cause: error });
      }

      const reconcileErrorPromise = svc.reconcileExecutionWorkspaceBranch(executionWorkspaceId, {
        mode: "override",
        reason: "operator override still requires stopped services",
        actor: {
          actorType: "user",
          actorId: "local-board",
          agentId: null,
          runId: null,
        },
      }).then(
        () => {
          throw new Error("Branch reconciliation unexpectedly succeeded while a runtime service was starting");
        },
        (error) => error,
      );

      startedServices = await startPromise;
      await expect(reconcileErrorPromise).resolves.toMatchObject({
        status: 422,
        message: "Execution workspace branch reconciliation requires all runtime services to be stopped",
        details: {
          inspection: expect.objectContaining({
            cleanliness: "clean",
            fromBranch: "feature/recorded",
            toBranch: "feature/current",
          }),
          runtimeServices: [
            expect.objectContaining({
              id: startedServices[0]?.id,
              serviceName: "web",
              status: "starting",
            }),
          ],
        },
      });
    } finally {
      try {
        await stopRuntimeServicesForExecutionWorkspace({
          db,
          executionWorkspaceId,
          workspaceCwd: worktreePath,
        });
        await fs.rm(runtimeStartedMarker, { force: true });
      } finally {
        portOwner.mockRestore();
        adoption.mockRestore();
      }
    }

    const [workspace] = await db
      .select()
      .from(executionWorkspaces)
      .where(eq(executionWorkspaces.id, executionWorkspaceId));
    expect(workspace?.branchName).toBe("feature/recorded");
    const comments = await db.select().from(issueComments).where(eq(issueComments.issueId, issueId));
    expect(comments).toHaveLength(0);
  }, 20_000);

  it("rejects forward branch reconciliation for diverged branches", async () => {
    const repoRoot = await createTempRepo();
    tempDirs.add(repoRoot);
    const worktreePath = path.join(path.dirname(repoRoot), `paperclip-diverged-${randomUUID()}`);
    tempDirs.add(worktreePath);

    await runGit(repoRoot, ["checkout", "-b", "feature/recorded"]);
    await fs.writeFile(path.join(repoRoot, "recorded.txt"), "recorded branch\n", "utf8");
    await runGit(repoRoot, ["add", "recorded.txt"]);
    await runGit(repoRoot, ["commit", "-m", "Recorded branch work"]);
    await runGit(repoRoot, ["checkout", "main"]);
    await runGit(repoRoot, ["checkout", "-b", "feature/current"]);
    await fs.writeFile(path.join(repoRoot, "current.txt"), "current branch\n", "utf8");
    await runGit(repoRoot, ["add", "current.txt"]);
    await runGit(repoRoot, ["commit", "-m", "Current branch work"]);
    await runGit(repoRoot, ["checkout", "main"]);
    await runGit(repoRoot, ["worktree", "add", worktreePath, "feature/current"]);

    const companyId = randomUUID();
    const projectId = randomUUID();
    const issueId = randomUUID();
    const executionWorkspaceId = randomUUID();

    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix: "PAP",
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(projects).values({
      id: projectId,
      companyId,
      name: "Branch reconcile",
      status: "in_progress",
    });
    await insertBlockedSourceTask(issueId, companyId, projectId);
    await db.insert(executionWorkspaces).values({
      id: executionWorkspaceId,
      companyId,
      projectId,
      sourceIssueId: issueId,
      mode: "isolated_workspace",
      strategyType: "git_worktree",
      name: "Diverged workspace",
      status: "idle",
      providerType: "git_worktree",
      cwd: worktreePath,
      providerRef: worktreePath,
      branchName: "feature/recorded",
      baseRef: "main",
    });

    await expect(svc.reconcileExecutionWorkspaceBranch(executionWorkspaceId, {
      mode: "forward",
      reason: null,
      actor: {
        actorType: "user",
        actorId: "local-board",
        agentId: null,
        runId: null,
      },
    })).rejects.toMatchObject({
      status: 422,
      details: {
        inspection: expect.objectContaining({
          ancestryVerdict: "diverged",
          fromBranch: "feature/recorded",
          toBranch: "feature/current",
        }),
      },
    });

    const [workspace] = await db
      .select()
      .from(executionWorkspaces)
      .where(eq(executionWorkspaces.id, executionWorkspaceId));
    expect(workspace?.branchName).toBe("feature/recorded");
    const comments = await db.select().from(issueComments).where(eq(issueComments.issueId, issueId));
    expect(comments).toHaveLength(0);
  }, 20_000);

  it("keeps a large collection DB-only while a concurrent health-style query remains responsive", async () => {
    const companyId = randomUUID();
    const projectId = randomUUID();
    const projectWorkspaceId = randomUUID();
    const workspaceCount = 6_176;

    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix: "PAP",
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(projects).values({
      id: projectId,
      companyId,
      name: "Workspace scale regression",
      status: "in_progress",
    });
    await db.insert(projectWorkspaces).values({
      id: projectWorkspaceId,
      companyId,
      projectId,
      name: "Primary",
      sourceType: "local_path",
      isPrimary: true,
      cwd: "/tmp/workspace-scale-regression",
    });

    const workspaceRows = Array.from({ length: workspaceCount }, (_, index) => ({
      id: randomUUID(),
      companyId,
      projectId,
      projectWorkspaceId,
      mode: "shared_workspace" as const,
      strategyType: "project_primary" as const,
      name: `Shared workspace ${index + 1}`,
      status: "idle" as const,
      providerType: "local_fs" as const,
      cwd: "/tmp/workspace-scale-regression",
    }));
    for (let offset = 0; offset < workspaceRows.length; offset += 400) {
      await db.insert(executionWorkspaces).values(workspaceRows.slice(offset, offset + 400));
    }
    await db.insert(workspaceRuntimeServices).values(
      Array.from({ length: 163 }, (_, index) => ({
        id: randomUUID(),
        companyId,
        projectId,
        projectWorkspaceId,
        scopeType: "project_workspace",
        scopeId: projectWorkspaceId,
        serviceName: `historical-service-${index + 1}`,
        status: "stopped",
        lifecycle: "shared",
        reuseKey: `historical-service-${index + 1}`,
        command: `pnpm historical:${index + 1}`,
        cwd: "/tmp/workspace-scale-regression",
        provider: "local_process",
        healthStatus: "unknown",
      })),
    );

    const inspectGitCloseReadiness = vi.fn(async () => {
      throw new Error("collection inventory must not inspect git worktrees");
    });
    const inventoryService = executionWorkspaceService(db, { inspectGitCloseReadiness });
    const inventoryPromise = inventoryService.list(companyId);
    const healthResponsive = await Promise.race([
      db.execute(sql`select 1 as ok`).then(() => true),
      new Promise<false>((resolve) => setTimeout(() => resolve(false), 2_000)),
    ]);
    const workspaces = await inventoryPromise;

    expect(healthResponsive).toBe(true);
    expect(inspectGitCloseReadiness).not.toHaveBeenCalled();
    expect(workspaces).toHaveLength(workspaceCount);
    expect(workspaces.every((workspace) => workspace.deliveryState === "unknown")).toBe(true);
    expect(workspaces.reduce((count, workspace) => count + (workspace.runtimeServices?.length ?? 0), 0)).toBe(0);
    expect(JSON.stringify(workspaces).length).toBeLessThan(12_000_000);

    const overview = await svc.listOverview(companyId, { limit: 1, offset: 0 });
    expect(overview.total).toBe(workspaceCount);
    expect(overview.items[0]).toMatchObject({
      serviceCount: 0,
      runningServiceCount: 0,
      primaryService: null,
      hasRuntimeConfig: false,
    });
  }, 30_000);

  it("inherits only runtime-service rows matching the current project workspace configuration and reuse scopes", async () => {
    const companyId = randomUUID();
    const projectId = randomUUID();
    const projectWorkspaceId = randomUUID();
    const executionWorkspaceId = randomUUID();
    const currentWebServiceId = randomUUID();
    const currentWorkerServiceId = randomUUID();

    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix: "PAP",
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(projects).values({
      id: projectId,
      companyId,
      name: "Configured runtime selection",
      status: "in_progress",
    });
    await db.insert(projectWorkspaces).values({
      id: projectWorkspaceId,
      companyId,
      projectId,
      name: "Primary",
      sourceType: "local_path",
      isPrimary: true,
      cwd: "/tmp/configured-runtime-selection",
      metadata: {
        runtimeConfig: {
          workspaceRuntime: {
            services: [
              { name: "web", command: "pnpm dev" },
              {
                name: "worker",
                command: "pnpm worker",
                reuseScope: "execution_workspace",
              },
            ],
          },
          desiredState: "stopped",
        },
      },
    });
    await db.insert(executionWorkspaces).values({
      id: executionWorkspaceId,
      companyId,
      projectId,
      projectWorkspaceId,
      mode: "shared_workspace",
      strategyType: "project_primary",
      name: "Shared configured workspace",
      status: "idle",
      providerType: "local_fs",
      cwd: "/tmp/configured-runtime-selection",
    });
    await db.insert(workspaceRuntimeServices).values([
      {
        id: randomUUID(),
        companyId,
        projectId,
        projectWorkspaceId,
        scopeType: "project_workspace",
        scopeId: projectWorkspaceId,
        serviceName: "web",
        status: "stopped",
        lifecycle: "shared",
        reuseKey: "old-web",
        command: "pnpm dev",
        cwd: "/tmp/configured-runtime-selection",
        provider: "local_process",
        healthStatus: "unknown",
        updatedAt: new Date("2026-07-29T10:00:00.000Z"),
      },
      {
        id: currentWebServiceId,
        companyId,
        projectId,
        projectWorkspaceId,
        scopeType: "project_workspace",
        scopeId: projectWorkspaceId,
        serviceName: "web",
        status: "stopped",
        lifecycle: "shared",
        reuseKey: "current-web",
        command: "pnpm dev",
        cwd: "/tmp/configured-runtime-selection",
        provider: "local_process",
        healthStatus: "unknown",
        updatedAt: new Date("2026-07-30T10:00:00.000Z"),
      },
      {
        id: randomUUID(),
        companyId,
        projectId,
        projectWorkspaceId,
        scopeType: "project_workspace",
        scopeId: projectWorkspaceId,
        serviceName: "removed-worker",
        status: "stopped",
        lifecycle: "shared",
        reuseKey: "removed-worker",
        command: "pnpm worker",
        cwd: "/tmp/configured-runtime-selection",
        provider: "local_process",
        healthStatus: "unknown",
        updatedAt: new Date("2026-07-31T10:00:00.000Z"),
      },
      {
        id: currentWorkerServiceId,
        companyId,
        projectId,
        projectWorkspaceId,
        executionWorkspaceId,
        scopeType: "execution_workspace",
        scopeId: executionWorkspaceId,
        serviceName: "worker",
        status: "running",
        lifecycle: "shared",
        reuseKey: "current-worker",
        command: "pnpm worker",
        cwd: "/tmp/configured-runtime-selection",
        provider: "local_process",
        healthStatus: "healthy",
        updatedAt: new Date("2026-07-31T11:00:00.000Z"),
      },
    ]);

    const [workspace] = await svc.list(companyId);
    expect(workspace?.runtimeServices).toEqual([
      expect.objectContaining({
        id: currentWebServiceId,
        serviceName: "web",
        configIndex: 0,
      }),
      expect.objectContaining({
        id: currentWorkerServiceId,
        serviceName: "worker",
        configIndex: 1,
      }),
    ]);

    const overview = await svc.listOverview(companyId, { limit: 10, offset: 0 });
    expect(overview.items[0]).toMatchObject({
      serviceCount: 2,
      runningServiceCount: 1,
      hasRuntimeConfig: true,
      primaryService: {
        id: currentWorkerServiceId,
        serviceName: "worker",
        status: "running",
      },
    });
  });

  it("serializes the verified HTTPS URL as canonical and never falls back to the HTTP backend", async () => {
    // PAP-17158: the UI's workspace/project/issue launch links read `url` off the
    // serialized runtime service. Two things have to hold for a managed HTTPS
    // runtime: once exposure is `ready` the canonical `url` is the HTTPS public
    // URL, and while exposure is *not* ready the canonical `url` stays null even
    // though the row still knows its loopback `backendUrl`. Serializing that
    // backend URL would put `http://…` back into a launch link, which is exactly
    // the fail-closed contract this feature exists to enforce.
    const companyId = randomUUID();
    const projectId = randomUUID();
    const projectWorkspaceId = randomUUID();
    const readyWorkspaceId = randomUUID();
    const provisioningWorkspaceId = randomUUID();
    const readyServiceId = randomUUID();
    const provisioningServiceId = randomUUID();
    const hostname = "paperclip-dev.tail29c1aa.ts.net";
    const httpsUrl = `https://${hostname}:42010`;

    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix: "PAP",
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(projects).values({
      id: projectId,
      companyId,
      name: "HTTPS URL serialization",
      status: "in_progress",
    });
    await db.insert(projectWorkspaces).values({
      id: projectWorkspaceId,
      companyId,
      projectId,
      name: "Primary",
      sourceType: "local_path",
      isPrimary: true,
      cwd: "/tmp/https-url-serialization",
      metadata: {
        runtimeConfig: {
          workspaceRuntime: { services: [{ name: "paperclip-dev", command: "pnpm dev" }] },
          desiredState: "running",
        },
      },
    });
    await db.insert(executionWorkspaces).values([
      {
        id: readyWorkspaceId,
        companyId,
        projectId,
        projectWorkspaceId,
        mode: "dedicated_worktree",
        strategyType: "git_worktree",
        name: "Exposed workspace",
        status: "idle",
        providerType: "local_fs",
        cwd: "/tmp/https-url-serialization/ready",
      },
      {
        id: provisioningWorkspaceId,
        companyId,
        projectId,
        projectWorkspaceId,
        mode: "dedicated_worktree",
        strategyType: "git_worktree",
        name: "Provisioning workspace",
        status: "idle",
        providerType: "local_fs",
        cwd: "/tmp/https-url-serialization/provisioning",
      },
    ]);
    await db.insert(workspaceRuntimeServices).values([
      {
        id: readyServiceId,
        companyId,
        projectId,
        projectWorkspaceId,
        executionWorkspaceId: readyWorkspaceId,
        scopeType: "execution_workspace",
        scopeId: readyWorkspaceId,
        serviceName: "paperclip-dev",
        status: "running",
        lifecycle: "shared",
        reuseKey: "ready-dev",
        command: "pnpm dev",
        cwd: "/tmp/https-url-serialization/ready",
        port: 42_010,
        url: httpsUrl,
        // The loopback backend is still recorded; it must never be serialized.
        backendUrl: "http://127.0.0.1:42010",
        provider: "local_process",
        healthStatus: "healthy",
        exposure: {
          provider: "tailscale_https",
          state: "ready",
          publicUrl: httpsUrl,
          hostname,
          listeners: [
            { purpose: "app", publicPort: 42_010, targetPort: 42_010 },
            { purpose: "vite_hmr", publicPort: 52_010, targetPort: 52_010 },
          ],
          brokerRef: "broker-ref-1",
          lastError: null,
          updatedAt: "2026-08-12T10:00:00.000Z",
        },
        updatedAt: new Date("2026-08-12T10:00:00.000Z"),
      },
      {
        id: provisioningServiceId,
        companyId,
        projectId,
        projectWorkspaceId,
        executionWorkspaceId: provisioningWorkspaceId,
        scopeType: "execution_workspace",
        scopeId: provisioningWorkspaceId,
        serviceName: "paperclip-dev",
        status: "running",
        lifecycle: "shared",
        reuseKey: "provisioning-dev",
        command: "pnpm dev",
        cwd: "/tmp/https-url-serialization/provisioning",
        port: 42_020,
        url: null,
        backendUrl: "http://127.0.0.1:42020",
        provider: "local_process",
        healthStatus: "healthy",
        exposure: {
          provider: "tailscale_https",
          state: "pending",
          publicUrl: null,
          hostname,
          listeners: [],
          brokerRef: null,
          lastError: null,
          updatedAt: "2026-08-12T10:00:00.000Z",
        },
        updatedAt: new Date("2026-08-12T10:00:00.000Z"),
      },
    ]);

    const workspaces = await svc.list(companyId);
    const readyService = workspaces
      .find((workspace) => workspace.id === readyWorkspaceId)
      ?.runtimeServices?.find((service) => service.id === readyServiceId);
    expect(readyService).toMatchObject({
      url: httpsUrl,
      port: 42_010,
      exposure: { provider: "tailscale_https", state: "ready", publicUrl: httpsUrl, hostname },
    });
    // Lease handles are server-private and must never reach a serialized DTO.
    expect(readyService).not.toHaveProperty("exposureHandle");

    const provisioningService = workspaces
      .find((workspace) => workspace.id === provisioningWorkspaceId)
      ?.runtimeServices?.find((service) => service.id === provisioningServiceId);
    expect(provisioningService?.url).toBeNull();
    expect(provisioningService?.exposure).toMatchObject({ state: "pending", publicUrl: null });
    expect(JSON.stringify(provisioningService)).not.toContain("http://127.0.0.1:42020");

    // The overview feeds the workspace list launch links.
    const overview = await svc.listOverview(companyId, { limit: 10, offset: 0 });
    const readyItem = overview.items.find((item) => item.workspaceId === readyWorkspaceId);
    expect(readyItem?.primaryService).toMatchObject({
      id: readyServiceId,
      status: "running",
      url: httpsUrl,
      exposure: { state: "ready", publicUrl: httpsUrl },
    });
    expect(new URL(readyItem!.primaryService!.url!).protocol).toBe("https:");

    const provisioningItem = overview.items.find((item) => item.workspaceId === provisioningWorkspaceId);
    expect(provisioningItem?.primaryService).toMatchObject({
      id: provisioningServiceId,
      status: "running",
      url: null,
      exposure: { state: "pending" },
    });
    expect(JSON.stringify(provisioningItem)).not.toContain("http://127.0.0.1:42020");
  }, 30_000);

  it("returns a bounded company-scoped workspace overview with service and linked issue summaries", async () => {
    const companyId = randomUUID();
    const otherCompanyId = randomUUID();
    const projectId = randomUUID();
    const workspaceAId = "11111111-1111-4111-8111-111111111111";
    const workspaceBId = "22222222-2222-4222-8222-222222222222";
    const archivedWorkspaceId = "33333333-3333-4333-8333-333333333333";
    const otherWorkspaceId = "44444444-4444-4444-8444-444444444444";
    const crossCompanyProjectWorkspaceId = "55555555-5555-4555-8555-555555555555";

    await db.insert(companies).values([
      {
        id: companyId,
        name: "Paperclip",
        issuePrefix: "PAP",
        requireBoardApprovalForNewAgents: false,
      },
      {
        id: otherCompanyId,
        name: "OtherCo",
        issuePrefix: "OTH",
        requireBoardApprovalForNewAgents: false,
      },
    ]);
    await db.insert(projects).values([
      {
        id: projectId,
        companyId,
        name: "Workspaces",
        status: "in_progress",
        executionWorkspacePolicy: {
          enabled: true,
        },
      },
      {
        id: randomUUID(),
        companyId: otherCompanyId,
        name: "Other project",
        status: "in_progress",
      },
    ]);
    const otherProject = await db
      .select({ id: projects.id })
      .from(projects)
      .where(inArray(projects.companyId, [otherCompanyId]))
      .then((rows) => rows[0]!.id);

    await db.insert(executionWorkspaces).values([
      {
        id: workspaceAId,
        companyId,
        projectId,
        mode: "isolated_workspace",
        strategyType: "git_worktree",
        name: "Active A",
        status: "active",
        providerType: "git_worktree",
        cwd: "/tmp/workspace-a",
        branchName: "paperclip/a",
        lastUsedAt: new Date("2026-06-03T10:00:00.000Z"),
        updatedAt: new Date("2026-06-03T10:05:00.000Z"),
        metadata: {
          config: {
            workspaceRuntime: {
              services: [{ name: "web", command: "pnpm dev" }],
            },
          },
        },
      },
      {
        id: workspaceBId,
        companyId,
        projectId,
        mode: "isolated_workspace",
        strategyType: "git_worktree",
        name: "Active B",
        status: "idle",
        providerType: "git_worktree",
        cwd: "/tmp/workspace-b",
        branchName: "paperclip/b",
        lastUsedAt: new Date("2026-06-02T10:00:00.000Z"),
        updatedAt: new Date("2026-06-02T10:05:00.000Z"),
      },
      {
        id: archivedWorkspaceId,
        companyId,
        projectId,
        mode: "isolated_workspace",
        strategyType: "git_worktree",
        name: "Archived",
        status: "archived",
        providerType: "git_worktree",
        cwd: "/tmp/workspace-archived",
        lastUsedAt: new Date("2026-06-04T10:00:00.000Z"),
      },
      {
        id: otherWorkspaceId,
        companyId: otherCompanyId,
        projectId: otherProject,
        mode: "isolated_workspace",
        strategyType: "git_worktree",
        name: "Other company",
        status: "active",
        providerType: "git_worktree",
        cwd: "/tmp/workspace-other",
        lastUsedAt: new Date("2026-06-05T10:00:00.000Z"),
      },
      {
        id: crossCompanyProjectWorkspaceId,
        companyId,
        projectId: otherProject,
        mode: "isolated_workspace",
        strategyType: "git_worktree",
        name: "Cross-company project mismatch",
        status: "active",
        providerType: "git_worktree",
        cwd: "/tmp/workspace-cross-company-project",
        lastUsedAt: new Date("2026-06-06T10:00:00.000Z"),
      },
    ]);
    await db.insert(workspaceRuntimeServices).values([
      {
        id: randomUUID(),
        companyId,
        projectId,
        executionWorkspaceId: workspaceAId,
        issueId: null,
        scopeType: "execution_workspace",
        serviceName: "web",
        status: "running",
        lifecycle: "shared",
        command: "pnpm dev",
        cwd: "/tmp/workspace-a",
        port: 3100,
        url: "http://localhost:3100",
        provider: "local_process",
        healthStatus: "healthy",
        updatedAt: new Date("2026-06-03T10:06:00.000Z"),
      },
      {
        id: randomUUID(),
        companyId,
        projectId,
        executionWorkspaceId: workspaceAId,
        issueId: null,
        scopeType: "execution_workspace",
        serviceName: "worker",
        status: "stopped",
        lifecycle: "shared",
        command: "pnpm worker",
        cwd: "/tmp/workspace-a",
        provider: "local_process",
        healthStatus: "unknown",
      },
    ]);
    await db.insert(issues).values(
      Array.from({ length: 5 }, (_, index) => ({
        id: randomUUID(),
        companyId,
        projectId,
        title: `Linked issue ${index + 1}`,
        status: "todo",
        priority: "medium",
        identifier: `PAP-${index + 1}`,
        executionWorkspaceId: workspaceAId,
        updatedAt: new Date(`2026-06-03T09:0${index}:00.000Z`),
      })),
    );
    await db.insert(issues).values({
      id: randomUUID(),
      companyId,
      projectId,
      title: "Hidden linked issue",
      status: "todo",
      priority: "medium",
      executionWorkspaceId: workspaceAId,
      hiddenAt: new Date("2026-06-03T11:00:00.000Z"),
    });

    const overview = await svc.listOverview(companyId, {
      limit: 10,
      offset: 0,
    });

    expect(overview.total).toBe(2);
    expect(overview.items.map((item) => item.workspaceId)).toEqual([workspaceAId, workspaceBId]);
    expect(overview.items.map((item) => item.workspaceId)).not.toContain(archivedWorkspaceId);
    expect(overview.items.map((item) => item.workspaceId)).not.toContain(otherWorkspaceId);
    expect(overview.items.map((item) => item.workspaceId)).not.toContain(crossCompanyProjectWorkspaceId);
    expect(overview.hasMore).toBe(false);

    const activeA = overview.items[0]!;
    expect(activeA).toMatchObject({
      key: `execution:${workspaceAId}`,
      kind: "execution_workspace",
      workspaceName: "Active A",
      projectId,
      projectUrlKey: "workspaces",
      projectName: "Workspaces",
      branchName: "paperclip/a",
      serviceCount: 1,
      runningServiceCount: 1,
      primaryServiceUrl: "http://localhost:3100",
      primaryServiceUrlRunning: true,
      hasRuntimeConfig: true,
      linkedIssueCount: 5,
    });
    expect(activeA.primaryService).toMatchObject({
      serviceName: "web",
      status: "running",
      url: "http://localhost:3100",
      port: 3100,
      healthStatus: "healthy",
    });
    expect(activeA.linkedIssues).toHaveLength(4);
    expect(activeA.linkedIssues.map((issue) => issue.title)).toEqual([
      "Linked issue 5",
      "Linked issue 4",
      "Linked issue 3",
      "Linked issue 2",
    ]);
  });

  it("supports status and project filters with stable limit/offset pagination", async () => {
    const companyId = randomUUID();
    const projectAId = randomUUID();
    const projectBId = randomUUID();
    const activeWorkspaceId = "55555555-5555-4555-8555-555555555555";
    const idleWorkspaceId = "66666666-6666-4666-8666-666666666666";
    const archivedWorkspaceId = "77777777-7777-4777-8777-777777777777";

    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix: "PAP",
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(projects).values([
      {
        id: projectAId,
        companyId,
        name: "Project A",
        status: "in_progress",
      },
      {
        id: projectBId,
        companyId,
        name: "Project B",
        status: "in_progress",
      },
    ]);
    await db.insert(executionWorkspaces).values([
      {
        id: activeWorkspaceId,
        companyId,
        projectId: projectAId,
        mode: "isolated_workspace",
        strategyType: "git_worktree",
        name: "Newest active",
        status: "active",
        providerType: "git_worktree",
        lastUsedAt: new Date("2026-06-03T10:00:00.000Z"),
      },
      {
        id: idleWorkspaceId,
        companyId,
        projectId: projectAId,
        mode: "isolated_workspace",
        strategyType: "git_worktree",
        name: "Older idle",
        status: "idle",
        providerType: "git_worktree",
        lastUsedAt: new Date("2026-06-02T10:00:00.000Z"),
      },
      {
        id: archivedWorkspaceId,
        companyId,
        projectId: projectBId,
        mode: "isolated_workspace",
        strategyType: "git_worktree",
        name: "Archived",
        status: "archived",
        providerType: "git_worktree",
        lastUsedAt: new Date("2026-06-04T10:00:00.000Z"),
      },
    ]);

    const secondPage = await svc.listOverview(companyId, {
      projectId: projectAId,
      limit: 1,
      offset: 1,
    });

    expect(secondPage.total).toBe(2);
    expect(secondPage.items.map((item) => item.workspaceId)).toEqual([idleWorkspaceId]);
    expect(secondPage.hasMore).toBe(false);
    expect(secondPage.nextOffset).toBeNull();

    const archivedOnly = await svc.listOverview(companyId, {
      status: ["archived"],
      limit: 10,
      offset: 0,
    });

    expect(archivedOnly.total).toBe(1);
    expect(archivedOnly.items.map((item) => item.workspaceId)).toEqual([archivedWorkspaceId]);
  });

  it("warns about dirty and unmerged git worktrees and reports cleanup actions", async () => {
    const repoRoot = await createTempRepo();
    tempDirs.add(repoRoot);
    const worktreePath = path.join(path.dirname(repoRoot), `paperclip-worktree-${randomUUID()}`);
    tempDirs.add(worktreePath);

    await runGit(repoRoot, ["branch", "paperclip-close-check"]);
    await runGit(repoRoot, ["worktree", "add", worktreePath, "paperclip-close-check"]);
    await fs.writeFile(path.join(worktreePath, "feature.txt"), "hello\n", "utf8");
    await runGit(worktreePath, ["add", "feature.txt"]);
    await runGit(worktreePath, ["commit", "-m", "Feature commit"]);
    await fs.writeFile(path.join(worktreePath, "untracked.txt"), "left behind\n", "utf8");

    const companyId = randomUUID();
    const projectId = randomUUID();
    const projectWorkspaceId = randomUUID();
    const executionWorkspaceId = randomUUID();

    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix: "PAP",
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(projects).values({
      id: projectId,
      companyId,
      name: "Workspaces",
      status: "in_progress",
      executionWorkspacePolicy: {
        enabled: true,
        workspaceStrategy: {
          type: "git_worktree",
          teardownCommand: "bash ./scripts/project-teardown.sh",
        },
      },
    });
    await db.insert(projectWorkspaces).values({
      id: projectWorkspaceId,
      companyId,
      projectId,
      name: "Primary",
      sourceType: "git_repo",
      isPrimary: true,
      cwd: repoRoot,
      cleanupCommand: "printf 'project cleanup\\n'",
    });
    await db.insert(executionWorkspaces).values({
      id: executionWorkspaceId,
      companyId,
      projectId,
      projectWorkspaceId,
      mode: "isolated_workspace",
      strategyType: "git_worktree",
      name: "Feature workspace",
      status: "active",
      providerType: "git_worktree",
      cwd: worktreePath,
      providerRef: worktreePath,
      branchName: "paperclip-close-check",
      baseRef: "main",
      metadata: {
        createdByRuntime: true,
        gitBranchOwnershipVersion: 1,
        config: {
          cleanupCommand: "printf 'workspace cleanup\\n'",
        },
      },
    });

    const readiness = await svc.getCloseReadiness(executionWorkspaceId);

    expect(readiness).toMatchObject({
      workspaceId: executionWorkspaceId,
      deliveryState: "unmerged",
      state: "ready_with_warnings",
      isSharedWorkspace: false,
      isProjectPrimaryWorkspace: false,
      isDestructiveCloseAllowed: true,
      git: {
        workspacePath: worktreePath,
        branchName: "paperclip-close-check",
        baseRef: "main",
        createdByRuntime: true,
        hasDirtyTrackedFiles: false,
        hasUntrackedFiles: true,
        aheadCount: 1,
        behindCount: 0,
        isMergedIntoBase: false,
      },
    });
    expect(readiness?.warnings).toEqual(expect.arrayContaining([
      "The workspace has 1 untracked file.",
      "This workspace is 1 commit ahead of main and is not merged.",
    ]));
    expect(readiness?.plannedActions.map((action) => action.kind)).toEqual(expect.arrayContaining([
      "archive_record",
      "cleanup_command",
      "teardown_command",
      "git_worktree_remove",
      "git_branch_delete",
    ]));

    await db.update(executionWorkspaces).set({
      metadata: { createdByRuntime: true },
    }).where(eq(executionWorkspaces.id, executionWorkspaceId));
    const legacyReadiness = await svc.getCloseReadiness(executionWorkspaceId);
    expect(legacyReadiness?.git?.createdByRuntime).toBe(false);
    expect(legacyReadiness?.plannedActions.map((action) => action.kind)).not.toContain("git_branch_delete");
  }, 20_000);
});
