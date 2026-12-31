import { type AgentRuntime, definePlugin, SDK_VERSION } from "@nightmill/sdk";
import { CodexSettings } from "./cli.js";
import { CodexRuntime } from "./runtime.js";

/** The `codex` agent runtime. */
export default definePlugin({
  manifest: {
    kind: "agent-runtime",
    name: "codex",
    sdkVersion: SDK_VERSION,
    description:
      "Codex CLI, headless, with models of OpenAI or any API that serves the Responses API",
  },
  async create(settings): Promise<AgentRuntime> {
    return new CodexRuntime(CodexSettings.parse(settings));
  },
});
