import type { Schedule } from "./schedule.js";

/**
 * - `opened`: once per pull request.
 * - `updated`: when it is opened, and whenever it has new commits.
 * - `checks-failed`: when all its checks are through and one has failed.
 */
export const PULL_REQUEST_EVENTS = ["opened", "updated", "checks-failed"] as const;
export type PullRequestEvent = (typeof PULL_REQUEST_EVENTS)[number];

/** What starts a task. */
export type Trigger =
  | ({ type: "schedule" } & Schedule)
  /** The default branch has new commits. */
  | { type: "push" }
  /** There is a new tag that matches `pattern`. */
  | { type: "tag"; pattern: string }
  /** An error tracker or monitoring system reports a problem in production. */
  | { type: "alert" }
  /** An administrator makes tickets of what nightmill's readiness check found. */
  | { type: "readiness" }
  /** Someone starts work that an agent proposed on another ticket. */
  | { type: "follow-ups" }
  | {
      type: "pull-request";
      event: PullRequestEvent;
      /** Only pull requests by these logins, or by anyone with `*`. */
      authors: string[];
      /** Only from branches that match one of these; all if empty. */
      branches: string[];
    };

export function describeTrigger(on: Trigger): string {
  switch (on.type) {
    case "schedule":
      return `${on.schedule} (${on.timeZone})`;
    case "push":
      return "new commits on the default branch";
    case "tag":
      return `a new tag ${on.pattern}`;
    case "alert":
      return "an alert from production";
    case "readiness":
      return "what the readiness check found, when an administrator asks";
    case "follow-ups":
      return "a follow-up an agent proposed, when someone starts it";
    case "pull-request": {
      const what = {
        opened: "a new pull request",
        updated: "a new pull request or new commits in it",
        "checks-failed": "failed checks of a pull request",
      }[on.event];
      const by = on.authors.includes("*") ? "" : ` by ${on.authors.join(", ")}`;
      const from = on.branches.length === 0 ? "" : ` from ${on.branches.join(", ")}`;
      return `${what}${by}${from}`;
    }
  }
}

/**
 * Why a ticket was made: the event behind it. Titles and messages in `about`
 * were written by others.
 */
export interface Cause {
  /** The event. A task has at most one ticket for each. */
  key: string;
  /** Of tickets with the same group, a task has only one open at a time. */
  group: string;
  /** In a few characters, for the ticket's title. */
  label: string;
  /** For the agent, in Markdown. */
  about: string;
  /** The commit it is about; without one, the work starts from the default branch. */
  sha?: string;
  /** The pull request to work on, instead of opening a new one. */
  change?: { id: string; url: string; branch: string };
}
