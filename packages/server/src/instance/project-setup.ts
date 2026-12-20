import { randomBytes } from "node:crypto";
import type { GitMirror } from "@nightmill/git";
import type { Logger, RepoRef, ScmHost } from "@nightmill/sdk";
import { z } from "zod";
import { type InstanceConfig, modelsFor, type RawConfig } from "./config.js";
import { AUTONOMY, type Autonomy, PRESETS, type Preset, projectFiles } from "./presets.js";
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
  /** `github`: the repository's issues with the label `nightmill`; `git`: files in the repository. */
  tracker: z.enum(["github", "git"]),
  preset: z.enum(Object.keys(PRESETS) as [Preset, ...Preset[]]),
  autonomy: z.enum(Object.keys(AUTONOMY) as [Autonomy, ...Autonomy[]]),
  monthUsd: z.number().positive().max(1_000_000).optional(),
});
export type NewProject = z.infer<typeof NewProject>;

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
  readonly #options: {
    config: InstanceConfig;
    settings: SettingsStore;
    host: (name: string) => Promise<ScmHost>;
    mirror: GitMirror;
    logger: Logger;
  };

  constructor(options: ProjectSetupOptions) {
    this.#options = options;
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
        });
        const sha = await mirror.commitFiles(repo, {
          parent: base,
          files,
          message:
            "Let nightmill work on this repository\n\nProposed by nightmill's project setup.",
          author: AUTHOR,
        });
        // Never forced: a branch left from an earlier try stays, and this one gets another name.
        let pushed = head;
        try {
          await mirror.push(repo, await host.remote(repo), { sha, branch: head });
        } catch {
          pushed = `${head}-${randomBytes(3).toString("hex")}`;
          await mirror.push(repo, await host.remote(repo), { sha, branch: pushed });
        }
        const created = await host.openChangeRequest(repo, {
          head: pushed,
          base: branch,
          title: "Let nightmill work on this repository",
          body: [
            `This repository was added to nightmill as **${input.slug}**: ${PRESETS[input.preset]}; ${AUTONOMY[input.autonomy].toLowerCase()}.`,
            "",
            "`factory.yaml` says how nightmill works here. Change it in this pull request if you like; nightmill starts once it is merged.",
            input.tracker === "github"
              ? "Tickets are issues of this repository with the label `nightmill`, set by someone with write access. Create the label if it does not exist yet."
              : "Tickets are Markdown files under `.nightmill/tickets/`.",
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
      ...(input.tracker === "github" ? { tracker: { plugin: "github" } } : {}),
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

export interface ProjectSetupOptions {
  config: InstanceConfig;
  settings: SettingsStore;
  host: (name: string) => Promise<ScmHost>;
  mirror: GitMirror;
  logger: Logger;
}
