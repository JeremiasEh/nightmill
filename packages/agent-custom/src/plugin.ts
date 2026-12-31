import { type AgentRuntime, definePlugin, SDK_VERSION } from "@nightmill/sdk";
import { CustomRuntime, CustomSettings } from "./runtime.js";

/** The `custom` agent runtime: any image that keeps to the agent contract. */
export default definePlugin({
  manifest: {
    kind: "agent-runtime",
    name: "custom",
    sdkVersion: SDK_VERSION,
    description: "An image of your own that keeps to nightmill's agent contract",
  },
  async create(settings): Promise<AgentRuntime> {
    return new CustomRuntime(CustomSettings.parse(settings));
  },
});
