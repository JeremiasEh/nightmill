import { ArrowDown, ArrowRight } from "lucide-react";
import type { ReactNode } from "react";
import { cn } from "../lib/utils.js";

/** Steps one after the other: across on wide screens, down on phones, with arrows between. */
export function Flow({ label, children }: { label: string; children: ReactNode }) {
  return (
    <ol
      aria-label={label}
      className="flex flex-col gap-1 sm:flex-row sm:flex-wrap sm:items-stretch"
    >
      {children}
    </ol>
  );
}

/** One step of a flow; after the first, an arrow from the one before, in its colour. */
export function FlowStep({
  first,
  arrow = "text-muted-foreground/60",
  label,
  current,
  children,
}: {
  first: boolean;
  arrow?: string | undefined;
  label: string;
  current?: boolean;
  children: ReactNode;
}) {
  return (
    <li
      aria-label={label}
      aria-current={current ? "step" : undefined}
      className="flex flex-col items-stretch gap-1 sm:flex-row sm:items-center"
    >
      {!first && (
        <span aria-hidden="true" className={cn("flex shrink-0 justify-center", arrow)}>
          <ArrowDown className="size-4 sm:hidden" />
          <ArrowRight className="hidden size-4 sm:block" />
        </span>
      )}
      {children}
    </li>
  );
}

/** The step's number, in a small circle. */
export function StepNumber({ number }: { number: number }) {
  return (
    <span
      aria-hidden="true"
      className="flex size-5 shrink-0 items-center justify-center rounded-full bg-muted text-muted-foreground text-xs"
    >
      {number}
    </span>
  );
}
