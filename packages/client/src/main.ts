import { readFileSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import { parseArgs } from "node:util";
import { Api, ApiError } from "./api.js";
import {
  answer,
  autonomy,
  type Context,
  cancel,
  changes,
  checkEvidence,
  costs,
  decide,
  delivery,
  evidence,
  failure,
  findTicket,
  followUps,
  giveBack,
  logs,
  readiness,
  resume,
  retry,
  show,
  startTask,
  stop,
  stops,
  take,
  tasks,
  tickets,
  UsageError,
} from "./commands.js";
import { configPath, loadConfig, normalizeUrl, saveConfig, target } from "./config.js";
import { json, painter, printable } from "./format.js";
import { openBrowser, signIn } from "./login.js";
import type { SessionView } from "./types.js";

export const HELP = `nightmill: follow nightmill's tickets and runs, and decide its gates.

  nightmill login <address>           sign in through the browser, as yourself
  nightmill logout                    sign out this computer
  nightmill whoami                    who you are signed in as, and where

  nightmill tickets [--project p] [--status s | --all]
                                      tickets that are open, running or waiting
  nightmill show <ticket>             where a ticket stands, and its runs
  nightmill logs <ticket|run> [--stage s] [--attempt n] [-f]
                                      what a run did; -f follows it as it goes
  nightmill changes <ticket>          the files its pull request changes
  nightmill open <ticket>             the ticket's page in the browser
  nightmill evidence <ticket>         its evidence package, signed, to keep for audits
  nightmill evidence --check <file>   whether a kept one is unchanged since
  nightmill costs [--from day] [--to day]
                                      what runs cost, as CSV; by default this month

  nightmill approve <ticket> [-m comment]
  nightmill request-changes <ticket> -m "what to change"
  nightmill answer <ticket> <answer>... answer what the agent asks, one per question;
                                      "" leaves one to the agent
  nightmill take <ticket>             work on its branch by hand; nightmill waits
  nightmill give-back <ticket> [-m "what you did"]
                                      the agent goes on from your commits
  nightmill failure <ticket> -m "what failed"
                                      its merged change failed afterwards;
                                      --dismiss: it was none (admins)
  nightmill autonomy [project]        whether it approves and merges by itself,
                                      or nightmill tightened that;
                                      --restore: give it back (admins)
  nightmill readiness <project>       how ready its repository is for agents:
                                      tests, CI, instructions; exits 1 unless
                                      ready; --tickets: make tickets of what
                                      is missing (admins)
  nightmill tasks [--project p]       tasks of the projects: what starts them, when
                                      they are due, and their latest ticket
  nightmill start <project>/<task>    start a task now (admins)
  nightmill follow-ups [--project p]  work agents noticed but left alone
  nightmill follow-ups start <id>     make it a ticket of the follow-up task;
                                      dismiss <id>: leave it (admins)
  nightmill retry <ticket>            run a blocked stage again
  nightmill cancel <ticket>           stop working on a ticket

  nightmill stop [--project p | --group g] -m "reason"
                                      emergency stop: stops all runs (admins)
  nightmill resume [--project p | --group g]
                                      lets them go on
  nightmill stops                     what is stopped

  nightmill delivery [--project p | --group g] [--weeks n]
                                      how they deliver, week by week: accepted
                                      tickets, lead time, autonomy, rework,
                                      change failures, cost

A ticket is its id in the tracker, such as SHOP-12, or <project>/SHOP-12.
--json prints what nightmill answers, for scripts. NIGHTMILL_URL and
NIGHTMILL_TOKEN, such as an API token in CI, win over the sign-in.

On the server, docker compose exec server nightmill <command> manages
nightmill itself: check, config, user, secret, backup.`;

/** Set by the build of a standalone binary, which has no package.json beside it. */
declare const NIGHTMILL_CLI_VERSION: string | undefined;

/** The version the package says it is. */
function version(): string {
  if (typeof NIGHTMILL_CLI_VERSION === "string") return NIGHTMILL_CLI_VERSION;
  try {
    const file = new URL("../package.json", import.meta.url);
    return (JSON.parse(readFileSync(file, "utf8")) as { version?: string }).version ?? "dev";
  } catch {
    return "dev";
  }
}

/** Commands of the server's own command line: they run there, not here. */
const SERVER_COMMANDS = new Set(["check", "config", "user", "secret", "backup", "validate"]);

export async function main(argv: string[], env: NodeJS.ProcessEnv = process.env): Promise<number> {
  // Everything shown may hold text from tickets and agents, which must not drive the terminal.
  const out = (text: string) => process.stdout.write(`${printable(text)}\n`);
  const fail = (text: string) => process.stderr.write(`nightmill: ${printable(text)}\n`);
  const paint = painter(process.stdout, env);
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    strict: true,
    options: {
      project: { type: "string" },
      group: { type: "string" },
      status: { type: "string" },
      all: { type: "boolean" },
      stage: { type: "string" },
      attempt: { type: "string" },
      follow: { type: "boolean", short: "f" },
      message: { type: "string", short: "m" },
      json: { type: "boolean" },
      check: { type: "string" },
      from: { type: "string" },
      to: { type: "string" },
      weeks: { type: "string" },
      "no-browser": { type: "boolean" },
      dismiss: { type: "boolean" },
      restore: { type: "boolean" },
      tickets: { type: "boolean" },
      help: { type: "boolean", short: "h" },
      version: { type: "boolean", short: "v" },
    },
  });
  const [command, reference] = positionals;
  if (values.version || command === "version") {
    out(version());
    return 0;
  }
  if (values.help || command === undefined || command === "help") {
    out(HELP);
    return 0;
  }
  if (SERVER_COMMANDS.has(command)) {
    fail(
      `\`${command}\` manages nightmill on its server: run it there, as docker compose exec server nightmill ${command}`,
    );
    return 2;
  }

  const file = configPath(env);
  const config = await loadConfig(file);

  if (command === "login") {
    const given = reference ?? env.NIGHTMILL_URL ?? config.current;
    if (given === undefined)
      throw new UsageError("give nightmill's address: nightmill login <address>");
    const url = normalizeUrl(given);
    const { token, email } = await signIn({
      url,
      out,
      paint,
      open: values["no-browser"] ? undefined : openBrowser,
      sleep: (ms) => sleep(ms),
      version: version(),
    });
    config.servers[url] = { token, email };
    config.current = url;
    await saveConfig(file, config);
    out(`Signed in to ${url} as ${email}.`);
    return 0;
  }

  const found = target(config, env);
  if (found === undefined) {
    throw new UsageError("not signed in: run `nightmill login <address>`");
  }
  const api = new Api(found.url, found.token, { version: version() });
  const context: Context = {
    api,
    out,
    paint,
    json: values.json === true,
    now: Date.now,
    sleep: (ms) => sleep(ms),
  };
  const need = () => {
    if (reference === undefined)
      throw new UsageError(`which ticket? nightmill ${command} <ticket>`);
    return reference;
  };
  const attempt = values.attempt === undefined ? undefined : Number(values.attempt);
  if (attempt !== undefined && !Number.isInteger(attempt)) {
    throw new UsageError("--attempt takes a number, such as 2");
  }

  switch (command) {
    case "logout": {
      await api.request("DELETE", "/session/token").catch((error: unknown) => {
        // An organization's token, from NIGHTMILL_TOKEN, is not signed out here.
        if (!(error instanceof ApiError && (error.status === 400 || error.status === 401))) {
          throw error;
        }
      });
      delete config.servers[found.url];
      if (config.current === found.url) delete config.current;
      await saveConfig(file, config);
      out(`Signed out of ${found.url}.`);
      return 0;
    }
    case "whoami": {
      const session = await api.get<SessionView>("/session");
      if (context.json) out(json(session));
      else
        out(`${session.user.email} (${session.roles.join(", ") || session.role}) at ${found.url}`);
      return 0;
    }
    case "tickets":
      await tickets(context, values);
      return 0;
    case "show":
      await show(context, need());
      return 0;
    case "logs":
      await logs(context, need(), { stage: values.stage, attempt, follow: values.follow });
      return 0;
    case "changes":
      await changes(context, need());
      return 0;
    case "open": {
      const ticket = await findTicket(api, need());
      const url = `${found.url}/tickets/${ticket.id}`;
      openBrowser(url);
      out(url);
      return 0;
    }
    case "approve":
      await decide(context, need(), "approved", values.message ?? "");
      return 0;
    case "request-changes":
      await decide(context, need(), "rejected", values.message ?? "");
      return 0;
    case "answer":
      await answer(context, need(), positionals.slice(2));
      return 0;
    case "take":
      await take(context, need());
      return 0;
    case "give-back":
      await giveBack(context, need(), values.message ?? "");
      return 0;
    case "stop":
      await stop(context, { project: values.project, group: values.group }, values.message ?? "");
      return 0;
    case "resume":
      await resume(context, { project: values.project, group: values.group });
      return 0;
    case "stops":
      await stops(context);
      return 0;
    case "delivery":
      await delivery(context, values);
      return 0;
    case "evidence":
      if (values.check !== undefined) {
        return (await checkEvidence(context, readFileSync(values.check, "utf8"))) ? 0 : 1;
      }
      await evidence(context, need());
      return 0;
    case "costs":
      await costs(context, { from: values.from, to: values.to });
      return 0;
    case "failure":
      await failure(context, need(), {
        reason: values.message ?? "",
        dismiss: values.dismiss ?? false,
      });
      return 0;
    case "autonomy":
      await autonomy(context, reference, { restore: values.restore ?? false });
      return 0;
    case "readiness":
      return (await readiness(context, reference, { tickets: values.tickets ?? false })) ? 0 : 1;
    case "tasks":
      await tasks(context, { project: values.project });
      return 0;
    case "start":
      await startTask(context, need());
      return 0;
    case "follow-ups":
      await followUps(context, reference, positionals[2], { project: values.project });
      return 0;
    case "retry":
      await retry(context, need());
      return 0;
    case "cancel":
      await cancel(context, need());
      return 0;
    default:
      throw new UsageError(`there is no command ${command}: see nightmill help`);
  }
}
