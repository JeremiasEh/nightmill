import type { Pool } from "pg";
import { z } from "zod";
import type { OnboardingView } from "./types.js";

/** The guided setup's steps, in their order; which apply follows from the answers. */
export const ONBOARDING_STEPS = [
  "welcome",
  "code",
  "models",
  "autonomy",
  "team",
  "sign-in",
  "backups",
  "project",
  "ready",
] as const;

/**
 * What the administrators answered. Only what later steps use: nothing here
 * changes nightmill by itself, the steps do that with their own requests.
 */
export const OnboardingAnswers = z.strictObject({
  /** Who nightmill is for: it decides which steps are shown. */
  scale: z.enum(["solo", "team", "company"]).optional(),
  codeHost: z.enum(["github", "gitlab", "bitbucket"]).optional(),
  /** Taken over as the first project's choices. */
  autonomy: z.enum(["none", "low", "medium"]).optional(),
  preset: z.enum(["direct", "story", "architecture"]).optional(),
  monthUsd: z.number().positive().max(1_000_000).optional(),
  /** From the plan on nightmill's website: what the steps suggest first. */
  models: z.enum(["anthropic", "claude", "openai", "bedrock", "vertex", "own"]).optional(),
  tickets: z.enum(["issues", "jira", "linear", "git"]).optional(),
  signIn: z.enum(["password", "sso"]).optional(),
  backups: z.enum(["local", "s3"]).optional(),
  /** Whether the guide started from such a plan. */
  planned: z.boolean().optional(),
  /** Steps left out for now, to come back to. */
  skipped: z.array(z.enum(ONBOARDING_STEPS)).max(ONBOARDING_STEPS.length).default([]),
  /** Where the guide was left. */
  step: z.enum(ONBOARDING_STEPS).optional(),
});
export type OnboardingAnswers = z.infer<typeof OnboardingAnswers>;

export const OnboardingUpdate = z.strictObject({
  answers: OnboardingAnswers,
  /** `true`: done with the guide; `false`: open it again. */
  finished: z.boolean().optional(),
});

export class Onboarding {
  constructor(private readonly pool: Pool) {}

  async read(): Promise<OnboardingView> {
    const { rows } = await this.pool.query<{ answers: unknown; finished_at: Date | null }>(
      "select answers, finished_at from onboarding where id = 1",
    );
    const row = rows[0];
    // Answers of an older version that no longer fit are dropped, not fatal.
    const answers = OnboardingAnswers.safeParse(row?.answers ?? {});
    return {
      answers: answers.success ? answers.data : { skipped: [] },
      finishedAt: row?.finished_at?.toISOString() ?? null,
    };
  }

  async write(update: z.infer<typeof OnboardingUpdate>, userId: string): Promise<OnboardingView> {
    // $3: null keeps when it was finished; true finishes it now; false opens it again.
    await this.pool.query(
      `insert into onboarding (id, answers, finished_at, updated_by)
       values (1, $1, case when $3::boolean then now() end, $2)
       on conflict (id) do update set
         answers = excluded.answers,
         updated_by = excluded.updated_by,
         finished_at = case
           when $3::boolean is null then onboarding.finished_at
           when $3::boolean then coalesce(onboarding.finished_at, now())
         end`,
      [JSON.stringify(update.answers), userId, update.finished ?? null],
    );
    return this.read();
  }
}
