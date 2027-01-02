/**
 * A flow as a picture: its nodes and the ways between them, with what each
 * stage is in a few words, for the web interface to draw. It draws the flow
 * the engine follows, so a list of stages and a graph look the way they run.
 */

import { BUILTIN_CHECKS, builtinCheckOf } from "../factory/builtin-stages.js";
import type { ExternalSystem, FactoryConfig, Stage } from "../factory/config.js";
import { describeCondition } from "./condition.js";
import { END, flowOf, START } from "./graph.js";

export interface PictureStage {
  name: string;
  /** Such as `agent`, `tests`, `merge`. */
  kind: Stage["kind"];
  /** What it is beyond its kind, such as the agent or the suites; empty if nothing. */
  detail: string;
  /** It runs only for tickets of which this holds. */
  when?: string;
  /** The stage of the organization's library it is, as `org://<name>`. */
  from?: string;
}

export interface PictureNode {
  /** As the picture's edges name it: a stage's name, `@start`, `@end` or a group's node. */
  id: string;
  type: "start" | "end" | "stage" | "group";
  stage?: PictureStage;
  /** A group's stages, which run side by side, and whether it waits for all of them or one. */
  members?: PictureStage[];
  join?: "all" | "any";
}

export interface PictureEdge {
  from: string;
  to: string;
  on: "passed" | "failed";
  /** Taken only for tickets of which this holds. */
  when?: string;
}

export interface FlowPicture {
  nodes: PictureNode[];
  edges: PictureEdge[];
}

function detailOf(stage: Stage): string {
  switch (stage.kind) {
    case "agent": {
      const what = stage.uses ?? (stage.verifies ? "verifies" : undefined);
      return what === undefined ? stage.agent : `${stage.agent}, ${what}`;
    }
    case "tests":
      return stage.suites.join(", ");
    case "deploy":
      return stage.environments.map(({ name }) => name).join(", ");
    case "notify":
      return stage.to.join(", ");
    case "manual":
      return "a person";
    case "approval":
      return stage.approvals === undefined ? "" : `${stage.approvals} people, four eyes`;
    case "check": {
      // nightmill's check by its title; else the image's name, without its registry and
      // digest: `gitleaks`, fails on `high`.
      const builtin = builtinCheckOf(stage.image);
      const image = builtin
        ? BUILTIN_CHECKS[builtin].title
        : (stage.image.split("@")[0]?.split("/").at(-1) ?? stage.image);
      return `${image}, fails on ${stage.failOn}`;
    }
    case "external":
      // Only the host: the rest of the address may hold a token.
      return externalDetail(stage.system);
    default:
      return "";
  }
}

function pictureStage(stage: Stage): PictureStage {
  const when = "when" in stage && stage.when !== undefined ? stage.when : undefined;
  const from = "from" in stage && typeof stage.from === "string" ? stage.from : undefined;
  return {
    name: stage.name,
    kind: stage.kind,
    detail: detailOf(stage),
    ...(when !== undefined && { when: describeCondition(when) }),
    ...(from !== undefined && { from }),
  };
}

/** The flow a pipeline follows, as a picture. */
export function flowPicture(
  config: Pick<FactoryConfig, "flow" | "stages" | "edges" | "groups">,
): FlowPicture {
  const flow = flowOf(config);
  const byName = new Map(config.stages.map((stage) => [stage.name, stage]));
  const grouped = new Set((flow.groups ?? []).flatMap((group) => group.stages));
  const nodes: PictureNode[] = [
    { id: START, type: "start" },
    ...flow.stages.flatMap((name): PictureNode[] => {
      const stage = byName.get(name);
      return stage === undefined || grouped.has(name)
        ? []
        : [{ id: name, type: "stage", stage: pictureStage(stage) }];
    }),
    ...(flow.groups ?? []).map(
      (group): PictureNode => ({
        id: group.node,
        type: "group",
        members: group.stages.flatMap((name) => {
          const stage = byName.get(name);
          return stage === undefined ? [] : [pictureStage(stage)];
        }),
        join: group.join,
      }),
    ),
    { id: END, type: "end" },
  ];
  const edges = flow.edges.map(
    (edge): PictureEdge => ({
      from: edge.from,
      to: edge.to,
      on: edge.on,
      ...(edge.when !== undefined && { when: describeCondition(edge.when) }),
    }),
  );
  return { nodes, edges };
}

/** Whom an external stage asks, in a few words: no path, which may hold a token. */
function externalDetail(system: ExternalSystem): string {
  if (system.kind === "pipeline") return system.pipeline.workflow ?? "the CI/CD's pipeline";
  const host = URL.canParse(system.url) ? new URL(system.url).host : "";
  if (system.kind === "jira") return `Jira ${system.project}`;
  if (system.kind === "servicenow") return `ServiceNow ${host}`;
  return host;
}
