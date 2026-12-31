import { ContractRuntime, HARNESS_COMMAND } from "@nightmill/sdk";
import { GeminiCliCli, GeminiCliSettings, type GeminiCliSettingsInput } from "./cli.js";

/**
 * The `gemini-cli` agent, by the agent contract: nightmill writes the task into
 * the run, and the image's `gemini-cli` harness (`nightmill-harness gemini-cli`)
 * starts the CLI with it, as `GeminiCliCli` says, and reports its events.
 */
export class GeminiCliRuntime extends ContractRuntime {
  constructor(settings: GeminiCliSettingsInput) {
    const { image, ...own } = GeminiCliSettings.parse(settings);
    // Only on this side: which models it takes, and the logs of runs from before the contract.
    const cli = new GeminiCliCli({ image, ...own });
    super({
      image,
      agent: "gemini-cli",
      command: [HARNESS_COMMAND, "gemini-cli"],
      home: own.home,
      settings: own,
      supports: (model) => cli.supports(model),
      legacy: (line) => cli.parseLine(line),
    });
  }
}
