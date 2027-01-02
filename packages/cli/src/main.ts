#!/usr/bin/env node
/** `nightmill`: looks at and steers a nightmill instance. Runs next to the server, with its config. */
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { formatFactoryError, modelsOf, parseFactoryYaml } from "@nightmill/core";
import {
  ConfiguredProjects,
  CopyDecryptionError,
  decryptCopy,
  ENCRYPTED,
  type InstanceConfig,
  jsonLogger,
  keyService,
  loadSecretsKey,
  openMirror,
  openPool,
  openRunLogs,
  openSecrets,
  openSharedStorage,
  parseInstanceConfig,
  priceOf,
  RoleCatalog,
  readConfigFile,
  readSecretsKey,
  SecretStore,
  SecretsFileError,
  SettingsStore,
  StagePacks,
  tarOf,
  VaultClient,
  WRAPPED_KEY_FILE,
  withoutSettings,
} from "@nightmill/server";
import type { Pool } from "pg";
import { runAuditCommand } from "./audit-command.js";
import { runTicketCommand, runUserCommand, USAGE, UsageError } from "./commands.js";
import { runConfigCommand } from "./config-command.js";
import { runPackCommand } from "./pack-command.js";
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
        for (const model of modelsOf(project.config)) {
          if (priceOf(config.prices, model).source === "default") unpriced.add(model);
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
        const roles = config.projects.find((each) => each.slug === slug)?.roles ?? {};
        if (!Object.values(roles).some((rules) => (rules?.length ?? 0) > 0)) {
          write("        no members: only administrators see it (Projects → Change → Members)\n");
        }
      } catch (error) {
        failed++;
        write(`failed  ${slug}: ${error instanceof Error ? error.message : error}\n`);
      }
    }
    if (projects.slugs().size === 0) write("No projects are configured.\n");
    for (const model of unpriced) {
      write(
        `note    no known price for ${model}: its costs are estimates (set it under Models → Prices)\n`,
      );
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
  const key = await loadSecretsKey(config);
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

/**
 * `secrets-key wrap`: the plain key, wrapped by the key service, for
 * `secrets_key.wrapped`; checked by opening it again. `secrets-key check`:
 * whether the key service opens the wrapped one.
 */
async function secretsKeyCommand(args: string[], config: InstanceConfig): Promise<void> {
  const [verb] = args;
  if ((verb !== "wrap" && verb !== "check") || args.length !== 1) {
    throw new UsageError(
      "nightmill secrets-key wrap > secrets_key.wrapped | nightmill secrets-key check",
    );
  }
  if (config.secretsKey === undefined) {
    throw new UsageError(
      "set secretsKey.kms in nightmill.yaml first: which key service, which key",
    );
  }
  const vault = config.vault && new VaultClient(config.vault, config.secretsDirectory);
  const service = keyService(config.secretsKey, {
    secretsDirectory: config.secretsDirectory,
    ...(vault && { vault }),
  });
  if (verb === "check") {
    await loadSecretsKey(config, { warn: (message) => process.stderr.write(`${message}\n`) });
    write(`${service.name} opens ${WRAPPED_KEY_FILE}\n`);
    return;
  }
  const key = await readSecretsKey(config.secretsDirectory);
  if (key === undefined) throw new UsageError("secrets_key is missing: there is nothing to wrap");
  if (process.stdout.isTTY)
    throw new UsageError(`send the output to a file: > ${WRAPPED_KEY_FILE}`);
  const wrapped = await service.wrap(key);
  if (!(await service.unwrap(wrapped)).equals(key)) {
    throw new Error(`${service.name} did not give the key back: nothing written`);
  }
  write(`${wrapped}\n`);
  process.stderr.write(
    `wrapped by ${service.name}; save it as ${WRAPPED_KEY_FILE} in the secrets directory, restart, then delete secrets_key\n`,
  );
}

/**
 * `secret decrypt`: a download of the secrets from standard input, a tar of
 * the files to standard output. The passphrase is in NIGHTMILL_PASSPHRASE,
 * so that it is in no command line.
 */
async function decryptSecrets(args: string[]): Promise<void> {
  if (args.length !== 0) {
    throw new UsageError("nightmill secret decrypt < nightmill-secrets-<time>.json | tar -x");
  }
  const passphrase = process.env.NIGHTMILL_PASSPHRASE;
  if (!passphrase) throw new UsageError("set NIGHTMILL_PASSPHRASE to the passphrase of the file");
  if (process.stdout.isTTY)
    throw new UsageError("send the output to tar: | tar -x -C secrets/server");
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
  try {
    const { files, createdAt, from } = await openSecrets(
      Buffer.concat(chunks).toString("utf8"),
      passphrase,
    );
    process.stderr.write(
      `${files.map(({ name }) => name).join(", ")}: from ${from}, ${createdAt}\n`,
    );
    process.stdout.write(tarOf(files));
  } catch (error) {
    if (error instanceof SecretsFileError) throw new UsageError(error.message);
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
  // Needs nothing of the instance: it is for a new host, before anything else.
  if (command === "secret" && args[1] === "decrypt") return decryptSecrets(args.slice(2));

  const path = process.env.NIGHTMILL_CONFIG;
  if (path === undefined)
    throw new UsageError("set NIGHTMILL_CONFIG to the path of nightmill.yaml");
  const file = await readConfigFile(path, (old, now) =>
    process.stderr.write(`nightmill: ${path} uses \`${old}\`, now named \`${now}\`: rename it\n`),
  );
  // Needs only secrets_key: it is for a new host, before the database is back.
  if (command === "backup") {
    return decryptBackup(args.slice(1), parseInstanceConfig(withoutSettings(file), path));
  }
  if (command === "secrets-key") {
    return secretsKeyCommand(args.slice(1), parseInstanceConfig(withoutSettings(file), path));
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
      key: await loadSecretsKey(bootstrap),
      vault: bootstrap.vault && new VaultClient(bootstrap.vault, bootstrap.secretsDirectory),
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
    if (command === "audit") {
      const whole = await runAuditCommand(args.slice(1), {
        pool,
        write,
        sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
      });
      if (!whole) process.exitCode = 1;
      return;
    }
    const { config: stored } = await store.load();
    // The packs the server read; the command line reads none itself, but `pack update`.
    const packs = new StagePacks({
      pool,
      mirror: openMirror(stored, pool),
      host: () => Promise.reject(new Error("the command line reads no stage packs")),
      logger,
    });
    await packs.load(stored, { read: false });
    const config = packs.apply(stored);
    store.extend = (read) => packs.apply(read);
    if (command === "check") return await check(config, pool, secrets);
    if (command === "pack") {
      // Into a git copy of its own: the server fetches into the shared one.
      const gitDirectory = await mkdtemp(join(tmpdir(), "nightmill-pack-"));
      try {
        const projects = new ConfiguredProjects({
          config,
          pool,
          mirror: openMirror(config),
          logger,
          secrets,
        });
        const reader = new StagePacks({
          pool,
          mirror: openMirror({ ...config, gitDirectory }),
          host: (repository, scm) => projects.scmFor(repository, scm),
          logger,
        });
        return await runPackCommand(args.slice(1), {
          store,
          loaded: async () => packs.list(),
          read: (name, repository, ref, scm) => reader.read(name, repository, ref, scm),
          tags: (repository, scm) => reader.tags(repository, scm),
          write,
        });
      } finally {
        await rm(gitDirectory, { recursive: true, force: true });
      }
    }
    if (command === "user") {
      return await runUserCommand(args.slice(1), {
        pool,
        write,
        roles: new RoleCatalog(config.roles),
      });
    }
    const projects = new ConfiguredProjects({
      config,
      pool,
      mirror: openMirror(config, pool),
      logger,
      secrets,
    });
    // Run logs of every server, where they share storage.
    const shared = await openSharedStorage(config, secrets);
    await runTicketCommand(args, {
      pool,
      configFor: async (projectId) => {
        await projects.prepare();
        // The server keeps the git copy up to date; two processes must not both fetch into it.
        return (await projects.load(projectId, { sync: false })).config;
      },
      logs: openRunLogs(config, logger, shared?.logs),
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
