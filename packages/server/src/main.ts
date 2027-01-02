#!/usr/bin/env node
import { access } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { runMigrations } from "@nightmill/db";
import { DirectoryBundleStore } from "@nightmill/runner";
import { RemoteRunner } from "@nightmill/runner/client";
import type { Logger, RepoRef, Secret } from "@nightmill/sdk";
import { Accounts } from "./api/accounts.js";
import { AuditForwarder } from "./api/audit-forward.js";
import { Oidc } from "./api/oidc.js";
import { readPages } from "./api/pages.js";
import { WebPush } from "./api/push.js";
import { RoleCatalog } from "./api/roles.js";
import { ScimDirectory } from "./api/scim-directory.js";
import { createApi, OIDC_CALLBACK } from "./api/server.js";
import { Engine } from "./engine/engine.js";
import { autonomyView, restore as restoreAutonomy } from "./factory/autonomy.js";
import { readChanges } from "./factory/changes.js";
import { startEval } from "./factory/evals.js";
import { EvidenceSigner, readEvidence } from "./factory/evidence.js";
import { testExternal } from "./factory/external.js";
import { Factory } from "./factory/factory.js";
import { Notifier } from "./factory/notify.js";
import { type RecordingStorage, Recordings } from "./factory/recordings.js";
import { Stops } from "./factory/stops.js";
import { checkImages } from "./instance/agent-settings.js";
import { BackupCopies } from "./instance/backup-copies.js";
import { listBackups } from "./instance/backups.js";
import {
  hasRecordingStorage,
  type InstanceConfig,
  parseInstanceConfig,
  readConfigFile,
} from "./instance/config.js";
import { COPY_SECRETS, copyKind, copyTarget, copyWhere } from "./instance/copy-targets.js";
import { jsonLogger, openMirror, openPool, openRunLogs, readSecret } from "./instance/instance.js";
import { VaultClient } from "./instance/kms.js";
import { neededSecrets } from "./instance/needed-secrets.js";
import { StagePacks } from "./instance/packs.js";
import { joinServers } from "./instance/presence.js";
import { ProjectSetup } from "./instance/project-setup.js";
import { ConfiguredProjects } from "./instance/projects.js";
import { loadSecretsKey, pluginSecrets, SecretStore } from "./instance/secrets.js";
import { readSecretFiles } from "./instance/secrets-export.js";
import { SettingsStore, withoutSettings } from "./instance/settings.js";
import { openSharedStorage } from "./instance/shared-storage.js";
import { UpdateCheck } from "./instance/updates.js";
/**
 * The control plane: `nightmill-server [nightmill.yaml]`, or the config file
 * in NIGHTMILL_CONFIG. Holds the SCM credentials; has no Docker socket and no
 * model credentials. Serves the web interface and its API.
 */
import { tracerFromEnv } from "./telemetry.js";

const logger = jsonLogger();

