import { useQuery } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { Search } from "lucide-react";
import {
  type KeyboardEvent,
  type ReactNode,
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
} from "react";
import { agentsQuery, projectsQuery, ticketsQuery } from "../lib/api.js";
import { NAVIGATION, type PagePath } from "../lib/navigation.js";
import { SETTINGS_INDEX, searchSettings } from "../lib/settings-index.js";
import { cn } from "../lib/utils.js";

/** How long a section that was searched for stays marked. */
const MARKED_MS = 2_000;
/** Pages load what they show: how long to wait for the section to appear. */
const APPEARS_MS = 5_000;

const MARK = ["ring-2", "ring-primary", "ring-offset-2", "rounded-md"];

/**
 * Scrolls to the section with `id` once its page shows it, focuses it and
 * marks it for a moment, so that the eye finds it.
 */
export function revealSection(id: string): void {
  const started = Date.now();
  const look = () => {
    const target = document.getElementById(id);
    if (target === null) {
      if (Date.now() - started < APPEARS_MS) window.setTimeout(look, 100);
      return;
    }
    target.scrollIntoView?.({ block: "start", behavior: "smooth" });
    if (target.tabIndex < 0 && !target.hasAttribute("tabindex")) target.tabIndex = -1;
    target.focus({ preventScroll: true });
    target.classList.add(...MARK);
    window.setTimeout(() => target.classList.remove(...MARK), MARKED_MS);
  };
  look();
}

/** Whether a key press is typing into something, where `/` is a character. */
const typing = (target: EventTarget | null) =>
  target instanceof HTMLElement &&
  (target.isContentEditable || target.closest("input, textarea, select") !== null);

/** Something the palette goes to. */
interface Entry {
  title: string;
  /** Where it is, such as "Settings" or "Ticket". */
  page: string;
  keywords: string;
  to: PagePath | "/tickets/$id";
  params?: { id: string };
  search?: Record<string, string>;
  hash?: string;
}

const PAGES = (admin: boolean): Entry[] =>
  NAVIGATION.filter((group) => admin || !group.admin).flatMap((group) =>
    group.items.flatMap((item) => [
      { title: item.label, page: "Page", keywords: item.hint, to: item.to },
      ...(item.tabs ?? [])
        .filter((tab) => tab.to !== item.to)
        .map((tab) => ({
          title: tab.label,
          page: item.label,
          keywords: `${item.label} ${item.hint}`,
          to: tab.to,
        })),
    ]),
  );
const ALWAYS: Entry[] = [
  {
    title: "Your account",
    page: "Page",
    keywords: "profile password command line theme dark light",
    to: "/account",
  },
  {
    title: "API reference",
    page: "Page",
    keywords: "api routes tokens developers",
    to: "/api-reference",
  },
];

