import { definePlugin, type ScmHost, SDK_VERSION, type Tracker } from "@nightmill/sdk";
import { z } from "zod";
import { GitLabHost } from "./gitlab.js";
import { GitLabIssuesTracker } from "./issues.js";

export const GitLabSettings = z.strictObject({
  /** The instance: gitlab.com, or a self-managed one. */
  url: z
    .url({ protocol: /^https$/ })
    .refine((text) => {
      const { username, password, hash, search } = new URL(text);
      return username === "" && password === "" && hash === "" && search === "";
    }, "must not contain a login, query or fragment")
    .default("https://gitlab.com"),
});

/**
 * The `gitlab` SCM host, through an access token: the plugin secret
 * `token`, which the issues tracker shares.
 */
export default definePlugin({
  manifest: {
    kind: "scm",
    name: "gitlab",
    sdkVersion: SDK_VERSION,
    description: "GitLab, gitlab.com or self-managed, through an access token",
  },
  async create(settings, context): Promise<ScmHost> {
    const { url } = GitLabSettings.parse(settings);
    return new GitLabHost({
      url,
      token: await context.secret("token"),
      webhookSecret: () => context.secret("webhook_secret"),
    });
  },
});

export const GitLabIssuesSettings = GitLabSettings.extend({
  /** `<group>/<project>` of the project with the issues; nightmill fills it in. */
  repository: z
    .string()
    .regex(/^[\w.-]+(\/[\w.-]+)+$/)
    .refine((path) => !path.split("/").some((part) => /^\.+$/.test(part)), "not a project path"),
  /** Open issues with this label are tickets. */
  label: z
    .string()
    .min(1)
    .max(255)
    .refine((label) => !label.includes(","), "labels cannot contain commas")
    .default("nightmill"),
});

/**
 * The `gitlab` tracker: issues as tickets. Uses the same token as the SCM
 * host; nightmill fills in its settings and the project's repository.
 */
export const gitlabIssuesPlugin = definePlugin({
  manifest: {
    kind: "tracker",
    name: "gitlab",
    sdkVersion: SDK_VERSION,
    description: "GitLab issues with a certain label, with the same token",
  },
  async create(settings, { logger, secret }): Promise<Tracker> {
    const { repository, url, label } = GitLabIssuesSettings.parse(settings);
    return new GitLabIssuesTracker({
      url,
      label,
      repo: { host: new URL(url).host, path: repository },
      token: await secret("token"),
      logger,
    });
  },
});
