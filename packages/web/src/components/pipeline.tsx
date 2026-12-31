import type { TicketDetailView } from "@nightmill/server/api";
import {
  ArrowDown,
  ArrowRight,
  Check,
  CircleDashed,
  CircleSlash,
  Hand,
  LoaderCircle,
  type LucideIcon,
  Minus,
  TriangleAlert,
} from "lucide-react";
import { type Step, type StepState, stepsOf } from "../lib/steps.js";
import { cn } from "../lib/utils.js";
import { ExternalLink } from "./external-link.js";

const LOOK: Record<StepState, { icon: LucideIcon; tone: string; label: string }> = {
  done: { icon: Check, tone: "text-success", label: "done" },
  skipped: { icon: Minus, tone: "text-muted-foreground", label: "skipped" },
  working: { icon: LoaderCircle, tone: "text-info", label: "in progress" },
  waiting: { icon: Hand, tone: "text-primary", label: "waits for a person" },
  failed: { icon: TriangleAlert, tone: "text-destructive", label: "stuck" },
  next: { icon: CircleDashed, tone: "text-muted-foreground", label: "to come" },
  unreached: { icon: CircleSlash, tone: "text-muted-foreground", label: "not reached" },
};

const KIND: Record<Step["kind"], string> = {
  agent: "Agent",
  tests: "Tests",
  deploy: "Deploy",
  manual: "A person",
  command: "Command",
  merge: "Pull request",
};

/**
 * The ticket's way through its pipeline, every stage and the merge at the end:
 * what is done, what happens now, what comes, what was skipped or failed.
 */
export function Pipeline({ ticket }: { ticket: TicketDetailView }) {
  const steps = stepsOf(ticket);
  if (steps.length === 0) return null;
  return (
    <ol
      aria-label="Steps"
      className="flex flex-col gap-1 sm:flex-row sm:flex-wrap sm:items-stretch"
    >
      {steps.map((step, index) => (
        <li
          key={step.name}
          aria-label={step.kind === "merge" ? "Merge" : step.name}
          aria-current={
            step.state === "working" || step.state === "waiting" || step.state === "failed"
              ? "step"
              : undefined
          }
          className="flex flex-col items-stretch gap-1 sm:flex-row sm:items-center"
        >
          {index > 0 && <Arrow after={steps[index - 1] as Step} />}
          <StepCard step={step} ticket={ticket} number={index + 1} />
        </li>
      ))}
    </ol>
  );
}

/** Between two steps: one after the other; green once the one before is behind, red where it stuck. */
function Arrow({ after }: { after: Step }) {
  const tone =
    after.state === "done" || after.state === "skipped"
      ? "text-success"
      : after.state === "failed"
        ? "text-destructive"
        : "text-muted-foreground/60";
  return (
    <span aria-hidden="true" className={cn("flex shrink-0 justify-center", tone)}>
      <ArrowDown className="size-4 sm:hidden" />
      <ArrowRight className="hidden size-4 sm:block" />
    </span>
  );
}

function StepCard({
  step,
  ticket,
  number,
}: {
  step: Step;
  ticket: TicketDetailView;
  number: number;
}) {
  const { icon: Icon, tone, label } = LOOK[step.state];
  const now = step.state === "working" || step.state === "waiting" || step.state === "failed";
  const faint = step.state === "next" || step.state === "skipped" || step.state === "unreached";
  return (
    <div
      className={cn(
        "relative rounded-lg border bg-card p-3 text-sm sm:w-44 sm:self-stretch",
        now && step.state === "failed" && "border-destructive/60",
        now && step.state !== "failed" && "border-primary/60",
        faint && "border-dashed bg-transparent",
      )}
    >
      <div className="flex items-center gap-2">
        <span
          aria-hidden="true"
          className="flex size-5 shrink-0 items-center justify-center rounded-full bg-muted text-muted-foreground text-xs"
        >
          {number}
        </span>
        <Icon
          aria-hidden="true"
          className={cn("size-4 shrink-0", tone, step.state === "working" && "animate-spin")}
        />
        <span className={cn("min-w-0 break-words font-medium", faint && "text-muted-foreground")}>
          {step.kind === "merge" ? "Merge" : step.name}
        </span>
      </div>
      <p className={cn("mt-1", faint ? "text-muted-foreground" : now && tone)}>
        <span className="sr-only">{label}: </span>
        {step.status}
      </p>
      {step.environments.length > 0 && (
        <ul aria-label={`Environments of ${step.name}`} className="mt-1 flex flex-wrap gap-x-3">
          {step.environments.map(({ name, state }) => {
            const look = LOOK[state];
            return (
              <li
                key={name}
                aria-current={
                  state === "working" || state === "waiting" || state === "failed"
                    ? "step"
                    : undefined
                }
                className={cn(
                  "flex items-center gap-1 text-xs",
                  state === "next" || state === "skipped" || state === "unreached"
                    ? "text-muted-foreground"
                    : "",
                )}
              >
                <look.icon aria-hidden="true" className={cn("size-3", look.tone)} />
                <span className="sr-only">{look.label}: </span>
                {name}
              </li>
            );
          })}
        </ul>
      )}
      {step.kind === "merge" && ticket.change && (
        <p className="mt-1 flex flex-wrap gap-x-3 text-xs">
          <ExternalLink href={ticket.change.url}>Pull request #{ticket.change.id}</ExternalLink>
          {ticket.change.related?.map(({ name, id, url }) => (
            <ExternalLink key={name} href={url}>
              {name} #{id}
            </ExternalLink>
          ))}
        </p>
      )}
      <p className="mt-1 text-muted-foreground text-xs">
        {[KIND[step.kind], ...step.details].join(" · ")}
      </p>
    </div>
  );
}
