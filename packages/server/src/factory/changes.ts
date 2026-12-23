import {
  assessRisk,
  type ChangedFile,
  type Criterion,
  type DiffHunk,
  type Feedback,
  type FilePatch,
  parsePatch,
  quietReason,
  type RelatedChange,
  type Replay,
  RISK_LEVELS,
  type RiskLevel,
  type RiskReason,
  reviewName,
  riskRules,
  saysGenerated,
} from "@nightmill/core";
import { type GitMirror, recordingType } from "@nightmill/git";
import type { RepoRef } from "@nightmill/sdk";
import type { Pool } from "pg";
import { type ArchitectureDelta, isModelFile } from "../architecture/model.js";
import { architectureDelta, type ModelElsewhere } from "../architecture/read.js";
import type { Project } from "./projects.js";

/** A published state of the work. */
export interface Round {
  sha: string;
  stage: string;
  attempt: number;
  at: string;
}

export interface FileChange {
  path: string;
  from: string | null;
  added: number;
  deleted: number;
  removed: boolean;
  /** Why this file is risky, the most serious first. */
  risks: { level: RiskLevel; text: string }[];
  /** What one should know that the lines do not show. */
  notes: string[];
  binary: boolean;
  /** Why it is most likely not worth a look; null if it has to be seen. */
  quiet: string | null;
  hunks: DiffHunk[];
  /** Number of lines left out, because there are too many. */
  cut: number;
}

export interface Changes {
  /** What is shown: the work at this commit. */
  sha: string;
  /** The change request; null for a replay, which has none. */
  url: string | null;
  /** All published states, the current one last. */
  rounds: Round[];
  /** If set, only what is new since this commit. */
  since: string | null;
  /** The riskiest first, those that are not worth a look last. */
  files: FileChange[];
  /** What the agent review of this very state says. */
  review: {
    approved: boolean;
    feedback: Feedback[];
    criteria: Criterion[];
    /** From a stage that verifies the acceptance criteria, rather than an agent review. */
    verification?: true;
    /** From a built-in stage that checks one concern: its title. */
    check?: string;
  } | null;
  /** What the whole change does to the architecture model; null if it changes no model file. */
  architecture: ArchitectureDelta | null;
  /** Its pull requests in the project's other repositories, merged together with it. */
  related: RelatedChangesView[];
  /** What the latest run of each stage that records recorded, such as videos of its tests. */
  recordings: RecordingsView[];
}

/** The videos and pictures a run recorded, to be fetched one by one. */
export interface RecordingsView {
  run: string;
  stage: string;
  attempt: number;
  /** Whether the run failed: then they show how. */
  failed: boolean;
  at: string;
  files: { path: string; bytes: number; type: string }[];
}

/** There is nothing to show, for a reason that is worth telling. */
export class NoChangesError extends Error {}

const MAX_PATCH_BYTES = 20 * 1024 * 1024;
const MAX_LINES_PER_FILE = 2000;
const MAX_LINES = 20_000;
/** Longer lines are no code somebody reads, and slow down the browser. */
const MAX_LINE = 2000;
/** Small files are quicker looked at than looked up. */
const GENERATED_FROM_LINES = 30;

const EMPTY: FilePatch = { notes: [], binary: false, hunks: [] };

interface Published extends Round {
  url: string | null;
  base: string | null;
  related: RelatedChange[] | null;
}

/** A pull request of the ticket in another of the project's repositories, and what it changes. */
export interface RelatedChangesView {
  name: string;
  url: string;
  /** Its files, as those of the project's repository; empty if nightmill cannot tell. */
  files: FileChange[];
  /** If set, `files` are only what is new since this commit there; none if nothing is. */
  since: string | null;
}

