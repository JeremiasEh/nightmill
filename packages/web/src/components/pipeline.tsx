import type { PipelineStepView, TicketDetailView } from "@nightmill/server/api";
import { Check } from "lucide-react";
import { cn } from "../lib/utils.js";

type Place = "done" | "current" | "next";

/** Where a ticket is in its pipeline: the stages in order, with deploy stages' environments. */
export function Pipeline({ ticket }: { ticket: TicketDetailView }) {
  const steps = ticket.pipeline;
  if (!steps || steps.length < 2) return null;
  const current = steps.findIndex(({ name }) => name === ticket.stage);
  const finished = ticket.status === "done";
  const place = (index: number): Place =>
    finished || (current >= 0 && index < current) ? "done" : index === current ? "current" : "next";
  return (
    <ol aria-label="Pipeline" className="mt-3 flex flex-wrap items-center gap-1 text-sm">
      {steps.map((step, index) => (
        <li key={step.name} className="flex items-center gap-1">
          {index > 0 && (
            <span aria-hidden="true" className="text-muted-foreground">
              →
            </span>
          )}
          <Step step={step} place={place(index)} ticket={ticket} />
        </li>
      ))}
    </ol>
  );
}

function Step({
  step,
  place,
  ticket,
}: {
  step: PipelineStepView;
  place: Place;
  ticket: TicketDetailView;
}) {
  const at = step.environments.indexOf(ticket.environment ?? "");
  return (
    <span
      aria-current={place === "current" ? "step" : undefined}
      className={cn(
        "rounded border px-2 py-0.5",
        place === "current" && "border-primary font-medium",
        place === "next" && "text-muted-foreground",
      )}
    >
      {place === "done" && (
        <>
          <Check aria-hidden="true" className="mr-1 inline size-3.5 align-[-2px] text-success" />
          <span className="sr-only">done: </span>
        </>
      )}
      {step.name}
      {step.environments.length > 0 && (
        <span className="ml-1">
          (
          {step.environments.map((environment, index) => (
            <span key={environment}>
              {index > 0 && ", "}
              <span
                aria-current={place === "current" && index === at ? "step" : undefined}
                className={cn(
                  place === "current" && index === at && "underline underline-offset-4",
                  place === "current" && index > at && "text-muted-foreground",
                )}
              >
                {(place === "done" || (place === "current" && index < at)) && (
                  <>
                    <Check
                      aria-hidden="true"
                      className="mr-0.5 inline size-3.5 align-[-2px] text-success"
                    />
                    <span className="sr-only">done: </span>
                  </>
                )}
                {environment}
              </span>
            </span>
          ))}
          )
        </span>
      )}
    </span>
  );
}
