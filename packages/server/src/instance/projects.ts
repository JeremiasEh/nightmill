import { claudeCodePlugin } from "@nightmill/agent-claude-code";
import { formatFactoryError, parseFactoryYaml } from "@nightmill/core";
import type { GitMirror } from "@nightmill/git";
import githubPlugin from "@nightmill/scm-github";
import {
  type AgentRuntime,
  fileSecrets,
  type Logger,
  type PluginContext,
  PluginRegistry,
  type RepoRef,
  type ScmHost,
  type Tracker,
} from "@nightmill/sdk";
import { gitTrackerPlugin } from "@nightmill/tracker-git";
import type { Pool } from "pg";
import type { Project, Projects } from "../factory/projects.js";
import { checkOffer, repoPath } from "../factory/resolve.js";
import type { InstanceConfig, ProjectConfig } from "./config.js";
import { DigestSettings, DigestTracker } from "./digest.js";

/** The plugins that come with nightmill. */
export function builtinPlugins(): PluginRegistry {
  const plugins = new PluginRegistry();
  plugins.register(claudeCodePlugin);
  plugins.register(githubPlugin);
  plugins.register(gitTrackerPlugin);
  return plugins;
}

export interface ConfiguredProjectsOptions {
  config: InstanceConfig;
  pool: Pool;
  mirror: GitMirror;
  logger: Logger;
  plugins?: PluginRegistry;
}

const ORGANIZATION = "default";

/**
 * The projects of `nightmill.yaml`. Each one's `factory.yaml` is read from
 * the default branch of its repository: a change to the pipeline takes effect
 * once it is merged, and never from a run's branch.
 */
export class ConfiguredProjects implements Projects {
  readonly #options: ConfiguredProjectsOptions;
  readonly #plugins: PluginRegistry;
  readonly #scm = new Map<string, Promise<ScmHost>>();
  #agents: Promise<Map<string, AgentRuntime>> | undefined;
  /** Project id → its configuration. */
  readonly #entries = new Map<string, { orgId: string; project: ProjectConfig }>();
  /** The last good version of each project. */
  readonly #loaded = new Map<string, Project>();

  constructor(options: ConfiguredProjectsOptions) {
    this.#options = options;
    this.#plugins = options.plugins ?? builtinPlugins();
  }

  #context(plugin: string): PluginContext {
    return {
      logger: this.#options.logger,
      secret: fileSecrets(this.#options.config.secretsDirectory, plugin),
    };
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

  async #createAgents(): Promise<Map<string, AgentRuntime>> {
    const agents = new Map<string, AgentRuntime>();
    for (const [name, agent] of Object.entries(this.#options.config.agents)) {
      const plugin = this.#plugins.get("agent-runtime", agent.plugin);
      // The deployment builds the Claude Code image and passes its id.
      const image = process.env.NIGHTMILL_CLAUDE_CODE_IMAGE;
      const settings =
        agent.plugin === "claude-code" && image ? { image, ...agent.with } : agent.with;
      agents.set(name, await plugin.create(settings, this.#context(agent.plugin)));
    }
    return agents;
  }

  /** The agent with this name, if it is (still) configured. */
  async agent(name: string): Promise<AgentRuntime | undefined> {
    this.#agents ??= this.#createAgents();
    return (await this.#agents).get(name);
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

  async #tracker(project: ProjectConfig, repository: string, branch: string): Promise<Tracker> {
    const { plugin: name, with: settings } = project.tracker;
    // Not a plugin: it reads nightmill's own records, which plugins must not.
    if (name === "digest") return this.#digest(project);
    return this.#plugins
      .get("tracker", name)
      .create(
        name === "git" ? { repository, ref: `refs/heads/${branch}`, ...settings } : settings,
        this.#context(name),
      );
  }

  #digest(project: ProjectConfig): Tracker {
    const parsed = DigestSettings.safeParse(project.tracker.with);
    if (!parsed.success) {
      const problems = parsed.error.issues.map(
        (issue) => `${issue.path.join(".")}: ${issue.message}`,
      );
      throw new Error(`the digest tracker's settings: ${problems.join("; ")}`);
    }
    const sources = parsed.data.of.map((slug) => {
      const id = this.slugs().get(slug);
      if (id === undefined) throw new Error(`the digest tracker: there is no project ${slug}`);
      if (slug === project.slug) throw new Error("a digest cannot be about its own project");
      return { slug, id };
    });
    const { pool, mirror } = this.#options;
    return new DigestTracker({
      settings: parsed.data,
      pool,
      sources: () =>
        Promise.all(
          sources.map(async ({ slug, id }) => {
            const { repo, scm } = await this.get(id);
            const head = await mirror.head(repo, await scm.defaultBranch(repo));
            return {
              slug,
              id,
              commits: async (period) =>
                head === undefined ? [] : mirror.commitsBetween(repo, head, period),
            };
          }),
        ),
    });
  }

  /** Reads a project. With `sync: false`, from the git copy as it is. */
  async load(projectId: string, options: { sync?: boolean } = {}): Promise<Project> {
    const entry = this.#entries.get(projectId);
    if (entry === undefined) throw new Error(`project ${projectId} is not configured`);
    const { config, mirror } = this.#options;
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
    const factory = parseFactoryYaml(text);
    if (!factory.ok) {
      throw new Error(factory.errors.map((e) => formatFactoryError(e, project.factory)).join("; "));
    }
    const { networks, approvers } = config;
    const problems = checkOffer(factory.config, {
      agents: [...agents.keys()],
      networks,
      approvers,
    });
    if (problems.length > 0) throw new Error(`${project.factory}: ${problems.join("; ")}`);

    const { sandbox } = factory.config;
    if (sandbox !== undefined) {
      const dockerfile = repoPath(sandbox.dockerfile);
      if (!(await mirror.files(repo, commit)).includes(dockerfile))
        throw new Error(`${project.factory}: sandbox: ${dockerfile} does not exist on ${branch}`);
    }

    const tracker = await this.#tracker(project, mirror.directory(repo), branch);
    const loaded: Project = {
      id: projectId,
      orgId,
      config: factory.config,
      repo,
      scm,
      tracker,
      trackerName: project.tracker.plugin,
      networks,
      approvers,
      ...(project.budget === undefined ? {} : { budget: project.budget }),
      agent: (name) => {
        const agent = agents.get(name);
        if (agent === undefined) throw new Error(`no agent \`${name}\` is configured`);
        return agent;
      },
    };
    this.#loaded.set(projectId, loaded);
    return loaded;
  }
}
