import type { GitMirror } from "@nightmill/git";
import type { RepoRef } from "@nightmill/sdk";
import type { Pool } from "pg";
import type { Project } from "./projects.js";

/**
 * Change failures: merged changes that failed after the merge. nightmill finds
 * reverts on the target branch by itself; people report the rest, such as an
 * incident or a fix that had to follow. An administrator may dismiss one that
 * was none; it then stays, dismissed, so that it is not found again.
 */

/** A merged ticket's change requests, to recognise a revert of them. */
export interface MergedChange {
  ticketId: string;
  orgId: string;
  /** In each repository: `""` for the project's own, else the name of one of its others. */
  requests: { repository: string; id: string; url: string; sha: string; branch?: string }[];
}

export interface Commit {
  sha: string;
  parents: string[];
  message: string;
}

export interface FoundRevert {
  ticketId: string;
  orgId: string;
  /** The commit that reverts it. */
  commit: string;
  subject: string;
}

/** Commits named by `This reverts commit <sha>`, as `git revert` writes them; full ids only. */
export function revertedCommits(message: string): string[] {
  return [...message.matchAll(/This reverts commit ([0-9a-f]{64}|[0-9a-f]{40})\b/g)].map(
    (match) => match[1] as string,
  );
}

const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * Whether the reverted commit is the change request's work: its last commit,
 * the merge commit that brought it in (a parent is its last commit), or a
 * squashed or merge commit whose message names it, as code hosts write them:
 * its address, `(#12)`, `pull request #12`, `!12`, or its branch.
 */
export function isTheRequest(
  reverted: Commit,
  request: { id: string; url: string; sha: string; branch?: string | undefined },
): boolean {
  if (reverted.sha === request.sha || reverted.parents.includes(request.sha)) return true;
  const message = reverted.message;
  if (request.url !== "" && message.includes(request.url)) return true;
  if (/^\d+$/.test(request.id)) {
    const id = request.id;
    // GitHub's squash `Title (#12)` and merge `Merge pull request #12`, Bitbucket's
    // `(pull request #12)`, GitLab's `See merge request group/project!12`.
    if (new RegExp(`\\(#${id}\\)|pull request #${id}(?!\\d)|[\\w./-]!${id}(?!\\d)`).test(message)) {
      return true;
    }
  }
  if (request.branch !== undefined && request.branch !== "") {
    const branch = new RegExp(`(^|[\\s/:'"(])${escapeRegExp(request.branch)}($|[\\s'")])`, "m");
    if (branch.test(message)) return true;
  }
  return false;
}

/**
 * The reverts among `commits` (of one repository's default branch) of the
 * merged changes given: each ticket once, with the first revert found.
 */
export async function findReverts(
  commits: readonly Commit[],
  repository: string,
  merged: readonly MergedChange[],
  lookup: (sha: string) => Promise<Commit | undefined>,
): Promise<FoundRevert[]> {
  const found = new Map<string, FoundRevert>();
  for (const commit of commits) {
    for (const sha of revertedCommits(commit.message)) {
      const reverted = await lookup(sha);
      // A revert of a revert brings the change back: that is no failure of it.
      if (reverted === undefined || revertedCommits(reverted.message).length > 0) continue;
      for (const change of merged) {
        if (found.has(change.ticketId)) continue;
        const hit = change.requests.some(
          (request) => request.repository === repository && isTheRequest(reverted, request),
        );
        if (hit) {
          found.set(change.ticketId, {
            ticketId: change.ticketId,
            orgId: change.orgId,
            commit: commit.sha,
            subject: (commit.message.split("\n")[0] ?? "").slice(0, 200),
          });
        }
      }
    }
  }
  return [...found.values()];
}

/** Merged changes of the project's tickets from the last 180 days that have no failure yet. */
export async function mergedChanges(pool: Pool, projectId: string): Promise<MergedChange[]> {
  const { rows } = await pool.query<{
    id: string;
    org_id: string;
    change: {
      id: string;
      url: string;
      sha: string;
      branch?: string;
      related?: { name: string; id: string; url: string; sha: string }[];
    } | null;
  }>(
    `select t.id, t.org_id,
       (select e.payload->'event'->'change' from ticket_events e
        where e.ticket_id = t.id and e.type = 'change.published' and e.payload->'event' ? 'change'
        order by e.created_at desc, e.id desc limit 1) as change
     from tickets t
     where t.project_id = $1 and t.replay is null
       and exists (select 1 from ticket_events m where m.ticket_id = t.id
         and m.type = 'change.merged' and not m.payload ? 'ignored'
         and m.created_at > now() - interval '180 days')
       and not exists (select 1 from change_failures f where f.ticket_id = t.id)`,
    [projectId],
  );
  return rows.flatMap(({ id, org_id, change }) =>
    change === null
      ? []
      : [
          {
            ticketId: id,
            orgId: org_id,
            requests: [
              {
                repository: "",
                id: change.id,
                url: change.url,
                sha: change.sha,
                ...(change.branch !== undefined && { branch: change.branch }),
              },
              ...(change.related ?? []).map((related) => ({
                repository: related.name,
                id: related.id,
                url: related.url,
                sha: related.sha,
                ...(change.branch !== undefined && { branch: change.branch }),
              })),
            ],
          },
        ],
  );
}

/** At most this many commits are looked at in one go, and on a repository seen the first time. */
const FIRST_LOOK = 300;
const AT_MOST = 2000;

