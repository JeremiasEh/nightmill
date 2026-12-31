import type { SessionView } from "@nightmill/server/api";
import { useQuery } from "@tanstack/react-query";
import { Link, useRouterState } from "@tanstack/react-router";
import {
  BookOpen,
  ChevronsUpDown,
  Code2,
  Download,
  LogOut,
  Menu,
  Rocket,
  UserRound,
  X,
} from "lucide-react";
import { type ReactNode, useEffect, useId, useRef, useState } from "react";
import { inboxQuery, onboardingQuery, updatesQuery } from "../lib/api.js";
import { useDocs } from "../lib/docs.js";
import { NAVIGATION, type NavItem, navItemOf } from "../lib/navigation.js";
import { setTheme, THEMES, type Theme, useTheme } from "../lib/theme.js";
import { cn } from "../lib/utils.js";
import { versionsOf } from "../lib/version.js";
import { CommandButton } from "./command-palette.js";
import { SectionTabs } from "./page-header.js";

/** nightmill's mark: the M, amber on the dark tile. */
/** The Mac app of the latest release: it updates itself from there on. */
const MAC_APP =
  "https://github.com/JeremiasEh/nightmill/releases/latest/download/nightmill-macos.dmg";

/**
 * Whether to offer the Mac app: on a Mac, and not in the app's own window,
 * which says so with `window.nightmillApp`.
 */
function offersMacApp(): boolean {
  if ((window as { nightmillApp?: unknown }).nightmillApp === true) return false;
  return /Mac/.test(navigator.platform || navigator.userAgent);
}

export function Logo({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 16 16" aria-hidden="true" className={cn("size-6 shrink-0", className)}>
      <rect width="16" height="16" rx="3.5" fill="#12151a" />
      <path
        d="M4 11.2V4.8l4 4 4-4v6.4"
        stroke="#f2b84b"
        strokeWidth="1.7"
        fill="none"
        strokeLinejoin="round"
        strokeLinecap="round"
      />
    </svg>
  );
}

/** For keyboards and screen readers: past the navigation, straight to the page. */
export function SkipLink() {
  return (
    <a
      href="#main"
      className="sr-only z-50 rounded-md bg-accent px-3 py-2 font-medium text-accent-foreground focus:not-sr-only focus:fixed focus:top-2 focus:left-2"
    >
      Skip to the page
    </a>
  );
}

/**
 * The frame of every page: the sidebar on wide screens, a bar with a menu on
 * narrow ones, and the tabs of the section the page belongs to.
 */
export function Shell({
  session,
  onSearch,
  onLogout,
  loggingOut,
  children,
}: {
  session: SessionView;
  onSearch: () => void;
  onLogout: () => void;
  loggingOut: boolean;
  children: ReactNode;
}) {
  const [drawer, setDrawer] = useState(false);
  const path = useRouterState({ select: (state) => state.location.pathname });
  const section = navItemOf(path);
  // A page chosen in the drawer closes it.
  // biome-ignore lint/correctness/useExhaustiveDependencies: on each new page.
  useEffect(() => setDrawer(false), [path]);
  const sidebar = (
    <Sidebar session={session} onSearch={onSearch} onLogout={onLogout} loggingOut={loggingOut} />
  );
  return (
    <div className="lg:grid lg:min-h-screen lg:grid-cols-[15.5rem_1fr]">
      <SkipLink />
      <aside className="sticky top-0 hidden h-screen border-r bg-card lg:block">{sidebar}</aside>
      <header className="sticky top-0 z-30 flex h-14 items-center gap-3 border-b bg-card px-3 lg:hidden">
        <button
          type="button"
          onClick={() => setDrawer(true)}
          aria-label="Open the menu"
          aria-expanded={drawer}
          className="grid size-9 cursor-pointer place-items-center rounded-md hover:bg-muted"
        >
          <Menu aria-hidden="true" className="size-5" />
        </button>
        <Link to="/" className="flex items-center gap-2 font-mono font-semibold">
          <Logo />
          nightmill
        </Link>
      </header>
      {drawer && (
        <div className="fixed inset-0 z-40 lg:hidden">
          <button
            type="button"
            aria-label="Close the menu"
            tabIndex={-1}
            onClick={() => setDrawer(false)}
            className="absolute inset-0 cursor-default bg-black/50"
          />
          <div
            role="dialog"
            aria-modal="true"
            aria-label="Menu"
            onKeyDown={(event) => event.key === "Escape" && setDrawer(false)}
            className="absolute inset-y-0 left-0 w-72 max-w-[85vw] border-r bg-card shadow-2xl"
          >
            <button
              type="button"
              onClick={() => setDrawer(false)}
              aria-label="Close the menu"
              className="absolute top-3 right-3 grid size-8 cursor-pointer place-items-center rounded-md hover:bg-muted"
            >
              <X aria-hidden="true" className="size-4" />
            </button>
            {sidebar}
          </div>
        </div>
      )}
      <main id="main" tabIndex={-1} className="min-w-0 outline-none">
        <div className="mx-auto max-w-[90rem] px-4 py-6 sm:px-6 lg:px-8 lg:py-8">
          {section?.tabs && <SectionTabs tabs={section.tabs} label={section.label} />}
          {children}
        </div>
      </main>
    </div>
  );
}

