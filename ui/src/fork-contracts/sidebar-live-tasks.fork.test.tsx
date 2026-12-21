// @vitest-environment jsdom
/**
 * Fork contract: the default left sidebar must surface work in progress.
 *
 * Fork decision (see plan Risiken: "Manu confirma" the Coordinator
 * choice): with the default (Coordinator) workspace the left sidebar lists
 * the tasks currently being worked on (live runs) and each entry shows its
 * project. Upstream's Coordinator sidebar once dropped the live-task
 * entries — only ClassicSidebar had them (Sidebar.tsx fetches
 * `heartbeatsApi.liveRunsForCompany`, builds `liveIssueIds` and passes them
 * to SidebarRecentTasks, which renders entries with a live count).
 *
 * CURRENT STATE (verified 2026-12-21 on paperclip-stable-auto):
 *   - Default = CoordinatorSidebar (Sidebar.tsx:56-59 →
 *     useCoordinatorWorkspaceEnabled; Coordinator is enabled unless the user
 *     explicitly opted into classic via workspacePreferences).
 *   - CoordinatorSidebar.tsx never imports heartbeatsApi / liveRuns and
 *     never renders SidebarRecentTasks. Its "Recents" list is built from
 *     `useRecentTasks` (tasks the viewer opened/participated in), chats and
 *    *visited* projects (`buildCoordinatorRecents` in
 *     lib/coordinator-recents.ts) — a task with a live run that the viewer
 *     has not opened does not appear at all.
 *   - Even for tasks that do appear, the row (RecentTaskNavItem →
 *     SidebarNavItem) renders only the title: RecentTaskEntry has no
 *     projectId/projectName field, so no project name is shown per task.
 *     (The only project names in the Coordinator sidebar are the visited-
 *     project rows from SidebarProjectTasks, collapsed behind a toggle.)
 *
 * So this contract is written against the INTENDED behaviour with
 * `it.fails`: it must start passing (drop `.fails`) the day someone wires
 * live runs + project names into the Coordinator sidebar. Until then the
 * two assertions below fail for the exact upstream gap described above.
 *
 * What “live” means here mirrors ClassicSidebar: a heartbeat run for the
 * company whose issueId matches the task (Sidebar.tsx:96-99). A task that
 * is merely recent (viewer opened it) must NOT be treated as live — the
 * "stale recent" task below is the negative control.
 */
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { IssueSummary, Project } from "@paperclipai/shared";
import { queryKeys } from "@/lib/queryKeys";
import { SidebarProvider } from "@/context/SidebarContext";
import { TooltipProvider } from "@/components/ui/tooltip";
import type { RecentTaskEntry } from "@/lib/recent-tasks";
import { CoordinatorSidebar } from "../components/CoordinatorSidebar";

const COMPANY_ID = "company-1";
const USER_ID = "user-1";
const PROJECT_ID = "project-1";
const LIVE_TASK_ID = "11111111-1111-4111-8111-111111111111";
const STALE_TASK_ID = "22222222-2222-4222-8222-222222222222";
const LIVE_TASK_TITLE = "Fork contract live task";
const STALE_TASK_TITLE = "Fork contract stale recent task";
const PROJECT_NAME = "Fork Contract Project";

const now = Date.now();
const recentEntry = (overrides: Partial<RecentTaskEntry>): RecentTaskEntry => ({
  id: LIVE_TASK_ID,
  companyId: COMPANY_ID,
  title: LIVE_TASK_TITLE,
  identifier: "FOR-1",
  status: "in_progress",
  recordedAt: now,
  ...overrides,
});
const liveEntry = recentEntry({});
const staleEntry = recentEntry({
  id: STALE_TASK_ID,
  title: STALE_TASK_TITLE,
  identifier: "FOR-2",
  recordedAt: now - 60_000,
});

const project: Project = {
  id: PROJECT_ID,
  companyId: COMPANY_ID,
  urlKey: PROJECT_ID,
  goalId: null,
  goalIds: [],
  goals: [],
  name: PROJECT_NAME,
  description: null,
  status: "in_progress",
  leadAgentId: null,
  targetDate: null,
  color: null,
  icon: null,
  env: null,
  pauseReason: null,
  pausedAt: null,
  executionWorkspacePolicy: null,
  qaPolicy: { mode: "staged" },
  codebase: { workspaceId: null, repoUrl: null, repoRef: null, repoRefType: null },
  workspaces: [],
  primaryWorkspace: null,
  archivedAt: null,
  createdAt: new Date(now - 3_600_000),
  updatedAt: new Date(now - 60_000),
} as Project;

