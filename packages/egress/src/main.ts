#!/usr/bin/env node
/**
 * The egress proxy: `nightmill-egress [config.json]`, or the config file in
 * NIGHTMILL_EGRESS_CONFIG. Holds the model credentials; has no Docker socket.
 */
import { readFile } from "node:fs/promises";
import { fileSecrets, type Logger, PluginRegistry, Secret } from "@nightmill/sdk";
import { newSealingKey, SealingKey } from "@nightmill/sdk/sealed";
import { AdminServer } from "./admin/server.js";
import anthropic from "./anthropic.js";
import bedrock from "./bedrock.js";
import { EgressConfig } from "./config.js";
import { ManagedProviders } from "./managed-providers.js";
import type { McpServer } from "./mcp.js";
import openai from "./openai.js";
import type { PackageRegistry } from "./package-registry.js";
import { readPolicies } from "./policies.js";
import { ProviderSet } from "./provider-set.js";
import { EgressProxy } from "./proxy.js";
import { Registry } from "./registry.js";
import { SealedCredentials } from "./sealed-credentials.js";
import vertex from "./vertex.js";

function jsonLogger(): Logger {
  const write =
    (level: string) =>
    (message: string, fields: Record<string, unknown> = {}) => {
      process.stdout.write(
        `${JSON.stringify({ time: new Date().toISOString(), level, message, ...fields })}\n`,
      );
    };
  return { debug: () => {}, info: write("info"), warn: write("warn"), error: write("error") };
}

async function main(): Promise<void> {
  // For setup.sh: the key that credentials entered in the web interface are sealed for.
  if (process.argv[2] === "--new-sealing-key") {
    process.stdout.write((await newSealingKey()).privateKey);
    return;
  }
  const logger = jsonLogger();
  const path = process.argv[2] ?? process.env.NIGHTMILL_EGRESS_CONFIG;
  if (path === undefined) {
    throw new Error("usage: nightmill-egress <config.json> (or set NIGHTMILL_EGRESS_CONFIG)");
  }
  const config = EgressConfig.parse(JSON.parse(await readFile(path, "utf8")));
  const token = new Secret((await readFile(config.tokenFile, "utf8")).trim());

  const sealingPem = await readFile(config.sealingKeyFile, "utf8").catch(() => undefined);
  const credentials = new SealedCredentials({
    files: config.secretsDirectory,
    directory: config.stateDirectory,
    key: sealingPem === undefined ? undefined : await SealingKey.fromPem(sealingPem),
  });
  if (sealingPem === undefined) {
    logger.warn("no sealing_key: model credentials can only be files", {
      file: config.sealingKeyFile,
    });
  }

  const plugins = new PluginRegistry();
  plugins.register(anthropic);
  plugins.register(openai);
  plugins.register(bedrock);
  plugins.register(vertex);
  // The config file's providers, and those set up in nightmill's web interface.
  const set = new ProviderSet({
    plugins,
    credentials,
    managed: new ManagedProviders(config.stateDirectory),
    file: config.models,
    allowSubscription: config.allowSubscription,
    webProviders: config.webProviders,
    logger,
  });
  await set.init();
  // Replicas share their state volume: what one is given, the others take up.
  const refresh = setInterval(() => {
    set
      .refresh()
      .catch((error: unknown) =>
        logger.warn("could not read the model providers again", { error: String(error) }),
      );
  }, 5_000);
  refresh.unref();
  const { providers } = set;
  const mcp = new Map<string, McpServer>();
  for (const [name, { url, tools, credential }] of Object.entries(config.mcp)) {
    // Read for each request, so a rotated secret takes effect without a restart.
    const token = () => fileSecrets(config.secretsDirectory, `mcp_${name}`)("token");
    const headers = async (): Promise<Record<string, Secret>> => {
      if (credential === "none") return {};
      if (credential === "bearer") {
        return { authorization: new Secret(`Bearer ${(await token()).reveal()}`) };
      }
      return { [credential.header.toLowerCase()]: await token() };
    };
    await headers();
    mcp.set(name, { url, tools, headers });
  }
  const packageRegistries = new Map<string, PackageRegistry>();
  for (const [name, { url, credential }] of Object.entries(config.registries)) {
    // Read for each request, so a rotated secret takes effect without a restart.
    const token = () => fileSecrets(config.secretsDirectory, `registry_${name}`)("token");
    const headers = async (): Promise<Record<string, Secret>> => {
      if (credential === "none") return {};
      if (credential === "bearer") {
        return { authorization: new Secret(`Bearer ${(await token()).reveal()}`) };
      }
      if (credential === "basic") {
        const encoded = Buffer.from((await token()).reveal().trim()).toString("base64");
        return { authorization: new Secret(`Basic ${encoded}`) };
      }
      return { [credential.header.toLowerCase()]: await token() };
    };
    await headers();
    packageRegistries.set(name, { url, headers });
  }
  const policies = await readPolicies(config.policies, (error) =>
    logger.error("a policy failed, so the request is refused", { error }),
  );
  if (config.allowSubscription) {
    logger.warn("subscription tokens are allowed; check the provider's terms for automated use");
  }

  const registry = new Registry();
  const proxy = new EgressProxy({
    registry,
    identifyBy: config.identifyBy,
    providers,
    mcp,
    packageRegistries,
    policies,
    logger,
    ports: config.ports,
    idleTimeoutSeconds: config.idleTimeoutSeconds,
    maxConnectionsPerRun: config.maxConnectionsPerRun,
  });
  const admin = new AdminServer({
    registry,
    providers: () => set.names(),
    // With `webProviders: none`, the admin API offers no providers to set up.
    ...(config.webProviders === "none" ? {} : { managed: set.managed() }),
    mcp: [...mcp.keys()],
    registries: [...packageRegistries.keys()],
    credentials: {
      publicKey: credentials.publicKey,
      status: () => set.status(),
      set: (name, sealed) => set.setCredential(name, sealed),
    },
    models: (name) => proxy.models(name),
    token,
    logger,
  });
  await proxy.listen(config.port);
  if (config.adminSocket === null && config.adminPort === undefined) {
    throw new Error("the admin API needs `adminSocket` or `adminPort`");
  }
  if (config.adminSocket !== null) await admin.listen(config.adminSocket);
  if (config.adminPort !== undefined) await admin.listenTcp(config.adminPort);
  logger.info("egress proxy listening", {
    port: config.port,
    adminSocket: config.adminSocket,
    adminPort: config.adminPort,
    identifyBy: config.identifyBy,
    models: [...providers.keys()],
    mcp: [...mcp.keys()],
    policies: policies.size,
  });

  const stop = (signal: string) => {
    logger.info("stopping", { signal });
    Promise.all([proxy.close(), admin.close()]).then(
      () => process.exit(0),
      () => process.exit(1),
    );
  };
  process.once("SIGTERM", () => stop("SIGTERM"));
  process.once("SIGINT", () => stop("SIGINT"));
}

main().catch((error: unknown) => {
  process.stderr.write(`nightmill-egress: ${error instanceof Error ? error.message : error}\n`);
  process.exit(1);
});
