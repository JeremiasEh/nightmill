import { definePlugin, type ScmHost, SDK_VERSION, type Tracker } from "@nightmill/sdk";
import { z } from "zod";
import { GitHubAppHost } from "./github.js";
import { GitHubIssuesTracker } from "./issues.js";

export const GitHubSettings = z.strictObject({
  /** The GitHub App's id or client id. */
  appId: z.string().regex(/^[A-Za-z0-9.]+$/),
  /** REST API base; for GitHub Enterprise Server `https://<host>/api/v3`. */
  apiUrl: z
    .string()
    .url()
    .refine((url) => url.startsWith("https://"), "must be https")
    .default("https://api.github.com"),
  /** Host of the repositories. */
  host: z
    .string()
    .regex(/^[a-z0-9.-]+$/)
    .default("github.com"),
});

/**
 * The `github` SCM host, through a GitHub App. Its private key is the
 * plugin secret `private_key`.
 */
export default definePlugin({
  manifest: {
    kind: "scm",
    name: "github",
    sdkVersion: SDK_VERSION,
    description: "GitHub and GitHub Enterprise Server, through a GitHub App",
  },
  async create(settings, context): Promise<ScmHost> {
    const config = GitHubSettings.parse(settings);
    return new GitHubAppHost({
      ...config,
      privateKey: await context.secret("private_key"),
      // Only for webhooks, which are optional: without it, nightmill polls.
      webhookSecret: () => context.secret("webhook_secret"),
    });
  },
});

export const GitHubIssuesSettings = GitHubSettings.extend({
  /** `<owner>/<name>` of the repository with the issues. */
  repository: z.string().regex(/^[^/\s]+\/[^/\s]+$/),
  /** Open issues with this label are tickets. */
  label: z
    .string()
    .min(1)
    .max(50)
    .refine((label) => !label.includes(","), "labels cannot contain commas")
    .default("nightmill"),
});

/**
 * The `github` tracker: issues as tickets. Uses the same GitHub App as the
 * SCM host; nightmill fills in its settings and the project's repository.
 */
export const githubIssuesPlugin = definePlugin({
  manifest: {
    kind: "tracker",
    name: "github",
    sdkVersion: SDK_VERSION,
    description: "GitHub Issues with a certain label, through the same GitHub App",
  },
  async create(settings, { logger, secret }): Promise<Tracker> {
    const { repository, ...config } = GitHubIssuesSettings.parse(settings);
    return new GitHubIssuesTracker({
      ...config,
      repo: { host: config.host, path: repository },
      privateKey: await secret("private_key"),
      logger,
    });
  },
});
