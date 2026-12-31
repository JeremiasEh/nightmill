import { ContractRuntime, HARNESS_COMMAND } from "@nightmill/sdk";
import { OpenCodeCli, OpenCodeSettings, type OpenCodeSettingsInput } from "./cli.js";

/**
 * The `opencode` agent, by the agent contract: nightmill writes the task into
 * the run, and the image's `opencode` harness (`nightmill-harness opencode`)
 * starts the CLI with it, as `OpenCodeCli` says, and reports its events.
 */
export class OpenCodeRuntime extends ContractRuntime {
  constructor(settings: OpenCodeSettingsInput) {
    const { image, ...own } = OpenCodeSettings.parse(settings);
    // Only on this side: which models it takes, and the logs of runs from before the contract.
    const cli = new OpenCodeCli({ image, ...own });
    super({
      image,
      agent: "opencode",
      command: [HARNESS_COMMAND, "opencode"],
      home: own.home,
      settings: own,
      supports: (model) => cli.supports(model),
      legacy: (line) => cli.parseLine(line),
    });
  }
}
