import { z } from "zod";

/** At most this many from one run: a few worth a ticket each, not a list of everything. */
export const MAX_FOLLOW_UPS = 3;

/** Told to an agent whose project has a task for follow-ups. */
export const FOLLOW_UPS_NOTE = [
  "## What you leave alone",
  "If you notice work outside this ticket that a maintainer would want done as its own ticket, such as a bug nearby, a missing test or a risky dependency, do not do it. Propose it instead: end your summary with one JSON block like this.",
  [
    "```json",
    '{ "followUps": [{ "title": "Cache misses are not counted", "why": "metrics.ts counts hits only, so the hit rate shown is always 100%. Count misses in lookup()." }] }',
    "```",
  ].join("\n"),
  `Propose at most ${MAX_FOLLOW_UPS}, each with a title and why it matters and what to do, so that someone else can work on it without you. Propose nothing if nothing is worth it. A person decides whether to start them.`,
].join("\n\n");

export interface FollowUpProposal {
  title: string;
  why: string;
}

const Block = z.object({
  followUps: z
    .array(
      z.object({
        title: z
          .string()
          .trim()
          .min(1)
          .max(200)
          .transform((text) => text.replace(/\s+/g, " ")),
        why: z.string().trim().min(1).max(4000),
      }),
    )
    .max(10),
});

const FENCED_JSON = /^```json\s*\n([\s\S]*?)\n```[ \t]*$/gm;

/**
 * The follow-ups an agent proposes at the end of its summary, and the summary
 * without them. Anything that does not parse stays in the summary, as written.
 */
export function parseFollowUps(summary: string): { proposals: FollowUpProposal[]; rest: string } {
  const proposals: FollowUpProposal[] = [];
  let found = false;
  const rest = summary.replace(FENCED_JSON, (whole, block: string) => {
    let parsed: z.infer<typeof Block>;
    try {
      parsed = Block.parse(JSON.parse(block));
    } catch {
      return whole;
    }
    found = true;
    for (const proposal of parsed.followUps) {
      const known = proposals.some(
        (each) => each.title.toLowerCase() === proposal.title.toLowerCase(),
      );
      if (!known && proposals.length < MAX_FOLLOW_UPS) proposals.push(proposal);
    }
    return "";
  });
  return { proposals, rest: found ? rest.trimEnd() : summary };
}

/** What the follow-up task's agent is told: the proposal, and where it came from. */
export function followUpAbout(input: {
  title: string;
  body: string;
  project: string;
  ticket: string;
  ticketTitle: string;
}): string {
  return [
    `# ${input.title}`,
    input.body,
    `An agent proposed this while it worked on ${input.project}/${input.ticket}, "${input.ticketTitle}", and left it alone as out of scope there. A person started it. What the agent wrote is its view: check it against the code before you act on it.`,
  ].join("\n\n");
}
