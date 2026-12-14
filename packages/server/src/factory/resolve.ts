import { matchesGlob } from "node:path/posix";
import type { FactoryConfig } from "@nightmill/core";

/** What an instance offers to the `factory.yaml` of its projects. */
export interface Offer {
  /** Names of the configured agents. */
  agents: readonly string[];
  /** Hosts of each network profile. */
  networks: Readonly<Record<string, readonly string[]>>;
  /** Logins behind `role:<name>` and `group:<name>`. */
  approvers: Readonly<Record<string, readonly string[]>>;
  /** MCP servers this project may use. */
  mcp: readonly string[];
}

const REPO = "repo://";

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
 * What a valid `factory.yaml` asks for that this instance cannot do. Better
 * refused than ignored: a skipped principle or gate would go unnoticed.
 */
export function checkOffer(config: FactoryConfig, offer: Offer): string[] {
  const problems: string[] = [];
  const attempt = (where: string, resolve: () => unknown) => {
    try {
      resolve();
    } catch (error) {
      problems.push(`${where}: ${(error as Error).message}`);
    }
  };
  if (config.extends !== undefined)
    problems.push("extends: organization defaults are not supported yet");
  for (const principle of config.principles) attempt("principles", () => repoPath(principle));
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
    attempt("sandbox.network", () => resolveHosts(sandbox.network, offer.networks));
  }
  const stages = [
    ...config.stages.map((stage) => ({ where: `stages.${stage.name}`, stage })),
    ...config.tasks.map(({ name, stage }) => ({ where: `tasks.${name}`, stage })),
  ];
  for (const { where, stage } of stages) {
    attempt(`${where}.network`, () => resolveHosts(stage.network, offer.networks));
    if ("gate" in stage) {
      attempt(`${where}.approvers`, () => resolveApprovers(stage.gate.approvers, offer.approvers));
    }
    if (stage.kind !== "agent") continue;
    if (!offer.agents.includes(stage.agent)) {
      problems.push(`${where}.agent: no agent \`${stage.agent}\` is configured`);
    }
    for (const server of stage.mcp.filter((name) => !offer.mcp.includes(name))) {
      problems.push(`${where}.mcp: this project may not use an MCP server \`${server}\``);
    }
    const { prompt } = stage;
    if (prompt !== undefined) attempt(`${where}.prompt`, () => repoPath(prompt));
    const review = stage.agentReview;
    if (review === undefined) continue;
    if (!offer.agents.includes(review.agent)) {
      problems.push(`${where}.agentReview.agent: no agent \`${review.agent}\` is configured`);
    }
    attempt(`${where}.agentReview.network`, () => resolveHosts(review.network, offer.networks));
    const instructions = review.prompt;
    if (instructions !== undefined) {
      attempt(`${where}.agentReview.prompt`, () => repoPath(instructions));
    }
  }
  return problems;
}