/**
 * Looks for reverts of the project's merged changes on the default branches
 * of its repositories, since it last looked, and records them. The mirrors
 * are fetched first. Returns what it found.
 */
export async function scanReverts(
  pool: Pool,
  mirror: GitMirror,
  project: Project,
): Promise<FoundRevert[]> {
  const merged = await mergedChanges(pool, project.id);
  const repositories: { name: string; repo: RepoRef; scm: Project["scm"] }[] = [
    { name: "", repo: project.repo, scm: project.scm },
    ...(project.related ?? []).filter((related) => related.write === true),
  ];
  const found: FoundRevert[] = [];
  for (const { name, repo, scm } of repositories) {
    const key = `${repo.host}/${repo.path}`;
    await mirror.sync(repo, await scm.remote(repo));
    const branch = await scm.defaultBranch(repo);
    const head = await mirror.head(repo, branch);
    if (head === undefined) continue;
    const { rows } = await pool.query<{ sha: string }>(
      "select sha from revert_scans where repository = $1",
      [key],
    );
    const since = rows[0]?.sha;
    if (since === head) continue;
    const known =
      since !== undefined &&
      (await mirror.hasCommit(repo, since)) &&
      (await mirror.isAncestor(repo, since, head));
    const commits = await mirror.commits(
      repo,
      head,
      known ? { from: since, max: AT_MOST } : { max: FIRST_LOOK },
    );
    const mine = merged.filter(({ ticketId }) => !found.some((f) => f.ticketId === ticketId));
    const reverts =
      mine.length === 0
        ? []
        : await findReverts(commits, name, mine, async (sha) =>
            (await mirror.hasCommit(repo, sha))
              ? (await mirror.commits(repo, sha, { max: 1 }))[0]
              : undefined,
          );
    for (const revert of reverts) {
      const inserted = await pool.query(
        `insert into change_failures (ticket_id, org_id, source, commit, repository, reason)
         values ($1, $2, 'revert', $3, $4, $5) on conflict do nothing returning ticket_id`,
        [
          revert.ticketId,
          revert.orgId,
          revert.commit,
          name,
          `Reverted on ${branch} by ${revert.commit.slice(0, 12)}: ${revert.subject}`,
        ],
      );
      if (inserted.rows.length > 0) found.push(revert);
    }
    await pool.query(
      `insert into revert_scans (repository, sha) values ($1, $2)
       on conflict (repository) do update set sha = excluded.sha, updated_at = now()`,
      [key, head],
    );
  }
  return found;
}

export class FailureRefused extends Error {}

/** A person reports that the ticket's merged change failed. */
export async function reportFailure(
  pool: Pool,
  report: { ticketId: string; userId: string; reason: string },
): Promise<void> {
  const merged = await pool.query(
    `select 1 from ticket_events where ticket_id = $1 and type = 'change.merged'
     and not payload ? 'ignored' limit 1`,
    [report.ticketId],
  );
  if (merged.rows.length === 0) throw new FailureRefused("the ticket's change was not merged");
  const { rows } = await pool.query(
    `insert into change_failures (ticket_id, org_id, source, reason, reported_by)
     select id, org_id, 'person', $2, $3 from tickets where id = $1
     on conflict (ticket_id) do update
       set source = 'person', commit = null, repository = null, reason = excluded.reason,
           reported_by = excluded.reported_by, created_at = now(),
           dismissed_by = null, dismissed_at = null
       where change_failures.dismissed_at is not null
     returning ticket_id`,
    [report.ticketId, report.reason, report.userId],
  );
  if (rows.length === 0) throw new FailureRefused("a failure is recorded for it already");
}

/** An administrator says that it was no failure. */
export async function dismissFailure(pool: Pool, ticketId: string, userId: string): Promise<void> {
  const { rows } = await pool.query(
    `update change_failures set dismissed_by = $2, dismissed_at = now()
     where ticket_id = $1 and dismissed_at is null returning ticket_id`,
    [ticketId, userId],
  );
  if (rows.length === 0) throw new FailureRefused("no failure is recorded for it");
}

export interface FailureView {
  source: "revert" | "person";
  /** For a revert: the commit, and the repository (null: the project's own). */
  commit: string | null;
  repository: string | null;
  reason: string;
  /** Who reported it; null for a revert. */
  reportedBy: string | null;
  at: string;
  /** Set when an administrator said it was none: it no longer counts. */
  dismissed: { by: string | null; at: string } | null;
}

export async function readFailure(pool: Pool, ticketId: string): Promise<FailureView | null> {
  const { rows } = await pool.query<{
    source: "revert" | "person";
    commit: string | null;
    repository: string | null;
    reason: string;
    reporter: string | null;
    created_at: Date;
    dismisser: string | null;
    dismissed_at: Date | null;
  }>(
    `select f.source, f.commit, f.repository, f.reason, r.display_name as reporter, f.created_at,
       d.display_name as dismisser, f.dismissed_at
     from change_failures f
     left join users r on r.id = f.reported_by
     left join users d on d.id = f.dismissed_by
     where f.ticket_id = $1`,
    [ticketId],
  );
  const row = rows[0];
  if (row === undefined) return null;
  return {
    source: row.source,
    commit: row.commit,
    repository: row.repository === "" ? null : row.repository,
    reason: row.reason,
    reportedBy: row.source === "person" ? (row.reporter ?? "a former account") : null,
    at: row.created_at.toISOString(),
    dismissed:
      row.dismissed_at === null ? null : { by: row.dismisser, at: row.dismissed_at.toISOString() },
  };
}
