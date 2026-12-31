import { type AgentRuntime, definePlugin, SDK_VERSION } from "@nightmill/sdk";
import { GeminiCliSettings } from "./cli.js";
import { GeminiCliRuntime } from "./runtime.js";

/** The `gemini-cli` agent runtime. */
export default definePlugin({
  manifest: {
    kind: "agent-runtime",
    name: "gemini-cli",
    sdkVersion: SDK_VERSION,
    description: "Gemini CLI, headless, with Google's Gemini models on Vertex AI",
  },
  async create(settings): Promise<AgentRuntime> {
    return new GeminiCliRuntime(GeminiCliSettings.parse(settings));
  },
});
