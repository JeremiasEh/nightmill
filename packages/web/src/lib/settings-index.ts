/** The pages the settings search leads to. */
export type SettingPage =
  | "/setup"
  | "/projects"
  | "/agents"
  | "/registries"
  | "/people"
  | "/settings"
  | "/policies"
  | "/models"
  | "/model-access"
  | "/prices"
  | "/secrets"
  | "/audit"
  | "/account";

/** One place to change something, as the settings search finds it. */
export interface SettingEntry {
  title: string;
  /** The page it is on, as its tab says. */
  page: string;
  to: SettingPage;
  /** The id of its section on the page; the page itself without. */
  hash?: string;
  /** Other words people look for it with. */
  keywords: string;
}

/**
 * Every place an administrator changes something. Each `hash` is the id of a
 * section on its page; a test checks that the page has it.
 */
export const SETTINGS_INDEX: readonly SettingEntry[] = [
  {
    title: "Secrets",
    page: "Secrets",
    to: "/secrets",
    keywords: "token key password api key client secret webhook address credentials",
  },
  {
    title: "Runs and rounds",
    page: "Settings",
    to: "/settings",
    hash: "runs",
    keywords:
      "cpu memory processes pids time limit timeout attempts rework rounds conflicts tests questions updates releases check orchestrator",
  },
  {
    title: "Network profiles",
    page: "Settings",
    to: "/settings",
    hash: "networks",
    keywords: "egress hosts allowlist internet npm pypi registry proxy network domains",
  },
  {
    title: "Approver groups",
    page: "Settings",
    to: "/settings",
    hash: "approvers",
    keywords: "approvers role group gate reviewers who may approve decide factory.yaml",
  },
  {
    title: "Risk",
    page: "Settings",
    to: "/settings",
    hash: "risk",
    keywords:
      "risk rating auto approve merge by itself critical paths harmless labels changed lines assess agent rules squash rebase",
  },
  {
    title: "Setup",
    page: "Setup checklist",
    to: "/setup",
    keywords: "getting started guide checklist onboarding update version",
  },
  {
    title: "Code hosts",
    page: "Setup checklist",
    to: "/setup",
    hash: "code-hosts",
    keywords: "repositories scm git your code connect",
  },
  {
    title: "GitHub App",
    page: "Setup checklist",
    to: "/setup",
    hash: "github",
    keywords: "github app install organization private key webhook",
  },
  {
    title: "GitLab",
    page: "Setup checklist",
    to: "/setup",
    hash: "gitlab",
    keywords: "gitlab access token self-managed url",
  },
  {
    title: "Bitbucket",
    page: "Setup checklist",
    to: "/setup",
    hash: "bitbucket",
    keywords: "bitbucket cloud access token atlassian",
  },
  {
    title: "Model access",
    page: "Models",
    to: "/model-access",
    keywords:
      "model providers api key anthropic claude subscription oauth token openai gpt amazon bedrock aws google vertex ai ollama vllm litellm own model egress proxy credentials",
  },
  {
    title: "Image registries",
    page: "Registries",
    to: "/registries",
    hash: "image-registries",
    keywords:
      "private registry login docker image pull credentials token ghcr harbor artifactory ecr gcr acr custom agent",
  },
  {
    title: "Package registries",
    page: "Registries",
    to: "/registries",
    hash: "package-registries",
    keywords:
      "private package registry npm pypi maven nuget go modules artifactory nexus jfrog token egress proxy dependencies",
  },
  {
    title: "Add a project",
    page: "Setup checklist",
    to: "/setup",
    hash: "add-project",
    keywords: "new project repository connect",
  },
  {
    title: "Backups",
    page: "Setup checklist",
    to: "/setup",
    hash: "backups",
    keywords: "backup database restore schedule keep",
  },
  {
    title: "Backup copies elsewhere",
    page: "Setup checklist",
    to: "/setup",
    hash: "backup-copies",
    keywords: "offsite s3 bucket azure blob webdav nextcloud r2 backblaze hetzner minio wasabi",
  },
  {
    title: "Test recordings",
    page: "Setup checklist",
    to: "/setup",
    hash: "recordings",
    keywords: "video screenshot playwright review keep days lifetime ttl s3 azure webdav storage",
  },
  {
    title: "Sign-in for your team",
    page: "Setup checklist",
    to: "/setup",
    hash: "sign-in",
    keywords:
      "single sign-on sso oidc openid identity provider okta keycloak auth0 entra azure ad google groups login",
  },
  {
    title: "Projects",
    page: "Projects",
    to: "/projects",
    keywords:
      "project settings budget tracker issues jira linear other repositories several repositories retention keep logs remove archive coding agents per project",
  },
  {
    title: "Agents",
    page: "Agents",
    to: "/agents",
    keywords:
      "coding agents agent harness claude code opencode codex gemini cli signs in subscription api key other models limit per run budget model runs at once instructions system prompt role mcp servers skills profile",
  },
  {
    title: "Add an agent",
    page: "Agents",
    to: "/agents",
    hash: "add-agent",
    keywords: "new agent harness claude code opencode codex gemini cli",
  },
  {
    title: "People",
    page: "People",
    to: "/people",
    keywords: "users team members accounts roles invite password reset sign out",
  },
  {
    title: "Add someone",
    page: "People",
    to: "/people",
    hash: "add-person",
    keywords: "invite user new account e-mail email",
  },
  {
    title: "Roles",
    page: "People",
    to: "/people",
    hash: "roles-heading",
    keywords: "permissions approvers reviewer architect admin who decides",
  },
  {
    title: "API tokens",
    page: "People",
    to: "/people",
    hash: "api-tokens",
    keywords: "token automation ci scripts mcp access",
  },
  {
    title: "Where settings come from",
    page: "Settings",
    to: "/settings",
    hash: "settings-sources",
    keywords:
      "nightmill.yaml configuration as code file stored default orchestrator rounds run runner sandbox limits networks updates",
  },
  {
    title: "Settings as YAML",
    page: "Settings",
    to: "/settings",
    hash: "settings-yaml",
    keywords: "download upload export import nightmill.yaml config apply",
  },
  {
    title: "Settings history",
    page: "Settings",
    to: "/settings",
    hash: "settings-history",
    keywords: "versions roll back undo restore earlier changes",
  },
  {
    title: "Principles",
    page: "Policies",
    to: "/policies",
    hash: "principles-title",
    keywords: "coding guidelines rules conventions instructions project groups",
  },
  {
    title: "Skills",
    page: "Policies",
    to: "/policies",
    hash: "skills-title",
    keywords: "agent skills instructions how to",
  },
  {
    title: "Minimum rules for every project",
    page: "Policies",
    to: "/policies",
    hash: "minimum-title",
    keywords:
      "risk auto approve merge human review required floor policy fixed agents lock model stages choose only their agent",
  },
  {
    title: "Library of stages",
    page: "Policies",
    to: "/policies",
    hash: "stages-title",
    keywords:
      "stage library shared reusable org uses review check pipeline company group factory.yaml",
  },
  {
    title: "Which flows projects may take",
    page: "Policies",
    to: "/policies",
    hash: "flow-policy-title",
    keywords: "flow policy enforced choose open offer mandatory required group flows",
  },
  {
    title: "Flows",
    page: "Policies",
    to: "/policies",
    hash: "flows-title",
    keywords:
      "flow library version publish draft pin org default rules bug ticket type standard company group factory.yaml",
  },
  {
    title: "Package registries",
    page: "Policies",
    to: "/policies",
    hash: "registries-title",
    keywords: "private npm pypi maven registry artifactory nexus packages dependencies",
  },
  {
    title: "Budget for all projects",
    page: "Policies",
    to: "/policies",
    hash: "budget-title",
    keywords: "spend limit per day month money cost alerts project groups",
  },
  {
    title: "Costs of a ticket",
    page: "Policies",
    to: "/policies",
    hash: "costs-all-title",
    keywords: "ticket cost limit unusual expensive spending alert",
  },
  {
    title: "Runs at once",
    page: "Policies",
    to: "/policies",
    hash: "runs-title",
    keywords: "concurrency parallel limit queue priority",
  },
  {
    title: "Autonomy",
    page: "Policies",
    to: "/policies",
    hash: "autonomy-title",
    keywords: "tighten auto merge change failure rate quality lose autonomy",
  },
  {
    title: "Exceptions",
    page: "Policies",
    to: "/policies",
    hash: "exceptions-title",
    keywords: "waiver let a project off a rule until expires owner reason",
  },
  {
    title: "Compliance",
    page: "Policies",
    to: "/policies",
    hash: "compliance-title",
    keywords: "which projects meet the rules audit report",
  },
  {
    title: "Models",
    page: "Models",
    to: "/models",
    keywords:
      "default model aliases allowed models limit which models gpt claude opus sonnet haiku openai fast",
  },
  {
    title: "Models per project",
    page: "Models",
    to: "/models",
    hash: "project-models-title",
    keywords: "project model override",
  },
  {
    title: "MCP servers",
    page: "Policies",
    to: "/policies",
    hash: "mcp-title",
    keywords: "mcp tools servers model context protocol",
  },
  {
    title: "Model prices",
    page: "Prices",
    to: "/prices",
    hash: "prices-in-use",
    keywords: "cost price per token usd money",
  },
  {
    title: "Your prices",
    page: "Prices",
    to: "/prices",
    hash: "prices-yours",
    keywords: "custom price contract discount",
  },
  {
    title: "Audit log",
    page: "Audit log",
    to: "/audit",
    keywords: "history who changed what security events log",
  },
  {
    title: "Change your password",
    page: "Your account",
    to: "/account",
    hash: "change-password",
    keywords: "password account my",
  },
];

/** Lower case, without accents, so that "cafe" finds "Café". */
const fold = (text: string) =>
  text
    .normalize("NFD")
    .replace(/\p{Diacritic}/gu, "")
    .toLowerCase();

/**
 * The entries that have every word of `query`, the best first: those whose
 * title starts with it, then those whose title has it, then by their other words.
 */
export function searchSettings<T extends Pick<SettingEntry, "title" | "page" | "keywords">>(
  entries: readonly T[],
  query: string,
  limit = 8,
): T[] {
  const words = fold(query).split(/\s+/).filter(Boolean);
  if (words.length === 0) return [];
  const scored: { entry: T; score: number; index: number }[] = [];
  entries.forEach((entry, index) => {
    const title = fold(entry.title);
    const all = `${title} ${fold(entry.page)} ${fold(entry.keywords)}`;
    if (!words.every((word) => all.includes(word))) return;
    const whole = words.join(" ");
    const score = title.startsWith(whole)
      ? 0
      : title.includes(whole)
        ? 1
        : words.every((word) => title.includes(word))
          ? 2
          : 3;
    scored.push({ entry, score, index });
  });
  scored.sort((a, b) => a.score - b.score || a.index - b.index);
  return scored.slice(0, limit).map(({ entry }) => entry);
}