/**
 * IssueSummary for the live task. `projectId` is the field the sidebar would
 * need to resolve the project name — RecentTaskEntry/SidebarProjectTasks do
 * not carry it today, which is exactly the gap this contract pins.
 */
const liveSummary = {
  id: LIVE_TASK_ID,
  companyId: COMPANY_ID,
  title: LIVE_TASK_TITLE,
  identifier: "FOR-1",
  status: "in_progress",
  projectId: PROJECT_ID,
  isRecentEligibleForMe: true,
  isParticipantForMe: true,
  updatedAt: new Date(now).toISOString(),
} as unknown as IssueSummary;

/**
 * One live heartbeat run for LIVE_TASK_ID (mirrors the payload ClassicSidebar
 * consumes via `heartbeatsApi.liveRunsForCompany(companyId)`).
 */
const liveRun = {
  id: "run-1",
  companyId: COMPANY_ID,
  agentId: "agent-1",
  issueId: LIVE_TASK_ID,
  status: "running",
  startedAt: new Date(now - 5_000).toISOString(),
};

const heartbeats = vi.hoisted(() => ({ liveRunsForCompany: vi.fn() }));
const issues = vi.hoisted(() => ({ summaries: vi.fn(), list: vi.fn() }));
const recentTasksApiMock = vi.hoisted(() => ({ list: vi.fn() }));
const projectsApiMock = vi.hoisted(() => ({ list: vi.fn() }));
const attentionApiMock = vi.hoisted(() => ({ summary: vi.fn(), list: vi.fn(), taskIndex: vi.fn() }));
const instanceSettingsMock = vi.hoisted(() => ({ getExperimental: vi.fn() }));
const workspacePreferencesMock = vi.hoisted(() => ({ get: vi.fn() }));

vi.mock("@/api/heartbeats", () => ({ heartbeatsApi: heartbeats }));
vi.mock("@/api/issues", () => ({ issuesApi: issues }));
vi.mock("@/api/recentTasks", () => ({ recentTasksApi: recentTasksApiMock }));
vi.mock("@/api/projects", () => ({ projectsApi: projectsApiMock }));
vi.mock("@/api/attention", () => ({ attentionApi: attentionApiMock }));
vi.mock("@/api/instanceSettings", () => ({ instanceSettingsApi: instanceSettingsMock }));
vi.mock("@/api/workspacePreferences", () => ({ workspacePreferencesApi: workspacePreferencesMock }));

// The Coordinator sidebar renders through its own navigation hook; pin it to
// a signed-in viewer in COMPANY_ID so the Recents section mounts.
vi.mock("@/hooks/useAgentChatNavigation", () => ({
  useAgentChatNavigation: () => ({
    companyId: COMPANY_ID,
    userId: USER_ID,
    enabled: true,
    loaded: true,
    agents: { data: [] },
    chats: { data: [] },
    session: { isSuccess: true, data: { user: { id: USER_ID } } },
  }),
}));
vi.mock("@/context/DialogContext", () => ({
  useDialogActions: () => ({ openNewIssue: () => {} }),
}));

// Chrome the contract does not care about: keep them inert so the test does
// not depend on dnd-kit measurement, warmup timers or jsdom layout APIs.
vi.mock("@/hooks/useRecentTasks", () => ({
  useRecentTasks: () => ({ entries: [liveEntry, staleEntry], pinnedTasks: [], storageKey: `${COMPANY_ID}:${USER_ID}` }),
}));
vi.mock("@/hooks/useRecentTaskOpenWarmup", () => ({ useRecentTaskOpenWarmup: () => {} }));
vi.mock("./SidebarCompanyMenu", () => ({
  SidebarCompanyMenu: () => <span data-company-menu />,
}));
vi.mock("../components/PluginOrganizationSwitcher", () => ({
  PluginOrganizationSwitcher: ({ children }: { children?: ReactNode }) => <>{children}</>,
}));
vi.mock("@/context/CompanyContext", () => ({
  useCompany: () => ({
    companies: [{ id: COMPANY_ID, name: "Fork Contract Company", issuePrefix: "FOR" }],
    selectedCompanyId: COMPANY_ID,
    selectedCompany: { id: COMPANY_ID, name: "Fork Contract Company", issuePrefix: "FOR" },
    setSelectedCompanyId: () => {},
    companyListUnavailable: false,
    retryCompanies: () => {},
  }),
}));
vi.mock("@/hooks/useCoordinatorAttentionCount", () => ({
  useCoordinatorAttentionCount: () => 0,
}));
vi.mock("@/hooks/usePinnedNavigation", () => ({
  projectPinKey: (p: { companyId: string; id: string }) => `project:${p.companyId}:${p.id}`,
  usePinnedNavigation: () => ({ pins: [], keys: new Set<string>(), toggle: () => {}, reorder: () => {}, canPin: false, error: null }),
}));
vi.mock("@/lib/router", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/router")>();
  return {
    ...actual,
    useLocation: () => ({ pathname: "/issues", search: "" }),
    useNavigate: () => () => {},
    Link: ({ children }: { children: ReactNode }) => <a href="#">{children}</a>,
    NavLink: ({ children, to }: { children?: ReactNode; to: string }) => <a href={to}>{children}</a>,
  };
});

