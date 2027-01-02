import { GATE_MODES } from "@nightmill/core";
import { isMap, parseDocument } from "yaml";
import { z } from "zod";

/**
 * What the web interface can change of a project's `factory.yaml`, by
 * proposing a pull request: the gates and models of its stages, how much
 * nightmill approves and merges by itself, and its own flow, its stages and
 * edges as a whole. Everything else stays as written, comments included.
 */
const Gate = z.enum(GATE_MODES);
export const FactoryChange = z.strictObject({
  stages: z
    .record(
      z.string().max(100),
      z.strictObject({
        gate: Gate.optional(),
        /** A model alias or `<provider>/<model>`; null takes the stage's own away. */
        model: z.string().trim().min(1).max(200).nullable().optional(),
        /** The gates of a deploy stage's environments. */
        environments: z.record(z.string().max(100), Gate).optional(),
      }),
    )
    .optional(),
  risk: z
    .strictObject({
      autoApprove: z.enum(["none", "low", "medium"]).optional(),
      autoMerge: z.boolean().optional(),
    })
    .optional(),
  pullRequest: z
    .strictObject({
      failedChecks: z.boolean().optional(),
      comments: z.boolean().optional(),
    })
    .optional(),
  /** Its own flow in place of the one it has: its `stages` and `edges`, as the editor writes them. */
  flow: z
    .strictObject({
      stages: z
        .record(z.string().max(100), z.record(z.string(), z.unknown()))
        .refine((stages) => Object.keys(stages).length <= 100, "a flow has 100 stages at most"),
      edges: z.array(z.unknown()).max(200).optional(),
    })
    .optional(),
});
export type FactoryChange = z.infer<typeof FactoryChange>;

export class FactoryEditError extends Error {}

/** The file with the change, and what changed, in words; nothing if it changes nothing. */
export function editFactory(
  text: string,
  change: FactoryChange,
): { text: string; changes: string[] } {
  const doc = parseDocument(text);
  if (doc.errors.length > 0)
    throw new FactoryEditError("factory.yaml cannot be read: fix it first");
  const changes: string[] = [];
  const set = (path: string[], value: unknown, what: string) => {
    if (doc.getIn(path) === value) return;
    doc.setIn(path, value);
    changes.push(what);
  };
  if (change.flow !== undefined) {
    if (change.stages !== undefined) {
      throw new FactoryEditError(
        "change the flow, or the gates and models of its stages: not both",
      );
    }
    const taken = doc.getIn(["flows", "default"]);
    if (taken !== undefined && taken !== "own") {
      throw new FactoryEditError(
        `the project takes the flow ${String(taken)}: its own stages count only with \`flows: { default: own }\``,
      );
    }
    const before = doc.toJS() as { stages?: Record<string, unknown>; edges?: unknown[] };
    const [old, now] = [Object.keys(before.stages ?? {}), Object.keys(change.flow.stages)];
    const same = (name: string) =>
      JSON.stringify(before.stages?.[name]) === JSON.stringify(change.flow?.stages[name]);
    const words = [
      ...now.filter((name) => !old.includes(name)).map((name) => `stage ${name} added`),
      ...old.filter((name) => !now.includes(name)).map((name) => `stage ${name} removed`),
      ...now
        .filter((name) => old.includes(name) && !same(name))
        .map((name) => `stage ${name} changed`),
    ];
    const order =
      JSON.stringify(old.filter((name) => now.includes(name))) !==
      JSON.stringify(now.filter((name) => old.includes(name)));
    if (words.length > 0 || order) doc.set("stages", doc.createNode(change.flow.stages));
    if (order) words.push("the stages in another order");
    if (change.flow.edges === undefined) {
      if (doc.has("edges")) {
        doc.delete("edges");
        words.push("no edges: the stages run in the order they are listed");
      }
    } else if (JSON.stringify(before.edges) !== JSON.stringify(change.flow.edges)) {
      doc.set("edges", doc.createNode(change.flow.edges));
      words.push("the ways between the stages changed");
    }
    changes.push(...words);
  }
  for (const [name, stage] of Object.entries(change.stages ?? {})) {
    const node = doc.getIn(["stages", name], true);
    // Only what the file has: a stage of `extends` or of a task is changed where it is.
    if (!isMap(node)) {
      throw new FactoryEditError(
        doc.has("flows")
          ? `${name} is a stage of the flow \`flows\` names: change that flow, or write stages of the project's own`
          : `factory.yaml has no stage ${name} of its own to change`,
      );
    }
    if (stage.gate !== undefined) {
      if (node.has("environments")) {
        throw new FactoryEditError(`${name} deploys: its environments have the gates`);
      }
      set(["stages", name, "gate"], stage.gate, `${name}: gate ${stage.gate}`);
    }
    if (stage.model !== undefined) {
      if (!node.has("agent")) throw new FactoryEditError(`${name} has no agent, so no model`);
      if (stage.model === null) {
        if (node.has("model")) {
          doc.deleteIn(["stages", name, "model"]);
          changes.push(`${name}: the project's default model`);
        }
      } else {
        set(["stages", name, "model"], stage.model, `${name}: model ${stage.model}`);
      }
    }
    for (const [environment, gate] of Object.entries(stage.environments ?? {})) {
      if (!isMap(doc.getIn(["stages", name, "environments", environment], true))) {
        throw new FactoryEditError(`${name} has no environment ${environment}`);
      }
      set(
        ["stages", name, "environments", environment, "gate"],
        gate,
        `${name}, ${environment}: gate ${gate}`,
      );
    }
  }
  const { autoApprove, autoMerge } = change.risk ?? {};
  if (autoApprove !== undefined) {
    set(["risk", "autoApprove"], autoApprove, `approves by itself up to: ${autoApprove}`);
  }
  if (autoMerge !== undefined) {
    set(["risk", "autoMerge"], autoMerge, autoMerge ? "merges by itself" : "a person merges");
  }
  const { failedChecks, comments } = change.pullRequest ?? {};
  if (failedChecks !== undefined) {
    set(
      ["pullRequest", "failedChecks"],
      failedChecks,
      failedChecks ? "failed checks send the work back" : "failed checks wait for a person",
    );
  }
  if (comments !== undefined) {
    set(
      ["pullRequest", "comments"],
      comments,
      comments ? "/nightmill comments send the work back" : "comments do not send the work back",
    );
  }
  return { text: changes.length === 0 ? text : doc.toString(), changes };
}
