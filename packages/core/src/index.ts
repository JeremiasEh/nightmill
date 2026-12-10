/** Gate after a stage: continue automatically, wait for a human review, or let a human do the stage. */
export const GATE_MODES = ["auto", "review", "manual"] as const;

export type GateMode = (typeof GATE_MODES)[number];

export function isGateMode(value: unknown): value is GateMode {
  return typeof value === "string" && (GATE_MODES as readonly string[]).includes(value);
}