let client: QueryClient;
let container: HTMLDivElement;
let root: Root;

const flush = () => act(async () => { await Promise.resolve(); });

beforeEach(async () => {
  vi.clearAllMocks();
  localStorage.clear();
  window.matchMedia = (query: string) => ({
    matches: false,
    media: query,
    onchange: null,
    addListener: () => {},
    removeListener: () => {},
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: () => true,
  }) as MediaQueryList;
  // Default workspace: the viewer has NOT opted into classic, so
  // useCoordinatorWorkspaceEnabled resolves enabled → CoordinatorSidebar is
  // the default (Sidebar.tsx:56-59). Explicit `coordinatorWorkspaceEnabled:
  // true` mirrors the server default.
  workspacePreferencesMock.get.mockResolvedValue({ userId: USER_ID, coordinatorWorkspaceEnabled: true });
  instanceSettingsMock.getExperimental.mockResolvedValue({});
  heartbeats.liveRunsForCompany.mockResolvedValue([liveRun]);
  issues.summaries.mockResolvedValue([liveSummary]);
  issues.list.mockResolvedValue([]);
  recentTasksApiMock.list.mockResolvedValue({ entries: [] });
  projectsApiMock.list.mockResolvedValue([project]);
  attentionApiMock.summary.mockResolvedValue({ deskBadgeCount: 0, generatedAt: new Date().toISOString() });

  client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  client.setQueryData(queryKeys.auth.session, { user: { id: USER_ID }, session: { userId: USER_ID } });
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  client.clear();
});

async function renderCoordinatorSidebar() {
  await act(async () => root.render(
    <QueryClientProvider client={client}>
      <SidebarProvider>
        <TooltipProvider>
          <CoordinatorSidebar />
        </TooltipProvider>
      </SidebarProvider>
    </QueryClientProvider>,
  ));
  await flush();
  await flush();
}

const text = () => container.textContent ?? "";

describe("fork contract: default (Coordinator) sidebar live tasks", () => {
  it.fails("lists the task with a live run (title visible in Recents)", async () => {
    await renderCoordinatorSidebar();
    // Sanity: the mocked live run really is for this task/company, so a
    // failure below can only mean the sidebar ignored it.
    expect(heartbeats.liveRunsForCompany).toHaveBeenCalledWith(COMPANY_ID);
    expect(text()).toContain(LIVE_TASK_TITLE);
  });

  it.fails("shows the project name for a live task entry", async () => {
    await renderCoordinatorSidebar();
    expect(text()).toContain(LIVE_TASK_TITLE);
    expect(text()).toContain(PROJECT_NAME);
  });

  it.fails("does not present a merely-recent (no live run) task as live", async () => {
    await renderCoordinatorSidebar();
    // The stale recent task also renders (it is in Recents), but it must not
    // carry the live affordance the live task gets. Today neither carries
    // one, so this expectation fails together with the first test — that is
    // intentional: all three stop failing only when live-run wiring lands.
    const liveRow = [...container.querySelectorAll("a")].find((a) => a.textContent?.includes(LIVE_TASK_TITLE));
    const staleRow = [...container.querySelectorAll("a")].find((a) => a.textContent?.includes(STALE_TASK_TITLE));
    expect(liveRow).toBeTruthy();
    expect(staleRow).toBeTruthy();
    expect(liveRow!.textContent).toContain(PROJECT_NAME);
    expect(staleRow!.textContent).not.toContain(PROJECT_NAME);
  });
});
