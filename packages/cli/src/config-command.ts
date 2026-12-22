import { parseArgs } from "node:util";
import {
  type RawConfig,
  SETTINGS_KEYS,
  SettingsError,
  type SettingsStore,
  type SettingsVersion,
  settingsFromFile,
} from "@nightmill/server";
import { parse, stringify } from "yaml";
import { UsageError } from "./commands.js";

export interface ConfigEnvironment {
  store: SettingsStore;
  /** `nightmill.yaml` as written. */
  file: RawConfig;
  read: (path: string) => Promise<string>;
  write: (text: string) => void;
}

const SOURCE = {
  file: "set in nightmill.yaml",
  store: "set in nightmill",
  default: "default",
} as const;

const yaml = (value: unknown) => stringify(value, { lineWidth: 100 });

function describe(version: SettingsVersion): string {
  const when = version.createdAt.toISOString().slice(0, 16).replace("T", " ");
  const comment = version.comment === "" ? "" : `: ${version.comment}`;
  return `version ${version.version}, ${when} UTC by ${version.authorName}${comment}`;
}

/** Runs `nightmill config …`. */
export async function runConfigCommand(args: string[], env: ConfigEnvironment): Promise<void> {
  const { values, positionals } = parseArgs({
    args,
    options: { all: { type: "boolean", default: false }, comment: { type: "string" } },
    allowPositionals: true,
  });
  const [command, path, ...rest] = positionals;
  const { store, file, write } = env;
  if (rest.length > 0) throw new UsageError(`too many arguments for config ${command}`);
  switch (command) {
    case "show": {
      const settings = await store.load();
      const latest = await store.latest();
      write(`# The settings that count${latest ? `, with the stored ${describe(latest)}` : ""}.\n`);
      if (settings.locked) write("# Locked by nightmill.yaml: only the file counts.\n");
      else if (settings.fromFile)
        write("# Configuration as code: what nightmill.yaml sets counts.\n");
      for (const key of SETTINGS_KEYS) {
        const note = settings.ignored.includes(key)
          ? "; nightmill.yaml sets it differently, which does not count"
          : "";
        write(
          `\n# ${SOURCE[settings.sources[key]]}${note}\n${yaml({ [key]: settings.config[key] })}`,
        );
      }
      return;
    }
    case "export": {
      // As stored, without checking them against the file: also to repair them.
      const stored = (await store.latest())?.document ?? {};
      // With --all, as written: what applies them elsewhere gets the same defaults.
      const exported: RawConfig = {};
      const fromFile = settingsFromFile(file);
      for (const key of SETTINGS_KEYS) {
        if (fromFile && key in file) {
          if (values.all) exported[key] = file[key];
        } else if (key in stored) {
          exported[key] = stored[key];
        }
      }
      write(Object.keys(exported).length === 0 ? "{}\n" : yaml(exported));
      return;
    }
    case "apply": {
      if (path === undefined) throw new UsageError("which file? nightmill config apply <file>");
      const document: unknown = parse(await env.read(path)) ?? {};
      if (typeof document !== "object" || Array.isArray(document)) {
        throw new UsageError(`${path} must be a mapping of settings`);
      }
      const base = (await store.latest())?.version ?? 0;
      try {
        const version = await store.write({
          base,
          document: document as RawConfig,
          author: { name: "the command line" },
          ...(values.comment === undefined ? {} : { comment: values.comment }),
        });
        write(`stored as version ${version}; the server restarts to apply it\n`);
      } catch (error) {
        if (error instanceof SettingsError) throw new UsageError(error.message);
        throw error;
      }
      return;
    }
    case "move": {
      if (path === undefined) throw new UsageError("which setting? nightmill config move <key>");
      try {
        const version = await store.move(path, { name: "the command line" });
        write(
          `stored \`${path}\` as version ${version}. Now remove it from nightmill.yaml and restart the server; then it is changed in nightmill.\n`,
        );
      } catch (error) {
        if (error instanceof SettingsError) throw new UsageError(error.message);
        throw error;
      }
      return;
    }
    case "history": {
      const versions = await store.history();
      if (versions.length === 0) write("No settings were stored; only nightmill.yaml counts.\n");
      for (const version of versions) write(`${describe(version)}\n`);
      return;
    }
    default:
      throw new UsageError(
        "use: nightmill config show|export [--all]|apply <file>|move <key>|history",
      );
  }
}
