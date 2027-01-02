import { createHash } from "node:crypto";
import { claudeCodePlugin } from "@nightmill/agent-claude-code";
import { codexPlugin } from "@nightmill/agent-codex";
import { customAgentPlugin } from "@nightmill/agent-custom";
import { geminiCliPlugin } from "@nightmill/agent-gemini-cli";
import { openCodePlugin } from "@nightmill/agent-opencode";
import {
  agentsOf,
  type FactoryConfig,
  type FlowPolicy,
  formatFactoryError,
  type Minimum,
  modelsOf,
  parseFactoryYaml,
  type Task,
} from "@nightmill/core";
import type { GitMirror } from "@nightmill/git";
import bitbucketPlugin from "@nightmill/scm-bitbucket";
import githubPlugin, { githubIssuesPlugin } from "@nightmill/scm-github";
import gitlabPlugin, { gitlabIssuesPlugin } from "@nightmill/scm-gitlab";
import {
  type AgentRuntime,
  type Logger,
  type PluginContext,
  PluginRegistry,
  type RepoRef,
  type ScmHost,
  type Tracker,
} from "@nightmill/sdk";
import { gitTrackerPlugin } from "@nightmill/tracker-git";
import jiraPlugin from "@nightmill/tracker-jira";
import linearPlugin from "@nightmill/tracker-linear";
import type { Pool } from "pg";
import { hasAutonomy, readState, tightenConfig } from "../factory/autonomy.js";
import type { Project, Projects } from "../factory/projects.js";
import { checkReadiness, type Readiness } from "../factory/readiness.js";
import {
  checkOffer,
  DEFAULTS,
  fromPolicies,
  type Offer,
  organizationPrinciples,
  repoPath,
} from "../factory/resolve.js";
import { AGENT_IMAGES } from "./agent-settings.js";
import { type ConfiguredAgent, runtimeFor } from "./agents.js";
import {
  autonomyRulesFor,
  costRulesFor,
  exceptionActive,
  type InstanceConfig,
  modelsFor,
  type PoliciesContent,
  type PolicyException,
  type ProjectConfig,
  policiesFor,
  runRulesFor,
  sharedBudgetsFor,
} from "./config.js";
import { pluginSecrets, type SecretStore } from "./secrets.js";

/** The plugins that come with nightmill. */
/** Trackers for the issues of an SCM host of the same name. */
const SCM_TRACKERS = new Set(["github", "gitlab"]);

/** The Helm values with the agent images, by plugin. */
const KUBERNETES_IMAGE: Record<string, string> = {
  opencode: "agentOpenCode",
  codex: "agentCodex",
  "gemini-cli": "agentGeminiCli",
};

export function builtinPlugins(): PluginRegistry {
  const plugins = new PluginRegistry();
  plugins.register(claudeCodePlugin);
  plugins.register(openCodePlugin);
  plugins.register(codexPlugin);
  plugins.register(geminiCliPlugin);
  plugins.register(customAgentPlugin);
  plugins.register(githubPlugin);
  plugins.register(gitTrackerPlugin);
  plugins.register(githubIssuesPlugin);
  plugins.register(jiraPlugin);
  plugins.register(linearPlugin);
  plugins.register(gitlabPlugin);
  plugins.register(gitlabIssuesPlugin);
  plugins.register(bitbucketPlugin);
  return plugins;
}

export interface ConfiguredProjectsOptions {
  config: InstanceConfig;
  pool: Pool;
  mirror: GitMirror;
  logger: Logger;
  plugins?: PluginRegistry;
  /** Secrets set in nightmill, for plugins whose secret is not a file. */
  secrets?: SecretStore;
}

const ORGANIZATION = "default";

/**
 * The projects of `nightmill.yaml`. Each one's `factory.yaml` is read from
 * the default branch of its repository: a change to the pipeline takes effect
 * once it is merged, and never from a run's branch.
 */
