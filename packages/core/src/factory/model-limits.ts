/**
 * The models a company lets a project use. A `factory.yaml` chooses its own,
 * within these; a model outside them is replaced by the project's default, if
 * that is allowed, and the project says so.
 */
import type { FactoryConfig, Stage } from "./config.js";

export interface ModelLimits {
  /**
   * Lists of `<provider>/<model>`, or of patterns ending in `*` for all that
   * begin so, such as `openai/*`. A model has to be in each list; with none,
   * any model goes.
   */
  allowed: readonly (readonly string[])[];
}

/** Whether `model` is in each of the lists. */
export function modelWithin(model: string, lists: ModelLimits["allowed"]): boolean {
  return lists.every((list) => modelAllowed(model, list));
}

/** Whether `model` is in `allowed`; an empty list allows all. */
export function modelAllowed(model: string, allowed: readonly string[]): boolean {
  if (allowed.length === 0) return true;
  return allowed.some((pattern) =>
    pattern.endsWith("*") ? model.startsWith(pattern.slice(0, -1)) : model === pattern,
  );
}

export type LimitedModels =
  { ok: true; config: FactoryConfig } | { ok: false; errors: { path: string; message: string }[] };

/** The configuration with only allowed models, and a note for each it replaced. */
export function applyModelLimits(config: FactoryConfig, limits: ModelLimits): LimitedModels {
  const lists = limits.allowed.filter((list) => list.length > 0);
  if (lists.length === 0) return { ok: true, config };
  const said = lists.map((list) => list.join(", ")).join("; and of these: ");
  const fallback = config.models.default;
  const usable = fallback !== undefined && modelWithin(fallback, lists) ? fallback : undefined;
  const notes: string[] = [];
  const errors: { path: string; message: string }[] = [];
  const check = (where: string, model: string): string => {
    if (modelWithin(model, lists)) return model;
    if (usable === undefined) {
      errors.push({
        path: where,
        message: `${model} is not allowed for this project; allowed: ${said}`,
      });
      return model;
    }
    notes.push(`${where}: ${model} is not allowed here; uses ${usable}`);
    return usable;
  };
  const stage = <S extends Stage>(where: string, s: S): S => {
    if (s.kind !== "agent") return s;
    const model = check(`${where}.model`, s.model);
    const review = s.agentReview && {
      ...s.agentReview,
      model: check(`${where}.agentReview.model`, s.agentReview.model),
    };
    return { ...s, model, ...(review && { agentReview: review }) };
  };
  const stages = config.stages.map((s) => stage(`stages.${s.name}`, s));
  const tasks = config.tasks.map((task) => ({
    ...task,
    stage: stage(`tasks.${task.name}`, task.stage),
  }));
  let { risk } = config;
  const assessModel = risk?.assess?.model;
  if (risk?.assess !== undefined && assessModel !== undefined) {
    risk = { ...risk, assess: { ...risk.assess, model: check("risk.assess.model", assessModel) } };
  }
  if (errors.length > 0) return { ok: false, errors };
  const limited = [...(config.limited ?? []), ...notes];
  return {
    ok: true,
    config: {
      ...config,
      stages,
      tasks,
      ...(risk && { risk }),
      ...(limited.length > 0 && { limited }),
    },
  };
}

/** The models a configuration uses: its stages', their agent reviews' and the risk rater's. */
/** The agents a project's stages, tasks and risk rating name. */
export function agentsOf(config: FactoryConfig): string[] {
  const agents = new Set<string>();
  for (const s of [...config.stages, ...config.tasks.map((task) => task.stage)]) {
    if (s.kind !== "agent") continue;
    agents.add(s.agent);
    if (s.agentReview !== undefined) agents.add(s.agentReview.agent);
  }
  const assess = config.risk?.assess?.agent;
  if (assess !== undefined) agents.add(assess);
  return [...agents].sort();
}

export function modelsOf(config: FactoryConfig): string[] {
  const models = new Set<string>();
  for (const s of [...config.stages, ...config.tasks.map((task) => task.stage)]) {
    if (s.kind !== "agent") continue;
    models.add(s.model);
    if (s.agentReview !== undefined) models.add(s.agentReview.model);
  }
  const assess = config.risk?.assess?.model;
  if (assess !== undefined) models.add(assess);
  return [...models].sort();
}

/**
 * Whether a run failed because the model's provider did: it was down, overloaded
 * or turned the run away for its rate limits. Such a run gets another model.
 */
export function isProviderFailure(reason: string): boolean {
  // A status code alone could be a test's; only next to words that say it is the API's.
  const status =
    /\b(?:api error|status(?: code)?|http(?:\/[\d.]+)?|upstream|provider)\b\W{0,3}(?:429|500|502|503|504|529)\b/i;
  // The providers' own words, not an agent's that writes about rate limiting.
  const words =
    /rate_limit_error|rate limit (?:exceeded|reached)|exceeded your rate limit|overloaded_error|too many requests|service unavailable|bad gateway|gateway timeout|insufficient_quota|quota exceeded|resource_exhausted/i;
  return status.test(reason) || words.test(reason);
}

/**
 * The failure of a run with what to do about it, where nightmill knows more
 * than the provider says: Vertex AI answers "not found" for a model it does
 * not offer in the region, and for one the project has not enabled.
 */
export function withProviderHint(reason: string): string {
  const vertex =
    /Publisher model `?projects\/[^/\s]+\/locations\/([a-z0-9-]+)\/publishers\/([a-z0-9-]+)\/models\/([^`\s:]+)`? was not found or your project does not have access to it/.exec(
      reason,
    );
  if (vertex === null) return reason;
  const [, region, publisher, model] = vertex;
  const where =
    region === "global"
      ? ""
      : ` It may not be offered in ${region}: many models, the newest above all, are only on global. Change the provider's region under Setup → Models; its key stays.`;
  return `${reason}\n\nnightmill: Vertex AI does not let this project use ${publisher}/${model} in ${region}. Enable it in the project's Model Garden, and give the service account the role Vertex AI User.${where}`;
}

/**
 * The model to go on with after `failed` failed for its provider: the next of
 * `primary`'s fallbacks after the one that failed, among those `usable` takes.
 */
export function nextModel(
  primary: string,
  failed: string,
  fallbacks: readonly string[],
  usable: (model: string) => boolean,
): string | undefined {
  const order = [primary, ...fallbacks.filter((model) => model !== primary)];
  const at = order.indexOf(failed);
  return order.slice(at + 1).find(usable);
}
