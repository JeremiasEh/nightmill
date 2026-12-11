import type { Logger, TicketProgress, TrackedTicket, Tracker } from "@nightmill/sdk";
import type { TicketSource } from "./source.js";
import { parseTicketFile, TICKET_ID, type TicketFile } from "./ticket-file.js";

export interface GitTrackerOptions {
  source: TicketSource;
  /** Web address of the ticket directory, for links; `<id>.md` is appended. */
  browseUrl?: string;
  /** Files read at most per listing. */
  maxTickets: number;
  logger: Logger;
}

/**
 * Tickets as Markdown files in the repository. The repository is the source
 * of truth, and this tracker only reads it: nightmill shows progress itself
 * and in the change request, and does not commit to the default branch.
 */
export class GitTracker implements Tracker {
  readonly #options: GitTrackerOptions;

  constructor(options: GitTrackerOptions) {
    this.#options = options;
  }

  #toTicket(file: TicketFile): TrackedTicket {
    const url = this.#options.browseUrl
      ? `${this.#options.browseUrl.replace(/\/+$/, "")}/${file.id}.md`
      : undefined;
    return {
      externalId: file.id,
      title: file.title,
      body: file.body,
      labels: file.labels,
      ...(url ? { url } : {}),
    };
  }

  async #load(name: string): Promise<TicketFile | undefined> {
    const text = await this.#options.source.read(name);
    if (text === undefined) {
      this.#options.logger.warn("ticket file skipped: missing or too large", { file: name });
      return undefined;
    }
    try {
      return parseTicketFile(name, text);
    } catch (error) {
      this.#options.logger.warn("ticket file skipped", { error: String(error) });
      return undefined;
    }
  }

  /** Open tickets, by id. Invalid files are skipped with a warning. */
  async listTickets(): Promise<TrackedTicket[]> {
    const names = (await this.#options.source.list()).sort();
    if (names.length > this.#options.maxTickets) {
      this.#options.logger.warn("too many ticket files; reading the first ones only", {
        files: names.length,
        maxTickets: this.#options.maxTickets,
      });
    }
    const tickets: TrackedTicket[] = [];
    for (const name of names.slice(0, this.#options.maxTickets)) {
      const file = await this.#load(name);
      if (file?.state === "open") tickets.push(this.#toTicket(file));
    }
    return tickets;
  }

  /** A ticket in any state. */
  async getTicket(externalId: string): Promise<TrackedTicket | undefined> {
    if (!TICKET_ID.test(externalId)) return undefined;
    const file = await this.#load(`${externalId}.md`);
    return file === undefined ? undefined : this.#toTicket(file);
  }

  async reportProgress(externalId: string, progress: TicketProgress): Promise<void> {
    this.#options.logger.debug("progress is not written to the repository", {
      ticket: externalId,
      status: progress.status,
    });
  }

  async comment(externalId: string, _body: string): Promise<void> {
    this.#options.logger.debug("comments are not written to the repository", {
      ticket: externalId,
    });
  }
}
