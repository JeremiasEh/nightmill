import { definePlugin, type ScmHost, SDK_VERSION } from "@nightmill/sdk";
import { z } from "zod";
import { BitbucketHost } from "./bitbucket.js";

export const BitbucketSettings = z.strictObject({});

/**
 * The `bitbucket` SCM host: Bitbucket Cloud, through an access token, the
 * plugin secret `token`.
 */
export default definePlugin({
  manifest: {
    kind: "scm",
    name: "bitbucket",
    sdkVersion: SDK_VERSION,
    description: "Bitbucket Cloud, through an access token",
  },
  async create(settings, context): Promise<ScmHost> {
    BitbucketSettings.parse(settings);
    return new BitbucketHost({
      token: await context.secret("token"),
      webhookSecret: () => context.secret("webhook_secret"),
    });
  },
});
