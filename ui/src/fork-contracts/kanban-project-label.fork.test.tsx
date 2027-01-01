// @vitest-environment jsdom
//
// Fork contract: Kanban task cards always show the project name, even with the
// default inbox columns (status,id,updated), which do NOT include "project".
// Upstream gated `showProjects` on the Project column being visible; the fork
// (commit 28fdaf5266) passes it unconditionally from both IssuesList variants.
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type * as PaperclipFixtures from "../../storybook/fixtures/paperclipData";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Issue } from "@paperclipai/shared";
import { queryKeys } from "@/lib/queryKeys";
import { DEFAULT_INBOX_ISSUE_COLUMNS } from "@/lib/inbox";
import { IssuesList } from "@/components/IssuesList";
import { IssuesList as LegacyIssuesList } from "@/components/LegacyIssuesList";

const api = vi.hoisted(() => ({ listCompact: vi.fn(), listLabels: vi.fn() }));
const settings = vi.hoisted(() => ({ streamlined: false, navigate: vi.fn() }));
vi.mock("@/api/issues", () => ({ issuesApi: api }));
vi.mock("@/context/CompanyContext", () => ({ useCompany: () => ({ selectedCompanyId: "company-1" }) }));
vi.mock("@/context/DialogContext", () => ({ useDialogActions: () => ({ openNewIssue: () => {} }) }));
vi.mock("@/hooks/useStreamlinedUiEnabled", () => ({ useStreamlinedUiEnabled: () => ({ enabled: settings.streamlined }) }));
vi.mock("@/hooks/useShowAgentCreatedTasks", () => ({ useShowAgentCreatedTasks: () => false }));
vi.mock("@/hooks/useWarmTaskDetailCode", () => ({ useWarmTaskDetailCode: () => {} }));
vi.mock("@/hooks/useIssueRowDetails", () => ({ useIssueRowDetails: () => ({ enrichIssueRow: (issue: Issue) => issue }) }));
vi.mock("@/lib/router", () => ({
  useNavigate: () => settings.navigate,
  Link: ({ children, to, disableIssueQuicklook: _q, ...props }: { children: ReactNode; to: string; disableIssueQuicklook?: boolean }) =>
    <a href={String(to)} {...props}>{children}</a>,
}));

const PROJECT_NAME = "Fork contract project";
const VIEW_STATE_KEY = "fork-contract-kanban";

let client: QueryClient;
let container: HTMLDivElement;
let root: Root;
let tasks: Issue[];

beforeEach(async () => {
  vi.clearAllMocks();
  localStorage.clear();
  const { createIssue } = await vi.importActual<typeof PaperclipFixtures>("../../storybook/fixtures/paperclipData");
  tasks = [createIssue({
    id: "kanban-1", companyId: "company-1", title: "Card with a project", parentId: null, projectId: "project-1", status: "todo",
  })];
  api.listCompact.mockResolvedValue([]);
  api.listLabels.mockResolvedValue([]);
  client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  client.setQueryData(queryKeys.auth.session, { user: { id: "user-1" } });
  client.setQueryData(queryKeys.access.companyUserDirectory("company-1"), { users: [] });
  client.setQueryData(queryKeys.instance.experimentalSettings, { enableIsolatedWorkspaces: false, enableExternalObjects: false });
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => { await act(async () => root.unmount()); container.remove(); client.clear(); });

const renderBoard = (Component: typeof IssuesList) => {
  // Only the board view mode is stored; no `columns` entry, so the defaults apply.
  localStorage.setItem(`${VIEW_STATE_KEY}:company-1`, JSON.stringify({ viewMode: "board", groupBy: "none", nestingEnabled: false }));
  return act(async () => root.render(
    <QueryClientProvider client={client}>
      <Component issues={tasks} agents={[]} projects={[{ id: "project-1", name: PROJECT_NAME, color: "royalblue" }]}
        viewStateKey={VIEW_STATE_KEY} onUpdateIssue={() => {}} pagedIssuesProvided />
    </QueryClientProvider>,
  ));
};

it("uses default columns without the project column", () => {
  expect(DEFAULT_INBOX_ISSUE_COLUMNS).not.toContain("project");
});

it.each([
  { name: "IssuesList (classic)", Component: IssuesList, streamlined: false },
  { name: "IssuesList (streamlined)", Component: IssuesList, streamlined: true },
  { name: "LegacyIssuesList", Component: LegacyIssuesList, streamlined: false },
])("$name board cards show the project name with default columns", async ({ Component, streamlined }) => {
  settings.streamlined = streamlined;
  await renderBoard(Component);
  expect(container.textContent).toContain("Card with a project");
  expect(container.querySelector(`[title="${PROJECT_NAME}"]`)).not.toBeNull();
});
