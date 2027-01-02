import { type AgentStage, type FactoryConfig, pipelineOf } from "./config.js";

/**
 * A run done again, with another model or other instructions, to compare the
 * two. It is a ticket of its own that publishes nothing and waits for nobody.
 */
export interface Replay {
  /** Replays that were started together have the same. */
  eval: string;
  /** The run that is done again, and its ticket. */
  run: string;
  ticket: string;
  task: string | null;
  stage: string;
  model: string;
  /** The branch whose version of the stage's prompt is tried. */
  promptRef?: string;
  /** That version, as it was when the replay was made. */
  instructions?: string;
  /** The commit the original run started from. */
  base: string;
  /** The commit its ticket started from: earlier than `base` if it was sent back. */
  start: string;
  /** Whether an agent reviews the result. */
  judge: boolean;
  /** The result was shown in the pull request of `promptRef`. */
  reported?: true;
}

/** The stage as the project has it now, with the replay's model, and nothing that stops it. */
export function replayPipeline(config: FactoryConfig, replay: Replay): FactoryConfig {
  // One stage, on its own: the pipeline's risk and ways do not count for it.
  const { risk: _, edges: __, groups: ___, ...rest } = config;
  const stage = pipelineOf(config, replay.task).stages.find(
    (candidate): candidate is AgentStage =>
      candidate.kind === "agent" && candidate.name === replay.stage,
  );
  if (stage === undefined) return { ...rest, stages: [], unattended: true };
  const { agentReview, ...plain } = stage;
  // Every variant has the same judge, so it is not the variant's model.
  const judge = agentReview ?? { agent: stage.agent, model: stage.model, network: [] };
  return {
    ...rest,
    unattended: true,
    stages: [
      {
        ...plain,
        // Their tools may change something outside, and that was done already.
        mcp: [],
        model: replay.model,
        gate: { mode: "auto", approvers: [] },
        ...(replay.judge && { agentReview: { ...judge, rounds: 0 } }),
      },
    ],
  };
}
