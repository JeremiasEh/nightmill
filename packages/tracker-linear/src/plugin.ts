import { definePlugin, SDK_VERSION, type Tracker } from "@nightmill/sdk";
import { z } from "zod";
import { LinearTracker } from "./linear.js";

export const LinearSettings = z.strictObject({
  /** The team's key, such as `ENG`. */
  team: z.string().regex(/^[A-Z][A-Z0-9]{0,9}$/, "a team key, such as ENG"),
  /** Open issues of the team with this label are tickets. */
  label: z.string().min(1).max(80).default("nightmill"),
  /** A workflow state that marks an issue done once nightmill is, such as `Done`. */
  doneState: z.string().min(1).max(80).optional(),
  /**
   * The workflow state once nightmill starts working on an issue, such as
   * `In Progress`. Left out: the team's first state of the type `started`.
   * `false`: nightmill leaves the state as it is.
   */
  progressState: z.union([z.string().min(1).max(80), z.literal(false)]).optional(),
});

/**
 * The `linear` tracker: issues of a team with a certain label. Its key is the
 * plugin secret `api_key`: a personal API key, or an OAuth access token.
 */
export default definePlugin({
  manifest: {
    kind: "tracker",
    name: "linear",
    sdkVersion: SDK_VERSION,
    description: "Linear: issues of a team with a certain label",
  },
  async create(settings, { logger, secret }): Promise<Tracker> {
    const parsed = LinearSettings.parse(settings);
    return new LinearTracker({ ...parsed, token: await secret("api_key"), logger });
  },
});
