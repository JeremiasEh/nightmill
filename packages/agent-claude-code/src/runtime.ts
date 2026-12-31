import { ContractRuntime, HARNESS_COMMAND } from "@nightmill/sdk";
import { ClaudeCodeCli, ClaudeCodeSettings, type ClaudeCodeSettingsInput } from "./cli.js";

/**
 * The `claude-code` agent, by the agent contract: nightmill writes the task into
 * the run, and the image's `claude-code` harness (`nightmill-harness claude-code`)
 * starts the CLI with it, as `ClaudeCodeCli` says, and reports its events.
 */
export class ClaudeCodeRuntime extends ContractRuntime {
  constructor(settings: ClaudeCodeSettingsInput) {
    const { image, ...own } = ClaudeCodeSettings.parse(settings);
    // Only on this side: which models it takes, and the logs of runs from before the contract.
    const cli = new ClaudeCodeCli({ image, ...own });
    super({
      image,
      agent: "claude-code",
      command: [HARNESS_COMMAND, "claude-code"],
      home: own.home,
      settings: own,
      supports: (model) => cli.supports(model),
      legacy: (line) => cli.parseLine(line),
    });
  }
}
