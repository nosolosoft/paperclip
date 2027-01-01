// @vitest-environment jsdom
/**
 * Fork contract: the classic left sidebar surfaces work in progress.
 *
 * Fork decision: the owner uses the classic sidebar. Each Recent Tasks entry
 * shows the project it belongs to, and entries whose task has a live
 * heartbeat run are marked live.
 *
 * The list holds only the viewer's recent tasks: a live run marks an entry but
 * does not add one.
 */
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type * as AttentionViewsModule from "@/hooks/useAttentionViews";
import type * as RouterModule from "@/lib/router";
import { queryKeys } from "@/lib/queryKeys";
import { SidebarProvider } from "@/context/SidebarContext";
import { TooltipProvider } from "@/components/ui/tooltip";
import type { RecentTaskEntry } from "@/lib/recent-tasks";
import { Sidebar } from "../components/Sidebar";

const COMPANY_ID = vi.hoisted(() => "company-1");
const USER_ID = "user-1";
const PROJECT_ID = "project-1";
const PROJECT_NAME = "Fork Contract Project";
const LIVE_TASK_ID = "11111111-1111-4111-8111-111111111111";
const IDLE_TASK_ID = "22222222-2222-4222-8222-222222222222";
const LIVE_TASK_TITLE = "Fork contract live task";
const IDLE_TASK_TITLE = "Fork contract task without project";

const entries: RecentTaskEntry[] = [
  { id: LIVE_TASK_ID, companyId: COMPANY_ID, title: LIVE_TASK_TITLE, identifier: "FOR-1", status: "in_progress", recordedAt: 2 },
  { id: IDLE_TASK_ID, companyId: COMPANY_ID, title: IDLE_TASK_TITLE, identifier: "FOR-2", status: "in_progress", recordedAt: 1 },
];

const heartbeats = vi.hoisted(() => ({ liveRunsForCompany: vi.fn() }));
const issues = vi.hoisted(() => ({ listCompact: vi.fn() }));
const projects = vi.hoisted(() => ({ list: vi.fn() }));
const instanceSettings = vi.hoisted(() => ({ getExperimental: vi.fn() }));
const workspacePreferences = vi.hoisted(() => ({ get: vi.fn() }));

vi.mock("@/api/heartbeats", () => ({ heartbeatsApi: heartbeats }));
vi.mock("@/api/issues", () => ({ issuesApi: issues }));
vi.mock("@/api/projects", () => ({ projectsApi: projects }));
vi.mock("@/api/instanceSettings", () => ({ instanceSettingsApi: instanceSettings }));
vi.mock("@/api/workspacePreferences", () => ({ workspacePreferencesApi: workspacePreferences }));
vi.mock("@/hooks/useRecentTasks", () => ({ useRecentTasks: () => ({ entries, pinnedTasks: [], storageKey: "recent" }) }));

