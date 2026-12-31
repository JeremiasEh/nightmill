#!/usr/bin/env node
import { AGENT_CONTRACT } from "@nightmill/sdk";
import { CLIS, runHarness } from "./harness.js";

const [agent] = process.argv.slice(2);

if (agent === "--version") {
  process.stdout.write(`nightmill-harness, agent contract ${AGENT_CONTRACT}\n`);
} else if (agent === "--help" || agent === "-h") {
  process.stdout.write(
    `nightmill-harness <agent>: runs one of nightmill's agents (${Object.keys(CLIS).join(", ")}) with the task in $NIGHTMILL_TASK\n`,
  );
} else {
  let stop: (() => void) | undefined;
  for (const signal of ["SIGTERM", "SIGINT"] as const) process.on(signal, () => stop?.());
  const code = await runHarness(agent, {
    env: process.env,
    write: (line) => process.stdout.write(`${line}\n`),
    error: (text) => process.stderr.write(`${text}\n`),
    onStop: (fn) => {
      stop = fn;
    },
  });
  process.exitCode = code;
}