async function main(): Promise<void> {
  const path = process.argv[2] ?? process.env.NIGHTMILL_CONFIG;
  if (path === undefined) {
    throw new Error("usage: nightmill-server <nightmill.yaml> (or set NIGHTMILL_CONFIG)");
  }
  const file = await readConfigFile(path, (old, now) =>
    logger.warn("nightmill.yaml uses an old name: rename it", { old, now }),
  );
  // The database may still be starting, as beside nightmill in a cluster.
  const pool = await openPool(parseInstanceConfig(withoutSettings(file), path), logger, 120);
  await runMigrations(pool);
  const store = new SettingsStore({ pool, file, source: path });
  const adopted = await store.adopt();
  if (adopted.length > 0) {
    logger.info("settings of nightmill.yaml stored in nightmill; change them there from now on", {
      keys: adopted,
    });
  }
  const { config, version, sources, ignored } = await store.load();
  if (ignored.length > 0) {
    logger.warn(
      "nightmill.yaml sets these differently from nightmill, which uses its own: change them in nightmill and remove them from the file, or set settings.fromFile for configuration as code",
      { keys: ignored },
    );
  }
  // From its file, or opened by the key service (KMS) once, now.
  const vault = config.vault && new VaultClient(config.vault, config.secretsDirectory);
  const secretsKey = await loadSecretsKey(config, {
    warn: (message) => logger.warn(message),
    ...(vault && { context: { vault } }),
  });
  if (config.secretsKey !== undefined) {
    logger.info("the key of the stored secrets came from the key service", {
      provider: config.secretsKey.kms.provider,
    });
  }
  const secrets = new SecretStore({ pool, key: secretsKey, vault });
  if (!secrets.available) logger.warn("secrets cannot be set in nightmill: run ./setup.sh");
  // Evidence packages are signed with a key from the secrets key: the same for as long as it is.
  const stops = new Stops(pool);
  const notifier = new Notifier({
    channels: Object.entries(config.notifications).map(([name, channel]) => ({ name, ...channel })),
    secret: pluginSecrets(config.secretsDirectory, "notifications", secrets),
    logger,
  });
  const auditForwarder = new AuditForwarder({
    pool,
    targets: Object.entries(config.audit.forward).map(([name, target]) => ({ name, ...target })),
    secret: pluginSecrets(config.secretsDirectory, "audit", secrets),
    logger,
    service: { name: "nightmill", version: process.env.NIGHTMILL_VERSION ?? "dev" },
  });
  // Web Push to people's browsers: the server's key follows from the secrets key, as the evidence key does.
  const push = new WebPush({
    pool,
    seed: secrets.derive("web push key"),
    publicUrl: config.http.publicUrl ?? "",
    logger,
  });
  const seed = secrets.derive("evidence signing key");
  const signer = seed === undefined ? undefined : new EvidenceSigner(seed);

  const runner = await RemoteRunner.connect({
    socketPath: config.runner.socket,
    token: await readSecret(config.runner.tokenFile),
    // The runner may still be starting, as in the same pod.
    waitSeconds: 120,
    onWait: () => logger.info("waiting for the runner service", { socket: config.runner.socket }),
  });
  const { isolation, ...limits } = config.run;
  if (!runner.isolations.includes(isolation)) {
    throw new Error(`the runner does not offer ${isolation}, only ${runner.isolations.join(", ")}`);
  }

  // Servers without a shared directory: what they all need goes to shared storage.
  const shared = await openSharedStorage(config, secrets);
  const mirror = openMirror(
    config,
    pool,
    shared && {
      storage: shared.results,
      logger,
      remote: async (repo) => {
        const same = (other: RepoRef) => other.host === repo.host && other.path === repo.path;
        for (const project of await projects.list()) {
          for (const where of [project, ...(project.related ?? []), ...(project.hidden ?? [])]) {
            if (same(where.repo)) return where.scm.remote(repo);
          }
        }
        throw new Error(`no project has the repository ${repo.host}/${repo.path}`);
      },
    },
  );
  const projects = new ConfiguredProjects({ config, pool, mirror, logger, secrets });
  const stageSecret = pluginSecrets(config.secretsDirectory, "stages", secrets);
  // The stage packs' stages and flows join the library before a project is read.
  const packs = new StagePacks({
    pool,
    mirror,
    host: (repository, scm) => projects.scmFor(repository, scm),
    logger,
  });
  await packs.load(config);
  projects.useConfig(packs.apply(config));
  store.extend = (read) => packs.apply(read);
  await projects.prepare();
  const logs = openRunLogs(config, logger, shared?.logs);
  if (shared) logger.info("servers share their work through storage", { where: shared.where });
  const tracer = tracerFromEnv(process.env, {
    logger,
    version: process.env.NIGHTMILL_VERSION ?? "dev",
  });
  const recordings = new Recordings({
    pool,
    mirror,
    repoOf: async (projectId) => (await projects.get(projectId)).repo,
    logger,
    keepDays: config.recordings.keepDays,
    storage: (await recordingStorage(config, secrets, logger)) ?? shared?.recordings,
  });
  const factory = new Factory({
    recordings,
    tracer,
    pool,
    projects,
    runner,
    bundles: new DirectoryBundleStore(config.bundleDirectory),
    mirror,
    logs,
    logger,
    run: { isolation, limits },
    registryLogins: config.imageRegistries,
    prices: config.prices,
    ...(config.http.publicUrl === undefined ? {} : { publicUrl: config.http.publicUrl }),
    evidence: { ...(signer && { signer }), version: process.env.NIGHTMILL_VERSION ?? "dev" },
    stops,
    notifier,
    push,
    checkImages: checkImages(),
    stageSecret,
  });
  const engine: Engine = new Engine({
    pool,
    configFor: async (projectId) => (await projects.get(projectId)).config,
    handlers: factory.handlers,
    logger,
    orchestrator: config.orchestrator,
    runSlots: config.runner.maxConcurrentRuns,
    priorityFor: async (projectId) => (await projects.get(projectId)).priority ?? "normal",
    everyMinute: () => factory.poll(engine.store),
    pollProject: (projectId) => factory.pollProject(engine.store, projectId),
  });
  // Several servers may share the database, and then the directories too, or storage.
  if (shared === undefined) await joinServers(pool, config.gitDirectory);
  await engine.start({ recover: true });

  const roles = new RoleCatalog(config.roles);
  const accounts = new Accounts(pool, roles);
  const settings = config.login.oidc;
  const oidc =
    settings &&
    new Oidc({
      settings,
      secret: settings.publicClient
        ? undefined
        : await pluginSecrets(config.secretsDirectory, "oidc", secrets)("client_secret"),
      redirectUri: new URL(OIDC_CALLBACK, config.http.publicUrl).href,
      logger,
    });
  const copies = await startCopies(config, secrets, secretsKey, logger);
  // Built by the package next to this one.
  const pages = await readPages(fileURLToPath(new URL("../../web/dist", import.meta.url)));
  const updates = new UpdateCheck({
    enabled: config.updates.check,
    current: process.env.NIGHTMILL_VERSION ?? "dev",
  });
  if (pages === undefined) logger.warn("the web interface is not built; there is only the API");
  const api = await createApi({
    webhook: async (name, delivery) => {
      const host = await projects.usedHost(name);
      if (host?.readWebhook === undefined) return false;
      const event = await host.readWebhook(delivery);
      await factory.hookReceived(name);
      for (const project of await projects.list()) {
        const concerned = event.repos.some(
          (repo) =>
            repo.host === project.repo.host &&
            repo.path.toLowerCase() === project.repo.path.toLowerCase(),
        );
        if (project.scm === host && concerned) await engine.pollSoon(project.id);
      }
      return true;
    },
    stageAnswer: (runId, delivery) => factory.answerExternal(engine.store, runId, delivery),
    testStage: async (name, system) => {
      const secret =
        system.kind === "pipeline"
          ? undefined
          : await stageSecret(system.secret).catch(() => undefined);
      if (system.kind !== "pipeline" && secret === undefined) {
        throw new Error(
          `the secret \`stages_${system.secret}\` is not set: set it under Settings → Secrets`,
        );
      }
      return testExternal(name, system, secret as Secret);
    },
    packs,
    pool,
    store: engine.store,
    accounts,
    oidc,
    logs,
    agent: (name, model) => projects.agent(name, model),
    approvers: config.approvers,
    sentrySecret: () =>
      pluginSecrets(
        config.secretsDirectory,
        "sentry",
        secrets,
      )("client_secret").catch(() => undefined),
    scim: {
      directory: new ScimDirectory(pool, () => config.login?.oidc?.roles, roles),
      // Read for each request, so that a new token counts at once.
      token: () =>
        pluginSecrets(config.secretsDirectory, "scim", secrets)("token").catch(() => undefined),
    },
    tracer,
    projectRoles: () =>
      Object.fromEntries(
        config.projects.flatMap((project) =>
          project.roles ? [[project.slug, project.roles]] : [],
        ),
      ),
    isConfigured: (slug) => projects.slugs().has(slug),
    budgetOf: (slug) => config.projects.find((project) => project.slug === slug)?.budget,
    autonomyOf: async (slug) => {
      const id = projects.slugs().get(slug);
      return id === undefined ? undefined : autonomyView(pool, await projects.get(id));
    },
    readinessOf: async (slug) => {
      const id = projects.slugs().get(slug);
      return id === undefined ? undefined : projects.readiness(id);
    },
    restoreAutonomy: async (slug, userId) => {
      const id = projects.slugs().get(slug);
      if (id === undefined || !(await restoreAutonomy(pool, id, userId))) return false;
      // Its own rules again from the next run on.
      await projects.load(id).catch(() => undefined);
      return true;
    },
    tasks: () => projects.tasks(),
    limited: () => projects.limited(),
    compliance: (config) => projects.compliance(new Date(), config),
    models: () => projects.models(),
    agentsInUse: () => projects.agentsInUse(),
    startEval: async (projectId, input, userId) =>
      startEval({ pool, store: engine.store, mirror }, await projects.get(projectId), input, {
        type: "user",
        id: userId,
      }),
    readChanges: async (projectId, ticketId, since) =>
      readChanges({ pool, mirror }, await projects.get(projectId), ticketId, since),
    emergency: {
      stops,
      known: (scope, name) =>
        scope === "group"
          ? Object.hasOwn(config.policies.groups, name)
          : config.projects.some(({ slug }) => slug === name),
      stopRuns: (scope, name) =>
        factory.stopRuns(
          (project) =>
            scope === "instance" ||
            (scope === "group" && (project.groups ?? []).includes(name)) ||
            (scope === "project" && project.slug === name),
        ),
    },
    push,
    notifications: {
      channels: () =>
        Object.entries(config.notifications).map(([name, channel]) => ({ name, ...channel })),
      test: (name) => notifier.test(name, config.http.publicUrl ?? null),
    },
    readEvidence: async (projectId, ticketId) => {
      const evidence = await readEvidence(
        { pool, mirror, version: process.env.NIGHTMILL_VERSION ?? "dev" },
        await projects.get(projectId),
        ticketId,
      );
      if (evidence === undefined) return undefined;
      return signer === undefined ? { ...evidence, signature: null } : signer.sign(evidence);
    },
    ...(signer && {
      evidenceKey: {
        algorithm: "ed25519" as const,
        keyId: signer.keyId,
        publicKey: signer.publicKey,
      },
      auditSigner: signer,
      auditForwarding: () => auditForwarder.status(),
    }),
    readRecording: async (projectId, runId, file) =>
      recordings.read((await projects.get(projectId)).repo, runId, file),
    recordings: async () => ({
      ...(recordings.where === undefined ? {} : { where: recordings.where }),
      ...(await recordings.summary()),
    }),
    publicUrl: config.http.publicUrl,
    trustedProxies: config.http.trustedProxies,
    settings: store,
    modelAccess: runner.modelAccess,
    registrySealingKey: runner.sealingKey,
    projectSetup: new ProjectSetup({
      config,
      settings: store,
      host: (name) => projects.host(name),
      pipeline: async (slug) => {
        const id = projects.slugs().get(slug);
        if (id === undefined) throw new Error(`project ${slug} is not configured`);
        return (await projects.get(id)).config;
      },
      mirror,
      logger,
    }),
    secrets: {
      store: secrets,
      needed: () => neededSecrets(config),
      vault: config.vault?.secrets !== undefined,
      isFile: (name) =>
        access(join(config.secretsDirectory, name)).then(
          () => true,
          () => false,
        ),
      read: (name) => {
        const [prefix = "", ...rest] = name.split("_");
        return pluginSecrets(
          config.secretsDirectory,
          prefix,
          secrets,
        )(rest.join("_")).catch(() => undefined);
      },
    },
    copies,
    // On Kubernetes too: the Secret is mounted there.
    secretFiles: () => readSecretFiles(config.secretsDirectory),
    pages,
    updates,
    backups: () => listBackups(config.backupDirectory),
    kubernetes: kubernetesOf(process.env),
    logger,
  });
  await api.listen({ host: config.http.host, port: config.http.port });
  updates.start();
  logger.info("nightmill is running", {
    version: process.env.NIGHTMILL_VERSION ?? "dev",
    projects: [...projects.slugs().keys()],
    settings: version,
    stored: Object.entries(sources)
      .filter(([, source]) => source === "store")
      .map(([key]) => key),
  });

  const prune = () =>
    Promise.all([logs.prune(), accounts.prune(), recordings.prune()]).catch((error: Error) => {
      logger.warn("cannot delete old run logs, sessions or recordings", { reason: error.message });
    });
  void prune();
  setInterval(prune, 3600 * 1000).unref();
  // Run pods that a server left behind, in Kubernetes: their runs are over, or followed elsewhere.
  let sweeping = false;
  const sweep = setInterval(() => {
    if (sweeping) return;
    sweeping = true;
    pool
      .query<{ id: string }>("select id from runs where status = 'running'")
      .then(async ({ rows }) => {
        const removed = await runner.removeStale(rows.map((row) => row.id));
        if (removed === undefined) clearInterval(sweep);
        else if (removed > 0) logger.info("removed run pods left behind", { count: removed });
      })
      .catch((error: Error) =>
        logger.warn("cannot remove run pods left behind", { reason: error.message }),
      )
      .finally(() => {
        sweeping = false;
      });
  }, 60_000);
  sweep.unref();
  // The audit log goes on every few seconds, one round at a time.
  if (auditForwarder.any) {
    let forwarding = false;
    setInterval(() => {
      if (forwarding) return;
      forwarding = true;
      void auditForwarder.forward().finally(() => {
        forwarding = false;
      });
    }, 10_000).unref();
  }

  let stopping = false;
  const stop = (signal: string) => {
    if (stopping) return;
    stopping = true;
    logger.info("stopping; active runs go on and are followed again after the next start", {
      signal,
    });
    // Jobs that follow a run may take an hour: do not wait for them.
    const patience = new Promise((resolve) => setTimeout(resolve, 5000));
    Promise.race([
      Promise.all([api.close(), engine.stop()]).then(() => tracer?.flush()),
      patience,
    ]).then(
      () => process.exit(0),
      () => process.exit(1),
    );
  };
  process.on("SIGTERM", () => stop("SIGTERM"));
  process.on("SIGINT", () => stop("SIGINT"));
  // A restart is safe: jobs are taken over and runs followed again. The service manager starts it again.
  await store.watch(
    version,
    (latest) => {
      logger.info("the settings changed; restarting to apply them", {
        from: version,
        to: latest.version,
        secrets: latest.secrets,
      });
      stop("settings");
    },
    logger,
  );
}