export class ConfiguredProjects implements Projects {
  #options: ConfiguredProjectsOptions;
  readonly #plugins: PluginRegistry;
  readonly #scm = new Map<string, Promise<ScmHost>>();
  #agents: Promise<Map<string, ConfiguredAgent>> | undefined;
  /** Project id → its configuration. */
  readonly #entries = new Map<string, { orgId: string; project: ProjectConfig }>();
  readonly #trackers = new Map<string, { key: string; tracker: Tracker; host: string }>();
  /** The last good version of each project. */
  readonly #loaded = new Map<string, Project>();

  constructor(options: ConfiguredProjectsOptions) {
    this.#options = options;
    this.#plugins = options.plugins ?? builtinPlugins();
  }

  #context(plugin: string): PluginContext {
    return {
      logger: this.#options.logger,
      secret: pluginSecrets(this.#options.config.secretsDirectory, plugin, this.#options.secrets),
    };
  }

  /** The SCM host of that name under `scm`. */
  host(name: string): Promise<ScmHost> {
    return this.#host(name);
  }

  #host(name: string): Promise<ScmHost> {
    let host = this.#scm.get(name);
    if (host === undefined) {
      const settings = this.#options.config.scm[name] ?? {};
      host = this.#plugins.get("scm", name).create(settings, this.#context(name));
      this.#scm.set(name, host);
    }
    return host;
  }

  #createRuntime(pluginName: string, settings: Record<string, unknown>): Promise<AgentRuntime> {
    const plugin = this.#plugins.get("agent-runtime", pluginName);
    // The deployment builds the agents' images and passes their ids.
    const variable = (AGENT_IMAGES as Record<string, string>)[pluginName];
    const image = variable === undefined ? undefined : process.env[variable];
    return plugin.create(image ? { image, ...settings } : settings, this.#context(pluginName));
  }

  /** Why a runtime could not be made: most often, its image is not there yet. */
  #runtimeProblem(plugin: string, error: unknown): string {
    const variable = (AGENT_IMAGES as Record<string, string>)[plugin];
    return variable !== undefined && !process.env[variable]
      ? `its image is missing: run ./setup.sh again, or set images.${KUBERNETES_IMAGE[plugin] ?? "<plugin>"} in Kubernetes`
      : (error as Error).message;
  }

  async #createAgents(): Promise<Map<string, ConfiguredAgent>> {
    const agents = new Map<string, ConfiguredAgent>();
    for (const [name, agent] of Object.entries(this.#options.config.agents)) {
      const configured: ConfiguredAgent = { name, plugin: agent.plugin };
      // An agent added before its image was built: its runs are refused with
      // the reason, and nightmill starts, with the other agents working.
      try {
        configured.runtime = await this.#createRuntime(agent.plugin, agent.with);
      } catch (error) {
        configured.problem = this.#runtimeProblem(agent.plugin, error);
        this.#options.logger.warn("an agent is not available", {
          agent: name,
          plugin: agent.plugin,
          problem: configured.problem,
        });
      }
      const other = agent.otherModels;
      if (other !== undefined) {
        // Without it, only its models fail: the agent's own keep working.
        try {
          configured.other = {
            plugin: other.plugin,
            runtime: await this.#createRuntime(other.plugin, other.with),
          };
        } catch (error) {
          const problem = this.#runtimeProblem(other.plugin, error);
          this.#options.logger.warn("an agent for other models is not available", {
            agent: name,
            plugin: other.plugin,
            problem,
          });
          configured.other = { plugin: other.plugin, problem };
        }
      }
      agents.set(name, configured);
    }
    return agents;
  }

  /** The runtime of the agent with this name for `model`, if it is (still) configured. */
  async agent(name: string, model?: string | null): Promise<AgentRuntime | undefined> {
    this.#agents ??= this.#createAgents();
    const agent = (await this.#agents).get(name);
    if (agent === undefined) return undefined;
    try {
      return runtimeFor(agent, model ?? undefined);
    } catch {
      return undefined;
    }
  }

  /** Records the configured projects in the database, and checks the plugins' settings. */
  async prepare(): Promise<void> {
    const { config, pool } = this.#options;
    this.#agents = this.#createAgents();
    await this.#agents;
    for (const name of Object.keys(config.scm)) await this.#host(name);

    const org = await pool.query<{ id: string }>(
      `insert into organizations (slug, name) values ($1, 'Default')
       on conflict (slug) do update set slug = excluded.slug returning id`,
      [ORGANIZATION],
    );
    const orgId = (org.rows[0] as { id: string }).id;
    for (const project of config.projects) {
      const { rows } = await pool.query<{ id: string }>(
        `insert into projects (org_id, slug, name) values ($1, $2, $3)
         on conflict (org_id, slug) do update set name = excluded.name, updated_at = now()
         returning id`,
        [orgId, project.slug, project.name ?? project.slug],
      );
      const id = (rows[0] as { id: string }).id;
      const url = `https://${project.repository}`;
      await pool.query(
        "update repositories set factory_path = null where project_id = $1 and url <> $2",
        [id, url],
      );
      // Its other repositories, as they are now: nothing else refers to them.
      const others = Object.values(project.repositories).map((other) => ({
        url: `https://${other.repository}`,
        provider: other.scm ?? this.#scmName(project),
      }));
      await pool.query(
        "delete from repositories where project_id = $1 and url <> all($2::text[])",
        [id, [url, ...others.map((other) => other.url)]],
      );
      for (const other of others) {
        await pool.query(
          `insert into repositories (org_id, project_id, provider, url)
           values ($1, $2, $3, $4)
           on conflict (project_id, url)
           do update set provider = excluded.provider, updated_at = now()`,
          [orgId, id, other.provider, other.url],
        );
      }
      await pool.query(
        `insert into repositories (org_id, project_id, provider, url, factory_path)
         values ($1, $2, $3, $4, $5)
         on conflict (project_id, url)
         do update set provider = excluded.provider, factory_path = excluded.factory_path, updated_at = now()`,
        [orgId, id, this.#scmName(project), url, project.factory],
      );
      this.#entries.set(id, { orgId, project });
    }
  }

  /** Made anew only if something changed: it may hold tokens and remember what it has said. */
  async #tracker(
    projectId: string,
    project: ProjectConfig,
    repo: RepoRef,
    branch: string,
  ): Promise<Tracker> {
    const { plugin, with: given } = project.tracker;
    const { config, mirror } = this.#options;
    const settings = { ...given };
    if (plugin === "git") {
      settings.repository ??= mirror.directory(repo);
      settings.ref ??= `refs/heads/${branch}`;
    } else if (SCM_TRACKERS.has(plugin)) {
      // The issues of the project's own host, with the host's settings and secret.
      if (this.#scmName(project) !== plugin) {
        throw new Error(`the \`${plugin}\` tracker needs the project to be on ${plugin}`);
      }
      Object.assign(settings, config.scm[plugin], { repository: repo.path });
    }
    const key = JSON.stringify(settings);
    const known = this.#trackers.get(projectId);
    if (known?.key === key) return known.tracker;
    const tracker = await this.#plugins
      .get("tracker", plugin)
      .create(settings, this.#context(plugin));
    this.#trackers.set(projectId, {
      key,
      tracker,
      host: trackerHost(plugin, settings, this.#scmName(project)),
    });
    return tracker;
  }

  /**
   * The configuration with what nightmill adds to it, such as the stage
   * packs' stages in the library: before a project is read.
   */
  useConfig(config: InstanceConfig): void {
    this.#options = { ...this.#options, config };
  }

  /**
   * The SCM host a repository outside the projects is read with: `scm` by its
   * name, or that of a project on the same host. Never a guess: an SCM host
   * of another server would read another repository.
   */
  async scmFor(repository: string, scm: string | undefined): Promise<ScmHost> {
    const { config } = this.#options;
    const host = repository.split("/")[0];
    const onHost = config.projects.find((project) => project.repository.split("/")[0] === host);
    const name = scm ?? (onHost && this.#scmName(onHost));
    if (name === undefined) {
      throw new Error(
        `no project is on ${host}: say with \`scm\` which SCM host reads ${repository}`,
      );
    }
    if (config.scm[name] === undefined) throw new Error(`there is no SCM host ${name} under scm`);
    return this.#host(name);
  }

  /** The SCM host of that name, if a project uses it. */
  async usedHost(name: string): Promise<ScmHost | undefined> {
    const used = [...this.#entries.values()].some(({ project }) => this.#scmName(project) === name);
    return used ? this.#host(name) : undefined;
  }

  #scmName(project: ProjectConfig): string {
    return project.scm ?? (Object.keys(this.#options.config.scm)[0] as string);
  }

  /** The configured projects, by slug. */
  slugs(): Map<string, string> {
    return new Map([...this.#entries].map(([id, { project }]) => [project.slug, id]));
  }

  async get(projectId: string): Promise<Project> {
    return this.#loaded.get(projectId) ?? this.load(projectId);
  }

  /** What the organization's minimum gates change in each project, where they change something. */
  async limited(): Promise<{ orgId: string; slug: string; notes: string[] }[]> {
    const read = [...this.#entries.keys()].map(async (projectId) => {
      const project = await this.get(projectId).catch(() => undefined);
      const notes = project?.config.limited ?? [];
      return project && notes.length > 0
        ? [{ orgId: project.orgId, slug: project.slug, notes }]
        : [];
    });
    return (await Promise.all(read)).flat();
  }

  /** The models each project uses. */
  async models(): Promise<{ orgId: string; slug: string; models: string[] }[]> {
    const read = [...this.#entries.keys()].map(async (projectId) => {
      const project = await this.get(projectId).catch(() => undefined);
      return project
        ? [{ orgId: project.orgId, slug: project.slug, models: modelsOf(project.config) }]
        : [];
    });
    return (await Promise.all(read)).flat();
  }

  /**
   * Each project against the policies' rules, read again from its git copy:
   * whether its `factory.yaml` meets them, what they change, and its
   * exceptions, those that ended included. With `config`, against the rules
   * it would set, as a preview of a change.
   */
  async compliance(now = new Date(), config?: InstanceConfig): Promise<ProjectCompliance[]> {
    const { policies } = config ?? this.#options.config;
    const read = [...this.#entries].map(async ([projectId, { orgId, project }]) => {
      const exceptions = policies.exceptions
        .filter((exception) => exception.project === project.slug)
        .map((exception) => ({ ...exception, active: exceptionActive(exception, now) }));
      const base = {
        orgId,
        slug: project.slug,
        groups: policiesFor(policies, project.slug, now).groups,
        exceptions,
      };
      try {
        const loaded = await this.load(projectId, { sync: false, ...(config && { config }) });
        const notes = (loaded.config.limited ?? []).filter(
          (note) => !note.startsWith("exception: "),
        );
        return { ...base, problem: null, notes };
      } catch (error) {
        return {
          ...base,
          problem: error instanceof Error ? error.message : String(error),
          notes: [],
        };
      }
    });
    return (await Promise.all(read)).sort((a, b) => a.slug.localeCompare(b.slug));
  }

  /** Which agents each project names, as far as its factory.yaml can be read. */
  async agentsInUse(): Promise<{ slug: string; agents: string[] }[]> {
    const read = [...this.#entries.keys()].map(async (projectId) => {
      const project = await this.get(projectId).catch(() => undefined);
      return project ? [{ slug: project.slug, agents: agentsOf(project.config) }] : [];
    });
    return (await Promise.all(read)).flat();
  }

  async tasks(): Promise<{ projectId: string; task: Task }[]> {
    const read = [...this.#entries.keys()].map(async (projectId) => {
      const project = await this.get(projectId).catch(() => undefined);
      return (project?.config.tasks ?? []).map((task) => ({ projectId, task }));
    });
    return (await Promise.all(read)).flat();
  }

  /**
   * All projects, read again. One whose repository or `factory.yaml` has a
   * problem goes on with its last good version, if there is one.
   */
  async list(): Promise<Project[]> {
    const projects: Project[] = [];
    for (const [id, { project }] of this.#entries) {
      try {
        projects.push(await this.load(id));
      } catch (error) {
        const last = this.#loaded.get(id);
        this.#options.logger.error("cannot load the project", {
          project: project.slug,
          usingLastGood: last !== undefined,
          reason: error instanceof Error ? error.message : String(error),
        });
        if (last) projects.push(last);
      }
    }
    return projects;
  }

  /**
   * How ready the project's repository is for nightmill: read from its
   * default branch as it is now, without running anything.
   */
  async readiness(projectId: string): Promise<Readiness> {
    const entry = this.#entries.get(projectId);
    if (entry === undefined) throw new Error(`project ${projectId} is not configured`);
    const { mirror } = this.#options;
    const { project } = entry;
    const [host, ...path] = project.repository.split("/") as [string, ...string[]];
    const repo: RepoRef = { host, path: path.join("/") };
    const scm = await this.#host(this.#scmName(project));
    await mirror.sync(repo, await scm.remote(repo));
    const branch = await scm.defaultBranch(repo);
    const commit = await mirror.head(repo, branch);
    if (commit === undefined) throw new Error(`the repository has no branch ${branch}`);
    let config: FactoryConfig | null = null;
    let problem: string | null = null;
    try {
      config = (await this.load(projectId, { sync: false })).config;
    } catch (error) {
      problem = error instanceof Error ? error.message : String(error);
    }
    const paths = await mirror.files(repo, commit);
    return checkReadiness(
      { paths, read: (file) => mirror.readFile(repo, commit, file) },
      { config, problem, path: project.factory },
      commit,
    );
  }

  /** Reads a project. With `sync: false`, from the git copy as it is. */
  async load(
    projectId: string,
    options: {
      sync?: boolean;
      /** Read it as under these settings, for a preview: the project the factory uses stays as it is. */
      config?: InstanceConfig;
    } = {},
  ): Promise<Project> {
    const entry = this.#entries.get(projectId);
    if (entry === undefined) throw new Error(`project ${projectId} is not configured`);
    const { mirror } = this.#options;
    const config = options.config ?? this.#options.config;
    const { project, orgId } = entry;
    const [host, ...path] = project.repository.split("/") as [string, ...string[]];
    const repo: RepoRef = { host, path: path.join("/") };
    const scm = await this.#host(this.#scmName(project));
    this.#agents ??= this.#createAgents();
    const agents = await this.#agents;

    if (options.sync !== false) await mirror.sync(repo, await scm.remote(repo));
    const branch = await scm.defaultBranch(repo);
    const commit = await mirror.head(repo, branch);
    if (commit === undefined) throw new Error(`the repository has no branch ${branch}`);
    const text = await mirror.readFile(repo, commit, project.factory);
    if (text === undefined) throw new Error(`${project.factory} does not exist on ${branch}`);
    const policies = policiesFor(config.policies, project.slug);
    const models = modelsFor(config, project.slug);
    const factory = parseFactoryYaml(text, factoryOptions(config, project.slug));
    if (!factory.ok) {
      throw new Error(factory.errors.map((e) => formatFactoryError(e, project.factory)).join("; "));
    }
    const { networks, approvers } = config;
    const elsewhere = { principle: {}, skill: {} } as NonNullable<Offer["elsewhere"]>;
    for (const [group, entries] of Object.entries(config.policies.groups)) {
      if (policies.groups.includes(group)) continue;
      for (const name of Object.keys(entries.principles)) elsewhere.principle[name] = group;
      for (const name of Object.keys(entries.skills)) elsewhere.skill[name] = group;
    }
    const problems = checkOffer(factory.config, {
      agents: [...agents.keys()],
      cannotRun: (name, model) => {
        const agent = agents.get(name);
        if (agent === undefined) return undefined;
        try {
          runtimeFor(agent, model);
          return undefined;
        } catch (error) {
          return (error as Error).message;
        }
      },
      networks,
      ...(policies.minimum.networks !== undefined && {
        allowedNetworks: policies.minimum.networks,
      }),
      approvers,
      mcp: [...new Set([...project.mcp, ...policies.mcp])],
      principles: Object.keys(policies.principles),
      skills: Object.keys(policies.skills),
      elsewhere,
    });
    if (problems.length > 0) throw new Error(`${project.factory}: ${problems.join("; ")}`);

    const { sandbox } = factory.config;
    if (sandbox !== undefined) {
      const dockerfile = repoPath(sandbox.dockerfile);
      if (!(await mirror.files(repo, commit)).includes(dockerfile))
        throw new Error(`${project.factory}: sandbox: ${dockerfile} does not exist on ${branch}`);
    }

    const tracker = await this.#tracker(projectId, project, repo, branch);
    const others = await Promise.all(
      Object.entries(project.repositories).map(async ([name, other]) => {
        const [otherHost, ...otherPath] = other.repository.split("/") as [string, ...string[]];
        return {
          name,
          repo: { host: otherHost, path: otherPath.join("/") },
          scm: await this.#host(other.scm ?? this.#scmName(project)),
          ...(other.write && { write: true as const }),
          ...(other.hidden && { hidden: true as const }),
        };
      }),
    );
    // Hidden ones stay out of everything agents see: their models, risk, reviews and prompts.
    const related = others.filter((other) => !other.hidden);
    const hidden = others.flatMap(({ name, repo, scm, hidden: secret }) =>
      secret ? [{ name, repo, scm }] : [],
    );
    // Commands get the same tools as the project's agents.
    const stages = [...factory.config.stages, ...factory.config.tasks.map(({ stage }) => stage)];
    const agentStage = stages.find((stage) => stage.kind === "agent");
    const chosen = agentStage ? agents.get(agentStage.agent) : [...agents.values()][0];
    if (chosen === undefined) throw new Error("no agent is configured");
    const runtime = runtimeFor(chosen, agentStage?.model);

    const own = withExceptions(factory.config, policies.exceptions);
    // Its autonomy, as nightmill tightened it: a run's rules come from here.
    const { tightened } = await readState(this.#options.pool, projectId);
    const limits = tightened !== null && own.risk !== undefined && hasAutonomy(own.risk);
    const loaded: Project = {
      image: runtime.image,
      id: projectId,
      orgId,
      slug: project.slug,
      registries: [...new Set([...project.registries, ...policies.registries])],
      config: limits ? tightenConfig(own, tightened.reason) : own,
      ...(limits &&
        own.risk && {
          tightened: {
            since: tightened.since.toISOString(),
            reason: tightened.reason,
            ownRisk: own.risk,
          },
        }),
      autonomyRules: autonomyRulesFor(config, project.slug),
      repo,
      scm,
      scmName: this.#scmName(project),
      ...(related.length > 0 && { related: related.map(({ hidden: _, ...other }) => other) }),
      ...(hidden.length > 0 && { hidden }),
      tracker,
      trackerName: project.tracker.plugin,
      ...(this.#trackers.get(projectId) && {
        trackerHost: this.#trackers.get(projectId)?.host as string,
      }),
      trackerHooked: SCM_TRACKERS.has(project.tracker.plugin),
      networks,
      approvers,
      ...(project.budget === undefined ? {} : { budget: project.budget }),
      sharedBudgets: sharedBudgetsFor(config, project.slug),
      costRules: costRulesFor(config, project.slug),
      groups: policies.groups,
      modelLimits: models.allowed,
      modelFallbacks: models.fallbacks,
      ...(() => {
        const runs = runRulesFor(config, project.slug);
        return { runLimits: runs.limits, priority: runs.priority };
      })(),
      agentProfiles: Object.fromEntries(
        Object.entries(config.agents).map(([name, agent]) => [
          name,
          {
            ...(agent.instructions !== undefined && { instructions: agent.instructions }),
            mcp: agent.mcp,
            skills: agent.skills.map((skill) => {
              const { description = "", text = "" } = config.policies.skills[skill] ?? {};
              return { name: skill, description, text };
            }),
          },
        ]),
      ),
      agentRunLimits: Object.fromEntries(
        Object.entries(config.agents).flatMap(([name, agent]) =>
          agent.maxRuns === undefined ? [] : [[name, agent.maxRuns]],
        ),
      ),
      organizationPrinciples: organizationPrinciples(factory.config, policies.principles).map(
        (name) => ({ name, text: policies.principles[name]?.text ?? "" }),
      ),
      organizationSkills: fromPolicies(
        factory.config.extends === DEFAULTS,
        factory.config.skills,
        policies.skills,
      ).map((name) => {
        const { description = "", text = "" } = policies.skills[name] ?? {};
        return { name, description, text };
      }),
      agent: (name, model) => {
        const agent = agents.get(name);
        if (agent === undefined) throw new Error(`no agent \`${name}\` is configured`);
        return runtimeFor(agent, model);
      },
    };
    if (options.config === undefined) this.#loaded.set(projectId, loaded);
    return loaded;
  }
}

