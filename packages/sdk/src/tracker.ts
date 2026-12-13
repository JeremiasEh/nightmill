/**
 * Ticket systems: the Git tracker (Markdown in the repository), GitHub Issues,
 * GitLab Issues, Jira, ... nightmill mirrors tickets from the tracker and
 * reports progress back; the tracker stays the source of truth for the work.
 */
import type { TicketStatus } from "@nightmill/core";

export interface TrackedTicket {
  /** Identifier in the tracker, such as `PROJ-12`, `#42` or a file name. */
  externalId: string;
  title: string;
  /** Description in Markdown. */
  body: string;
  labels: string[];
  url?: string;
  updatedAt?: Date;
}

export interface TicketProgress {
  status: TicketStatus;
  /** The stage the ticket is in. */
  stage?: string;
  /** Short note for humans, such as a link to the change request. */
  note?: string;
}

export interface Tracker {
  /** Tickets that are ready for nightmill. */
  listTickets(): Promise<TrackedTicket[]>;
  /**
   * Read again right before a run. Undefined if it is no ticket for nightmill
   * (any more); no run starts then.
   */
  getTicket(externalId: string): Promise<TrackedTicket | undefined>;
  /** A line for the change request that makes its merge close the ticket, such as `Closes #42`. */
  closes?(externalId: string): string;
  reportProgress(externalId: string, progress: TicketProgress): Promise<void>;
  comment(externalId: string, body: string): Promise<void>;
}
