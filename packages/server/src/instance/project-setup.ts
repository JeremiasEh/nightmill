import { randomBytes } from "node:crypto";
import {
  describeCondition,
  type FactoryConfig,
  flowPicture,
  formatFactoryError,
  gateKindOf,
  parseFactoryYaml,
  pipelineFor,
} from "@nightmill/core";
import type { GitMirror } from "@nightmill/git";
import type { Logger, RepoRef, ScmHost } from "@nightmill/sdk";
import { JiraSettings } from "@nightmill/tracker-jira";
import { LinearSettings } from "@nightmill/tracker-linear";
import { parseDocument } from "yaml";
import { z } from "zod";
import type { ProjectSettingsView, ProjectsSettingsView } from "../api/types.js";
import {
  type InstanceConfig,
  modelsFor,
  OtherRepositories,
  type RawConfig,
  RoleRules,
} from "./config.js";
import { editFactory, type FactoryChange, FactoryEditError } from "./factory-edit.js";
import { AUTONOMY, type Autonomy, PRESETS, type Preset, projectFiles } from "./presets.js";
import { factoryOptions } from "./projects.js";
import type { SettingsStore } from "./settings.js";

/** Refused: why, for the person who tried. */
export class ProjectSetupError extends Error {
  constructor(
    message: string,
    readonly code: "invalid" | "conflict",
  ) {
    super(message);
  }
}

export interface RepositoryChoice {
  /** Name under `scm`. */
  scm: string;
  /** `<host>/<path>`, as `projects[].repository` takes it. */
  repository: string;
  private: boolean;
  /** The project that works on it already, if one does. */
  project: string | null;
}

export const NewProject = z.strictObject({
  repository: z.string().min(1).max(300),
  scm: z.string().min(1).max(50),
  slug: z
    .string()
    .regex(/^[a-z][a-z0-9]*(-[a-z0-9]+)*$/, "use lowercase letters, digits and dashes")
    .max(40),
  name: z.string().trim().max(100).optional(),
  /**
   * `issues`: the issues of the repository's GitHub or GitLab project (`github`
   * and `gitlab` say the same); `git`: files in the repository; `jira` and
   * `linear`: with `trackerWith`.
   */
  tracker: z.enum(["issues", "github", "gitlab", "git", "jira", "linear"]),
  /** The settings of `jira` or `linear`; their token is a secret of its own. */
  trackerWith: z.record(z.string(), z.unknown()).optional(),
  preset: z.enum(Object.keys(PRESETS) as [Preset, ...Preset[]]),
  autonomy: z.enum(Object.keys(AUTONOMY) as [Autonomy, ...Autonomy[]]),
  monthUsd: z.number().positive().max(1_000_000).optional(),
});
export type NewProject = z.infer<typeof NewProject>;

/** What can be changed of a project in the web interface: what nightmill keeps, not its `factory.yaml`. */
export const ProjectChange = z.strictObject({
  name: z.string().trim().max(100).nullable().optional(),
  /** Where its pipeline is in the repository; `null` or empty: `factory.yaml`. */
  factory: z
    .string()
    .trim()
    .max(200)
    .regex(/^(?!\/)(?!(.*\/)?\.\.(\/|$))\S*$/, "a path in the repository, such as ci/factory.yaml")
    .nullable()
    .optional(),
  /**
   * `git`: files in the repository; `issues`: the issues of its GitHub or
   * GitLab repository; `jira` and `linear`: with `trackerWith`, or the
   * settings it has if it is on that tracker already.
   */
  tracker: z.enum(["git", "issues", "jira", "linear"]).optional(),
  trackerWith: z.record(z.string(), z.unknown()).optional(),
  budget: z
    .strictObject({
      dayUsd: z.number().positive().max(1_000_000).optional(),
      monthUsd: z.number().positive().max(1_000_000).optional(),
    })
    .nullable()
    .optional(),
  /** Who gets which role in this project, besides their own; empty takes them away. */
  roles: RoleRules.optional(),
  /** All its other repositories, by a short name; empty takes them away. */
  repositories: OtherRepositories.optional(),
});
export type ProjectChange = z.infer<typeof ProjectChange>;

/** The trackers of issues that come with the code hosts: the host's name is the plugin's. */
const ISSUES = new Set(["github", "gitlab"]);

/** The trackers with settings of their own that the web interface sets, and their secret. */
const OWN_TRACKERS = {
  jira: { schema: JiraSettings, secret: "jira_api_token" },
  linear: { schema: LinearSettings, secret: "linear_api_key" },
} as const;
type OwnTracker = keyof typeof OWN_TRACKERS;