/** Leaves out what is beyond `limit` lines, and says how many those are. */
function cutHunks(hunks: readonly DiffHunk[], limit: number) {
  let left = limit;
  let cut = 0;
  const kept: DiffHunk[] = [];
  for (const { title, lines } of hunks) {
    const some = lines.slice(0, Math.max(0, left)).map((line) => ({
      ...line,
      text: line.text.length > MAX_LINE ? `${line.text.slice(0, MAX_LINE)}…` : line.text,
    }));
    cut += lines.length - some.length;
    left -= some.length;
    if (some.length > 0) kept.push({ title, lines: some });
  }
  return { hunks: kept, cut, used: limit - Math.max(0, left) };
}

/**
 * The files of a change in `repo`, from `from` to `sha`, as a reviewer sees
 * them: riskiest first, quiet ones last, cut to what `budget` leaves. `all`
 * is the whole change from `base`, whose risk `reasons` are.
 */
async function fileChanges(
  mirror: GitMirror,
  repo: RepoRef,
  {
    base,
    from,
    sha,
    all,
    listed,
    reasons,
  }: {
    base: string;
    from: string;
    sha: string;
    all: readonly ChangedFile[];
    listed: readonly ChangedFile[];
    reasons: readonly RiskReason[];
  },
  budget: { left: number },
): Promise<FileChange[]> {
  const text = await mirror.patch(repo, from, sha, MAX_PATCH_BYTES);
  const patches = text === undefined ? undefined : parsePatch(text);
  if (patches !== undefined && patches.length !== listed.length) {
    throw new Error(`git lists ${listed.length} files, but shows ${patches.length}`);
  }

  const generated = async (file: ChangedFile) =>
    file.added + file.deleted >= GENERATED_FROM_LINES &&
    saysGenerated((await mirror.readFile(repo, base, file.from ?? file.path)) ?? "");
  // What came in from the default branch meanwhile is not this ticket's.
  const own = new Set(all.map(({ path }) => path));
  const files: FileChange[] = [];
  for (const [index, file] of listed.entries()) {
    if (from !== base && !own.has(file.path) && !file.removed) continue;

    const patch = patches?.[index] ?? EMPTY;
    const risks = reasons
      .filter(({ overall, paths }) => !overall && paths.includes(file.path))
      .map(({ level, text: why }) => ({ level, text: why }));
    const highRisk = risks.some(({ level }) => level === "high");
    const quiet =
      patches === undefined
        ? undefined
        : quietReason(file, patch, { highRisk, generated: !highRisk && (await generated(file)) });
    files.push({
      path: file.path,
      from: file.from ?? null,
      added: file.added,
      deleted: file.deleted,
      removed: file.removed ?? false,
      risks,
      notes: patch.notes,
      binary: patch.binary,
      quiet: quiet ?? null,
      hunks: patch.hunks,
      cut: patches === undefined ? file.added + file.deleted : 0,
    });
  }
  const level = ({ risks }: FileChange) => RISK_LEVELS.indexOf(risks[0]?.level ?? "low");
  files.sort((a, b) => Number(a.quiet !== null) - Number(b.quiet !== null) || level(b) - level(a));
  // In this order, so that what is left out is what matters least.
  for (const file of files) {
    if (file.cut > 0) continue;
    const { hunks, cut, used } = cutHunks(file.hunks, Math.min(budget.left, MAX_LINES_PER_FILE));
    Object.assign(file, { hunks, cut });
    budget.left -= used;
  }
  return files;
}

