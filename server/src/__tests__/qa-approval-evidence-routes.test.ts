/**
 * Una aprobación manual solo cierra código sujeto a QA final si hay un PASS vigente y comprobable.
 * Se prueba por la ruta HTTP real, con base de datos desechable y GitHub simulado.
 */
import { randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  activityLog,
  agentWakeupRequests,
  agents,
  authUsers,
  companyMemberships,
  companies,
  createDb,
  heartbeatRunEvents,
  heartbeatRuns,
  issueComments,
  issueExecutionDecisions,
  issueRecoveryActions,
  issueWorkProducts,
  issues,
  projects,
  qaIntegrationRuns,
} from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { createLocalAgentJwt } from "../agent-auth-jwt.js";
import { actorMiddleware } from "../middleware/auth.js";
import { errorHandler } from "../middleware/index.js";
import { issueRoutes } from "../routes/issues.js";
import type { StorageService } from "../storage/types.js";
import { projectService } from "../services/projects.js";
import type { PullRequestMergeDetailsResolver } from "../services/github-pull-request-merge.js";
import * as QaMergeGateModule from "../services/qa-merge-gate.js";
import { qaIntegrationConfigDigest } from "../services/qa-integration-runner.js";

const { publishQaCommitStatusMock } = vi.hoisted(() => ({
  publishQaCommitStatusMock: vi.fn(async (..._args: unknown[]) => "published" as const),
}));

vi.mock("../services/qa-merge-gate.js", async (importOriginal) => {
  const actual = await importOriginal<typeof QaMergeGateModule>();
  return { ...actual, publishQaCommitStatus: publishQaCommitStatusMock };
});

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;
const ACCEPTANCE_CRITERIA = [
  "Engineer handoff routes to the configured final QA agent",
  "Final QA decisions preserve fresh structured evidence",
] as const;

if (!embeddedPostgresSupport.supported) {
  console.warn(
    `Skipping final QA lifecycle route tests on this host: ${
      embeddedPostgresSupport.reason ?? "unsupported environment"
    }`,
  );
}

