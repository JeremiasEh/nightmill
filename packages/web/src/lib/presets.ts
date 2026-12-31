import type { PipelineView } from "./api.js";

/**
 * Ways of working, by up to which risk nightmill approves by itself: each a
 * few settings of `factory.yaml`, the gates of the stages, `autoApprove` and
 * `autoMerge`. Manual stages and the gates of deploy environments stay as
 * they are. A new project starts with one of them (its autonomy).
 */
export const PRESETS = {
  none: {
    name: "Every change waits for me",
    text: "A person approves every stage, and nothing is merged without a human.",
    autoMerge: false,
  },
  low: {
    name: "Small changes merge by themselves",
    text: "A model rates each change; low risk is merged once the checks pass.",
    autoMerge: true,
  },
  medium: {
    name: "Low and medium risk merge by themselves",
    text: "Only high risk, such as changes to logins or secrets, waits for a human.",
    autoMerge: true,
  },
} as const satisfies Record<string, { name: string; text: string; autoMerge: boolean }>;

export type PresetName = keyof typeof PRESETS;

/** The stages a preset sets the gate of: those with a gate that is not manual. */
const gated = (pipeline: PipelineView) =>
  pipeline.stages.filter(({ gate }) => gate !== null && gate !== "manual");

/** Which preset the pipeline follows; undefined if its settings are its own. */
export function presetOf(pipeline: PipelineView): PresetName | undefined {
  if (!gated(pipeline).every(({ gate }) => gate === "review")) return undefined;
  const autoApprove = pipeline.autoApprove ?? "none";
  return (Object.keys(PRESETS) as PresetName[]).find(
    (name) => name === autoApprove && PRESETS[name].autoMerge === pipeline.autoMerge,
  );
}