/** The work of a ticket for the person who reviews it; `since`: only what is new after that commit. */
export async function readChanges(
  { pool, mirror }: { pool: Pool; mirror: GitMirror },
  project: Project,
  ticketId: string,
  since?: string,
): Promise<Changes> {
  const { rows } = await pool.query<
    Omit<Published, "at"> & { at: Date; replay: Replay | null; labels: string[] }
  >(
    `select coalesce(e.payload->'event'->'change'->>'sha', r.result_commit) as sha,
       e.payload->'event'->'change'->>'url' as url, e.payload->'event'->'change'->>'base' as base,
       e.payload->'event'->'change'->'related' as related,
       e.stage, (e.payload->'event'->>'attempt')::int as attempt, e.created_at as at, t.replay, t.labels
     from ticket_events e
     join tickets t on t.id = e.ticket_id
     left join runs r on r.ticket_id = t.id and r.stage = e.stage
       and r.attempt = (e.payload->'event'->>'attempt')::int
     where e.ticket_id = $1 and t.project_id = $2 and e.type = 'change.published'
       and not e.payload ? 'ignored'
     order by e.id`,
    [ticketId, project.id],
  );
  const rounds = rows.filter(({ sha }) => sha !== null);
  const current = rounds.at(-1);
  if (current === undefined) throw new NoChangesError("there are no changes yet");
  if (since !== undefined && !rounds.slice(0, -1).some(({ sha }) => sha === since)) {
    throw new NoChangesError("there is no such earlier state");
  }

  const { repo, config, scm } = project;
  const { sha } = current;
  const gone = new NoChangesError("nightmill no longer has these commits");
  if (!(await mirror.hasCommit(repo, sha))) throw gone;
  let base = current.replay?.start ?? current.base;
  if (base === null) {
    // Published before nightmill kept it.
    const head = await mirror.head(repo, await scm.defaultBranch(repo));
    if (head === undefined) throw gone;
    base = await mirror.mergeBase(repo, head, sha);
  }
  for (const commit of [base, ...(since === undefined ? [] : [since])]) {
    if (!(await mirror.hasCommit(repo, commit))) throw gone;
  }

  // Risk is that of the whole change, also where only a part of it is shown.
  const all = await mirror.changedFiles(repo, base, sha);
  const { reasons } = assessRisk(all, riskRules(config), current.labels);
  const from = since ?? base;
  const listed = since === undefined ? all : await mirror.changedFiles(repo, since, sha);
  const budget = { left: MAX_LINES };
  const files = await fileChanges(mirror, repo, { base, from, sha, all, listed, reasons }, budget);

  // The agent review of this state, or a verification or built-in check of it, whichever came last.
  const reviews = await pool.query<{
    review: {
      approved: boolean;
      feedback: Feedback[];
      criteria?: Criterion[];
      verification?: true;
      check?: string;
    };
  }>(
    `select payload->'event'->'review' as review from ticket_events
     where ticket_id = $1 and type = 'run.succeeded' and payload->'event' ? 'review'
       and not payload ? 'ignored'
       and ((stage = $2 and (payload->'event'->>'attempt')::int = $3)
         or ((coalesce((payload->'event'->'review'->>'verification')::boolean, false)
             or payload->'event'->'review' ? 'check')
           and created_at >= $4))
     order by id desc limit 1`,
    [ticketId, reviewName(current.stage), current.attempt, current.at],
  );
  const review = reviews.rows[0]?.review;
  const then =
    since === undefined
      ? undefined
      : (rounds.find(({ sha: commit }) => commit === since)?.related ?? []);
  const elsewhere = await relatedChanges(mirror, project, current.related ?? [], then, budget);
  const recorded = await pool.query<{
    run: string;
    stage: string;
    attempt: number;
    status: string;
    at: Date;
    files: { path: string; bytes: number }[];
  }>(
    `select distinct on (stage) id as run, stage, attempt, status, created_at as at, recordings as files
     from runs where ticket_id = $1 and recordings is not null
     order by stage, created_at desc`,
    [ticketId],
  );
  const changed = [
    ...all.flatMap(({ path, from: was }) => (was === undefined ? [path] : [path, was])),
    ...elsewhere.changed,
  ];
  // The model is also that of the repositories the ticket did not change, as they are.
  const models = [...elsewhere.models];
  if (changed.some(isModelFile)) {
    for (const { name, repo: theirs, scm: host } of elsewhere.idle) {
      const head = await host
        .defaultBranch(theirs)
        .then((branch) => mirror.head(theirs, branch))
        .catch(() => undefined);
      if (head !== undefined) models.push({ name, repo: theirs, base: head, sha: head });
    }
  }
  return {
    sha,
    url: current.url,
    rounds: rounds.map(({ sha: commit, stage, attempt, at }) => ({
      sha: commit,
      stage,
      attempt,
      at: at.toISOString(),
    })),
    since: since ?? null,
    files,
    review: review === undefined ? null : { ...review, criteria: review.criteria ?? [] },
    related: elsewhere.views,
    recordings: recorded.rows
      .sort((a, b) => b.at.getTime() - a.at.getTime())
      .map(({ run, stage, attempt, status, at, files }) => ({
        run,
        stage,
        attempt,
        failed: status === "failed",
        at: at.toISOString(),
        files: files.flatMap(({ path, bytes }) => {
          const type = recordingType(path);
          return type === undefined ? [] : [{ path, bytes, type }];
        }),
      })),
    architecture: await architectureDelta(
      mirror,
      repo,
      base,
      sha,
      changed,
      config.architecture?.rules,
      models,
    ),
  };
}

