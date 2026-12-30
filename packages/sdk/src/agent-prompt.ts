import type { AgentTask } from "./agent.js";
import type { ReviewComment } from "./scm.js";

function where(comment: ReviewComment): string {
  if (comment.path === undefined) return "";
  return comment.line === undefined
    ? `\`${comment.path}\`: `
    : `\`${comment.path}:${comment.line}\`: `;
}

/** Quotes text so that it cannot end the block it is in. */
function quote(text: string): string {
  return text
    .trim()
    .split("\n")
    .map((line) => `> ${line}`)
    .join("\n");
}

/**
 * What the agent reads: the stage's instructions and how to work in nightmill.
 * `organizationPrinciples` are where the organization's principles are, outside
 * the repository.
 */
export function buildPrompt(task: AgentTask, organizationPrinciples: string[] = []): string {
  const own = task.instructions?.trim();
  const parts =
    own === undefined || own === ""
      ? [task.prompt.trim()]
      : [own, `## This task\n\n${task.prompt.trim()}`];

  if (task.principles.length > 0 || organizationPrinciples.length > 0) {
    parts.push(
      [
        "## Principles",
        "",
        "Read these documents first and follow them:",
        "",
        ...organizationPrinciples.map((path) => `- \`${path}\` (your organization's)`),
        ...task.principles.map((path) => `- \`${path}\` (in the repository)`),
      ].join("\n"),
    );
  }

  if (task.feedback.length > 0) {
    parts.push(
      [
        "## Review feedback",
        "",
        "This change was reviewed and needs rework. Address every comment below.",
        "If you disagree with one, change nothing for it and explain why in your summary.",
        "",
        ...task.feedback.map(
          (comment) => `- ${where(comment)}${comment.author} wrote:\n\n${quote(comment.body)}\n`,
        ),
      ].join("\n"),
    );
  }

  const related = task.repositories ?? [];
  if (related.length > 0) {
    parts.push(
      [
        "## The project's other repositories",
        "",
        "This project has more repositories than this one. Each is a tag in this git repository, at the head of its default branch, or of this ticket's work there. Read them where it helps, such as for an API this code calls.",
        "",
        ...related.map(({ name, repository, tag, write, base }) =>
          base !== undefined
            ? `- \`${name}\` (${repository}): tag \`${tag}\`, with this ticket's work there, which goes into a pull request of its own, merged together with this repository's. That work is \`git diff ${base} ${tag}\`. Look at it with \`git show ${tag}:<path>\`, or check it out with \`git worktree add --detach /tmp/repos/${name} ${tag}\`. Do not change it.`
            : write && !task.readOnly
              ? `- \`${name}\` (${repository}): tag \`${tag}\`. You may change it where the ticket needs it: \`git worktree add -B nightmill/write/${name} ${task.workspace}/.git/repos/${name} ${tag}\`, then work and **commit** in \`${task.workspace}/.git/repos/${name}\`. Its commits become a pull request there, merged together with this repository's; what you do not commit there is thrown away.`
              : `- \`${name}\` (${repository}): tag \`${tag}\`. Look at it with \`git show ${tag}:<path>\` or \`git grep <text> ${tag}\`, or check it out with \`git worktree add --detach /tmp/repos/${name} ${tag}\`. Do not change it.`,
        ),
        "",
        `A file in one of them is named with the repository's name and a colon, such as \`${related[0]?.name}:src/index.ts\`, in remarks too.`,
        ...(related.some(({ write }) => write) && !task.readOnly
          ? ["", "The rest of your work stays in this repository."]
          : task.readOnly
            ? []
            : ["", "Your work stays in this repository."]),
      ].join("\n"),
    );
  }

  parts.push(
    [
      "## How to work",
      "",
      ...(task.readOnly
        ? [
            `- The repository is checked out at \`${task.workspace}\`. You may run things there, but do not change or commit anything: it is thrown away.`,
          ]
        : [
            `- The repository is checked out at \`${task.workspace}\`, on the branch your work goes to.`,
            "- Commit your work with git as you go, with clear messages.",
            related.some(({ write }) => write)
              ? "- Do not create or switch branches, rewrite history or push, but for the `nightmill/write/<name>` branches of the other repositories you may change. nightmill takes the branches from here."
              : "- Do not create or switch branches, rewrite history or push. nightmill takes the branch from here.",
          ]),
      "- The network is closed except for the model and the hosts this stage allows.",
      ...(task.readOnly
        ? []
        : [
            "- When you are done, end with a short summary: what you changed, how you checked it, and what is left open.",
          ]),
    ].join("\n"),
  );

  return `${parts.join("\n\n")}\n`;
}

/**
 * A skill as agent CLIs read it (Claude Code, OpenCode): YAML front matter,
 * then the instructions.
 */
export function skillFile(name: string, description: string, text: string): string {
  // JSON strings are YAML strings: no line of the description can end the front matter.
  const front = `name: ${name}\ndescription: ${JSON.stringify(description.replace(/\s+/g, " ").trim())}`;
  return `---\n${front}\n---\n\n${text.trim()}\n`;
}
