import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  openSecrets,
  readSecretFiles,
  SecretsFileError,
  sealSecrets,
  tarOf,
} from "./secrets-export.js";

const PASSPHRASE = "correct horse battery staple";
const files = [
  { name: "github_private_key", content: Buffer.from("-----BEGIN KEY-----\nabc\n") },
  { name: "secrets_key", content: Buffer.from(`${"ab".repeat(32)}\n`) },
];

describe("the download of the secrets", () => {
  let directory: string;

  beforeAll(async () => {
    directory = await mkdtemp(join(tmpdir(), "nightmill-secrets-"));
  });
  afterAll(async () => {
    await rm(directory, { recursive: true, force: true });
  });

  it("opens with the passphrase only, and says nothing of the secrets", async () => {
    const text = await sealSecrets(files, PASSPHRASE, {
      from: "https://nightmill.example.com",
      now: new Date("2026-12-21T10:00:00Z"),
    });
    expect(text).not.toContain("BEGIN KEY");
    expect(text).not.toContain("abab");
    const parsed = JSON.parse(text);
    expect(parsed).toMatchObject({
      format: "nightmill-secrets",
      version: 1,
      createdAt: "2026-12-21T10:00:00.000Z",
      from: "https://nightmill.example.com",
      names: ["github_private_key", "secrets_key"],
      kdf: { name: "scrypt", N: 131072, r: 8, p: 1 },
    });

    const opened = await openSecrets(text, PASSPHRASE);
    expect(opened.files).toEqual(files);
    expect(opened.from).toBe("https://nightmill.example.com");

    await expect(openSecrets(text, `${PASSPHRASE}!`)).rejects.toThrow(
      "wrong passphrase, or the file was changed",
    );
    // Nothing in it changes unnoticed: not the names, nor where it came from.
    const renamed = JSON.stringify({ ...parsed, names: ["secrets_key", "github_private_key"] });
    await expect(openSecrets(renamed, PASSPHRASE)).rejects.toThrow(/wrong passphrase/);
    const moved = JSON.stringify({ ...parsed, from: "https://evil.example.com" });
    await expect(openSecrets(moved, PASSPHRASE)).rejects.toThrow(/wrong passphrase/);
    // Nor can a file ask for more work than this version does.
    const costly = JSON.stringify({ ...parsed, kdf: { ...parsed.kdf, N: 2 ** 24 } });
    await expect(openSecrets(costly, PASSPHRASE)).rejects.toThrow(/not a download/);
    await expect(openSecrets("{}", PASSPHRASE)).rejects.toThrow(/not a download/);
    await expect(openSecrets("not json", PASSPHRASE)).rejects.toThrow(SecretsFileError);
  });

  it("wants a long passphrase", async () => {
    await expect(sealSecrets(files, "fifteen chars!!", { from: "x" })).rejects.toThrow(
      "use a passphrase of at least 16 characters",
    );
  });

  it("holds what cannot be made again, not what setup.sh makes anew", async () => {
    const secrets = join(directory, "secrets");
    await mkdir(join(secrets, "..2026_12_21"), { recursive: true });
    for (const name of ["secrets_key", "postgres_password", "runner_token", "s3_access_key_id"]) {
      await writeFile(join(secrets, name), `${name}\n`);
    }
    // As in a Secret on Kubernetes: the files are links into a folder of their own.
    await writeFile(join(secrets, "..2026_12_21", "github_private_key"), "key\n");
    await symlink("..2026_12_21", join(secrets, "..data"));
    await symlink(join("..data", "github_private_key"), join(secrets, "github_private_key"));
    expect((await readSecretFiles(secrets)).map(({ name }) => name)).toEqual([
      "github_private_key",
      "s3_access_key_id",
      "secrets_key",
    ]);
  });

  it("unpacks with tar, each file only for its owner", async () => {
    const into = join(directory, "unpacked");
    await mkdir(into);
    execFileSync("tar", ["-x", "-C", into], { input: tarOf(files) });
    expect(await readFile(join(into, "secrets_key"), "utf8")).toBe(`${"ab".repeat(32)}\n`);
    expect(await readFile(join(into, "github_private_key"), "utf8")).toContain("BEGIN KEY");
    expect((await stat(join(into, "secrets_key"))).mode & 0o777).toBe(0o600);
  });
});
