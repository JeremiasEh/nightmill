import type { CheckStage, Feedback } from "@nightmill/core";
import { type Finding, fails, SEVERITIES } from "@nightmill/sdk";
import type { AgentVerdict } from "./agent-review.js";

/** More would not be read; the rest are in the run's log. */
const MAX_FEEDBACK = 20;
/** Kept of a run's findings, beyond which the check only counts them. */
export const MAX_FINDINGS = 500;

/** Who sends work back with a check's findings. */
export const checkAuthor = (stage: string) => `the check \`${stage}\``;

/**
 * What a check's findings decide: it passes when none is as bad as the
 * stage's `failOn`. Those that fail it go back first, the worst first; the
 * others follow as hints, as far as there is room.
 */
export function checkVerdict(
  stage: Pick<CheckStage, "name" | "failOn">,
  findings: readonly Finding[],
): AgentVerdict {
  const rank = (finding: Finding) => SEVERITIES.indexOf(finding.severity);
  const sorted = [...findings].sort((a, b) => rank(a) - rank(b));
  const failing = sorted.filter((finding) => fails(finding.severity, stage.failOn));
  const feedback: Feedback[] = sorted.slice(0, MAX_FEEDBACK).map((finding) => ({
    author: checkAuthor(stage.name),
    body: [
      `${finding.severity}: ${finding.title}${finding.rule === undefined ? "" : ` (${finding.rule})`}`,
      ...(finding.detail === undefined ? [] : ["", finding.detail.slice(0, 4000)]),
    ].join("\n"),
    ...(finding.path !== undefined && { path: finding.path }),
    ...(finding.line !== undefined && { line: finding.line }),
  }));
  return { approved: failing.length === 0, feedback, check: `Check \`${stage.name}\`` };
}

/** How many of each severity, the worst first: "2 high, 1 low". */
export function findingCounts(findings: readonly Finding[]): string {
  return SEVERITIES.flatMap((severity) => {
    const count = findings.filter((finding) => finding.severity === severity).length;
    return count === 0 ? [] : [`${count} ${severity}`];
  }).join(", ");
}

/** The comment on the pull request: what the check found, and whether the work goes back. */
export function checkComment(
  sha: string,
  stage: Pick<CheckStage, "name" | "failOn">,
  findings: readonly Finding[],
  verdict: AgentVerdict,
): string {
  const commit = `\`${sha.slice(0, 8)}\``;
  const counts = findingCounts(findings);
  const head = verdict.approved
    ? counts === ""
      ? `The check \`${stage.name}\` looked at ${commit} and found nothing.`
      : `The check \`${stage.name}\` looked at ${commit} and found ${counts}: nothing as bad as ${stage.failOn}, so the work goes on.`
    : `The check \`${stage.name}\` looked at ${commit} and found ${counts}, so the work goes back.`;
  const lines = verdict.feedback.map(({ path, line, body }) => {
    const where = path && `\`${path}${line === undefined ? "" : `:${line}`}\`: `;
    return `- ${where ?? ""}${body.split("\n").join("\n  ")}`;
  });
  const more = findings.length - verdict.feedback.length;
  return [
    head,
    ...(lines.length === 0 ? [] : ["", ...lines]),
    ...(more > 0 ? ["", `And ${more} more, in the run's log.`] : []),
  ].join("\n");
}
