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
  Link,
  Outlet,
  type RouterHistory,
  RouterProvider,
  useNavigate,
  useRouterState,
} from "@tanstack/react-router";
import { type ReactNode, useEffect } from "react";
import { StopBanner } from "./components/emergency-stop.js";
import { Message } from "./components/message.js";
import { SettingsSearch } from "./components/settings-search.js";
import { Badge } from "./components/ui/badge.js";
import { Button } from "./components/ui/button.js";
import {
  ApiError,
  COST_PERIODS,
  type CostPeriod,
  DELIVERY_WEEKS,
  type DeliveryWeeks,
  inboxQuery,
  logout,
  onboardingQuery,
  projectsQuery,
  sessionQuery,
  updatesQuery,
} from "./lib/api.js";
import { cn } from "./lib/utils.js";
import { AccountPage } from "./pages/account.js";
import { AgentsPage } from "./pages/agents.js";
import { ApiReferencePage } from "./pages/api-reference.js";
import { AuditPage } from "./pages/audit.js";
import { BoardPage } from "./pages/board.js";
import { CliLoginPage } from "./pages/cli-login.js";
import { CostsPage } from "./pages/costs.js";
import { DeliveryPage } from "./pages/delivery.js";
import { InboxPage } from "./pages/inbox.js";
import { LibraryPage } from "./pages/library.js";
import { LoginPage } from "./pages/login.js";
import { ModelsPage } from "./pages/models.js";
import { PeoplePage } from "./pages/people.js";
import { PricesPage } from "./pages/prices.js";
import { ProjectsPage } from "./pages/projects.js";
import { QualityPage } from "./pages/quality.js";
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
const board = createRoute({
  getParentRoute: () => root,
  path: "/",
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
const inbox = createRoute({ getParentRoute: () => root, path: "/inbox", component: InboxPage });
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
const audit = createRoute({ getParentRoute: () => root, path: "/audit", component: AuditPage });
const library = createRoute({
  getParentRoute: () => root,
  path: "/library",
  component: LibraryPage,
});
const models = createRoute({ getParentRoute: () => root, path: "/models", component: ModelsPage });
const prices = createRoute({ getParentRoute: () => root, path: "/prices", component: PricesPage });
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
  board,
  inbox,
  tasks,
  quality,
  delivery,
  costs,
  account,
  apiReference,
  cliLogin,
  people,
  projectsPage,
  agentsPage,
  settings,
  audit,
  library,
  models,
  prices,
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
  return (
    <>
      <header className="border-b bg-card">
        <div className="mx-auto flex h-14 max-w-[100rem] items-center justify-between gap-3 px-4">
          {/* On a phone the links scroll sideways rather than squeeze. */}
          <nav className="-my-2 flex min-w-0 items-center gap-3 overflow-x-auto whitespace-nowrap py-2 text-sm sm:gap-5">
            <span className="hidden items-center gap-2 font-mono font-semibold text-base sm:inline-flex">
              <img src="/favicon.svg" alt="" className="size-6" />
              nightmill
            </span>
            <NavLink to="/">Board</NavLink>
            <NavLink to="/inbox">
              Inbox <InboxCount />
            </NavLink>
            <NavLink to="/tasks">Tasks</NavLink>
            <NavLink to="/quality">Quality</NavLink>
            <NavLink to="/delivery">Delivery</NavLink>
            <NavLink to="/costs">Costs</NavLink>
            {session.data.role === "admin" && <AdminLink />}
            <NavLink to="/account" className="md:hidden" title="Your account">
              Account
            </NavLink>
          </nav>
          <div className="flex shrink-0 items-center gap-3 text-sm">
            <NavLink
              to="/account"
              className="hidden max-w-40 truncate md:inline"
              title="Your account"
            >
              {session.data.user.name}
            </NavLink>
            <Button
              variant="ghost"
              className="whitespace-nowrap px-2"
              onClick={() => leave.mutate()}
              disabled={leave.isPending}
            >
              Log out
            </Button>
          </div>
        </div>
      </header>
      <main className="mx-auto max-w-[100rem] p-4">
        {leave.isError && <Message error>Cannot log out: {leave.error.message}</Message>}
        <StopBanner admin={session.data.role === "admin"} />
        {session.data.role === "admin" && <AdminNav />}
        {session.data.role === "admin" && <GuideOpener />}
        <Outlet />
      </main>
    </>
  );
}

/**
 * Opens the guided setup on the board of an instance that has no project yet,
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

/** The administrators' pages: one entry in the header, and these tabs on each. */
const ADMIN_PAGES = [
  { to: "/setup", label: "Setup" },
  { to: "/projects", label: "Projects" },
  { to: "/agents", label: "Agents" },
  { to: "/models", label: "Models" },
  { to: "/people", label: "People" },
  { to: "/settings", label: "Settings" },
  { to: "/secrets", label: "Secrets" },
  { to: "/library", label: "Library" },
  { to: "/prices", label: "Prices" },
  { to: "/audit", label: "Audit log" },
] as const;

function useAdminPage() {
  const path = useRouterState({ select: (state) => state.location.pathname });
  return ADMIN_PAGES.some(({ to }) => to === path);
}

function AdminLink() {
  const active = useAdminPage();
  const update = useQuery(updatesQuery).data?.available === true;
  return (
    <Link
      to="/setup"
      className={cn(
        "text-muted-foreground hover:text-foreground",
        active && "font-medium text-foreground",
      )}
    >
      Admin
      {update && (
        <span title="A new version of nightmill is out" className="ml-1 text-primary">
          <span aria-hidden="true">●</span>
          <span className="sr-only"> (update available)</span>
        </span>
      )}
    </Link>
  );
}

function AdminNav() {
  if (!useAdminPage()) return null;
  return (
    <div className="mb-4 flex flex-col-reverse gap-2 border-b sm:flex-row sm:items-end sm:justify-between">
      <nav aria-label="Admin" className="flex gap-4 overflow-x-auto whitespace-nowrap text-sm">
        {ADMIN_PAGES.map(({ to, label }) => (
          <Link
            key={to}
            to={to}
            activeOptions={{ exact: true, includeSearch: false }}
            className="-mb-px border-transparent border-b-2 pb-2 text-muted-foreground hover:text-foreground aria-[current=page]:border-primary aria-[current=page]:text-foreground"
          >
            {label}
          </Link>
        ))}
      </nav>
      <SettingsSearch className="pb-2 sm:w-72" />
    </div>
  );
}

function NavLink({
  to,
  title,
  className,
  children,
}: {
  to:
    | "/"
    | "/inbox"
    | "/tasks"
    | "/quality"
    | "/delivery"
    | "/costs"
    | "/account"
    | "/people"
    | "/setup"
    | "/settings";
  title?: string;
  className?: string;
  children: ReactNode;
}) {
  return (
    <Link
      to={to}
      title={title}
      activeOptions={{ exact: true, includeSearch: false }}
      className={cn(
        "text-muted-foreground hover:text-foreground aria-[current=page]:font-medium aria-[current=page]:text-foreground",
        className,
      )}
    >
      {children}
    </Link>
  );
}

function InboxCount() {
  const { data } = useQuery(inboxQuery);
  const count = data?.tickets.filter(({ status }) => status === "waiting").length ?? 0;
  if (count === 0) return null;
  return (
    <Badge tone="warning" className="ml-0.5">
      {count}
      {data?.more && "+"}
    </Badge>
  );
}
