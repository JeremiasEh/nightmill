#!/usr/bin/env node
/**
 * The runner service: `nightmill-runner [config.json]`, or the config file in
 * NIGHTMILL_RUNNER_CONFIG. The only nightmill process with the Docker socket, or,
 * in Kubernetes, with rights on the run pods.
 */
import { readFile } from "node:fs/promises";
import { type Logger, Secret } from "@nightmill/sdk";
import { DirectoryBundleStore } from "../bundle-store.js";
import { DockerClient } from "../docker/client.js";
import { DockerRunner } from "../docker-runner.js";
import { ProxyEgressGateway } from "../egress-proxy.js";
import { KubernetesClient } from "../kubernetes/client.js";
import { ProxyPodEgress } from "../kubernetes/egress.js";
import { KubernetesRunner } from "../kubernetes-runner.js";
import type { DockerRunnerSettings } from "../options.js";
import { RegistryLogins } from "../registry-logins.js";
import { RunnerServiceConfig } from "./config.js";
import { RunnerService } from "./server.js";

function jsonLogger(): Logger {
  const write =
    (level: string) =>
    (message: string, fields: Record<string, unknown> = {}) => {
      process.stderr.write(
        `${JSON.stringify({ time: new Date().toISOString(), level, message, ...fields })}\n`,
      );
    };
  return { debug: () => {}, info: write("info"), warn: write("warn"), error: write("error") };
}

async function main(): Promise<void> {
  const logger = jsonLogger();
  const path = process.argv[2] ?? process.env.NIGHTMILL_RUNNER_CONFIG;
  if (path === undefined) {
    throw new Error("usage: nightmill-runner <config.json> (or set NIGHTMILL_RUNNER_CONFIG)");
  }
  const raw = JSON.parse(await readFile(path, "utf8"));
  if (raw.kubernetes === undefined) {
    // The Docker deployment builds the images and passes their ids.
    const helperImage = process.env.NIGHTMILL_HELPER_IMAGE;
    if (helperImage) raw.docker = { helperImage, ...raw.docker };
    const builderImage = process.env.NIGHTMILL_BUILDER_IMAGE;
    if (builderImage) raw.docker = { builderImage, ...raw.docker };
  }
  const config = RunnerServiceConfig.parse(raw);
  const token = new Secret((await readFile(config.tokenFile, "utf8")).trim());
  const bundles = new DirectoryBundleStore(config.bundleDirectory);
  const logins = await RegistryLogins.fromFile(config.sealingKeyFile);
  if (logins.publicKey === undefined) {
    logger.warn("no sealing_key: runs cannot pull from registries that need a login", {
      file: config.sealingKeyFile,
    });
  }
  const egressToken =
    config.egress === undefined
      ? undefined
      : new Secret((await readFile(config.egress.tokenFile, "utf8")).trim());
  if (config.egress === undefined) {
    logger.warn("no egress proxy configured: runs that ask for egress or models are refused");
  }

  let runner: DockerRunner | KubernetesRunner;
  if (config.kubernetes !== undefined) {
    let egress: ProxyPodEgress | undefined;
    if (config.egress !== undefined && "admin" in config.egress && egressToken) {
      egress = new ProxyPodEgress({ ...config.egress, token: egressToken }, logger);
      egress.start();
      const models = await egress.verify();
      logger.info("egress proxy reachable", { admin: config.egress.admin, models });
    }
    const client = await KubernetesClient.fromFiles(config.kubernetes);
    runner = new KubernetesRunner(config.kubernetes, {
      client,
      bundles,
      logger,
      logins,
      ...(egress ? { egress } : {}),
    });
  } else {
    const docker = config.docker as DockerRunnerSettings;
    let egress: ProxyEgressGateway | undefined;
    if (config.egress !== undefined && "container" in config.egress && egressToken) {
      egress = new ProxyEgressGateway(
        { ...config.egress, token: egressToken },
        new DockerClient(docker.socketPath),
        logger,
      );
      const models = await egress.verify();
      logger.info("egress proxy reachable", { container: config.egress.container, models });
    }
    runner = new DockerRunner(docker, { bundles, logger, logins, ...(egress ? { egress } : {}) });
    if (docker.allowInsecure) {
      logger.warn("insecure isolation is allowed: runs may share the host kernel");
    }
  }
  await runner.verify();
  const orphans = await runner.removeOrphans();
  if (orphans > 0) logger.info("removed resources of earlier runs", { count: orphans });

  const service = new RunnerService(runner, { token, settings: config.service, logger });
  await service.listen(config.socket);
  logger.info("runner service listening", { socket: config.socket });

  let stopping = false;
  const stop = (signal: string) => {
    if (stopping) return;
    stopping = true;
    logger.info("stopping: cancelling active runs", { signal });
    service.close().then(
      () => process.exit(0),
      (error: unknown) => {
        logger.error("stopping failed", { error: String(error) });
        process.exit(1);
      },
    );
  };
  process.on("SIGTERM", () => stop("SIGTERM"));
  process.on("SIGINT", () => stop("SIGINT"));
}

main().catch((error: unknown) => {
  process.stderr.write(`nightmill-runner: ${error instanceof Error ? error.message : error}\n`);
  process.exit(1);
});