// Chrome around the task list that the contract does not cover.
vi.mock("@/hooks/useRecentTaskOpenWarmup", () => ({ useRecentTaskOpenWarmup: () => {} }));
vi.mock("@/hooks/useIssueNavigationPrefetch", () => ({ useIssueNavigationPrefetch: () => ({}) }));
vi.mock("@/hooks/useAgentChatEnabled", () => ({ useAgentChatEnabled: () => ({ enabled: false, loaded: true }) }));
vi.mock("@/hooks/useAgentChatNavigation", () => ({ useAgentChatNavigation: () => ({ chats: { data: [] }, agents: { data: [] } }) }));
vi.mock("@/hooks/useInboxBadge", () => ({ useInboxBadge: () => ({ inbox: 0, failedRuns: 0 }) }));
vi.mock("@/hooks/useAttentionViews", async (importOriginal) => ({
  ...await importOriginal<typeof AttentionViewsModule>(),
  useAttentionSummary: () => ({ data: undefined }),
}));
vi.mock("../components/CoordinatorSidebar", () => ({ CoordinatorSidebar: () => null }));
vi.mock("../components/SidebarCompanyMenu", () => ({ SidebarCompanyMenu: () => null }));
vi.mock("../components/SidebarAgents", () => ({ SidebarAgents: () => null }));
vi.mock("../components/SidebarProjects", () => ({ SidebarProjects: () => null }));
vi.mock("../components/SidebarStarredProjects", () => ({ SidebarStarredProjects: () => null }));
vi.mock("@/plugins/slots", () => ({ PluginSlotOutlet: () => null }));
vi.mock("@/plugins/launchers", () => ({ PluginLauncherOutlet: () => null }));
vi.mock("@/context/DialogContext", () => ({ useDialogActions: () => ({ openNewIssue: () => {} }) }));
vi.mock("@/context/CompanyContext", () => {
  const company = { id: COMPANY_ID, name: "Fork Contract Company", issuePrefix: "FOR" };
  return { useCompany: () => ({ companies: [company], selectedCompanyId: COMPANY_ID, selectedCompany: company }) };
});
vi.mock("@/lib/router", async (importOriginal) => ({
  ...await importOriginal<typeof RouterModule>(),
  useLocation: () => ({ pathname: "/issues", search: "" }),
  useNavigate: () => () => {},
  Link: ({ children }: { children?: ReactNode }) => <a href="#">{children}</a>,
  NavLink: ({ children, to }: { children?: ReactNode; to: string }) => <a href={to}>{children}</a>,
}));

let client: QueryClient;
let container: HTMLDivElement;
let root: Root;

beforeEach(async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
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
  workspacePreferences.get.mockResolvedValue({ userId: USER_ID, coordinatorWorkspaceEnabled: false });
  instanceSettings.getExperimental.mockResolvedValue({});
  heartbeats.liveRunsForCompany.mockResolvedValue([
    { id: "run-1", companyId: COMPANY_ID, agentId: "agent-1", issueId: LIVE_TASK_ID, status: "running" },
  ]);
  issues.listCompact.mockResolvedValue([
    { id: LIVE_TASK_ID, companyId: COMPANY_ID, projectId: PROJECT_ID },
    { id: IDLE_TASK_ID, companyId: COMPANY_ID, projectId: null },
  ]);
  projects.list.mockResolvedValue([{ id: PROJECT_ID, companyId: COMPANY_ID, name: PROJECT_NAME, color: null, archivedAt: null }]);

  client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  client.setQueryData(queryKeys.auth.session, { user: { id: USER_ID }, session: { userId: USER_ID } });
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => root.render(
    <QueryClientProvider client={client}>
      <SidebarProvider>
        <TooltipProvider>
          <Sidebar />
        </TooltipProvider>
      </SidebarProvider>
    </QueryClientProvider>,
  ));
  await vi.waitFor(async () => {
    await act(async () => { await Promise.resolve(); });
    expect(taskRow(LIVE_TASK_TITLE).textContent).toContain("1 live");
    expect(client.isFetching()).toBe(0);
  });
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  client.clear();
  vi.unstubAllGlobals();
});

function taskRow(title: string) {
  const row = [...container.querySelectorAll("a")].find((link) => link.textContent?.includes(title));
  if (!row) throw new Error(`No sidebar entry for "${title}"`);
  return row;
}

describe("fork contract: classic sidebar live tasks", () => {
  it("marks only the task with a live run as live", () => {
    expect(taskRow(LIVE_TASK_TITLE).textContent).toContain("1 live");
    expect(taskRow(IDLE_TASK_TITLE).textContent).not.toMatch(/\d live/);
  });

  it("shows the project of the live task", () => {
    expect(taskRow(LIVE_TASK_TITLE).textContent).toContain(PROJECT_NAME);
  });

  it("shows no project label on a task without project", () => {
    expect(taskRow(IDLE_TASK_TITLE).textContent).toBe(IDLE_TASK_TITLE);
  });
});
