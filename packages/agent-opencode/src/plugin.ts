import { type AgentRuntime, definePlugin, SDK_VERSION } from "@nightmill/sdk";
import { OpenCodeSettings } from "./cli.js";
import { OpenCodeRuntime } from "./runtime.js";

/** The `opencode` agent runtime. */
export default definePlugin({
  manifest: {
    kind: "agent-runtime",
    name: "opencode",
    sdkVersion: SDK_VERSION,
    description:
      "OpenCode, headless, with models from Anthropic, OpenAI or any OpenAI-compatible API",
  },
  async create(settings): Promise<AgentRuntime> {
    return new OpenCodeRuntime(OpenCodeSettings.parse(settings));
  },
});