describeEmbeddedPostgres("evidencia de QA en la etapa de aprobación", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  const previousAgentJwtSecret = process.env.PAPERCLIP_AGENT_JWT_SECRET;
  const previousInstanceId = process.env.PAPERCLIP_INSTANCE_ID;
  const previousInWorktree = process.env.PAPERCLIP_IN_WORKTREE;

  const storage: StorageService = {
    provider: "local_disk",
    async putFile(input) {
      return {
        provider: "local_disk",
        objectKey: `${input.namespace}/${randomUUID()}`,
        contentType: input.contentType,
        byteSize: Buffer.isBuffer(input.body) ? input.body.length : 0,
        sha256: "test-sha256",
        originalFilename: input.originalFilename,
      };
    },
    async getObject() {
      throw new Error("not used");
    },
    async headObject() {
      return { exists: false };
    },
    async deleteObject() {},
  };

  beforeAll(async () => {
    process.env.PAPERCLIP_AGENT_JWT_SECRET = "final-qa-lifecycle-test-secret";
    process.env.PAPERCLIP_INSTANCE_ID = "default";
    process.env.PAPERCLIP_IN_WORKTREE = "1";
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-qa-approval-evidence-");
    db = createDb(tempDb.connectionString);
  }, 20_000);

  afterEach(async () => {
    await db.delete(activityLog);
    await db.delete(issueExecutionDecisions);
    await db.delete(issueComments);
    await db.delete(issueWorkProducts);
    await db.delete(qaIntegrationRuns);
    await db.delete(issues);
    await db.delete(heartbeatRunEvents);
    await db.delete(heartbeatRuns);
    await db.delete(agentWakeupRequests);
    await db.delete(projects);
    await db.delete(companyMemberships);
    await db.delete(agents);
    await db.delete(companies);
    await db.delete(authUsers);
  });

  afterAll(async () => {
    await tempDb?.cleanup();
    if (previousAgentJwtSecret === undefined) delete process.env.PAPERCLIP_AGENT_JWT_SECRET;
    else process.env.PAPERCLIP_AGENT_JWT_SECRET = previousAgentJwtSecret;
    if (previousInstanceId === undefined) delete process.env.PAPERCLIP_INSTANCE_ID;
    else process.env.PAPERCLIP_INSTANCE_ID = previousInstanceId;
    if (previousInWorktree === undefined) delete process.env.PAPERCLIP_IN_WORKTREE;
    else process.env.PAPERCLIP_IN_WORKTREE = previousInWorktree;
  });

  type GateResolvers = Pick<NonNullable<Parameters<typeof issueRoutes>[2]>, "resolvePullRequestDetails" | "resolveCommitTrees" | "resolveAncestry">;
  function authenticatedApp(opts: GateResolvers = {}) {
    const app = express();
    app.use(express.json());
    app.use(actorMiddleware(db, {
      deploymentMode: "authenticated",
      // Sesión ficticia del propietario: solo cuando la petición no lleva credencial de agente.
      resolveSession: async (req) => {
        const id = req.header("x-test-user");
        return id ? { session: { id: `session-${id}`, userId: id }, user: { id, name: "Owner", email: `${id}@example.com` } } : null;
      },
    }));
    app.use(
      "/api",
      issueRoutes(db, storage, {
        ...opts,
        resolvePullRequestDetails:
          opts.resolvePullRequestDetails ??
          (async () => ({ state: "unknown", headRef: null, headSha: null })),
      }),
    );
    app.use(errorHandler);
    return app;
  }

  async function seedScenario(opts: { mergeApproverUserId?: string } = {}) {
    const companyId = randomUUID();
    const engineerId = randomUUID();
    const qaAgentId = randomUUID();
    const projectId = randomUUID();
    const issueId = randomUUID();
    const engineerRunId = randomUUID();
    const qaRunId = randomUUID();
    const responsibleUserId = `user-${randomUUID()}`;

    await db.insert(companies).values({
      id: companyId,
      name: "Final QA Lifecycle Company",
      issuePrefix: `FQ${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      defaultResponsibleUserId: responsibleUserId,
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(agents).values([
      {
        id: engineerId,
        companyId,
        name: "OpenCode Engineer",
        role: "engineer",
        status: "active",
        adapterType: "opencode_local",
        adapterConfig: {},
        runtimeConfig: {},
        permissions: {},
      },
      {
        id: qaAgentId,
        companyId,
        name: "Final QA",
        role: "qa",
        status: "active",
        adapterType: "opencode_local",
        adapterConfig: {},
        runtimeConfig: {},
        permissions: {},
      },
    ]);
    await db.insert(authUsers).values({
      id: responsibleUserId,
      name: "Final QA Operator",
      email: `${responsibleUserId}@example.com`,
      emailVerified: true,
      image: null,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    await db.insert(companyMemberships).values({
      companyId,
      principalType: "user",
      principalId: responsibleUserId,
      status: "active",
      membershipRole: "operator",
    });
    if (opts.mergeApproverUserId) {
      await db.insert(authUsers).values({
        id: opts.mergeApproverUserId,
        name: "Merge Approver",
        email: `${opts.mergeApproverUserId}@example.com`,
        emailVerified: true,
        image: null,
        createdAt: new Date(),
        updatedAt: new Date(),
      });
      await db.insert(companyMemberships).values({
        companyId,
        principalType: "user",
        principalId: opts.mergeApproverUserId,
        status: "active",
        membershipRole: "operator",
      });
    }

    await db.insert(projects).values({
      id: projectId,
      companyId,
      name: "Final QA Project",
      status: "in_progress",
      qaPolicy: {
        mode: "final",
        finalQaAgentId: qaAgentId,
        ...(opts.mergeApproverUserId ? { mergeApproverUserId: opts.mergeApproverUserId } : {}),
      },
    });
    await db.insert(issues).values({
      id: issueId,
      companyId,
      projectId,
      title: "Ship final QA lifecycle",
      description: [
        "Release the authenticated final QA workflow.",
        "",
        "## Acceptance Criteria",
        "",
        ...ACCEPTANCE_CRITERIA.map((criterion) => `- ${criterion}`),
      ].join("\n"),
      status: "in_progress",
      workMode: "standard",
      priority: "medium",
      assigneeAgentId: engineerId,
      originalEngineerAssigneeAgentId: engineerId,
    });
    await db.insert(heartbeatRuns).values([
      {
        id: engineerRunId,
        companyId,
        agentId: engineerId,
        issueId,
        status: "running",
        responsibleUserId,
        contextSnapshot: { issueId },
      },
      {
        id: qaRunId,
        companyId,
        agentId: qaAgentId,
        issueId,
        status: "running",
        responsibleUserId,
        contextSnapshot: { issueId },
      },
    ]);
    await db.insert(issueWorkProducts).values({
      companyId,
      projectId,
      issueId,
      type: "pull_request",
      provider: "github",
      externalId: "PR-final-qa-lifecycle",
      title: "Final QA lifecycle pull request",
      url: "https://github.com/example/final-qa-lifecycle/pull/1",
      status: "ready_for_review",
      isPrimary: true,
      healthStatus: "healthy",
    });

    return {
      companyId,
      engineerId,
      qaAgentId,
      projectId,
      issueId,
      engineerRunId,
      qaRunId,
      responsibleUserId,
    };
  }

  function token(agentId: string, companyId: string, runId: string, responsibleUserId: string) {
    const value = createLocalAgentJwt(agentId, companyId, "opencode_local", runId, responsibleUserId);
    if (!value) throw new Error("Expected local agent JWT in authenticated final QA test");
    return value;
  }

  function finalQaEvidence(
    seeded: Awaited<ReturnType<typeof seedScenario>>,
    criteria: Array<{ criterion: string; evidence: string }>,
    handoff?: Record<string, unknown> | Array<Record<string, unknown>>,
  ) {
    return {
      version: Array.isArray(handoff) ? 2 : 1,
      mode: "final",
      projectId: seeded.projectId,
      reviewerAgentId: seeded.qaAgentId,
      phases: {
        code: {
          outcome: "pass",
          checks: [{ kind: "test", evidence: "Focused authenticated lifecycle test passes" }],
        },
        browser: {
          outcome: "not_applicable",
          reason: "Backend-only final QA lifecycle validation",
          evidence: [],
        },
        spec: { outcome: "pass", criteria },
      },
      ...(Array.isArray(handoff)
        ? { handoffs: handoff }
        : { handoff: handoff ?? { kind: "pull_request", id: "PR-final-qa-criteria", url: null } }),
    };
  }

  async function handoffToFinalQa(
    app: express.Express,
    seeded: Awaited<ReturnType<typeof seedScenario>>,
  ) {
    const engineerToken = token(seeded.engineerId, seeded.companyId, seeded.engineerRunId, seeded.responsibleUserId);
    const qaToken = token(seeded.qaAgentId, seeded.companyId, seeded.qaRunId, seeded.responsibleUserId);
    const handoff = await request(app)
      .patch(`/api/issues/${seeded.issueId}`)
      .set("Authorization", `Bearer ${engineerToken}`)
      .set("X-Paperclip-Run-Id", seeded.engineerRunId)
      .send({ status: "in_review" });
    expect(handoff.status, JSON.stringify(handoff.body)).toBe(200);
    return { qaToken };
  }

  const PR_URL = "https://github.com/example/final-qa-lifecycle/pull/1";
  const HEAD_A = "a".repeat(40);
  const HEAD_B = "b".repeat(40);

  const BASE_SHA = "c".repeat(40);
  const INTEGRATION = { commands: [{ name: "Integration", command: "pnpm test:integration" }] };

  /** Tarea con PR abierta en HEAD_A; `pr` es el GitHub simulado y se puede cambiar entre pasos. */
  async function scenario() {
    const owner = `owner-${randomUUID()}`;
    const seeded = await seedScenario({ mergeApproverUserId: owner });
    // La revisión escala al responsable o, si no hay, al creador de la tarea.
    await db.update(issues).set({ createdByUserId: owner }).where(eq(issues.id, seeded.issueId));
    const pr = {
      state: "open" as "open" | "merged",
      headSha: HEAD_A as string | null,
      /** Padres de HEAD_B en git: con dos padres puede ser «PASS + base». */
      parents: [HEAD_A] as string[],
      trees: { [HEAD_A]: "1".repeat(40), [HEAD_B]: "2".repeat(40) } as Record<string, string>,
    };
    const resolvers = {
      resolvePullRequestDetails: (async () => (pr.headSha
        ? { state: pr.state, headRef: "feature", headSha: pr.headSha, mergeable: true, baseRef: "main", baseSha: BASE_SHA }
        : { state: "unknown", headRef: null, headSha: null })) as PullRequestMergeDetailsResolver,
      resolveCommitTrees: async (_companyId: string, _reference: unknown, passSha: string, headSha: string) => ({
        passTreeSha: pr.trees[passSha]!, headTreeSha: pr.trees[headSha]!, headParentShas: pr.parents,
      }),
      resolveAncestry: async () => "ancestor" as const,
    };
    const app = authenticatedApp(resolvers);
    const patch = (headers: Record<string, string>, body: Record<string, unknown>) =>
      request(app).patch(`/api/issues/${seeded.issueId}`).set(headers).send(body);
    const agentHeaders = (agentId: string, runId: string) => ({
      Authorization: `Bearer ${token(agentId, seeded.companyId, runId, seeded.responsibleUserId)}`,
      "X-Paperclip-Run-Id": runId,
    });
    const userHeaders = (id: string) => ({ "x-test-user": id, Origin: "http://127.0.0.1", Host: "127.0.0.1" });
    const ownerHeaders = userHeaders(owner);
    const tryAsEngineer = (body: Record<string, unknown>) => patch(agentHeaders(seeded.engineerId, seeded.engineerRunId), body);
    const tryAsOwner = (body: Record<string, unknown>) => patch(ownerHeaders, body);
    const tryAsOtherBoardUser = (body: Record<string, unknown>) => patch(userHeaders(seeded.responsibleUserId), body);
    const asEngineer = async (body: Record<string, unknown>) => {
      const res = await tryAsEngineer(body);
      expect(res.status, JSON.stringify(res.body)).toBe(200);
    };
    const asQa = async (body: Record<string, unknown>) => {
      const res = await patch(agentHeaders(seeded.qaAgentId, seeded.qaRunId), body);
      expect(res.status, JSON.stringify(res.body)).toBe(200);
    };
    const asOwner = async (body: Record<string, unknown>) => {
      const res = await tryAsOwner(body);
      expect(res.status, JSON.stringify(res.body)).toBe(200);
    };
    const qaPass = (headSha: string) => asQa({
      status: "done",
      comment: "PASS",
      qaVerdict: "pass",
      qaEvidence: finalQaEvidence(
        seeded,
        ACCEPTANCE_CRITERIA.map((criterion) => ({ criterion, evidence: `Comprobado: ${criterion}` })),
        { kind: "pull_request", id: "PR-1", url: PR_URL, headSha },
      ),
    });
    const qaFail = () => asQa({
      qaVerdict: "fail",
      comment: "FAIL phase=spec check=criterion-1 criterion=criterion-1 expected=ok observed=ko repro=test",
    });
    const execution = async () => {
      const [row] = await db.select().from(issues).where(eq(issues.id, seeded.issueId));
      return row!.executionState as Record<string, unknown>;
    };
    const state = async () => {
      const [row] = await db.select().from(issues).where(eq(issues.id, seeded.issueId));
      const current = row!.executionState as Record<string, unknown> | null;
      const names: Record<string, string> = { [seeded.engineerId]: "ENGINEER", [seeded.qaAgentId]: "QA", [owner]: "OWNER" };
      return {
        status: row!.status,
        assignee: names[row!.assigneeAgentId ?? row!.assigneeUserId ?? ""] ?? null,
        stage: current?.currentStageType ?? null,
        verdict: current?.qaVerdict ?? null,
      };
    };
    /** Tres barridos reales seguidos, con las ejecuciones ya terminadas. */
    const sweep = async () => {
      await db.update(heartbeatRuns).set({ status: "succeeded" }).where(eq(heartbeatRuns.companyId, seeded.companyId));
      for (let n = 0; n < 3; n += 1) {
        await QaMergeGateModule.qaMergeGateService(db, {
          ...resolvers,
          wakeup: async () => undefined,
          fetch: async () => { throw new Error("sin red en los tests"); },
        }).sweep();
      }
    };
    const enableIntegration = () => db.update(projects).set({
      qaPolicy: { mode: "final", finalQaAgentId: seeded.qaAgentId, mergeApproverUserId: owner, integration: INTEGRATION },
    }).where(eq(projects.id, seeded.projectId));
    const seedIntegrationRun = (status: string) => db.insert(qaIntegrationRuns).values({
      companyId: seeded.companyId, issueId: seeded.issueId, kind: "integration_check", pullRequestUrl: PR_URL,
      owner: "example", repo: "final-qa-lifecycle", pullNumber: 1, passSha: HEAD_A, targetSha: HEAD_B, targetKind: "pr_head",
      baseRef: "main", baseSha: BASE_SHA, verifiedHeadSha: HEAD_B, configDigest: qaIntegrationConfigDigest(INTEGRATION), status,
      provenance: status === "passed" ? "clean_merge" : null, targetTreeSha: pr.trees[HEAD_B],
    });
    const integrationRuns = () => db.select().from(qaIntegrationRuns).where(eq(qaIntegrationRuns.issueId, seeded.issueId));
    return { seeded, app, ownerHeaders, pr, asEngineer, tryAsEngineer, asOwner, tryAsOwner, tryAsOtherBoardUser, qaPass, qaFail, state, execution, sweep,
      enableIntegration, seedIntegrationRun, integrationRuns };
  }
  /** QA aprobó HEAD_A y el propietario tiene la aprobación pendiente. */
  async function approved() {
    const s = await scenario();
    await s.asEngineer({ status: "in_review" });
    await s.qaPass(HEAD_A);
    expect(await s.state()).toEqual({ status: "in_review", assignee: "OWNER", stage: "approval", verdict: "pass" });
    return s;
  }
  const requestChanges = async (s: Awaited<ReturnType<typeof scenario>>) => {
    await s.asOwner({ status: "in_progress", comment: "Rehaz la PR" });
    expect(await s.state()).toMatchObject({ status: "in_progress", assignee: "ENGINEER" });
  };
  const IN_QA = { status: "in_review", assignee: "QA", stage: "review", verdict: null };
  const IN_APPROVAL = { status: "in_review", assignee: "OWNER", stage: "approval", verdict: "pass" };
  const ESCALATED = { status: "in_review", assignee: "OWNER", stage: "review", verdict: "fail" };

  it("rechazo -> push: el commit nuevo vuelve a QA y solo un PASS suyo llega a aprobación", async () => {
    const s = await approved();
    await requestChanges(s);
    s.pr.headSha = HEAD_B;
    await s.asEngineer({ status: "in_review" });
    expect(await s.state()).toEqual(IN_QA);
    await s.qaPass(HEAD_B);
    expect(await s.state()).toEqual(IN_APPROVAL);
    s.pr.state = "merged";
    await s.sweep();
    expect(await s.state()).toMatchObject({ status: "done", verdict: "pass" });
  }, 30_000);

  it("push -> rechazo: el commit subido antes del rechazo también vuelve a QA", async () => {
    const s = await approved();
    s.pr.headSha = HEAD_B;
    await requestChanges(s);
    await s.asEngineer({ status: "in_review" });
    expect(await s.state()).toEqual(IN_QA);
  }, 30_000);

  it("mismo commit tras el rechazo: conserva el PASS y la tarea se cierra al mergear la PR", async () => {
    const s = await approved();
    await requestChanges(s);
    await s.asEngineer({ status: "in_review" });
    expect(await s.state()).toEqual(IN_APPROVAL);
    expect(await s.execution()).toMatchObject({ qaEvidence: { handoffs: [{ headSha: HEAD_A }] } });
    s.pr.state = "merged";
    await s.sweep();
    expect(await s.state()).toMatchObject({ status: "done", verdict: "pass" });
  }, 30_000);

  it("commit distinto con el mismo árbol: conserva el PASS", async () => {
    const s = await approved();
    await requestChanges(s);
    s.pr.headSha = HEAD_B;
    s.pr.trees[HEAD_B] = s.pr.trees[HEAD_A]!;
    await s.asEngineer({ status: "in_review" });
    expect(await s.state()).toEqual(IN_APPROVAL);
  }, 30_000);

  it.each([
    ["passed", IN_APPROVAL, 1],
    ["failed", IN_QA, 1],
    ["queued", IN_QA, 1],
    ["sin ejecutar", IN_QA, 0],
  ] as const)("PASS + base integrada, comprobación %s", async (status, expected, rows) => {
    const s = await approved();
    await s.enableIntegration();
    await requestChanges(s);
    s.pr.headSha = HEAD_B;
    s.pr.parents = [HEAD_A, BASE_SHA];
    if (status !== "sin ejecutar") await s.seedIntegrationRun(status);
    await s.asEngineer({ status: "in_review" });
    expect(await s.state()).toEqual(expected);
    expect(await s.integrationRuns(), "la ruta no encola comprobaciones").toHaveLength(rows);
  }, 30_000);

  it("PR nueva que QA no ha visto: vuelve a QA aunque la primera no cambie", async () => {
    const s = await approved();
    await requestChanges(s);
    await db.insert(issueWorkProducts).values({
      companyId: s.seeded.companyId, projectId: s.seeded.projectId, issueId: s.seeded.issueId, type: "pull_request", provider: "github",
      externalId: "PR-2", title: "Segunda PR", url: PR_URL.replace(/1$/, "2"), status: "ready_for_review", healthStatus: "healthy",
    });
    await s.asEngineer({ status: "in_review" });
    expect(await s.state()).toEqual(IN_QA);
  }, 30_000);

  it("GitHub sin respuesta en la reentrada: no se da por vigente el PASS", async () => {
    const s = await approved();
    await requestChanges(s);
    s.pr.headSha = null;
    await s.asEngineer({ status: "in_review" });
    expect(await s.state()).toEqual(IN_QA);
  }, 30_000);

  it("fila huérfana ya guardada (aprobación sin veredicto): al pedir cambios y reentregar pasa por QA", async () => {
    const s = await approved();
    await db.update(issues).set({ executionState: { ...(await s.execution()), qaVerdict: null, qaEvidence: null } })
      .where(eq(issues.id, s.seeded.issueId));
    await requestChanges(s);
    await s.asEngineer({ status: "in_review" });
    expect(await s.state()).toEqual(IN_QA);
  }, 30_000);

  it("aprobar con un commit que QA no revisó se rechaza, y el barrido devuelve la tarea a QA", async () => {
    const s = await approved();
    s.pr.headSha = HEAD_B;
    const res = await s.tryAsOwner({ status: "done", comment: "Aprobado" });
    expect(res.status, JSON.stringify(res.body)).toBe(422);
    expect(JSON.stringify(res.body)).toContain("qa_evidence_stale");
    expect(await s.state()).toEqual(IN_APPROVAL);
    await s.sweep();
    expect(await s.state()).toEqual(IN_QA);
  }, 30_000);

  it("reponer una aprobación pendiente que se movió por otra vía conserva el PASS, y el commit nuevo no se aprueba sin QA", async () => {
    const s = await approved();
    await db.update(issues).set({ status: "in_progress", assigneeAgentId: s.seeded.engineerId, assigneeUserId: null })
      .where(eq(issues.id, s.seeded.issueId));
    s.pr.headSha = HEAD_B;
    await s.asEngineer({ status: "in_review" });
    expect(await s.state()).toEqual(IN_APPROVAL);
    expect((await s.tryAsOwner({ status: "done", comment: "Aprobado" })).status).toBe(422);
    await s.sweep();
    expect(await s.state()).toEqual(IN_QA);
  }, 30_000);

  it("recuperación: restaurar a in_review una tarea rechazada con commit nuevo también vuelve a QA", async () => {
    const s = await approved();
    await requestChanges(s);
    s.pr.headSha = HEAD_B;
    const [action] = await db.insert(issueRecoveryActions).values({
      companyId: s.seeded.companyId, sourceIssueId: s.seeded.issueId, kind: "issue_graph_liveness", ownerType: "agent",
      ownerAgentId: s.seeded.engineerId, cause: "issue_graph_liveness", fingerprint: "test", nextAction: "Revisar",
    }).returning();
    const res = await request(s.app).post(`/api/issues/${s.seeded.issueId}/recovery-actions/resolve`).set(s.ownerHeaders)
      .send({ actionId: action!.id, outcome: "restored", sourceIssueStatus: "in_review", resolutionNote: "Sigue" });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(await s.state()).toEqual(IN_QA);
  }, 30_000);

  /** Tres rondas de entrega y FAIL. */
  async function threeFails() {
    const s = await scenario();
    for (let round = 0; round < 3; round += 1) {
      await s.asEngineer({ status: "in_review" });
      expect(await s.state()).toEqual(IN_QA);
      await s.qaFail();
    }
    return s;
  }

  it("el tercer FAIL queda en manos del propietario y su devolución vuelve a pasar por QA", async () => {
    const s = await threeFails();
    expect(await s.execution()).toMatchObject({ status: "pending", currentParticipant: { type: "user" }, changesRequestedCount: 3 });
    expect(await s.state()).toEqual(ESCALATED);
    // El bucle está parado: el Engineer no puede reabrirlo por su cuenta.
    s.pr.headSha = HEAD_B;
    await s.tryAsEngineer({ status: "in_review" });
    expect(await s.state()).toEqual(ESCALATED);
    await requestChanges(s);
    await s.asEngineer({ status: "in_review" });
    expect(await s.state()).toEqual(IN_QA);
    await s.qaPass(HEAD_B);
    expect(await s.state()).toEqual(IN_APPROVAL);
  }, 30_000);

  it("una fila incoherente ya guardada (Engineer con la revisión escalada) se entrega a QA y otro FAIL vuelve a escalar", async () => {
    const s = await threeFails();
    await db.update(issues).set({ status: "in_progress", assigneeAgentId: s.seeded.engineerId, assigneeUserId: null })
      .where(eq(issues.id, s.seeded.issueId));
    s.pr.headSha = HEAD_B;
    await s.asEngineer({ status: "in_review" });
    expect(await s.state()).toEqual(IN_QA);
    await s.qaFail();
    expect(await s.state()).toEqual(ESCALATED);
  }, 30_000);

  it("aprobar desde la interfaz cierra la tarea con la PR sin mergear", async () => {
    const s = await scenario();
    await s.asEngineer({ status: "in_review" });
    await s.qaPass(HEAD_A);
    await s.asOwner({ status: "done", comment: "Aprobado" });
    expect(await s.state()).toMatchObject({ status: "done", verdict: "pass" });
  }, 30_000);

  it("con GitHub caído se acepta un PASS de un commit anterior, y el barrido siguiente lo retira", async () => {
    const s = await scenario();
    await s.asEngineer({ status: "in_review" });
    s.pr.headSha = null;
    await s.qaPass(HEAD_A);
    expect(await s.state()).toMatchObject({ stage: "approval", verdict: "pass" });
    s.pr.headSha = HEAD_B;
    await s.sweep();
    expect(await s.state()).toMatchObject({ assignee: "QA", stage: "review", verdict: null });
  }, 30_000);

  type Scenario = Awaited<ReturnType<typeof scenario>>;
  const dropPass = async (s: Scenario) => {
    await db.update(issues).set({ executionState: { ...(await s.execution()), qaVerdict: null, qaEvidence: null } })
      .where(eq(issues.id, s.seeded.issueId));
  };
  const DONE = { status: "done", comment: "Aprobado" };
  const recoverToDone = async (s: Scenario) => {
    const [action] = await db.insert(issueRecoveryActions).values({
      companyId: s.seeded.companyId, sourceIssueId: s.seeded.issueId, kind: "issue_graph_liveness", ownerType: "agent",
      ownerAgentId: s.seeded.engineerId, cause: "issue_graph_liveness", fingerprint: "test", nextAction: "Revisar",
    }).returning();
    return request(s.app).post(`/api/issues/${s.seeded.issueId}/recovery-actions/resolve`).set(s.ownerHeaders)
      .send({ actionId: action!.id, outcome: "restored", sourceIssueStatus: "done", resolutionNote: "Aprobado" });
  };
  const CLOSERS: Array<[string, (s: Scenario) => PromiseLike<{ status: number; body: unknown }>]> = [
    ["el aprobador", (s) => s.tryAsOwner(DONE)],
    ["otro usuario del board", (s) => s.tryAsOtherBoardUser(DONE)],
    ["el aprobador retirando la política de una tarea bloqueada", async (s) => {
      await db.update(issues).set({ status: "blocked" }).where(eq(issues.id, s.seeded.issueId));
      return s.tryAsOwner({ ...DONE, executionPolicy: null });
    }],
    ["la recuperación", recoverToDone],
  ];
  const EVIDENCE: Array<[string, (s: Scenario) => unknown, string]> = [
    ["sin PASS", dropPass, "qa_evidence_unverified"],
    ["con GitHub sin respuesta", (s) => { s.pr.headSha = null; }, "qa_evidence_unverified"],
    ["con un commit sin revisar", (s) => { s.pr.headSha = HEAD_B; }, "qa_evidence_stale"],
  ];
  const closings = CLOSERS.flatMap(([who, close]) => EVIDENCE.map(([what, arrange, code]) => ({ who, what, close, arrange, code })));

  it.each(closings)("$who no puede cerrar $what", async ({ close, arrange, code }) => {
    const s = await approved();
    await arrange(s);
    const before = await s.execution();
    const res = await close(s);
    expect(res.status, JSON.stringify(res.body)).toBe(422);
    expect(JSON.stringify(res.body)).toContain(code);
    expect((await s.state()).status).not.toBe("done");
    expect(await s.execution()).toEqual(before);
  }, 30_000);

  it.each(CLOSERS)("con PASS vigente puede cerrar %s", async (_who, close) => {
    const s = await approved();
    const res = await close(s);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(await s.state()).toMatchObject({ status: "done" });
  }, 30_000);

  it("retirar la política de una tarea en revisión la devuelve al Engineer en vez de cerrarla", async () => {
    const s = await approved();
    await s.asOwner({ ...DONE, executionPolicy: null });
    expect(await s.state()).toMatchObject({ status: "in_progress", assignee: "ENGINEER" });
  }, 30_000);

  it("una PR con URL no reconocible tampoco se puede cerrar sin PASS", async () => {
    const s = await approved();
    await dropPass(s);
    await db.update(issueWorkProducts).set({ url: "https://git.example.com/x/y/merge_requests/1" })
      .where(eq(issueWorkProducts.issueId, s.seeded.issueId));
    const res = await s.tryAsOwner(DONE);
    expect(res.status, JSON.stringify(res.body)).toBe(422);
    expect(JSON.stringify(res.body)).toContain("qa_evidence_unverified");
  }, 30_000);

  it("el board no cierra una PR que QA todavía está revisando, pero sí puede cancelarla", async () => {
    const s = await scenario();
    await s.asEngineer({ status: "in_review" });
    const res = await s.tryAsOwner(DONE);
    expect(res.status, JSON.stringify(res.body)).toBe(422);
    expect(JSON.stringify(res.body)).toContain("qa_evidence_unverified");
    expect(await s.state()).toEqual(IN_QA);
    await s.asOwner({ status: "cancelled", comment: "Ya no hace falta" });
    expect(await s.state()).toMatchObject({ status: "cancelled" });
  }, 30_000);

  it("tras un rechazo por GitHub sin respuesta, se aprueba al responder o se devuelve a QA", async () => {
    const s = await approved();
    s.pr.headSha = null;
    expect((await s.tryAsOwner(DONE)).status).toBe(422);
    s.pr.headSha = HEAD_A;
    await s.asOwner(DONE);
    expect(await s.state()).toMatchObject({ status: "done", verdict: "pass" });

    const returned = await approved();
    returned.pr.headSha = null;
    expect((await returned.tryAsOwner(DONE)).status).toBe(422);
    await requestChanges(returned);
    await returned.asEngineer({ status: "in_review" });
    expect(await returned.state()).toEqual(IN_QA);
  }, 30_000);

  it("un commit distinto con el mismo árbol se puede aprobar", async () => {
    const s = await approved();
    s.pr.headSha = HEAD_B;
    s.pr.trees[HEAD_B] = s.pr.trees[HEAD_A]!;
    await s.asOwner(DONE);
    expect(await s.state()).toMatchObject({ status: "done", verdict: "pass" });
  }, 30_000);

  it.each([
    ["sin PR", (s: Scenario) => db.delete(issueWorkProducts).where(eq(issueWorkProducts.issueId, s.seeded.issueId))],
    ["de un proyecto sin QA final", (s: Scenario) => db.update(projects).set({ qaPolicy: null }).where(eq(projects.id, s.seeded.projectId))],
  ])("una tarea %s se aprueba sin PASS", async (_name, arrange) => {
    const s = await approved();
    await dropPass(s);
    await arrange(s);
    await s.asOwner(DONE);
    expect(await s.state()).toMatchObject({ status: "done", verdict: null });
  }, 30_000);

  it("la aprobación humana de una revisión escalada permite cerrar sin inventar un PASS", async () => {
    const s = await threeFails();
    await s.asOwner({ status: "done", comment: "Acepto la entrega pese al FAIL" });
    expect(await s.state()).toMatchObject({ status: "in_review", assignee: "OWNER", stage: "approval" });
    expect((await s.state()).verdict).not.toBe("pass");
    await s.asOwner(DONE);
    expect(await s.state()).toMatchObject({ status: "done" });
    expect((await s.state()).verdict).not.toBe("pass");
  }, 30_000);

  it("la aprobación escalada no cubre una reentrega posterior", async () => {
    const s = await threeFails();
    await s.asOwner({ status: "done", comment: "Acepto la entrega pese al FAIL" });
    await requestChanges(s);
    await s.asEngineer({ status: "in_review" });
    expect(await s.state()).toEqual(IN_QA);
  }, 30_000);
});