/**
 * The `tracker` entry of a project for what the web interface chose: none for
 * files in the repository, the default. Settings are checked as the plugin
 * will check them, and stored as given, without the defaults filled in.
 */
function trackerEntry(
  choice: "issues" | "git" | OwnTracker,
  given: Record<string, unknown> | undefined,
  scm: string,
): { plugin: string; with?: Record<string, unknown> } | undefined {
  if (choice === "git") return undefined;
  if (choice === "issues") {
    if (!ISSUES.has(scm)) {
      throw new ProjectSetupError("only repositories on GitHub or GitLab have issues", "invalid");
    }
    return { plugin: scm };
  }
  const settings = Object.fromEntries(
    Object.entries(given ?? {}).filter(([, value]) => value !== "" && value !== null),
  );
  const parsed = OWN_TRACKERS[choice].schema.safeParse(settings);
  if (!parsed.success) {
    throw new ProjectSetupError(
      parsed.error.issues
        .map((issue) => (issue.path.length > 0 ? `${issue.path.join(".")}: ` : "") + issue.message)
        .join("; "),
      "invalid",
    );
  }
  return { plugin: choice, with: settings };
}

/**
 * What the web interface shows of a tracker's settings: those of `jira` and
 * `linear`, which hold no secret. `false`, such as for a status nightmill
 * leaves alone, as the text `false`, which the form sends back as `false`.
 */
function shownSettings(plugin: string, settings: Record<string, unknown>) {
  if (!(plugin in OWN_TRACKERS)) return null;
  return Object.fromEntries(
    Object.entries(settings).flatMap(([key, value]) =>
      typeof value === "string" ? [[key, value]] : value === false ? [[key, "false"]] : [],
    ),
  ) as Record<string, string>;
}

/** The models the files start with where the company has none; a project can change them. */
const MODEL = "anthropic/claude-opus-5-5";
const RATER = "anthropic/claude-haiku-5-5";
/** The company's alias for the model that rates changes, if it has one. */
const FAST = "fast";
const AUTHOR = { name: "nightmill", email: "nightmill@users.noreply.github.com" };

/**
 * Adds a project from the web interface: proposes its `factory.yaml` as a
 * pull request, and adds it to the stored settings. It works once the pull
 * request is merged, because a project's pipeline comes from its default branch.
 */
export class ProjectSetup {
  readonly #options: ProjectSetupOptions;

  constructor(options: ProjectSetupOptions) {
    this.#options = options;
  }

  /** The projects, with what nightmill keeps of them and the pipeline of each. */
  async overview(): Promise<ProjectsSettingsView> {
    const { config, settings, pipeline } = this.#options;
    const current = await settings.load();
    const projects = await Promise.all(
      config.projects.map(async (project): Promise<ProjectSettingsView> => {
        const scm = project.scm ?? Object.keys(config.scm)[0] ?? "";
        let factory: FactoryConfig | undefined;
        let problem: string | null = null;
        try {
          factory = await pipeline?.(project.slug);
        } catch (error) {
          problem = error instanceof Error ? error.message : String(error);
        }
        return {
          slug: project.slug,
          name: project.name ?? null,
          repository: project.repository,
          url: `https://${project.repository}`,
          scm,
          repositories: Object.entries(project.repositories).map(([name, other]) => ({
            name,
            repository: other.repository,
            url: `https://${other.repository}`,
            scm: other.scm !== undefined && other.scm !== scm ? other.scm : null,
            write: other.write === true,
            hidden: other.hidden === true,
          })),
          tracker: {
            plugin: project.tracker.plugin,
            settings: Object.keys(project.tracker.with).length > 0,
            issues: ISSUES.has(scm) ? scm : null,
            with: shownSettings(project.tracker.plugin, project.tracker.with),
          },
          factory: project.factory,
          budget: project.budget ?? null,
          roles: project.roles ?? {},
          pipeline: factory === undefined ? null : pipelineView(factory),
          problem,
        };
      }),
    );
    return {
      projects,
      changeable: !current.locked && current.sources.projects !== "file",
      source: current.sources.projects,
    };
  }

