import { type AgentRuntime, definePlugin, SDK_VERSION } from "@nightmill/sdk";
import { ClaudeCodeSettings } from "./cli.js";
import { ClaudeCodeRuntime } from "./runtime.js";

/** The `claude-code` agent runtime. */
export default definePlugin({
  manifest: {
    kind: "agent-runtime",
    name: "claude-code",
    sdkVersion: SDK_VERSION,
    description: "Claude Code, headless, with models from Anthropic",
  },
  async create(settings): Promise<AgentRuntime> {
    return new ClaudeCodeRuntime(ClaudeCodeSettings.parse(settings));
  },
});