/** Opens the palette from anywhere: Ctrl+K (⌘K), or `/` where one is not typing. */
export function useCommandPalette(): [boolean, (open: boolean) => void] {
  const [open, setOpen] = useState(false);
  useEffect(() => {
    const onKey = (event: globalThis.KeyboardEvent) => {
      const shortcut =
        (event.key === "/" && !typing(event.target)) ||
        (event.key.toLowerCase() === "k" && (event.metaKey || event.ctrlKey));
      if (!shortcut) return;
      event.preventDefault();
      setOpen(true);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);
  return [open, setOpen];
}

/** The button that opens it, as a search field looks. */
export function CommandButton({ onOpen, className }: { onOpen: () => void; className?: string }) {
  const mac = typeof navigator !== "undefined" && /Mac|iPhone|iPad/.test(navigator.platform);
  return (
    <button
      type="button"
      onClick={onOpen}
      className={cn(
        "flex h-9 w-full cursor-pointer items-center gap-2 rounded-md border bg-background px-2.5 text-muted-foreground text-sm hover:text-foreground",
        className,
      )}
    >
      <Search aria-hidden="true" className="size-4" />
      <span className="flex-1 text-left">Search or go to…</span>
      <kbd className="hidden rounded border px-1.5 font-mono text-[11px] sm:inline">
        {mac ? "⌘K" : "Ctrl K"}
      </kbd>
    </button>
  );
}

/**
 * Finds a page, a setting, a project or a ticket by name, and goes there:
 * arrows to choose, Enter to go, Escape to close.
 */
export function CommandPalette({
  open,
  onClose,
  admin,
}: {
  open: boolean;
  onClose: () => void;
  admin: boolean;
}) {
  const [query, setQuery] = useState("");
  const [active, setActive] = useState(0);
  const input = useRef<HTMLInputElement>(null);
  const opener = useRef<Element | null>(null);
  const navigate = useNavigate();
  const list = useId();
  const searching = open && query.trim() !== "";
  const projects = useQuery({ ...projectsQuery, enabled: searching }).data?.projects ?? [];
  const agents = useQuery({ ...agentsQuery, enabled: searching && admin }).data?.agents ?? [];
  const tickets =
    useQuery({
      ...ticketsQuery({ status: "open,running,waiting", limit: 200 }),
      enabled: searching,
    }).data?.tickets ?? [];

  const entries: Entry[] = [
    // A setting found by its words is more precise than the page it is on.
    ...(admin ? SETTINGS_INDEX : []),
    ...PAGES(admin),
    ...ALWAYS,
    ...projects.flatMap((project): Entry[] => [
      {
        title: `Tickets of ${project.name}`,
        page: "Project",
        keywords: `${project.slug} board`,
        to: "/board",
        search: { project: project.slug },
      },
      ...(admin
        ? [
            {
              title: `${project.name} settings`,
              page: "Project",
              keywords: `${project.slug} budget repositories tracker`,
              to: "/projects" as const,
              hash: `project-${project.slug}`,
            },
          ]
        : []),
    ]),
    ...agents.map(
      (agent): Entry => ({
        title: `Agent ${agent.name}`,
        page: "Agents",
        keywords: `${agent.plugin} ${agent.model ?? ""}`,
        to: "/agents",
        hash: `agent-${agent.name}`,
      }),
    ),
    ...tickets.map(
      (ticket): Entry => ({
        title: ticket.title,
        page: "Ticket",
        keywords: `${ticket.externalId} ${ticket.project} ${ticket.status}`,
        to: "/tickets/$id",
        params: { id: ticket.id },
      }),
    ),
  ];
  const results = query.trim() === "" ? [] : searchSettings(entries, query, 10);

  useEffect(() => {
    if (!open) return;
    opener.current = document.activeElement;
    setQuery("");
    setActive(0);
    input.current?.focus();
  }, [open]);

  const close = useCallback(() => {
    onClose();
    // Back where one was, as with any dialog.
    if (opener.current instanceof HTMLElement) opener.current.focus();
  }, [onClose]);

  const go = async (entry: Entry) => {
    onClose();
    await navigate({
      to: entry.to,
      ...(entry.params && { params: entry.params }),
      ...(entry.search && { search: entry.search }),
      ...(entry.hash !== undefined && { hash: entry.hash }),
    } as never);
    if (entry.hash !== undefined) revealSection(entry.hash);
    else window.scrollTo?.({ top: 0 });
  };

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      if (results.length === 0) return;
      const step = event.key === "ArrowDown" ? 1 : -1;
      setActive((current) => (current + step + results.length) % results.length);
    } else if (event.key === "Enter") {
      event.preventDefault();
      const chosen = results[active];
      if (chosen !== undefined) void go(chosen);
    } else if (event.key === "Escape") {
      event.preventDefault();
      close();
    } else if (event.key === "Tab") {
      // The dialog holds the focus: there is only the field to be in.
      event.preventDefault();
    }
  };

  if (!open) return null;
  const option = (index: number) => `${list}-${index}`;
  return (
    <div className="fixed inset-0 z-50 flex items-start justify-center bg-black/50 p-4 pt-[12vh]">
      {/* A click beside the dialog closes it, as Escape does. */}
      <button
        type="button"
        aria-label="Close"
        tabIndex={-1}
        className="absolute inset-0 cursor-default"
        onClick={close}
      />
      <div
        role="dialog"
        aria-modal="true"
        aria-label="Search or go to"
        onKeyDown={onKeyDown}
        className="relative w-full max-w-xl overflow-hidden rounded-xl border bg-card shadow-2xl"
      >
        <div className="flex items-center gap-2 border-b px-3">
          <Search aria-hidden="true" className="size-4 text-muted-foreground" />
          <input
            ref={input}
            type="search"
            role="combobox"
            aria-label="Search pages, settings, projects and tickets"
            aria-expanded={results.length > 0}
            aria-controls={list}
            aria-autocomplete="list"
            aria-activedescendant={results.length > 0 ? option(active) : undefined}
            placeholder="Search pages, settings, projects and tickets…"
            value={query}
            onChange={(event) => {
              setQuery(event.target.value);
              setActive(0);
            }}
            autoComplete="off"
            className="h-12 w-full bg-transparent text-base outline-none placeholder:text-muted-foreground"
          />
        </div>
        <div
          id={list}
          role="listbox"
          aria-label="Found"
          className="max-h-[50vh] overflow-y-auto p-1.5 text-sm"
        >
          {query.trim() === "" ? (
            <Hint>
              Type what you are looking for: a page such as <q>Costs</q>, a setting such as{" "}
              <q>sign-in</q>, a project or a ticket.
            </Hint>
          ) : results.length === 0 ? (
            <Hint>Nothing found for “{query}”.</Hint>
          ) : (
            results.map((entry, index) => (
              <div
                key={`${entry.page}/${entry.title}/${entry.params?.id ?? ""}#${entry.hash ?? ""}`}
                id={option(index)}
                role="option"
                tabIndex={-1}
                aria-selected={index === active}
                onMouseDown={(event) => {
                  event.preventDefault();
                  void go(entry);
                }}
                onMouseEnter={() => setActive(index)}
                className={cn(
                  "flex cursor-pointer items-baseline justify-between gap-3 rounded-md px-2.5 py-2",
                  index === active && "bg-muted",
                )}
              >
                <span className="min-w-0 truncate">{entry.title}</span>
                <span className="shrink-0 text-muted-foreground text-xs">{entry.page}</span>
              </div>
            ))
          )}
        </div>
        <p className="flex gap-4 border-t px-3 py-2 text-muted-foreground text-xs">
          <span>
            <kbd className="font-mono">↑↓</kbd> to choose
          </span>
          <span>
            <kbd className="font-mono">Enter</kbd> to go
          </span>
          <span>
            <kbd className="font-mono">Esc</kbd> to close
          </span>
        </p>
      </div>
    </div>
  );
}

function Hint({ children }: { children: ReactNode }) {
  return <p className="px-2.5 py-3 text-muted-foreground">{children}</p>;
}