main().catch((error: unknown) => {
  process.stderr.write(`nightmill-server: ${error instanceof Error ? error.message : error}\n`);
  process.exit(1);
});

/** Where nightmill runs, if the Helm chart says so. */
function kubernetesOf(env: NodeJS.ProcessEnv) {
  const namespace = env.NIGHTMILL_KUBERNETES_NAMESPACE;
  const release = env.NIGHTMILL_HELM_RELEASE;
  const deployment = env.NIGHTMILL_SERVER_DEPLOYMENT;
  return namespace && release && deployment ? { namespace, release, deployment } : undefined;
}

/**
 * The storage for test recordings, if set up. If its secrets are missing,
 * the recordings stay on this server, and the log says why.
 */
async function recordingStorage(
  config: InstanceConfig,
  secrets: SecretStore | undefined,
  logger: Logger,
): Promise<RecordingStorage | undefined> {
  const settings = config.recordings;
  if (!hasRecordingStorage(settings)) return undefined;
  const kind = copyKind(settings);
  const secret = pluginSecrets(config.secretsDirectory, `recordings_${kind}`, secrets);
  try {
    const credentials: Record<string, Secret> = {};
    for (const name of COPY_SECRETS[kind]) credentials[name] = await secret(name);
    return copyTarget(settings, credentials);
  } catch (error) {
    logger.warn("recordings stay on this server", {
      where: copyWhere(settings),
      reason: (error as Error).message,
    });
    return undefined;
  }
}

/** Copies of the backups elsewhere, if set up; without their key, only why not. */
async function startCopies(
  config: InstanceConfig,
  secrets: SecretStore | undefined,
  secretsKey: Buffer | undefined,
  logger: Logger,
): Promise<Pick<BackupCopies, "status" | "run"> | undefined> {
  const settings = config.backups.copies;
  if (settings === undefined) return undefined;
  const { keep } = settings;
  const kind = copyKind(settings);
  const secret = pluginSecrets(config.secretsDirectory, kind, secrets);
  try {
    if (secretsKey === undefined) {
      throw new Error(
        "the copies are encrypted with secrets_key, which is missing: run ./setup.sh",
      );
    }
    const credentials: Record<string, Secret> = {};
    for (const name of COPY_SECRETS[kind]) credentials[name] = await secret(name);
    const copies = new BackupCopies({
      directory: config.backupDirectory,
      target: copyTarget(settings, credentials),
      keep,
      secretsKey,
      logger,
    });
    copies.start();
    return copies;
  } catch (error) {
    const reason = (error as Error).message;
    logger.warn("backups are not copied", { reason });
    const status = { where: copyWhere(settings), keep, copies: [], error: reason };
    return { status: () => status, run: async () => status };
  }
}