/**
 * What each of the ticket's pull requests in the other repositories changes,
 * from where it started, or only what is new since their state in an earlier
 * round (`then`). Also where each of the project's other repositories is,
 * before and after the change, for the architecture model.
 */
async function relatedChanges(
  mirror: GitMirror,
  project: Project,
  related: readonly RelatedChange[],
  then: readonly RelatedChange[] | undefined,
  budget: { left: number },
): Promise<{
  views: RelatedChangesView[];
  models: ModelElsewhere[];
  changed: string[];
  /** The other repositories the ticket did not change. */
  idle: NonNullable<Project["related"]>;
}> {
  const idle: NonNullable<Project["related"]> = [];
  const views: RelatedChangesView[] = [];
  const models: ModelElsewhere[] = [];
  const changed: string[] = [];
  // One after the other: they share what is left of the lines to show.
  for (const where of project.related ?? []) {
    const change = related.find(({ name }) => name === where.name);
    let files: FileChange[] = [];
    let since: string | null = null;
    try {
      if (change === undefined || !(await mirror.hasCommit(where.repo, change.sha))) {
        // Where it is matters only for the model: looked up if that changes.
        idle.push(where);
        if (change !== undefined) views.push({ name: change.name, url: change.url, files, since });
        continue;
      }
      const head = await mirror.head(where.repo, await where.scm.defaultBranch(where.repo));
      const { sha } = change;
      if (head !== undefined) {
        const base = await mirror.mergeBase(where.repo, head, sha);
        const all = await mirror.changedFiles(where.repo, base, sha);
        models.push({ name: where.name, repo: where.repo, base, sha });
        changed.push(
          ...all.flatMap(({ path, from }) =>
            [path, ...(from === undefined ? [] : [from])].map((each) => `${where.name}:${each}`),
          ),
        );
        const earlier = then?.find(({ name }) => name === where.name)?.sha;
        const known = earlier !== undefined && (await mirror.hasCommit(where.repo, earlier));
        since = known ? earlier : null;
        const from = since ?? base;
        const listed =
          since === null
            ? all
            : since === sha
              ? []
              : await mirror.changedFiles(where.repo, from, sha);
        const { reasons } = assessRisk(all, riskRules(project.config), []);
        files = await fileChanges(
          mirror,
          where.repo,
          { base, from, sha, all, listed, reasons },
          budget,
        );
      }
    } catch {
      // The link is still there to look.
    }
    if (change !== undefined) views.push({ name: change.name, url: change.url, files, since });
  }
  // A repository the project no longer names: its pull request is still the ticket's.
  for (const { name, url } of related) {
    if (!views.some((view) => view.name === name))
      views.push({ name, url, files: [], since: null });
  }
  return { views, models, changed, idle };
}
