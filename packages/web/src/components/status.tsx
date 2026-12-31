import type { RunView, TicketView } from "@nightmill/server/api";
import { Badge, type Tone } from "./ui/badge.js";

const PHASES: Record<NonNullable<TicketView["phase"]>, [Tone, string]> = {
  running: ["info", "Working"],
  publishing: ["info", "Publishing"],
  reviewing: ["info", "Agent review"],
  assessing: ["info", "Rating the risk"],
  merging: ["info", "Merging"],
  merge: ["warning", "Ready to merge"],
  question: ["warning", "Has questions"],
  gate: ["warning", "Needs review"],
  manual: ["warning", "Needs you"],
  blocked: ["destructive", "Blocked"],
  taken: ["info", "Taken over"],
};
const STATUSES: Record<TicketView["status"], [Tone, string]> = {
  open: ["neutral", "Not started"],
  running: ["info", "Working"],
  waiting: ["warning", "Needs you"],
  done: ["success", "Done"],
  cancelled: ["neutral", "Cancelled"],
};
const RUNS: Record<RunView["status"], [Tone, string]> = {
  queued: ["neutral", "Queued"],
  running: ["info", "Running"],
  succeeded: ["success", "Succeeded"],
  failed: ["destructive", "Failed"],
  cancelled: ["neutral", "Cancelled"],
};

export function TicketStatus({ ticket }: { ticket: Pick<TicketView, "status" | "phase"> }) {
  // A cancelled ticket still names the phase it was in.
  const active = ticket.status === "running" || ticket.status === "waiting";
  const [tone, label] = (active && ticket.phase && PHASES[ticket.phase]) || STATUSES[ticket.status];
  return <Badge tone={tone}>{label}</Badge>;
}

export function RunStatus({ status }: { status: RunView["status"] }) {
  const [tone, label] = RUNS[status];
  return <Badge tone={tone}>{label}</Badge>;
}
