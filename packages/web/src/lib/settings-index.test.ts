import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { PART_OF } from "../pages/policies.js";
import { SETTINGS_INDEX, searchSettings } from "./settings-index.js";

/** The source of every page and component, where the sections' ids are. */
function sources(): string {
  const root = path.join(import.meta.dirname, "..");
  const files = ["pages", "components"].flatMap((folder) =>
    readdirSync(path.join(root, folder))
      .filter((name) => name.endsWith(".tsx") && !name.endsWith(".test.tsx"))
      .map((name) => path.join(root, folder, name)),
  );
  return files.map((file) => readFileSync(file, "utf8")).join("\n");
}

describe("the settings index", () => {
  it("leads only to sections the pages have", () => {
    const code = sources();
    // The policies' sections are named after their kind: `id={`${kind}-title`}`.
    const policies = (hash: string) =>
      // biome-ignore lint/suspicious/noTemplateCurlyInString: it is the code looked for.
      code.includes("id={`${kind}-title`}") &&
      code.includes(`kind="${hash.replace(/-title$/, "")}"`);
    // Lists of names on the Settings page take their id from their kind: `id: "networks"`.
    const named = (hash: string) =>
      code.includes("id={kind.id}") && code.includes(`id: "${hash}",`);
    // Ids made in the code, such as `const titleId = project ? … : "runs-title"`, and the
    // costs of all projects: `costs-${project ?? group ?? "all"}` with `-title`.
    const made = (hash: string) =>
      code.includes(`: "${hash}"`) ||
      (hash === "costs-all-title" &&
        // biome-ignore lint/suspicious/noTemplateCurlyInString: it is the code looked for.
        code.includes('`costs-${project ?? group ?? "all"}`') &&
        // biome-ignore lint/suspicious/noTemplateCurlyInString: it is the code looked for.
        code.includes("id={`${id}-title`}"));
    const missing = SETTINGS_INDEX.flatMap(({ hash }) =>
      hash === undefined ||
      code.includes(`id="${hash}"`) ||
      policies(hash) ||
      named(hash) ||
      made(hash)
        ? []
        : [hash],
    );
    expect(missing).toEqual([]);
  });

  it("opens the tab of the policies that has the section", () => {
    const untabbed = SETTINGS_INDEX.filter(
      ({ to, hash }) => to === "/policies" && (hash === undefined || PART_OF[hash] === undefined),
    ).map(({ title }) => title);
    expect(untabbed).toEqual([]);
  });

  it("has each place once", () => {
    const places = SETTINGS_INDEX.map(({ to, hash }) => `${to}#${hash ?? ""}`);
    expect(new Set(places).size).toBe(places.length);
  });
});

describe("searchSettings", () => {
  const titles = (query: string) => searchSettings(SETTINGS_INDEX, query).map(({ title }) => title);

  it("finds a setting by its name, the best match first", () => {
    expect(titles("backup")[0]).toBe("Backups");
    expect(titles("Backup copies")[0]).toBe("Backup copies elsewhere");
  });

  it("finds a setting by the words people use for it", () => {
    expect(titles("subscription")).toContain("Model access");
    expect(titles("sso okta")).toEqual(["Sign-in for your team"]);
    expect(titles("roll back")).toEqual(["Settings history"]);
    expect(titles("OPENAI key")).toContain("Model access");
  });

  it("finds nothing for nothing, or for what is not there", () => {
    expect(titles("")).toEqual([]);
    expect(titles("   ")).toEqual([]);
    expect(titles("kubernetes cluster")).toEqual([]);
  });

  it("ignores accents and case", () => {
    const entries = [{ title: "Café", page: "Test", to: "/setup" as const, keywords: "" }];
    expect(searchSettings(entries, "CAFE")).toHaveLength(1);
  });
});
