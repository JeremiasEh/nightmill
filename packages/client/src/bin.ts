#!/usr/bin/env node
import { UsageError } from "./commands.js";
import { printable } from "./format.js";
import { main } from "./main.js";

// Such as into `head`: what is not read any more need not be written.
process.stdout.on("error", (error: NodeJS.ErrnoException) => {
  if (error.code !== "EPIPE") throw error;
  process.exit(0);
});

main(process.argv.slice(2)).then(
  (code) => {
    process.exitCode = code;
  },
  (error: unknown) => {
    const usage =
      error instanceof UsageError ||
      String((error as { code?: unknown }).code ?? "").startsWith("ERR_PARSE_ARGS");
    process.stderr.write(`nightmill: ${printable((error as Error).message)}\n`);
    process.exitCode = usage ? 2 : 1;
  },
);
