#!/usr/bin/env node
/**
 * The egress proxy: `nightmill-egress [config.json]`, or the config file in
 * NIGHTMILL_EGRESS_CONFIG. Holds the model credentials; has no Docker socket.
 */
import { readFile } from "node:fs/promises";
import { type Logger, type ModelProvider, PluginRegistry, Secret } from "@nightmill/sdk";
import { AdminServer } from "./admin/server.js";
import anthropic from "./anthropic.js";
import { EgressConfig } from "./config.js";
import { EgressProxy } from "./proxy.js";
import { Registry } from "./registry.js";
import { fileSecrets } from "./secrets.js";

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
  const logger = jsonLogger();
  const path = process.argv[2] ?? process.env.NIGHTMILL_EGRESS_CONFIG;
  if (path === undefined) {
    throw new Error("usage: nightmill-egress <config.json> (or set NIGHTMILL_EGRESS_CONFIG)");
  }
  const config = EgressConfig.parse(JSON.parse(await readFile(path, "utf8")));
  const token = new Secret((await readFile(config.tokenFile, "utf8")).trim());

  const plugins = new PluginRegistry();
  plugins.register(anthropic);
  const providers = new Map<string, ModelProvider>();
  for (const [name, settings] of Object.entries(config.models)) {
    const plugin = plugins.get("model", name);
    providers.set(
      name,
      await plugin.create(settings, {
        logger,
        secret: fileSecrets(config.secretsDirectory, name),
      }),
    );
  }
  if (config.allowSubscription) {
    logger.warn("subscription tokens are allowed; check the provider's terms for automated use");
  }

  const registry = new Registry();
  const proxy = new EgressProxy({
    registry,
    providers,
    logger,
    ports: config.ports,
    idleTimeoutSeconds: config.idleTimeoutSeconds,
    maxConnectionsPerRun: config.maxConnectionsPerRun,
  });
  const admin = new AdminServer({ registry, providers: [...providers.keys()], token, logger });
  await proxy.listen(config.port);
  await admin.listen(config.adminSocket);
  logger.info("egress proxy listening", {
    port: config.port,
    adminSocket: config.adminSocket,
    models: [...providers.keys()],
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
