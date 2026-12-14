import { readFile } from "node:fs/promises";
import {
  type CedarValueJson,
  type DetailedError,
  type EntityJson,
  type EntityUid,
  policySetTextToParts,
  policyToJson,
  preparsePolicySet,
  statefulIsAuthorized,
} from "@cedar-policy/cedar-wasm/nodejs";
import type { RunAbout } from "@nightmill/sdk";

export type PolicyAnswer = { allowed: true } | { allowed: false; reason: string };

/** Anything a policy could not be checked for is refused. */
const UNCHECKED = { allowed: false, reason: "the policies could not be checked" } as const;

/** Nightmill's own: what the configuration allows is allowed, unless a policy forbids it. */
const ALLOW = "permit (principal, action, resource);";

/** Keys that Cedar takes for something else than data. */
const ESCAPES = new Set(["__entity", "__extn", "__expr"]);

/**
 * A tool's arguments as Cedar knows data. It has neither `null` nor numbers
 * with a fraction; those become text, so that a policy that compares them
 * with a number fails, and the call is refused.
 */
export function toCedar(value: unknown): CedarValueJson {
  if (typeof value === "string" || typeof value === "boolean") return value;
  if (typeof value === "number") return Number.isSafeInteger(value) ? value : String(value);
  if (value === null || value === undefined) return "null";
  if (Array.isArray(value)) return value.map(toCedar);
  const entries = Object.entries(value).map(([key, inner]) => {
    if (ESCAPES.has(key)) throw new Error(`the argument name ${key} is reserved`);
    return [key, toCedar(inner)] as const;
  });
  return Object.fromEntries(entries) as CedarValueJson;
}

const uid = (type: string, id: string): EntityUid => ({ type, id });
const messages = (errors: readonly DetailedError[]) =>
  errors.map(({ message }) => message).join("; ");

/**
 * The operator's policies in Cedar. They only take away: each one is a
 * `forbid`, on top of what the configuration and `factory.yaml` allow.
 */
export class Policies {
  static #sets = 0;
  readonly #set = `nightmill-${Policies.#sets++}`;
  /** What to tell a run that a policy stops, by the policy's id. */
  readonly #reasons = new Map<string, string>();
  readonly #onError: (error: string) => void;

  /** Throws if there is anything wrong with the text. */
  constructor(text: string, onError: (error: string) => void = () => {}) {
    this.#onError = onError;
    const parts = policySetTextToParts(text);
    if (parts.type === "failure") throw new Error(messages(parts.errors));
    if (parts.policy_templates.length > 0) throw new Error("templates are not supported");
    const policies: Record<string, string> = {};
    parts.policies.forEach((policy, index) => {
      const parsed = policyToJson(policy);
      if (parsed.type === "failure") throw new Error(messages(parsed.errors));
      const { effect, annotations } = parsed.json;
      const id = annotations?.id ?? `policy ${index + 1}`;
      if (id in policies) throw new Error(`two policies have the id ${id}`);
      if (effect !== "forbid") {
        throw new Error(
          `${id} is a \`permit\`, which would change nothing: what the configuration allows is ` +
            "allowed already. Use `forbid … unless { … }`",
        );
      }
      const reason = annotations?.reason;
      policies[id] = policy;
      this.#reasons.set(id, reason ? `${reason} (${id})` : `forbidden by ${id}`);
    });
    if (this.#reasons.size === 0) return;
    const loaded = preparsePolicySet(this.#set, {
      staticPolicies: { ...policies, "nightmill:allow": ALLOW },
    });
    if (loaded.type === "failure") throw new Error(messages(loaded.errors));
  }

  /** How many there are. */
  get size(): number {
    return this.#reasons.size;
  }

  connect(runId: string, about: RunAbout, host: string): PolicyAnswer {
    const resource = uid("Host", host);
    return this.#check(runId, about, "connect", resource, () => ({
      context: {},
      entities: [{ uid: resource, attrs: { name: host }, parents: [] }],
    }));
  }

  callTool(
    runId: string,
    about: RunAbout,
    { server, tool, args }: { server: string; tool: string; args: unknown },
  ): PolicyAnswer {
    const resource = uid("Tool", `${server}/${tool}`);
    const parent = uid("Server", server);
    return this.#check(runId, about, "callTool", resource, () => ({
      context: { arguments: toCedar(args) },
      entities: [
        { uid: resource, attrs: { server, name: tool }, parents: [parent] },
        { uid: parent, attrs: {}, parents: [] },
      ],
    }));
  }

  #check(
    runId: string,
    about: RunAbout,
    action: string,
    resource: EntityUid,
    input: () => { context: Record<string, CedarValueJson>; entities: EntityJson[] },
  ): PolicyAnswer {
    if (this.size === 0) return { allowed: true };
    const principal = uid("Run", runId);
    const failed = (error: string): PolicyAnswer => {
      this.#onError(error);
      return UNCHECKED;
    };
    try {
      const { context, entities } = input();
      const answer = statefulIsAuthorized({
        principal,
        action: uid("Action", action),
        resource,
        context,
        entities: [...entities, { uid: principal, attrs: { ...about }, parents: [] }],
        preparsedPolicySetId: this.#set,
      });
      if (answer.type === "failure") return failed(messages(answer.errors));
      const { decision, diagnostics } = answer.response;
      // Cedar leaves out a policy that fails. One that forbids must not be lost like that.
      const error = diagnostics.errors[0];
      if (error !== undefined) return failed(`${error.policyId}: ${error.error.message}`);
      if (decision === "allow") return { allowed: true };
      const reasons = diagnostics.reason.map((id) => this.#reasons.get(id) ?? id);
      return { allowed: false, reason: reasons.join("; ") };
    } catch (error) {
      return failed(error instanceof Error ? error.message : String(error));
    }
  }
}

export const DEFAULT_POLICIES = "/etc/nightmill/policies.cedar";

/** The policies in a file. Only the one at the default place may be missing. */
export async function readPolicies(
  path: string | undefined,
  onError: (error: string) => void,
): Promise<Policies> {
  const file = path ?? DEFAULT_POLICIES;
  let text = "";
  try {
    text = await readFile(file, "utf8");
  } catch (error) {
    if (path !== undefined || (error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  try {
    return new Policies(text, onError);
  } catch (error) {
    throw new Error(`${file}: ${error instanceof Error ? error.message : error}`);
  }
}
