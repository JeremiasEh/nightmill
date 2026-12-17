import type { Question } from "@nightmill/core";
import { z } from "zod";

/** Told to an agent that may ask before it works. */
export const QUESTIONS_NOTE = [
  "## If something is open",
  "If the ticket leaves a decision open that changes what you build, that neither the ticket nor the code answers, and that would be costly to get wrong, you may ask instead of guessing. Then change nothing, and end your answer with one JSON block like this, and nothing after it:",
  [
    "```json",
    '{ "questions": [{ "question": "Should a wrong method get 405 or 404?", "options": ["405, with an Allow header", "404, as today"], "assumption": "405, with an Allow header" }] }',
    "```",
  ].join("\n"),
  "Ask at most three questions, each with the answers you would suggest and the one you would take without an answer. A human answers, and you run again with the answers. Do not ask what you can find out yourself, for permission, or for confirmation of what the ticket already says: then do the work.",
].join("\n\n");

const Answer = z.object({
  questions: z
    .array(
      z.object({
        question: z.string().trim().min(1).max(1000),
        options: z.array(z.string().trim().min(1).max(500)).max(5).default([]),
        assumption: z.string().trim().min(1).max(500).optional(),
      }),
    )
    .min(1)
    .max(3),
});

/** What the agent asks at the end of its answer; undefined if it asks nothing. */
export function parseQuestions(text: string): Question[] | undefined {
  const block = [...text.matchAll(/^```json\s*\n([\s\S]*?)\n```/gm)].at(-1)?.[1];
  if (block === undefined) return undefined;
  try {
    const { questions } = Answer.parse(JSON.parse(block));
    return questions.map(({ question, options, assumption }) => ({
      question,
      options,
      ...(assumption !== undefined && { assumption }),
    }));
  } catch {
    return undefined;
  }
}

/** The questions for humans, in Markdown. */
export function questionsMarkdown(questions: readonly Question[]): string {
  return questions
    .map(({ question, options, assumption }, index) =>
      [
        `${index + 1}. **${question}**`,
        ...options.map((option) => `   - ${option}`),
        ...(assumption === undefined ? [] : [`   Without an answer: ${assumption}`]),
      ].join("\n"),
    )
    .join("\n");
}
