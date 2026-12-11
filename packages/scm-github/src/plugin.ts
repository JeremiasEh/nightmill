import { definePlugin, type ScmHost, SDK_VERSION } from "@nightmill/sdk";
import { z } from "zod";
import { GitHubAppHost } from "./github.js";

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
 * plugin secret `private-key`.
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
    return new GitHubAppHost({ ...config, privateKey: await context.secret("private-key") });
  },
});
