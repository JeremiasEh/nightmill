import { useQuery } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { type KeyboardEvent, useEffect, useId, useRef, useState } from "react";
import { agentsQuery, projectsQuery } from "../lib/api.js";
import { SETTINGS_INDEX, type SettingEntry, searchSettings } from "../lib/settings-index.js";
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

/**
 * Finds a setting by name across the administrators' pages, and goes there:
 * `/` or Ctrl+K (⌘K) to start, arrows to choose, Enter to go.
 */
export function SettingsSearch({ className }: { className?: string }) {
  const [query, setQuery] = useState("");
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(0);
  const input = useRef<HTMLInputElement>(null);
  const navigate = useNavigate();
  const list = useId();
  const searching = query.trim() !== "";
  // Projects and agents are found by name, too.
  const projects = useQuery({ ...projectsQuery, enabled: searching }).data?.projects ?? [];
  const agents = useQuery({ ...agentsQuery, enabled: searching }).data?.agents ?? [];
  const entries: SettingEntry[] = [
    ...SETTINGS_INDEX,
    ...projects.map((project) => ({
      title: `Project ${project.name}`,
      page: "Projects",
      to: "/projects" as const,
      hash: `project-${project.slug}`,
      keywords: `${project.slug} settings budget repositories`,
    })),
    ...agents.map((agent) => ({
      title: `Agent ${agent.name}`,
      page: "Agents",
      to: "/agents" as const,
      hash: `agent-${agent.name}`,
      keywords: agent.plugin,
    })),
  ];
  const results = searchSettings(entries, query);
  const shown = open && searching;

  useEffect(() => {
    const onKey = (event: globalThis.KeyboardEvent) => {
      const shortcut =
        (event.key === "/" && !typing(event.target)) ||
        (event.key.toLowerCase() === "k" && (event.metaKey || event.ctrlKey));
      if (!shortcut) return;
      event.preventDefault();
      input.current?.focus();
      input.current?.select();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const go = async (entry: SettingEntry) => {
    setQuery("");
    setOpen(false);
    input.current?.blur();
    await navigate({ to: entry.to, ...(entry.hash !== undefined && { hash: entry.hash }) });
    if (entry.hash !== undefined) revealSection(entry.hash);
    else window.scrollTo?.({ top: 0 });
  };

  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      if (results.length === 0) return;
      setOpen(true);
      const step = event.key === "ArrowDown" ? 1 : -1;
      setActive((current) => (current + step + results.length) % results.length);
    } else if (event.key === "Enter") {
      event.preventDefault();
      const chosen = results[active];
      if (chosen !== undefined) void go(chosen);
    } else if (event.key === "Escape") {
      if (query === "") input.current?.blur();
      setQuery("");
      setOpen(false);
    }
  };

  const option = (index: number) => `${list}-${index}`;
  return (
    <div className={cn("relative", className)}>
      <input
        ref={input}
        type="search"
        role="combobox"
        aria-label="Search settings"
        aria-expanded={shown}
        aria-controls={list}
        aria-autocomplete="list"
        aria-activedescendant={shown && results.length > 0 ? option(active) : undefined}
        placeholder="Search settings…  /"
        value={query}
        onChange={(event) => {
          setQuery(event.target.value);
          setActive(0);
          setOpen(true);
        }}
        onFocus={() => setOpen(true)}
        // A click on a result comes before the focus leaves.
        onBlur={() => setOpen(false)}
        onKeyDown={onKeyDown}
        autoComplete="off"
        className="h-8 w-full rounded-md border bg-card px-2 text-sm placeholder:text-muted-foreground"
      />
      {shown && (
        <div
          id={list}
          role="listbox"
          aria-label="Settings found"
          className="absolute right-0 z-20 mt-1 max-h-96 w-full min-w-72 overflow-y-auto rounded-md border bg-card p-1 text-sm shadow-lg"
        >
          {results.length === 0 ? (
            <p className="px-2 py-1.5 text-muted-foreground">Nothing found for “{query}”.</p>
          ) : (
            results.map((entry, index) => (
              <div
                key={`${entry.to}#${entry.hash ?? ""}`}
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
                  "flex cursor-pointer items-baseline justify-between gap-3 rounded px-2 py-1.5",
                  index === active && "bg-muted",
                )}
              >
                <span>{entry.title}</span>
                <span className="shrink-0 text-muted-foreground text-xs">{entry.page}</span>
              </div>
            ))
          )}
        </div>
      )}
    </div>
  );
}
