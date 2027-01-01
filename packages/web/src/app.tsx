import {
  QueryCache,
  QueryClient,
  QueryClientProvider,
  useMutation,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import {
  createRootRoute,
  createRoute,
  createRouter,
  Outlet,
  type RouterHistory,
  RouterProvider,
  redirect,
  useNavigate,
  useRouterState,
} from "@tanstack/react-router";
import { useEffect } from "react";
import { CommandPalette, useCommandPalette } from "./components/command-palette.js";
import { StopBanner } from "./components/emergency-stop.js";
import { Message } from "./components/message.js";
import { Shell } from "./components/shell.js";
import {
  ApiError,
  COST_PERIODS,
  type CostPeriod,
  DELIVERY_WEEKS,
  type DeliveryWeeks,
  logout,
  onboardingQuery,
  projectsQuery,
  sessionQuery,
} from "./lib/api.js";
import { AccountPage } from "./pages/account.js";
import { AgentsPage } from "./pages/agents.js";
import { ApiReferencePage } from "./pages/api-reference.js";
import { AuditPage } from "./pages/audit.js";
import { BoardPage } from "./pages/board.js";
import { CliLoginPage } from "./pages/cli-login.js";
import { ConnectPage } from "./pages/connect.js";
import { CostsPage } from "./pages/costs.js";
import { DeliveryPage } from "./pages/delivery.js";
import { HomePage } from "./pages/home.js";
import { LoginPage } from "./pages/login.js";
import { ModelAccessPage } from "./pages/model-access.js";
import { ModelsPage } from "./pages/models.js";
import { PeoplePage } from "./pages/people.js";
import { POLICY_PARTS, PoliciesPage, type PolicyPart } from "./pages/policies.js";
import { PricesPage } from "./pages/prices.js";
import { ProjectsPage } from "./pages/projects.js";
import { QualityPage } from "./pages/quality.js";
import { RegistriesPage } from "./pages/registries.js";
import { ReviewPage } from "./pages/review.js";
import { SecretsPage } from "./pages/secrets.js";
import { SettingsPage } from "./pages/settings.js";
import { SetupStepsPage } from "./pages/setup-steps.js";
import { TasksPage } from "./pages/tasks.js";
import { TicketPage } from "./pages/ticket.js";
import { GUIDE_LATER, WelcomePage } from "./pages/welcome.js";

const text = (value: unknown) => (typeof value === "string" && value !== "" ? value : undefined);

const root = createRootRoute({
  component: Layout,
  notFoundComponent: () => <Message error>There is no such page.</Message>,
  errorComponent: ({ error }) => (
    <Message error>Something broke: {error instanceof Error ? error.message : "unknown"}</Message>
  ),
});
const home = createRoute({
  getParentRoute: () => root,
  path: "/",
  // The board was here: its addresses with a project lead there still.
  beforeLoad: ({ search }) => {
    const project = text((search as Record<string, unknown>).project);
    if (project !== undefined) throw redirect({ to: "/board", search: { project } });
  },
  component: HomePage,
});
const board = createRoute({
  getParentRoute: () => root,
  path: "/board",
  validateSearch: (search: Record<string, unknown>): { project?: string } => {
    const project = text(search.project);
    return project === undefined ? {} : { project };
  },
  component: BoardPage,
});
const ticket = createRoute({
  getParentRoute: () => root,
  path: "/tickets/$id",
  validateSearch: (search: Record<string, unknown>): { run?: string } => {
    const run = text(search.run);
    return run === undefined ? {} : { run };
  },
  component: TicketPage,
});

const review = createRoute({
  getParentRoute: () => root,
  path: "/tickets/$id/review",
  /** Only what is new since this commit. */
  validateSearch: (search: Record<string, unknown>): { since?: string } => {
    const since = text(search.since);
    return since === undefined ? {} : { since };
  },
  component: ReviewPage,
});
// Its list is the first part of Home now.
const inbox = createRoute({
  getParentRoute: () => root,
  path: "/inbox",
  beforeLoad: () => {
    throw redirect({ to: "/", hash: "needs-you" });
  },
});
const costs = createRoute({
  getParentRoute: () => root,
  path: "/costs",
  validateSearch: (search: Record<string, unknown>): { period?: CostPeriod } => {
    const period = COST_PERIODS.find((candidate) => candidate === search.period);
    return period === undefined ? {} : { period };
  },
  component: CostsPage,
});
const tasks = createRoute({ getParentRoute: () => root, path: "/tasks", component: TasksPage });
const delivery = createRoute({
  getParentRoute: () => root,
  path: "/delivery",
  validateSearch: (search: Record<string, unknown>): { scope?: string; weeks?: DeliveryWeeks } => {
    const weeks = DELIVERY_WEEKS.find((candidate) => candidate === Number(search.weeks));
    const scope = typeof search.scope === "string" ? search.scope : undefined;
    return { ...(scope && { scope }), ...(weeks && { weeks }) };
  },
  component: DeliveryPage,
});
const quality = createRoute({
  getParentRoute: () => root,
  path: "/quality",
  /** The run to repeat, if it is a certain one. */
  validateSearch: (
    search: Record<string, unknown>,
  ): { run?: string; project?: string; stage?: string } => {
    const [run, project, stage] = [search.run, search.project, search.stage].map(text);
    return run && project && stage ? { run, project, stage } : {};
  },
  component: QualityPage,
});
const account = createRoute({
  getParentRoute: () => root,
  path: "/account",
  component: AccountPage,
});

const apiReference = createRoute({
  getParentRoute: () => root,
  path: "/api-reference",
  component: ApiReferencePage,
});
const people = createRoute({ getParentRoute: () => root, path: "/people", component: PeoplePage });
const cliLogin = createRoute({
  getParentRoute: () => root,
  path: "/cli-login",
  component: CliLoginPage,
});
const connect = createRoute({
  getParentRoute: () => root,
  path: "/connect",
  component: ConnectPage,
});
const projectsPage = createRoute({
  getParentRoute: () => root,
  path: "/projects",
  component: ProjectsPage,
});
const agentsPage = createRoute({
  getParentRoute: () => root,
  path: "/agents",
  component: AgentsPage,
});
const registriesPage = createRoute({
  getParentRoute: () => root,
  path: "/registries",
  component: RegistriesPage,
});
const audit = createRoute({ getParentRoute: () => root, path: "/audit", component: AuditPage });
const policies = createRoute({
  getParentRoute: () => root,
  path: "/policies",
  validateSearch: (search: Record<string, unknown>): { part?: PolicyPart; scope?: string } => {
    const part = POLICY_PARTS.find(({ id }) => id === search.part)?.id;
    const scope = text(search.scope);
    return { ...(part && { part }), ...(scope !== undefined && { scope }) };
  },
  component: PoliciesPage,
});
/** Its address before 1.0, kept for bookmarks. */
const library = createRoute({
  getParentRoute: () => root,
  path: "/library",
  beforeLoad: ({ location }) => {
    throw redirect({ to: "/policies", search: location.search, hash: location.hash });
  },
});
const models = createRoute({ getParentRoute: () => root, path: "/models", component: ModelsPage });
const prices = createRoute({ getParentRoute: () => root, path: "/prices", component: PricesPage });
const modelAccess = createRoute({
  getParentRoute: () => root,
  path: "/model-access",
  component: ModelAccessPage,
});
const secretsPage = createRoute({
  getParentRoute: () => root,
  path: "/secrets",
  component: SecretsPage,
});
const settings = createRoute({
  getParentRoute: () => root,
  path: "/settings",
  component: SettingsPage,
});

const setup = createRoute({
  getParentRoute: () => root,
  path: "/setup",
  component: SetupStepsPage,
});
const welcome = createRoute({
  getParentRoute: () => root,
  path: "/welcome",
  component: WelcomePage,
});

const routeTree = root.addChildren([
  home,
  board,
  inbox,
  tasks,
  quality,
  delivery,
  costs,
  account,
  apiReference,
  cliLogin,
  connect,
  people,
  projectsPage,
  agentsPage,
  registriesPage,
  settings,
  audit,
  policies,
  library,
  models,
  prices,
  modelAccess,
  secretsPage,
  setup,
  welcome,
  ticket,
  review,
]);
const makeRouter = (history?: RouterHistory) =>
  createRouter({ routeTree, scrollRestoration: true, ...(history && { history }) });

declare module "@tanstack/react-router" {
  interface Register {
    router: ReturnType<typeof makeRouter>;
  }
}

function makeQueryClient(): QueryClient {
  const client: QueryClient = new QueryClient({
    queryCache: new QueryCache({
      onError: (error) => {
        // The session ended: shows the login, at the same address.
        if (error instanceof ApiError && error.status === 401) {
          client.setQueryData(sessionQuery.queryKey, null);
        }
      },
    }),
    defaultOptions: {
      queries: {
        // Asking again does not help if the server has understood the question.
        retry: (count, error) => !(error instanceof ApiError && error.status < 500) && count < 2,
      },
    },
  });
  return client;
}

/** What the app keeps while the page is open. Tests give it a history of their own. */
export const createAppState = (history?: RouterHistory) => ({
  client: makeQueryClient(),
  router: makeRouter(history),
});

export function App({ client, router }: ReturnType<typeof createAppState>) {
  return (
    <QueryClientProvider client={client}>
      <RouterProvider router={router} />
    </QueryClientProvider>
  );
}

function Layout() {
  const session = useQuery(sessionQuery);
  const client = useQueryClient();
  const [searching, setSearching] = useCommandPalette();
  const leave = useMutation({
    mutationFn: logout,
    onSuccess: () => {
      // Nothing of this account may stay behind for the next one.
      client.removeQueries({ predicate: ({ queryKey }) => queryKey[0] !== "session" });
      client.setQueryData(sessionQuery.queryKey, null);
    },
  });
  if (session.data === null) return <LoginPage />;
  if (session.data === undefined) {
    return (
      <main className="p-6">
        {session.isError ? (
          <Message error>Cannot reach nightmill: {session.error.message}</Message>
        ) : (
          <Message>Loading…</Message>
        )}
      </main>
    );
  }
  const admin = session.data.role === "admin";
  return (
    <Shell
      session={session.data}
      onSearch={() => setSearching(true)}
      onLogout={() => leave.mutate()}
      loggingOut={leave.isPending}
    >
      <CommandPalette open={searching} onClose={() => setSearching(false)} admin={admin} />
      {leave.isError && <Message error>Cannot sign out: {leave.error.message}</Message>}
      <StopBanner admin={admin} />
      {admin && <GuideOpener />}
      <Outlet />
    </Shell>
  );
}

/**
 * Opens the guided setup on Home of an instance that has no project yet,
 * until it is finished; "Continue later" leaves it closed in this tab.
 */
function GuideOpener() {
  const path = useRouterState({ select: (state) => state.location.pathname });
  const onboarding = useQuery({ ...onboardingQuery, enabled: path === "/" }).data;
  const projects = useQuery({ ...projectsQuery, enabled: path === "/" }).data?.projects;
  const navigate = useNavigate();
  const open =
    path === "/" &&
    onboarding !== undefined &&
    onboarding.finishedAt === null &&
    projects?.length === 0 &&
    sessionStorage.getItem(GUIDE_LATER) === null;
  useEffect(() => {
    if (open) void navigate({ to: "/welcome", replace: true });
  }, [open, navigate]);
  return null;
}
