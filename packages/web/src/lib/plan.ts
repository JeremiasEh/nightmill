import type { OnboardingView } from "@nightmill/server/api";

type Answers = OnboardingView["answers"];

/**
 * The plan from nightmill's website: its choices come after `#plan=`, as
 * `size:team,models:claude,...`. In the fragment, so no server sees them;
 * only known values are taken, and none of them is a secret.
 */
const KNOWN = {
  size: ["solo", "team", "company"],
  code: ["github", "gitlab", "bitbucket"],
  models: ["anthropic", "claude", "openai", "bedrock", "vertex", "own"],
  tickets: ["issues", "jira", "linear", "git"],
  login: ["password", "sso"],
  autonomy: ["none", "low", "medium"],
  backups: ["local", "s3"],
} as const;

export type Plan = Partial<Omit<Answers, "skipped" | "step">>;

const KEY = "nightmill.plan";

export function parsePlan(text: string): Plan {
  const plan: Plan = {};
  for (const part of text.split(",")) {
    const [key = "", value = ""] = part.split(":");
    if (!Object.hasOwn(KNOWN, key)) continue;
    const known: readonly string[] = KNOWN[key as keyof typeof KNOWN];
    if (!known.includes(value)) continue;
    const set = plan as Record<string, string>;
    if (key === "size") set.scale = value;
    else if (key === "code") set.codeHost = value;
    else if (key === "login") set.signIn = value;
    else set[key] = value;
  }
  return plan;
}

/**
 * Keeps a plan from the address until the guide opens: first the first
 * administrator may have to be made, or someone to sign in. The rest of the
 * fragment, such as the setup code, stays.
 */
export function keepPlanFromAddress(): void {
  const params = new URLSearchParams(window.location.hash.slice(1));
  const text = params.get("plan");
  if (text === null) return;
  const plan = parsePlan(text);
  try {
    if (Object.keys(plan).length > 0) localStorage.setItem(KEY, JSON.stringify(plan));
  } catch {
    // Without storage, the guide simply asks.
  }
  params.delete("plan");
  const rest = params.toString();
  window.history.replaceState(
    null,
    "",
    window.location.pathname + window.location.search + (rest ? `#${rest}` : ""),
  );
}

/** Once the guide has it in its answers. */
export function forgetPlan(): void {
  try {
    localStorage.removeItem(KEY);
  } catch {
    // Nothing kept.
  }
}

/** The kept plan, for the guide to take over into its answers; then `forgetPlan`. */
export function readPlan(): Plan | undefined {
  try {
    const text = localStorage.getItem(KEY);
    if (text === null) return undefined;
    // Checked again: storage is the browser's, and anything may be in it.
    const raw = JSON.parse(text) as Record<string, unknown>;
    const back = Object.entries({
      size: raw.scale,
      code: raw.codeHost,
      models: raw.models,
      tickets: raw.tickets,
      login: raw.signIn,
      autonomy: raw.autonomy,
      backups: raw.backups,
    })
      .filter(([, value]) => typeof value === "string")
      .map(([key, value]) => `${key}:${value as string}`)
      .join(",");
    const plan = parsePlan(back);
    return Object.keys(plan).length > 0 ? plan : undefined;
  } catch {
    return undefined;
  }
}
