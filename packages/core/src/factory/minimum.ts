/**
 * The organization's minimum gates: what no project's `factory.yaml` can go
 * below. They only ever make a pipeline stricter.
 */
import { applyRequiredStages, type BuiltinStage } from "./builtin-stages.js";
import type { FactoryConfig, Gate, Stage } from "./config.js";
import { AUTO_APPROVE, type AutoApprove } from "./risk.js";

export interface Minimum {
  /** `review`: `auto` gates wait for a human, as `review` gates do. */
  gate?: "review";
  /** The most risk a project may approve by itself: `none`, `low` or `medium`. */
  autoApprove?: AutoApprove;
  /** `false`: no project merges by itself. */
  autoMerge?: false;
  /** Built-in stages every pipeline has: added after the last stage that changes code where missing. */
  stages?: readonly BuiltinStage[];
}

/** The configuration within the minimum, with a note for each thing it changed. */
export function applyMinimum(own: FactoryConfig, minimum: Minimum): FactoryConfig {
  // Added first, so that the gates of what it adds are raised as well.
  const config = minimum.stages?.length ? applyRequiredStages(own, minimum.stages) : own;
  const notes: string[] = [...(config.limited ?? [])];
  const raise = (where: string, gate: Gate): Gate => {
    if (minimum.gate !== "review" || gate.mode !== "auto") return gate;
    notes.push(`${where}: the gate \`auto\` counts as \`review\``);
    return { mode: "review", approvers: gate.approvers };
  };
  const stage = <S extends Stage>(where: string, s: S): S => {
    if (s.kind === "deploy") {
      const environments = s.environments.map((environment) => ({
        ...environment,
        gate: raise(`${where}.${environment.name}`, environment.gate),
      }));
      return { ...s, environments };
    }
    return "gate" in s ? { ...s, gate: raise(where, s.gate) } : s;
  };
  const stages = config.stages.map((s) => stage(s.name, s));
  const tasks = config.tasks.map((task) => ({
    ...task,
    stage: stage(`tasks.${task.name}`, task.stage),
  }));

  let { risk } = config;
  if (risk !== undefined) {
    const cap = minimum.autoApprove;
    if (cap !== undefined && AUTO_APPROVE.indexOf(risk.autoApprove) > AUTO_APPROVE.indexOf(cap)) {
      notes.push(`risk: approves up to \`${cap}\` risk by itself, not \`${risk.autoApprove}\``);
      risk = { ...risk, autoApprove: cap };
    }
    if (minimum.autoMerge === false && risk.autoMerge) {
      notes.push("risk: does not merge by itself");
      risk = { ...risk, autoMerge: false };
    }
  }
  return {
    ...config,
    ...(risk && { risk }),
    stages,
    tasks,
    ...(notes.length > 0 && { limited: notes }),
  };
}
