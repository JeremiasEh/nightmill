import { definePlugin, SDK_VERSION, type Tracker } from "@nightmill/sdk";
import { z } from "zod";
import { DirectorySource, GitTreeSource } from "./source.js";
import { GitTracker } from "./tracker.js";

export const GitTrackerSettings = z.strictObject({
  /** A git repository (usually the control plane's bare mirror), or a plain directory for local use. */
  repository: z.string().min(1),
  /** `git`: read `ref` of the repository. `directory`: read files from disk. */
  mode: z.enum(["git", "directory"]).default("git"),
  /** Branch or ref with the tickets. */
  ref: z.string().min(1).default("HEAD"),
  /** Directory of the ticket files in the repository. */
  directory: z.string().min(1).default(".nightmill/tickets"),
  browseUrl: z.string().url().optional(),
  maxTickets: z.number().int().positive().default(500),
  /** Larger ticket files are skipped. */
  maxTicketBytes: z
    .number()
    .int()
    .positive()
    .default(256 * 1024),
});

/** The `git` tracker: tickets as Markdown files in the repository. */
export default definePlugin({
  manifest: {
    kind: "tracker",
    name: "git",
    sdkVersion: SDK_VERSION,
    description: "Tickets as Markdown files in the repository, under .nightmill/tickets",
  },
  async create(settings, { logger }): Promise<Tracker> {
    const config = GitTrackerSettings.parse(settings);
    const source =
      config.mode === "git"
        ? new GitTreeSource({
            gitDir: config.repository,
            ref: config.ref,
            directory: config.directory,
            maxBytes: config.maxTicketBytes,
          })
        : new DirectorySource(`${config.repository}/${config.directory}`, config.maxTicketBytes);
    return new GitTracker({
      source,
      maxTickets: config.maxTickets,
      logger,
      ...(config.browseUrl ? { browseUrl: config.browseUrl } : {}),
    });
  },
});