  /** Changes what nightmill keeps of a project: a new version of the settings, and a restart. */
  async update(
    slug: string,
    change: ProjectChange,
    author: { id?: string; name: string },
  ): Promise<void> {
    const { config, settings, logger } = this.#options;
    const current = await settings.load();
    if (current.locked || current.sources.projects === "file") {
      throw new ProjectSetupError("nightmill.yaml sets the projects: change it there", "conflict");
    }
    const latest = await settings.latest();
    const stored: RawConfig = { ...(latest?.document ?? {}) };
    const projects = (Array.isArray(stored.projects) ? stored.projects : []) as Record<
      string,
      unknown
    >[];
    const index = projects.findIndex((project) => project.slug === slug);
    const configured = config.projects.find((project) => project.slug === slug);
    if (index < 0 || configured === undefined) {
      throw new ProjectSetupError(`there is no project ${slug}`, "invalid");
    }
    const next: Record<string, unknown> = { ...projects[index] };
    if (change.name !== undefined) {
      if (change.name === null || change.name === "") delete next.name;
      else next.name = change.name;
    }
    if (change.factory !== undefined) {
      if (change.factory === null || change.factory === "" || change.factory === "factory.yaml") {
        delete next.factory;
      } else next.factory = change.factory;
    }
    if (change.tracker !== undefined) {
      const scm = configured.scm ?? Object.keys(config.scm)[0] ?? "";
      // As stored, which may be newer than what this server started with.
      const now = (next.tracker as { plugin?: unknown } | undefined)?.plugin ?? "git";
      const same = now === (change.tracker === "issues" ? scm : change.tracker);
      // Settings of the same tracker stay unless new ones are given, such as a label of its own.
      if (!same || change.trackerWith !== undefined) {
        const entry = trackerEntry(change.tracker, change.trackerWith, scm);
        if (entry === undefined) delete next.tracker;
        else next.tracker = entry;
      }
    } else if (change.trackerWith !== undefined) {
      throw new ProjectSetupError("say which tracker the settings are for", "invalid");
    }
    if (change.budget !== undefined) {
      const { dayUsd, monthUsd } = change.budget ?? {};
      if (dayUsd === undefined && monthUsd === undefined) delete next.budget;
      else next.budget = { ...(dayUsd && { dayUsd }), ...(monthUsd && { monthUsd }) };
    }
    if (change.roles !== undefined) {
      const roles = Object.fromEntries(
        Object.entries(change.roles).filter(([, rules]) => rules.length > 0),
      );
      if (Object.keys(roles).length === 0) delete next.roles;
      else next.roles = roles;
    }
    if (change.repositories !== undefined) {
      const entries = Object.entries(change.repositories);
      const own = configured.scm ?? Object.keys(config.scm)[0];
      if (entries.length === 0) delete next.repositories;
      else {
        next.repositories = Object.fromEntries(
          entries.map(([name, { repository, scm, write, hidden }]) => [
            name,
            {
              repository,
              ...(scm !== undefined && scm !== own && { scm }),
              ...(write && { write }),
              ...(hidden && { hidden }),
            },
          ]),
        );
      }
    }
    const changed = [...projects];
    changed[index] = next;
    await settings.write({
      base: latest?.version ?? 0,
      document: { ...stored, projects: changed },
      author,
      comment: `project ${slug} changed`,
    });
    logger.info("project changed", { project: slug });
  }

  /**
   * Takes a project out of nightmill: it works on it no more. What it did
   * stays, its tickets, runs and costs, and continues if it is added again.
   * The repository is left as it is.
   */
  async remove(slug: string, author: { id?: string; name: string }): Promise<void> {
    const { settings, logger } = this.#options;
    const current = await settings.load();
    if (current.locked || current.sources.projects === "file") {
      throw new ProjectSetupError("nightmill.yaml sets the projects: change it there", "conflict");
    }
    const latest = await settings.latest();
    const stored: RawConfig = { ...(latest?.document ?? {}) };
    const projects = (Array.isArray(stored.projects) ? stored.projects : []) as Record<
      string,
      unknown
    >[];
    if (!projects.some((project) => project.slug === slug)) {
      throw new ProjectSetupError(`there is no project ${slug}`, "invalid");
    }
    const document: RawConfig = {
      ...stored,
      projects: projects.filter((project) => project.slug !== slug),
    };
    // Project groups name only projects there are.
    const policies = stored.policies as
      | { groups?: Record<string, { projects?: unknown }> }
      | undefined;
    if (policies?.groups !== undefined) {
      document.policies = {
        ...policies,
        groups: Object.fromEntries(
          Object.entries(policies.groups).map(([name, group]) => [
            name,
            Array.isArray(group.projects)
              ? { ...group, projects: group.projects.filter((each) => each !== slug) }
              : group,
          ]),
        ),
      };
    }
    await settings.write({
      base: latest?.version ?? 0,
      document,
      author,
      comment: `project ${slug} removed`,
    });
    logger.info("project removed", { project: slug });
  }

