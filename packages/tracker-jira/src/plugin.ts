import { definePlugin, SDK_VERSION, type Tracker } from "@nightmill/sdk";
import { z } from "zod";
import { JiraTracker } from "./jira.js";

export const JiraSettings = z
  .strictObject({
    /** The site, such as `https://acme.atlassian.net`, or Data Center's base URL. */
    url: z.url({ protocol: /^https$/ }).refine((text) => {
      const { username, password, hash, search } = new URL(text);
      return username === "" && password === "" && hash === "" && search === "";
    }, "must not contain a login, query or fragment"),
    /** `cloud` (email and API token) or `data-center` (personal access token). */
    api: z.enum(["cloud", "data-center"]).default("cloud"),
    /** The project key, such as `SHOP`. */
    project: z.string().regex(/^[A-Z][A-Z0-9_]{0,254}$/, "a project key, such as SHOP"),
    /** Open issues of the project with this label are tickets. Jira's labels have no spaces. */
    label: z
      .string()
      .regex(/^[\w.:-]{1,255}$/, "a Jira label: letters, digits, `_ . : -`")
      .default("nightmill"),
    /** For Jira Cloud: the email of the account whose API token it is. */
    email: z.email().optional(),
    /**
     * The transition that marks an issue done once nightmill is, such as
     * `Done`. Left out: the only transition to a done status, if there is
     * one. `false`: nightmill leaves the status as it is.
     */
    doneTransition: z.union([z.string().min(1).max(255), z.literal(false)]).optional(),
    /** The same for once nightmill starts working on it, such as `In Progress`. */
    progressTransition: z.union([z.string().min(1).max(255), z.literal(false)]).optional(),
  })
  .refine(({ api, email }) => api !== "cloud" || email !== undefined, {
    message: "Jira Cloud needs `email`, of the account whose API token it is",
    path: ["email"],
  });

/**
 * The `jira` tracker: issues of a project with a certain label. Its token is
 * the plugin secret `api_token`: an API token on Jira Cloud, a personal
 * access token on Data Center.
 */
export default definePlugin({
  manifest: {
    kind: "tracker",
    name: "jira",
    sdkVersion: SDK_VERSION,
    description: "Jira Cloud and Data Center: issues of a project with a certain label",
  },
  async create(settings, { logger, secret }): Promise<Tracker> {
    const parsed = JiraSettings.parse(settings);
    return new JiraTracker({ ...parsed, token: await secret("api_token"), logger });
  },
});