/** A project against the policies' rules, as `compliance()` finds it. */
export interface ProjectCompliance {
  orgId: string;
  slug: string;
  groups: string[];
  /** Why its `factory.yaml` cannot be used as it is; null if it can. */
  problem: string | null;
  /** What the policies change in it. */
  notes: string[];
  exceptions: (PolicyException & { active: boolean })[];
}

/** Says, among what the policies change, which of its rules the project is let off, and until when. */
function withExceptions(
  config: FactoryConfig,
  exceptions: readonly PolicyException[],
): FactoryConfig {
  if (exceptions.length === 0) return config;
  const notes = exceptions.map(
    ({ rule, reason, owner, expires }) =>
      `exception: \`${rule}\` does not count until ${expires} (${owner}): ${reason}`,
  );
  return { ...config, limited: [...(config.limited ?? []), ...notes] };
}

/** The flow policy as `factory.yaml` resolution takes it; `open` limits nothing. */
function flowPolicyOption(policy: PoliciesContent["flowPolicy"]): { flowPolicy?: FlowPolicy } {
  if (policy === undefined || policy.mode === "open") return {};
  if (policy.mode === "choose") return { flowPolicy: { mode: "choose", offer: policy.offer } };
  if (policy.flow === undefined) return {};
  return { flowPolicy: { mode: "enforced", flow: policy.flow, rules: policy.rules } };
}

