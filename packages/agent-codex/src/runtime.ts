import { ContractRuntime, HARNESS_COMMAND } from "@nightmill/sdk";
import { CodexCli, CodexSettings, type CodexSettingsInput } from "./cli.js";

/**
 * The `codex` agent, by the agent contract: nightmill writes the task into
 * the run, and the image's `codex` harness (`nightmill-harness codex`)
 * starts the CLI with it, as `CodexCli` says, and reports its events.
 */
export class CodexRuntime extends ContractRuntime {
  constructor(settings: CodexSettingsInput) {
    const { image, ...own } = CodexSettings.parse(settings);
    // Only on this side: which models it takes, and the logs of runs from before the contract.
    const cli = new CodexCli({ image, ...own });
    super({
      image,
      agent: "codex",
      command: [HARNESS_COMMAND, "codex"],
      home: own.home,
      settings: own,
      supports: (model) => cli.supports(model),
      legacy: (line) => cli.parseLine(line),
    });
  }
}
