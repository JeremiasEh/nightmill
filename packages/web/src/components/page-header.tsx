import { Link } from "@tanstack/react-router";
import { BookOpen } from "lucide-react";
import type { ReactNode } from "react";
import { useDocs } from "../lib/docs.js";
import type { Tab } from "../lib/navigation.js";
import { cn } from "../lib/utils.js";

/**
 * The top of every page: what it is, in one plain sentence, and what one does
 * there first. Longer explanations belong in the docs, linked with `docs`.
 */
export function PageHeader({
  title,
  description,
  actions,
  docs,
  tabTitle,
}: {
  title: ReactNode;
  description?: ReactNode;
  /** The page's main actions, such as "Add a project". */
  actions?: ReactNode;
  /** A page of the docs that explains it, such as `deployment.md#models`. */
  docs?: string;
  /** The browser tab's title, where `title` is not plain text. */
  tabTitle?: string;
}) {
  const link = useDocs();
  return (
    <header className="mb-6">
      <title>{`${tabTitle ?? (typeof title === "string" ? title : "nightmill")} · nightmill`}</title>
      <div className="flex flex-wrap items-start justify-between gap-x-6 gap-y-3">
        <div className="min-w-0 max-w-3xl">
          <h1 className="font-semibold text-2xl tracking-tight">{title}</h1>
          {(description || docs) && (
            <p className="mt-1 text-muted-foreground">
              {description}
              {docs && (
                <>
                  {description && " "}
                  <a
                    href={link(docs)}
                    target="_blank"
                    rel="noreferrer"
                    className="inline-flex items-center gap-1 whitespace-nowrap text-primary hover:underline"
                  >
                    <BookOpen aria-hidden="true" className="size-3.5" />
                    Learn more
                    <span className="sr-only"> about {tabTitle ?? title} in the documentation</span>
                  </a>
                </>
              )}
            </p>
          )}
        </div>
        {actions && <div className="flex shrink-0 flex-wrap items-center gap-2">{actions}</div>}
      </div>
    </header>
  );
}

/** The pages of one section of the sidebar, such as Reports: Delivery, Quality, Costs. */
export function SectionTabs({ tabs, label }: { tabs: readonly Tab[]; label: string }) {
  return (
    <nav aria-label={label} className="-mt-1 mb-5 border-b">
      <ul className="-mb-px flex gap-5 overflow-x-auto whitespace-nowrap text-sm">
        {tabs.map(({ to, label: name }) => (
          <li key={to}>
            <Link
              to={to}
              activeOptions={{ exact: true, includeSearch: false }}
              className={cn(
                "inline-block border-transparent border-b-2 pb-2.5 text-muted-foreground hover:text-foreground",
                "aria-[current=page]:border-primary aria-[current=page]:font-medium aria-[current=page]:text-foreground",
              )}
            >
              {name}
            </Link>
          </li>
        ))}
      </ul>
    </nav>
  );
}
