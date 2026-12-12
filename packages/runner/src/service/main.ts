#!/usr/bin/env node
/**
 * The runner service: `nightmill-runner [config.json]`, or the config file in
 * NIGHTMILL_RUNNER_CONFIG. The only nightmill process with the Docker socket.
 */
import { readFile } from "node:fs/promises";
import { type Logger, Secret } from "@nightmill/sdk";
import { DirectoryBundleStore } from "../bundle-store.js";
import { DockerClient } from "../docker/client.js";
import { DockerRunner } from "../docker-runner.js";
import { ProxyEgressGateway } from "../egress-proxy.js";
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
  // The deployment builds the images and passes their ids.
  const helperImage = process.env.NIGHTMILL_HELPER_IMAGE;
  if (helperImage) raw.docker = { helperImage, ...raw.docker };
  const builderImage = process.env.NIGHTMILL_BUILDER_IMAGE;
  if (builderImage) raw.docker = { builderImage, ...raw.docker };
  const config = RunnerServiceConfig.parse(raw);
  const token = new Secret((await readFile(config.tokenFile, "utf8")).trim());

  let egress: ProxyEgressGateway | undefined;
  if (config.egress !== undefined) {
    const egressToken = new Secret((await readFile(config.egress.tokenFile, "utf8")).trim());
    egress = new ProxyEgressGateway(
      { ...config.egress, token: egressToken },
      new DockerClient(config.docker.socketPath),
      logger,
    );
    const models = await egress.verify();
    logger.info("egress proxy reachable", { container: config.egress.container, models });
  } else {
    logger.warn("no egress proxy configured: runs that ask for egress or models are refused");
  }

  const runner = new DockerRunner(config.docker, {
    bundles: new DirectoryBundleStore(config.bundleDirectory),
    logger,
    ...(egress ? { egress } : {}),
  });
  await runner.verify();
  if (config.docker.allowInsecure) {
    logger.warn("insecure isolation is allowed: runs may share the host kernel");
  }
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
