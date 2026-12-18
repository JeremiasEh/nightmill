/**
 * The organization's minimum gates: what no project's `factory.yaml` can go
 * below. They only ever make a pipeline stricter.
 */
import type { FactoryConfig, Gate, Stage } from "./config.js";
import { AUTO_APPROVE, type AutoApprove } from "./risk.js";

export interface Minimum {
  /** `review`: `auto` gates wait for a human, as `review` gates do. */
  gate?: "review";
  /** The most risk a project may approve by itself: `none`, `low` or `medium`. */
  autoApprove?: AutoApprove;
  /** `false`: no project merges by itself. */
  autoMerge?: false;
}

/** The configuration within the minimum, with a note for each thing it changed. */
export function applyMinimum(config: FactoryConfig, minimum: Minimum): FactoryConfig {
  const notes: string[] = [];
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