  /**
   * Proposes a change of a project's `factory.yaml` as a pull request: the
   * file is in the repository, and changes there once it is merged.
   */
  /** Its `factory.yaml` as its default branch has it now, and where that is. */
  async #factoryFile(slug: string) {
    const { config, mirror } = this.#options;
    const project = config.projects.find((each) => each.slug === slug);
    if (project === undefined)
      throw new ProjectSetupError(`there is no project ${slug}`, "invalid");
    const [domain, ...rest] = project.repository.split("/");
    const repo: RepoRef = { host: domain as string, path: rest.join("/") };
    const host = await this.#options.host(project.scm ?? Object.keys(config.scm)[0] ?? "");
    await mirror.sync(repo, await host.remote(repo));
    const branch = await host.defaultBranch(repo);
    const base = await mirror.head(repo, branch);
    const text =
      base === undefined ? undefined : await mirror.readFile(repo, base, project.factory);
    if (base === undefined || text === undefined) {
      throw new ProjectSetupError(
        `${project.factory} is not on ${branch} yet: merge its pull request first`,
        "conflict",
      );
    }
    return { project, repo, host, branch, base, text };
  }

  /**
   * Its own flow as `factory.yaml` writes it, to change in the editor: its
   * `stages` and `edges`, and the flow it takes instead, if it names one.
   */
  async ownFlow(slug: string): Promise<{
    stages: Record<string, Record<string, unknown>>;
    edges: unknown[] | null;
    takes: string | null;
  }> {
    const { text } = await this.#factoryFile(slug);
    const doc = parseDocument(text);
    if (doc.errors.length > 0) {
      throw new ProjectSetupError("factory.yaml cannot be read: fix it first", "invalid");
    }
    const { stages, edges, flows } = (doc.toJS() ?? {}) as {
      stages?: unknown;
      edges?: unknown;
      flows?: { default?: unknown };
    };
    const own = (value: unknown): value is Record<string, Record<string, unknown>> =>
      typeof value === "object" &&
      value !== null &&
      !Array.isArray(value) &&
      Object.values(value).every(
        (stage) => typeof stage === "object" && stage !== null && !Array.isArray(stage),
      );
    const takes = flows?.default;
    return {
      stages: own(stages) ? stages : {},
      edges: Array.isArray(edges) ? edges : null,
      takes: typeof takes === "string" && takes !== "own" ? takes : null,
    };
  }

  async proposeFactory(
    slug: string,
    change: FactoryChange,
    author: { id?: string; name: string },
  ): Promise<{ pullRequest: string; changes: string[] }> {
    const { config, mirror, logger } = this.#options;
    const { project, repo, host, branch, base, text } = await this.#factoryFile(slug);
    let edited: { text: string; changes: string[] };
    try {
      edited = editFactory(text, change);
    } catch (error) {
      if (error instanceof FactoryEditError) throw new ProjectSetupError(error.message, "invalid");
      throw error;
    }
    if (edited.changes.length === 0) {
      throw new ProjectSetupError("nothing would change", "invalid");
    }
    // As nightmill will read it: a change that would not work is not proposed.
    const parsed = parseFactoryYaml(edited.text, factoryOptions(config, slug));
    if (!parsed.ok) {
      throw new ProjectSetupError(
        parsed.errors.map((error) => formatFactoryError(error, project.factory)).join("; "),
        "invalid",
      );
    }
    const sha = await mirror.commitFiles(repo, {
      parent: base,
      files: { [project.factory]: edited.text },
      message: `Change how nightmill works here\n\n${edited.changes.map((each) => `- ${each}`).join("\n")}\n\nProposed in nightmill by ${author.name}.`,
      author: AUTHOR,
    });
    const pushed = await this.#push(repo, host, sha, `nightmill/factory-${slug}`);
    const created = await host.openChangeRequest(repo, {
      head: pushed,
      base: branch,
      title: "Change how nightmill works here",
      body: [
        `${author.name} proposes in nightmill to change \`${project.factory}\`:`,
        "",
        ...edited.changes.map((each) => `- ${each}`),
        "",
        "It takes effect once this pull request is merged.",
      ].join("\n"),
    });
    logger.info("factory.yaml change proposed", { project: slug, pullRequest: created.url });
    return { pullRequest: created.url, changes: edited.changes };
  }

  /** Never forced: a branch left from an earlier try stays, and this one gets another name. */
  async #push(repo: RepoRef, host: ScmHost, sha: string, branch: string): Promise<string> {
    const { mirror } = this.#options;
    try {
      await mirror.push(repo, await host.remote(repo), { sha, branch });
      return branch;
    } catch {
      const other = `${branch}-${randomBytes(3).toString("hex")}`;
      await mirror.push(repo, await host.remote(repo), { sha, branch: other });
      return other;
    }
  }

  /** The repositories the code hosts let nightmill work on. */
  async repositories(): Promise<RepositoryChoice[]> {
    const { config } = this.#options;
    const taken = new Map(config.projects.map((project) => [project.repository, project.slug]));
    const choices: RepositoryChoice[] = [];
    for (const [name, settings] of Object.entries(config.scm)) {
      const host = await this.#options.host(name);
      if (host.listRepositories === undefined) continue;
      const domain = typeof settings.host === "string" ? settings.host : "github.com";
      for (const listed of await host.listRepositories()) {
        const repository = `${domain}/${listed.path}`;
        choices.push({
          scm: name,
          repository,
          private: listed.private,
          project: taken.get(repository) ?? null,
        });
      }
    }
    return choices;
  }

  async create(
    input: NewProject,
    author: { id?: string; name: string },
  ): Promise<{ slug: string; pullRequest: string | null }> {
    const { config, settings, mirror, logger } = this.#options;
    const current = await settings.load();
    if (current.locked || current.sources.projects === "file") {
      throw new ProjectSetupError("nightmill.yaml sets the projects: add it there", "conflict");
    }
    if (config.projects.some((project) => project.slug === input.slug)) {
      throw new ProjectSetupError(`there is a project ${input.slug} already`, "invalid");
    }
    if (config.projects.some((project) => project.repository === input.repository)) {
      throw new ProjectSetupError("a project works on this repository already", "invalid");
    }
    const offered = await this.repositories();
    const choice = offered.find(
      (each) => each.scm === input.scm && each.repository === input.repository,
    );
    if (choice === undefined) {
      throw new ProjectSetupError(
        "nightmill cannot reach this repository: install the app on it",
        "invalid",
      );
    }
    if (input.tracker === "github" && input.scm !== "github") {
      throw new ProjectSetupError("GitHub issues need a repository on GitHub", "invalid");
    }
    if (input.tracker === "gitlab" && input.scm !== "gitlab") {
      throw new ProjectSetupError("GitLab issues need a repository on GitLab", "invalid");
    }
    const tracker = trackerEntry(
      input.tracker === "github" || input.tracker === "gitlab" ? "issues" : input.tracker,
      input.trackerWith,
      input.scm,
    );
    // The one that does the work; usually there is only one.
    const agent = "developer" in config.agents ? "developer" : Object.keys(config.agents)[0];
    if (agent === undefined) {
      throw new ProjectSetupError("there is no agent under `agents` to do the work", "conflict");
    }

    const [domain, ...rest] = input.repository.split("/");
    const repo: RepoRef = { host: domain as string, path: rest.join("/") };
    const host = await this.#options.host(input.scm);
    const remote = await host.remote(repo);
    await mirror.sync(repo, remote);
    const branch = await host.defaultBranch(repo);
    const base = await mirror.head(repo, branch);
    if (base === undefined)
      throw new ProjectSetupError(`the repository has no branch ${branch}`, "invalid");

    let pullRequest: string | null = null;
    if ((await mirror.readFile(repo, base, "factory.yaml")) === undefined) {
      const head = `nightmill/setup-${input.slug}`;
      const open = await host.findChangeRequest(repo, head);
      if (open !== undefined && open.state === "open") {
        pullRequest = open.url;
      } else {
        // With the company's models, the project follows them: none of its own.
        const { aliases } = modelsFor(config, input.slug);
        const company = aliases.default !== undefined;
        const files = projectFiles({
          preset: input.preset,
          autonomy: input.autonomy,
          agent,
          ...(company ? {} : { model: MODEL }),
          ...(company ? (aliases[FAST] !== undefined ? { rater: FAST } : {}) : { rater: RATER }),
          flowPolicy: factoryOptions(config, input.slug).flowPolicy,
        });
        const sha = await mirror.commitFiles(repo, {
          parent: base,
          files,
          message:
            "Let nightmill work on this repository\n\nProposed by nightmill's project setup.",
          author: AUTHOR,
        });
        const pushed = await this.#push(repo, host, sha, head);
        const created = await host.openChangeRequest(repo, {
          head: pushed,
          base: branch,
          title: "Let nightmill work on this repository",
          body: [
            `This repository was added to nightmill as **${input.slug}**: ${PRESETS[input.preset]}; ${AUTONOMY[input.autonomy].toLowerCase()}.`,
            "",
            "`factory.yaml` says how nightmill works here. Change it in this pull request if you like; nightmill starts once it is merged.",
            ticketsText(tracker),
          ].join("\n"),
        });
        pullRequest = created.url;
      }
    }

    const latest = await settings.latest();
    const stored: RawConfig = { ...(latest?.document ?? {}) };
    const projects = Array.isArray(stored.projects) ? [...stored.projects] : [];
    projects.push({
      slug: input.slug,
      ...(input.name ? { name: input.name } : {}),
      repository: input.repository,
      ...(Object.keys(config.scm).length > 1 ? { scm: input.scm } : {}),
      ...(tracker === undefined ? {} : { tracker }),
      ...(input.monthUsd === undefined ? {} : { budget: { monthUsd: input.monthUsd } }),
    });
    await settings.write({
      base: latest?.version ?? 0,
      document: { ...stored, projects },
      author,
      comment: `project ${input.slug} added`,
    });
    logger.info("project added", { project: input.slug, pullRequest });
    return { slug: input.slug, pullRequest };
  }
}

