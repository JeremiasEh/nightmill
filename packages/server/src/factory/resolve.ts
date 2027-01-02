import { matchesGlob } from "node:path/posix";
import { BUILTIN_PROMPTS, type BuiltinPrompt, type FactoryConfig } from "@nightmill/core";

/** What an instance offers to the `factory.yaml` of its projects. */
export interface Offer {
  /** Names of the configured agents. */
  agents: readonly string[];
  /** Hosts of each network profile. */
  networks: Readonly<Record<string, readonly string[]>>;
  /** The only profiles the organization's minimum gates allow; undefined: any. */
  allowedNetworks?: readonly string[];
  /** Logins behind `role:<name>` and `group:<name>`. */
  approvers: Readonly<Record<string, readonly string[]>>;
  /** MCP servers this project may use. */
  mcp: readonly string[];
  /** The principles of the organization's policies, by name. */
  principles: readonly string[];
  /** The skills of the organization's policies, by name. */
  skills: readonly string[];
  /** Why the agent cannot run the model, if it cannot. */
  cannotRun?: (agent: string, model: string) => string | undefined;
  /** Entries of project groups the project is not in: their group, by kind and name. */
  elsewhere?: { principle: Record<string, string>; skill: Record<string, string> };
}

/** The policies' principles, as `policies.principles` in nightmill.yaml. */
export type Policies = Readonly<Record<string, { text: string; required: boolean }>>;

const ORG = "org://";
/** All of the policies; organizations and teams with policies of their own come later. */
export const DEFAULTS = "org://defaults";

const REPO = "repo://";

/** The text of one of nightmill's prompts, `nightmill://<name>`; undefined for any other. */
export function builtinPrompt(reference: string): string | undefined {
  const name = reference.startsWith(NIGHTMILL) ? reference.slice(NIGHTMILL.length) : undefined;
  return name !== undefined && Object.hasOwn(BUILTIN_PROMPTS, name)
    ? BUILTIN_PROMPTS[name as BuiltinPrompt]
    : undefined;
}
const NIGHTMILL = "nightmill://";

/** `repo://docs/x.md` → `docs/x.md`. */
export function repoPath(reference: string): string {
  if (!reference.startsWith(REPO))
    throw new Error(`${reference} is not supported yet: use repo://`);
  return reference.slice(REPO.length);
}

/** The hosts a stage may reach: all of its network profiles together. */
export function resolveHosts(profiles: readonly string[], networks: Offer["networks"]): string[] {
  const hosts = profiles.flatMap((profile) => {
    if (!Object.hasOwn(networks, profile))
      throw new Error(`unknown network profile \`${profile}\``);
    return networks[profile] ?? [];
  });
  return [...new Set(hosts)];
}

/**
 * The logins that may decide a gate, or undefined if it names no approvers.
 * Never an empty list: that could be taken for "everyone".
 */
export function resolveApprovers(
  principals: readonly string[],
  approvers: Offer["approvers"],
): string[] | undefined {
  if (principals.length === 0) return undefined;
  const logins = principals.flatMap((principal) => {
    if (principal.startsWith("user:")) return [principal.slice("user:".length)];
    const members = Object.hasOwn(approvers, principal) ? approvers[principal] : undefined;
    if (members === undefined || members.length === 0)
      throw new Error(`nobody is configured for \`${principal}\``);
    return members;
  });
  return [...new Set(logins)];
}

/** The files behind the `principles`, in order. A path or glob that matches nothing is an error. */
export function resolvePrinciples(
  references: readonly string[],
  files: readonly string[],
): string[] {
  const found = references.flatMap((reference) => {
    if (reference.startsWith(ORG)) return [];
    const pattern = repoPath(reference);
    const matches = files.includes(pattern)
      ? [pattern]
      : files.filter((file) => matchesGlob(file, pattern)).sort();
    if (matches.length === 0) throw new Error(`no file matches the principle ${reference}`);
    return matches;
  });
  return [...new Set(found)];
}

/**
 * What a project gets of a part of the policies, by name: the required ones,
 * then all if it extends `org://defaults`, or else those it names.
 */
export function fromPolicies(
  extendsDefaults: boolean,
  references: readonly string[],
  entries: Readonly<Record<string, { required: boolean }>>,
): string[] {
  const names = Object.keys(entries).sort();
  const required = names.filter((name) => entries[name]?.required);
  const chosen = extendsDefaults
    ? names
    : references
        .filter((reference) => reference.startsWith(ORG))
        .map((reference) => reference.slice(ORG.length))
        .filter((name) => Object.hasOwn(entries, name));
  return [...new Set([...required, ...chosen])];
}

/** The policies' principles a project gets, by name. */
export function organizationPrinciples(
  config: Pick<FactoryConfig, "extends" | "principles">,
  policies: Policies,
): string[] {
  return fromPolicies(config.extends === DEFAULTS, config.principles, policies);
}

/**
 * What a valid `factory.yaml` asks for that this instance cannot do. Better
 * refused than ignored: a skipped principle or gate would go unnoticed.
 */