function Sidebar({
  session,
  onSearch,
  onLogout,
  loggingOut,
}: {
  session: SessionView;
  onSearch: () => void;
  onLogout: () => void;
  loggingOut: boolean;
}) {
  const admin = session.role === "admin";
  const onboarding = useQuery({ ...onboardingQuery, enabled: admin }).data;
  return (
    <div className="flex h-full flex-col">
      <div className="px-4 pt-4 pb-3">
        <Link to="/" className="flex items-center gap-2.5 font-mono font-semibold text-[17px]">
          <Logo className="size-7" />
          nightmill
        </Link>
      </div>
      <div className="px-3 pb-3">
        <CommandButton onOpen={onSearch} />
      </div>
      <nav aria-label="Main" className="flex-1 overflow-y-auto px-3 pb-3">
        {admin && onboarding && onboarding.finishedAt === null && (
          <Link
            to="/setup"
            className="mb-3 flex items-center gap-2.5 rounded-md border border-primary/40 bg-primary/5 px-2.5 py-2 text-sm hover:bg-primary/10"
          >
            <Rocket aria-hidden="true" className="size-4 text-primary" />
            <span>
              <span className="block font-medium">Finish the setup</span>
              <span className="block text-muted-foreground text-xs">A few steps are left</span>
            </span>
          </Link>
        )}
        {NAVIGATION.filter((group) => admin || !group.admin).map((group) => (
          <NavGroupList key={group.label ?? "main"} label={group.label}>
            {group.items.map((item) => (
              <NavEntry key={item.to} item={item} />
            ))}
          </NavGroupList>
        ))}
      </nav>
      <div className="border-t p-3">
        <AccountMenu session={session} onLogout={onLogout} loggingOut={loggingOut} />
      </div>
    </div>
  );
}

function NavGroupList({ label, children }: { label?: string | undefined; children: ReactNode }) {
  const id = useId();
  return (
    <div className="mb-4">
      {label && (
        <h2
          id={id}
          className="mb-1 px-2.5 font-mono text-[11px] text-muted-foreground uppercase tracking-[0.08em]"
        >
          {label}
        </h2>
      )}
      <ul aria-labelledby={label ? id : undefined} className="space-y-0.5">
        {children}
      </ul>
    </div>
  );
}

function NavEntry({ item }: { item: NavItem }) {
  const path = useRouterState({ select: (state) => state.location.pathname });
  const current = navItemOf(path) === item;
  const Icon = item.icon;
  return (
    <li>
      <Link
        to={item.to}
        aria-current={current ? "page" : undefined}
        className={cn(
          "flex items-center gap-2.5 rounded-md px-2.5 py-1.5 text-muted-foreground text-sm hover:bg-muted hover:text-foreground",
          current && "bg-muted font-medium text-foreground",
        )}
      >
        <Icon aria-hidden="true" className={cn("size-4", current && "text-primary")} />
        <span className="flex-1">{item.label}</span>
        {item.to === "/" && <WaitingCount />}
        {item.to === "/settings" && <UpdateDot />}
      </Link>
    </li>
  );
}

/** How many tickets wait for a decision: the reason to look at Home. */
function WaitingCount() {
  const { data } = useQuery(inboxQuery);
  const count = data?.tickets.filter(({ status }) => status === "waiting").length ?? 0;
  if (count === 0) return null;
  return (
    <span className="rounded-full bg-accent px-1.5 font-medium text-accent-foreground text-xs tabular-nums">
      <span aria-hidden="true">
        {count}
        {data?.more && "+"}
      </span>
      <span className="sr-only">{`, ${count}${data?.more ? "+" : ""} waiting for a decision`}</span>
    </span>
  );
}

function UpdateDot() {
  const update = useQuery(updatesQuery).data?.available === true;
  if (!update) return null;
  return (
    <span title="A new version of nightmill is out" className="text-primary">
      <span aria-hidden="true">●</span>
      <span className="sr-only"> (update available)</span>
    </span>
  );
}

const THEME_LABELS: Record<Theme, string> = { system: "System", light: "Light", dark: "Dark" };

/** Who is signed in, and what belongs to them: the account, the look, help, signing out. */
/** Which nightmill this is: the server, and the web interface or the Mac app where they differ. */
function Versions({ server }: { server: string | undefined }) {
  const versions = versionsOf(server);
  if (versions.server === undefined) return null;
  return (
    <section
      aria-label="Versions"
      className="space-y-0.5 px-2.5 pt-1 pb-1 text-muted-foreground text-xs"
    >
      <p>nightmill {versions.server}</p>
      {versions.web !== undefined && (
        <p>
          This page: {versions.web} ·{" "}
          <button
            type="button"
            onClick={() => window.location.reload()}
            className="cursor-pointer text-primary underline underline-offset-4"
          >
            Reload
          </button>
        </p>
      )}
      {versions.app !== undefined && <p>Mac app {versions.app}</p>}
    </section>
  );
}