/** Where its tickets come from, for the pull request that adds a project. */
function ticketsText(tracker: { plugin: string; with?: Record<string, unknown> } | undefined) {
  const label = `\`${String(tracker?.with?.label ?? "nightmill")}\``;
  switch (tracker?.plugin) {
    case undefined:
      return "Tickets are Markdown files under `.nightmill/tickets/`.";
    case "jira":
      return `Tickets are issues of the Jira project ${String(tracker.with?.project)} with the label ${label}, set by a person.`;
    case "linear":
      return `Tickets are issues of the Linear team ${String(tracker.with?.team)} with the label ${label}, set by a person.`;
    default:
      return "Tickets are issues of this repository with the label `nightmill`, set by someone with write access. Create the label if it does not exist yet.";
  }
}

/** A project's pipeline, as people read it. */
function pipelineView(factory: FactoryConfig): NonNullable<ProjectSettingsView["pipeline"]> {
  return {
    stages: factory.stages
      .filter((stage) => stage.kind !== "command")
      .map((stage) => ({
        name: stage.name,
        kind: stage.kind,
        gate: "gate" in stage ? stage.gate.mode : null,
        approvers: "gate" in stage ? stage.gate.approvers : [],
        gateKind: gateKindOf(stage),
        from: stage.from ?? null,
        agent: stage.kind === "agent" || stage.kind === "review" ? (stage.agent ?? null) : null,
        model: stage.kind === "agent" || stage.kind === "review" ? (stage.model ?? null) : null,
        environments:
          stage.kind === "deploy"
            ? stage.environments.map(({ name, gate }) => ({ name, gate: gate.mode }))
            : [],
      })),
    autoApprove: factory.risk?.autoApprove ?? null,
    autoMerge: factory.risk?.autoMerge ?? false,
    pullRequest: {
      failedChecks: factory.pullRequest?.failedChecks === true,
      comments: factory.pullRequest?.comments === true,
    },
    tasks: factory.tasks.map(({ name }) => name),
    flow: factory.flowRef ?? null,
    flowRules: (factory.flowRules ?? []).map(({ flow, when }) => {
      const pipeline = pipelineFor(factory, flow);
      return {
        flow,
        when: describeCondition(when),
        picture: pipeline === undefined ? null : flowPicture(pipeline),
      };
    }),
    picture: flowPicture(factory),
    readinessTask: factory.tasks.some(({ on }) => on.type === "readiness"),
    limited: factory.limited ?? [],
  };
}

export interface ProjectSetupOptions {
  config: InstanceConfig;
  settings: SettingsStore;
  /** A project's pipeline as nightmill read it last; throws why it cannot. */
  pipeline?: (slug: string) => Promise<FactoryConfig>;
  host: (name: string) => Promise<ScmHost>;
  mirror: GitMirror;
  logger: Logger;
}
