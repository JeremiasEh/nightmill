import { Cron } from "croner";

/** When a task is due: five cron fields, read in a time zone. */
export interface Schedule {
  schedule: string;
  timeZone: string;
}

/** The first time after `after`; undefined if there is none. Throws if the schedule is not valid. */
export function nextTime({ schedule, timeZone }: Schedule, after: Date): Date | undefined {
  // The library also takes dates, seconds and names such as `@daily`.
  if (schedule.trim().split(/\s+/).length !== 5) {
    throw new Error("use five fields: minute, hour, day of month, month, day of week");
  }
  const cron = new Cron(schedule, { timezone: timeZone, mode: "5-part", paused: true });
  return cron.nextRun(after) ?? undefined;
}

/** What is wrong with a schedule, if anything. */
export function scheduleProblem(schedule: Schedule): string | undefined {
  try {
    return nextTime(schedule, new Date()) === undefined ? "is never due" : undefined;
  } catch (error) {
    return (error as Error).message.replace(/^Cron(Pattern|Date): /, "");
  }
}

export function isTimeZone(timeZone: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone });
    return true;
  } catch {
    return false;
  }
}