/** The minimum as `factory.yaml` resolution takes it: only what limits anything. */
/** The version the library's stage is now: the one after its last earlier one. */
export function currentVersion(versions: readonly { version: number }[] | undefined): number {
  return (versions?.at(-1)?.version ?? 0) + 1;
}

/**
 * The library as projects take it: each stage by its name, the current one,
 * and by `<name>@<version>` each version, the current one too.
 */
function libraryWithVersions(
  stages: Readonly<Record<string, Readonly<Record<string, unknown>>>>,
  versions: Readonly<
    Record<string, readonly { version: number; stage: Readonly<Record<string, unknown>> }[]>
  >,
) {
  return Object.fromEntries(
    Object.entries(stages).flatMap(([name, stage]) => [
      [name, stage],
      [`${name}@${currentVersion(versions[name])}`, stage],
      ...(versions[name] ?? []).map(({ version, stage: earlier }) => [
        `${name}@${version}`,
        earlier,
      ]),
    ]),
  );
}

/** How a project's `factory.yaml` is read: with the company's risk, minimum gates and models. */
export function factoryOptions(config: InstanceConfig, slug: string) {
  const policies = policiesFor(config.policies, slug);
  const models = modelsFor(config, slug);
  return {
    ...(config.risk && { risk: config.risk }),
    minimum: minimumOf(policies.minimum),
    models: models.aliases,
    modelLimits: { allowed: models.allowed },
    stages: libraryWithVersions(policies.stages, policies.stageVersions),
    flows: Object.fromEntries(
      Object.entries(policies.flows).map(([name, { versions }]) => [
        name,
        { versions: versions.map(({ version, stages, edges }) => ({ version, stages, edges })) },
      ]),
    ),
    agentModels: Object.fromEntries(
      Object.entries(config.agents).flatMap(([name, agent]) =>
        agent.model === undefined ? [] : [[name, agent.model]],
      ),
    ),
    ...flowPolicyOption(policies.flowPolicy),
    // nightmill's flows are done by the first agent, unless a project names one.
    ...(Object.keys(config.agents)[0] !== undefined && {
      flowAgent: Object.keys(config.agents)[0],
    }),
  };
}

