import { useQueries, useQuery } from "@tanstack/react-query";
import {
  type ModelAccessView,
  type ModelRules,
  modelAccessQuery,
  policiesQuery,
  pricesQuery,
  providerModelsQuery,
} from "./api.js";

/** How a provider is called, as far as the models it offers go. */
export type ProviderKind = "anthropic" | "openai" | "bedrock" | "vertex" | "custom";

export const KIND_TITLES: Record<ProviderKind, string> = {
  anthropic: "Anthropic",
  openai: "OpenAI",
  bedrock: "Amazon Bedrock",
  vertex: "Google Vertex AI",
  custom: "Your own models",
};

/** A model provider that is set up, and the models known for it, as `<provider>/<model>`. */
export interface ProviderModels {
  name: string;
  kind: ProviderKind;
  models: string[];
}

/** Claude's models of now, also where the price list cannot be read. */
const CLAUDE = ["claude-opus-5-5", "claude-sonnet-5-5", "claude-haiku-5-5", "claude-fable-5-2"];

/** Claude models Bedrock and Vertex AI carry under their own names; older ones are typed. */
const CURRENT_CLAUDE = /^claude-(opus|sonnet|haiku|fable)-5(-\d+)?$/;

/** The providers that can be used, with their kind. */
export function readyProviders(view: ModelAccessView | undefined): {
  name: string;
  kind: ProviderKind;
  region?: string;
}[] {
  if (view === undefined) return [];
  const managed = view.managed ?? {};
  const names = [...new Set([...Object.keys(view.credentials), ...Object.keys(managed)])];
  return names
    .filter((name) => view.credentials[name]?.source !== "missing")
    .map((name) => {
      const provider = managed[name];
      if (provider !== undefined) {
        return {
          name,
          kind: provider.kind,
          ...("region" in provider && { region: provider.region }),
        };
      }
      const kind: ProviderKind =
        name === "anthropic" || name === "claude"
          ? "anthropic"
          : name === "openai" || name === "bedrock" || name === "vertex"
            ? name
            : "custom";
      return { name, kind };
    });
}

/**
 * The models nightmill knows for a kind of provider, by the names it uses,
 * from the price list: Claude's through Anthropic, Bedrock and Vertex AI,
 * OpenAI's through OpenAI, Gemini's through Vertex AI with its publisher.
 * Your own models only by what they list.
 */
export function knownModels(kind: ProviderKind, listed: readonly string[], region?: string) {
  const claude = [
    ...new Set([...CLAUDE, ...listed.filter((model) => model.startsWith("claude-"))]),
  ];
  switch (kind) {
    case "anthropic":
      return claude;
    case "openai":
      return listed.filter((model) => model.startsWith("gpt-"));
    case "vertex":
      return [
        ...claude.filter((model) => CURRENT_CLAUDE.test(model)),
        ...listed.filter((model) => model.startsWith("gemini-")).map((model) => `google/${model}`),
      ];
    case "bedrock": {
      // Bedrock's cross-region profiles start with where the region is.
      const area = region?.startsWith("eu")
        ? "eu."
        : region?.startsWith("us")
          ? "us."
          : region?.startsWith("ap")
            ? "apac."
            : "";
      return claude
        .filter((model) => CURRENT_CLAUDE.test(model))
        .map((model) => `${area}anthropic.${model}-v1:0`);
    }
    case "custom":
      return [];
  }
}

/**
 * The models of each provider that is set up: what the provider lists, through
 * the egress proxy, and what nightmill knows of its kind. Empty for those who
 * cannot see the model access (only administrators can).
 */
export function useModelCatalog(enabled = true): ProviderModels[] {
  const session = useQuery({ ...modelAccessQuery, enabled, retry: false });
  const prices = useQuery({ ...pricesQuery, enabled });
  const providers = readyProviders(session.data);
  const lists = useQueries({
    queries: providers.map(({ name }) => ({ ...providerModelsQuery(name), enabled })),
  });
  const priced = (prices.data?.list ?? []).map(({ model }) => model);
  return providers.map(({ name, kind, region }, index) => {
    const listed = lists[index]?.data?.models ?? [];
    const known = knownModels(kind, priced, region);
    return {
      name,
      kind,
      models: [...new Set([...listed, ...known])].map((model) => `${name}/${model}`),
    };
  });
}

/** Whether `model` is in `allowed`: a pattern ends in `*`; an empty list allows all. */
export function modelAllowed(model: string, allowed: readonly string[]): boolean {
  if (allowed.length === 0) return true;
  return allowed.some((pattern) =>
    pattern.endsWith("*") ? model.startsWith(pattern.slice(0, -1)) : model === pattern,
  );
}

/**
 * The models one may choose, given the lists that apply (each has to allow a
 * model): the known models within them, and those the lists name exactly.
 */
export function allowedModels(
  catalog: readonly ProviderModels[],
  lists: readonly (readonly string[])[],
): string[] {
  const limits = lists.filter((list) => list.length > 0);
  const named = limits.flatMap((list) => list.filter((entry) => !entry.endsWith("*")));
  const known = catalog.flatMap(({ models }) => models);
  // Each provider's together, in the order of the providers.
  const order = catalog.map(({ name }) => name);
  const rank = (model: string) => {
    const at = order.indexOf(providerOf(model));
    return at === -1 ? order.length : at;
  };
  return [...new Set([...known, ...named])]
    .filter((model) => limits.every((list) => modelAllowed(model, list)))
    .map((model, index) => ({ model, index }))
    .sort((a, b) => rank(a.model) - rank(b.model) || a.index - b.index)
    .map(({ model }) => model);
}

/** The provider of `<provider>/<model>`. */
export const providerOf = (model: string) => model.slice(0, model.indexOf("/"));

/**
 * What a stage of a project may choose: the aliases that apply to it, and
 * the models all of its lists allow.
 */
export function useModelChoices(project?: string): {
  aliases: Record<string, string>;
  models: string[];
} {
  const policies = useQuery(policiesQuery).data;
  const catalog = useModelCatalog();
  const company: ModelRules = policies?.models ?? { aliases: {}, allowed: [] };
  const own = project === undefined ? undefined : policies?.projectModels[project];
  const groups = (policies?.groups ?? []).filter(
    (group) => project !== undefined && group.projects.includes(project),
  );
  // A group's allowed models replace the company's, and a project's own replace both.
  const groupLists = groups.map((group) => group.models.allowed).filter((list) => list.length > 0);
  const lists =
    own !== undefined && own.allowed.length > 0
      ? [own.allowed]
      : groupLists.length > 0
        ? groupLists
        : [company.allowed];
  const aliases = {
    ...company.aliases,
    ...Object.assign({}, ...groups.map((group) => group.models.aliases)),
    ...own?.aliases,
  };
  return { aliases, models: allowedModels(catalog, lists) };
}
