import type { TicketDetailView } from "@nightmill/server/api";
import {
  Check,
  CircleDashed,
  CircleSlash,
  Hand,
  LoaderCircle,
  type LucideIcon,
  Minus,
  TriangleAlert,
} from "lucide-react";
import { useState } from "react";
import { type Step, type StepState, stepsOf } from "../lib/steps.js";
import { cn } from "../lib/utils.js";
import { ExternalLink } from "./external-link.js";
import { PictureOf } from "./flow/shown.js";
import { Flow, FlowStep, StepNumber } from "./flow.js";
import { Button } from "./ui/button.js";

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
  notify: "Message",
  risk: "Risk",
  approval: "People approve",
  review: "Agent review",
  check: "Check",
  external: "Another system",
};

/**
 * The ticket's way through its pipeline, every stage and the merge at the end:
 * what is done, what happens now, what comes, what was skipped or failed.
 */
export function Pipeline({ ticket }: { ticket: TicketDetailView }) {
  const steps = stepsOf(ticket);
  const [drawn, setDrawn] = useState(false);
  if (steps.length === 0) return null;
  const picture = ticket.flow;
  const toggle = picture && (
    <div className="mb-2 flex gap-2">
      <Button
        className="h-7"
        variant={drawn ? "outline" : "default"}
        aria-pressed={!drawn}
        onClick={() => setDrawn(false)}
      >
        Steps
      </Button>
      <Button
        className="h-7"
        variant={drawn ? "default" : "outline"}
        aria-pressed={drawn}
        onClick={() => setDrawn(true)}
      >
        Its flow
      </Button>
    </div>
  );
  if (drawn && picture) {
    const progress = Object.fromEntries(
      steps.map((step) => [step.name, { state: step.state, status: step.status }]),
    );
    return (
      <>
        {toggle}
        <PictureOf picture={picture} progress={progress} />
      </>
    );
  }
  return (
    <>
      {toggle}
      <Flow label="Steps">
        {steps.map((step, index) => (
          <FlowStep
            key={step.name}
            first={index === 0}
            arrow={arrowOf(steps[index - 1])}
            label={step.name}
            current={
              step.state === "working" || step.state === "waiting" || step.state === "failed"
            }
          >
            <StepCard step={step} ticket={ticket} number={index + 1} />
          </FlowStep>
        ))}
      </Flow>
    </>
  );
}

/** The arrow after a step: green once it is behind, red where it stuck. */
function arrowOf(before: Step | undefined): string | undefined {
  if (before === undefined) return undefined;
  if (before.state === "done" || before.state === "skipped") return "text-success";
  if (before.state === "failed") return "text-destructive";
  return undefined;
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
        <StepNumber number={number} />
        <Icon
          aria-hidden="true"
          className={cn("size-4 shrink-0", tone, step.state === "working" && "animate-spin")}
        />
        <span className={cn("min-w-0 break-words font-medium", faint && "text-muted-foreground")}>
          {step.name}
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