/**
 * What a project gets in a scope of the policies: all projects, or a project
 * in `group` alone; to check a flow of that scope's library as projects would
 * take it. Without the flow policy, which is for projects' own choices.
 */
export function scopeFactoryOptions(config: InstanceConfig, group: string | undefined) {
  // No project is called so: its slug has no `@`.
  const slug = "@scope";
  const part = group === undefined ? undefined : config.policies.groups[group];
  const { flowPolicy: _, ...options } = factoryOptions(
    {
      ...config,
      projects: [],
      policies: {
        ...config.policies,
        groups: part === undefined ? {} : { [group as string]: { ...part, projects: [slug] } },
        exceptions: [],
      },
    },
    slug,
  );
  return options;
}

export function minimumOf(settings: PoliciesContent["minimum"]): Minimum {
  return {
    ...(settings.gate === "review" && { gate: "review" as const }),
    ...(settings.autoApprove !== "medium" && { autoApprove: settings.autoApprove }),
    ...(!settings.autoMerge && { autoMerge: false as const }),
    ...(settings.stages.length > 0 && { stages: settings.stages }),
    ...(settings.library.length > 0 && { library: settings.library }),
    ...(Object.keys(settings.suites).length > 0 && { suites: settings.suites }),
    ...(settings.networks !== undefined && { networks: settings.networks }),
    ...(settings.fixedAgents && { fixedAgents: true as const }),
  };
}

/**
 * Whose limits a tracker's requests count against: the code host's for its
 * issues; else the plugin with, hashed, the host of its address and the account.
 */
export function trackerHost(
  plugin: string,
  settings: Record<string, unknown>,
  scm: string,
): string {
  if (SCM_TRACKERS.has(plugin)) return `scm:${scm}`;
  if (plugin === "git") return "local:git";
  const address = Object.values(settings).find(
    (value): value is string => typeof value === "string" && /^https?:\/\//.test(value),
  );
  const account = Object.entries(settings)
    .filter(([name]) => /secret|token|user|email|credential/i.test(name))
    .map(([name, value]) => `${name}=${String(value)}`)
    .sort()
    .join("&");
  // Hashed: it shows in metrics, which other organizations' people may read.
  const host = address === undefined ? "" : new URL(address).host;
  const hashed = createHash("sha256").update(`${host}\n${account}`).digest("hex").slice(0, 12);
  return `tracker:${plugin}:${hashed}`;
}