export function checkOffer(config: FactoryConfig, offer: Offer): string[] {
  const missing = (kind: "principle" | "skill", reference: string) => {
    const group = offer.elsewhere?.[kind][reference.slice(ORG.length)];
    return group === undefined
      ? `the organization's policies have no ${kind} ${reference}`
      : `${reference} is for the project group ${group}, which this project is not in`;
  };
  const problems: string[] = [];
  const attempt = (where: string, resolve: () => unknown) => {
    try {
      resolve();
    } catch (error) {
      problems.push(`${where}: ${(error as Error).message}`);
    }
  };
  // The organization's own checks may use what it gives them; the project's stages only what it allows.
  const network = (where: string, profiles: readonly string[], required = false) => {
    attempt(where, () => resolveHosts(profiles, offer.networks));
    const allowed = offer.allowedNetworks;
    if (allowed === undefined || required) return;
    const refused = profiles.filter((profile) => !allowed.includes(profile));
    if (refused.length > 0) {
      problems.push(
        `${where}: the organization does not allow the network profile${refused.length > 1 ? "s" : ""} ${refused.map((p) => `\`${p}\``).join(", ")}; ${allowed.length === 0 ? "it allows none" : `it allows only ${allowed.map((p) => `\`${p}\``).join(", ")}`}`,
      );
    }
  };
  if (config.extends !== undefined && config.extends !== DEFAULTS) {
    problems.push(`extends: there is only ${DEFAULTS}, the organization's policies`);
  }
  for (const principle of config.principles) {
    if (!principle.startsWith(ORG)) {
      attempt("principles", () => repoPath(principle));
    } else if (!offer.principles.includes(principle.slice(ORG.length))) {
      problems.push(`principles: ${missing("principle", principle)}`);
    }
  }
  for (const skill of config.skills) {
    if (!offer.skills.includes(skill.slice(ORG.length))) {
      problems.push(`skills: ${missing("skill", skill)}`);
    }
  }
  const { risk, sandbox } = config;
  if (risk !== undefined) {
    attempt("risk.approvers", () => resolveApprovers(risk.approvers, offer.approvers));
    const { agent, prompt } = risk.assess ?? {};
    if (agent !== undefined && !offer.agents.includes(agent)) {
      problems.push(`risk.assess.agent: no agent \`${agent}\` is configured`);
    }
    if (prompt !== undefined) attempt("risk.assess.prompt", () => repoPath(prompt));
  }
  if (sandbox !== undefined) {
    network("sandbox.network", sandbox.network);
  }
  for (const [name, suite] of Object.entries(config.suites)) {
    network(`suites.${name}.network`, suite.network, suite.required === true);
  }
  // The stages of the other flows its tickets may get count as much as its own.
  const stages = [
    ...config.stages.map((stage) => ({
      where: `stages.${stage.name}`,
      stage,
      among: config.stages,
    })),
    ...Object.entries(config.alternatives ?? {}).flatMap(([ref, flow]) =>
      flow.stages.map((stage) => ({
        where: `flows: ${ref}: stages.${stage.name}`,
        stage,
        among: flow.stages,
      })),
    ),
    ...config.tasks.map(({ name, stage }) => ({
      where: `tasks.${name}`,
      stage,
      among: config.stages,
    })),
  ];
  for (const { where, stage, among } of stages) {
    // A tests stage's run uses its suites' profiles, checked above; its own come from the project.
    network(`${where}.network`, stage.network, stage.kind === "tests" && stage.required === true);
    if ("gate" in stage) {
      attempt(`${where}.approvers`, () => resolveApprovers(stage.gate.approvers, offer.approvers));
    }
    if (stage.kind === "deploy") {
      for (const { name, gate, run } of stage.environments) {
        const at = `${where}.environments.${name}`;
        attempt(`${at}.approvers`, () => resolveApprovers(gate.approvers, offer.approvers));
        if (run !== undefined) network(`${at}.network`, run.network);
      }
    }
    if (stage.kind === "review") {
      // What it does not name, it takes from the stage before it, checked there.
      if (stage.agent !== undefined && !offer.agents.includes(stage.agent)) {
        problems.push(`${where}.agent: no agent \`${stage.agent}\` is configured`);
      } else if (stage.agent !== undefined && stage.model !== undefined) {
        const problem = offer.cannotRun?.(stage.agent, stage.model);
        if (problem !== undefined) problems.push(`${where}.model: ${problem}`);
      } else if (stage.model !== undefined) {
        // Its model with each agent it may run with: those of the stages before it.
        const agents = new Set(
          among.flatMap((other) => (other.kind === "agent" ? [other.agent] : [])),
        );
        for (const agent of agents) {
          const problem = offer.cannotRun?.(agent, stage.model);
          if (problem !== undefined) problems.push(`${where}.model: ${problem}`);
        }
      }
      const { prompt } = stage;
      if (prompt !== undefined) attempt(`${where}.prompt`, () => repoPath(prompt));
      continue;
    }
    if (stage.kind !== "agent") continue;
    if (!offer.agents.includes(stage.agent)) {
      problems.push(`${where}.agent: no agent \`${stage.agent}\` is configured`);
    } else {
      const problem = offer.cannotRun?.(stage.agent, stage.model);
      if (problem !== undefined) problems.push(`${where}.model: ${problem}`);
    }
    for (const server of stage.mcp.filter((name) => !offer.mcp.includes(name))) {
      problems.push(`${where}.mcp: this project may not use an MCP server \`${server}\``);
    }
    const { prompt } = stage;
    if (prompt !== undefined && builtinPrompt(prompt) === undefined) {
      attempt(`${where}.prompt`, () => repoPath(prompt));
    }
    const review = stage.agentReview;
    if (review === undefined) continue;
    if (!offer.agents.includes(review.agent)) {
      problems.push(`${where}.agentReview.agent: no agent \`${review.agent}\` is configured`);
    } else {
      const problem = offer.cannotRun?.(review.agent, review.model);
      if (problem !== undefined) problems.push(`${where}.agentReview.model: ${problem}`);
    }
    network(`${where}.agentReview.network`, review.network);
    const instructions = review.prompt;
    if (instructions !== undefined) {
      attempt(`${where}.agentReview.prompt`, () => repoPath(instructions));
    }
  }
  return problems;
}