function AccountMenu({
  session,
  onLogout,
  loggingOut,
}: {
  session: SessionView;
  onLogout: () => void;
  loggingOut: boolean;
}) {
  const [open, setOpen] = useState(false);
  const theme = useTheme();
  const docs = useDocs();
  const menu = useId();
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const away = (event: MouseEvent) => {
      if (!box.current?.contains(event.target as Node)) setOpen(false);
    };
    // Escape closes it, and the focus goes back to its button.
    const onEscape = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      setOpen(false);
      box.current?.querySelector<HTMLButtonElement>(`[aria-controls="${menu}"]`)?.focus();
    };
    document.addEventListener("mousedown", away);
    document.addEventListener("keydown", onEscape);
    return () => {
      document.removeEventListener("mousedown", away);
      document.removeEventListener("keydown", onEscape);
    };
  }, [open, menu]);
  const { name, email } = session.user;
  const initials =
    name
      .split(/\s+/)
      .map((part) => part[0])
      .join("")
      .slice(0, 2)
      .toUpperCase() || "?";
  const item =
    "flex w-full cursor-pointer items-center gap-2.5 rounded-md px-2.5 py-1.5 text-left text-sm hover:bg-muted";
  const macApp = offersMacApp();
  return (
    <div ref={box} className="relative">
      {open && (
        <div
          id={menu}
          className="absolute right-0 bottom-full left-0 z-20 mb-2 rounded-lg border bg-card p-1.5 shadow-xl"
        >
          <p className="truncate px-2.5 pt-1 pb-2 text-muted-foreground text-xs">{email}</p>
          <Link to="/account" className={item} onClick={() => setOpen(false)}>
            <UserRound aria-hidden="true" className="size-4" />
            Your account
          </Link>
          <fieldset className="px-2.5 py-1.5">
            <legend className="mb-1 text-muted-foreground text-xs">Appearance</legend>
            <div className="grid grid-cols-3 gap-1 rounded-md bg-muted p-0.5">
              {THEMES.map((value) => (
                <label
                  key={value}
                  className={cn(
                    "cursor-pointer rounded px-1 py-1 text-center text-xs has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-primary",
                    theme === value && "bg-card font-medium shadow-sm",
                  )}
                >
                  <input
                    type="radio"
                    name="theme"
                    value={value}
                    checked={theme === value}
                    onChange={() => setTheme(value)}
                    className="sr-only"
                  />
                  {THEME_LABELS[value]}
                </label>
              ))}
            </div>
          </fieldset>
          <a href={docs("index.md")} target="_blank" rel="noreferrer" className={item}>
            <BookOpen aria-hidden="true" className="size-4" />
            Documentation
          </a>
          <Link to="/api-reference" className={item} onClick={() => setOpen(false)}>
            <Code2 aria-hidden="true" className="size-4" />
            API reference
          </Link>
          {macApp && (
            <div>
              <a href={MAC_APP} className={item}>
                <Download aria-hidden="true" className="size-4 shrink-0" />
                Download the Mac app
              </a>
              <a
                href={docs("macos-app.md#install")}
                target="_blank"
                rel="noreferrer"
                className="block pb-1 pl-9 text-muted-foreground text-xs underline-offset-4 hover:text-foreground hover:underline"
              >
                How to install <span className="sr-only">the Mac app</span>
              </a>
            </div>
          )}
          <div className="my-1 border-t" />
          <button type="button" className={item} onClick={onLogout} disabled={loggingOut}>
            <LogOut aria-hidden="true" className="size-4" />
            {loggingOut ? "Signing out…" : "Sign out"}
          </button>
          <Versions server={session.version} />
        </div>
      )}
      <button
        type="button"
        onClick={() => setOpen(!open)}
        aria-expanded={open}
        aria-controls={open ? menu : undefined}
        aria-label={`Account: ${name}`}
        className="flex w-full cursor-pointer items-center gap-2.5 rounded-md px-1.5 py-1.5 text-left hover:bg-muted"
      >
        <span
          aria-hidden="true"
          className="grid size-8 shrink-0 place-items-center rounded-full bg-muted font-medium text-xs"
        >
          {initials}
        </span>
        <span className="min-w-0 flex-1">
          <span className="block truncate font-medium text-sm">{name}</span>
          <span className="block truncate text-muted-foreground text-xs">
            {session.role === "admin" ? "Administrator" : session.roles.join(", ")}
          </span>
        </span>
        <ChevronsUpDown aria-hidden="true" className="size-4 text-muted-foreground" />
      </button>
    </div>
  );
}
