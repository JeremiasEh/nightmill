#!/usr/bin/env node
/** `nightmill`: looks at and steers a nightmill instance. Runs next to the server, with its config. */
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { formatFactoryError, parseFactoryYaml } from "@nightmill/core";
import {
  ConfiguredProjects,
  CopyDecryptionError,
  decryptCopy,
  ENCRYPTED,
  type InstanceConfig,
  jsonLogger,
  openMirror,
  openPool,
  openRunLogs,
  parseInstanceConfig,
  priceOf,
  readConfigFile,
  readSecretsKey,
  SecretStore,
  SettingsStore,
  withoutSettings,
} from "@nightmill/server";
import type { Pool } from "pg";
import { runTicketCommand, runUserCommand, USAGE, UsageError } from "./commands.js";
import { runConfigCommand } from "./config-command.js";
import { runSecretCommand } from "./secret-command.js";

const write = (text: string) => {
  process.stdout.write(text);
};
const logger = jsonLogger();

async function validate(path: string | undefined): Promise<void> {
  if (path === undefined) throw new UsageError("which file? nightmill validate <factory.yaml>");
  const result = parseFactoryYaml(await readFile(path, "utf8"));
  if (!result.ok) {
    throw new UsageError(result.errors.map((error) => formatFactoryError(error, path)).join("\n"));
  }
  write(`${path} is valid: ${result.config.stages.map((stage) => stage.name).join(" → ")}\n`);
}

/** Reads every project as the server would, into a git copy of its own. */
async function check(config: InstanceConfig, pool: Pool, secrets: SecretStore): Promise<void> {
  const gitDirectory = await mkdtemp(join(tmpdir(), "nightmill-check-"));
  try {
    const mirror = openMirror({ ...config, gitDirectory });
    const projects = new ConfiguredProjects({ config, pool, mirror, logger, secrets });
    await projects.prepare();
    let failed = 0;
    const unpriced = new Set<string>();
    for (const [slug, id] of projects.slugs()) {
      try {
        const project = await projects.load(id);
        for (const stage of [
          ...project.config.stages,
          ...project.config.tasks.map(({ stage }) => stage),
        ]) {
          if (stage.kind !== "agent") continue;
          const rater = project.config.risk?.assess?.model;
          for (const model of [stage.model, stage.agentReview?.model, rater]) {
            if (model !== undefined && !priceOf(config.prices, model)) unpriced.add(model);
          }
        }
        const tickets = await project.tracker.listTickets();
        const stages = project.config.stages.map((stage) => stage.name).join(" → ");
        const groups = project.groups?.length
          ? `; project groups: ${project.groups.join(", ")}`
          : "";
        write(`ok      ${slug}: ${stages}; ${tickets.length} open tickets${groups}\n`);
        for (const note of project.config.limited ?? []) {
          write(`        minimum gates: ${note}\n`);
        }
      } catch (error) {
        failed++;
        write(`failed  ${slug}: ${error instanceof Error ? error.message : error}\n`);
      }
    }
    if (projects.slugs().size === 0) write("No projects are configured.\n");
    for (const model of unpriced) {
      write(`note    no price for ${model}: runs that end early count as $0 (see \`prices\`)\n`);
    }
    if (failed > 0) process.exitCode = 1;
  } finally {
    await rm(gitDirectory, { recursive: true, force: true });
  }
}

/** `backup decrypt <name>`: a copy from standard input, the backup to standard output. */
async function decryptBackup(args: string[], config: InstanceConfig): Promise<void> {
  const [verb, given] = args;
  if (verb !== "decrypt" || given === undefined || args.length !== 2) {
    throw new UsageError("nightmill backup decrypt <name> < copy > backup");
  }
  const file = basename(given);
  const name = file.endsWith(ENCRYPTED) ? file.slice(0, -ENCRYPTED.length) : file;
  const key = await readSecretsKey(config.secretsDirectory);
  if (key === undefined) {
    throw new UsageError("secrets_key is missing: copy secrets/ from the old host first");
  }
  if (process.stdout.isTTY) throw new UsageError("send the output to a file: > backups/<name>");
  try {
    await pipeline(Readable.from(decryptCopy(process.stdin, name, key)), process.stdout);
  } catch (error) {
    if (error instanceof CopyDecryptionError) throw new UsageError(error.message);
    throw error;
  }
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const [command] = args;
  if (command === undefined || command === "help" || command === "--help") {
    write(USAGE);
    return;
  }
  if (command === "version" || command === "--version") {
    write(`${process.env.NIGHTMILL_VERSION ?? "dev"}\n`);
    return;
  }
  if (command === "validate") return validate(args[1]);

  const path = process.env.NIGHTMILL_CONFIG;
  if (path === undefined)
    throw new UsageError("set NIGHTMILL_CONFIG to the path of nightmill.yaml");
  const file = await readConfigFile(path);
  // Needs only secrets_key: it is for a new host, before the database is back.
  if (command === "backup") {
    return decryptBackup(args.slice(1), parseInstanceConfig(withoutSettings(file), path));
  }
  const pool = await openPool(parseInstanceConfig(withoutSettings(file), path), logger);
  try {
    const store = new SettingsStore({ pool, file, source: path });
    // Before the settings are loaded: it is the way out if they do not fit the file any more.
    if (command === "config") {
      return await runConfigCommand(args.slice(1), {
        store,
        file,
        read: (path) => readFile(path, "utf8"),
        write,
      });
    }
    const bootstrap = parseInstanceConfig(withoutSettings(file), path);
    const secrets = new SecretStore({
      pool,
      key: await readSecretsKey(bootstrap.secretsDirectory),
    });
    if (command === "secret") {
      return await runSecretCommand(args.slice(1), {
        store: secrets,
        readInput: async () => {
          const chunks: Buffer[] = [];
          for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
          return Buffer.concat(chunks).toString("utf8");
        },
        write,
      });
    }
    const { config } = await store.load();
    if (command === "check") return await check(config, pool, secrets);
    if (command === "user") return await runUserCommand(args.slice(1), { pool, write });
    const projects = new ConfiguredProjects({
      config,
      pool,
      mirror: openMirror(config),
      logger,
      secrets,
    });
    await runTicketCommand(args, {
      pool,
      configFor: async (projectId) => {
        await projects.prepare();
        // The server keeps the git copy up to date; two processes must not both fetch into it.
        return (await projects.load(projectId, { sync: false })).config;
      },
      logs: openRunLogs(config, logger),
      agent: (name) => projects.agent(name),
      write,
    });
  } finally {
    await pool.end();
  }
}

main().catch((error: unknown) => {
  const usage =
    error instanceof UsageError || (error as { code?: string }).code?.startsWith("ERR_PARSE_ARGS");
  process.stderr.write(`nightmill: ${error instanceof Error ? error.message : error}\n`);
  if (usage && process.argv[2] === undefined) process.stderr.write(USAGE);
  process.exit(1);
});
