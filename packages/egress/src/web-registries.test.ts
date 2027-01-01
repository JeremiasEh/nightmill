import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Secret } from "@nightmill/sdk";
import {
  newSealingKey,
  packageRegistryCredential,
  packageRegistrySeal,
  SealingKey,
  sealSecret,
} from "@nightmill/sdk/sealed";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { EgressAdminClient } from "./admin/client.js";
import { AdminServer } from "./admin/server.js";
import { Registry } from "./registry.js";
import { SealedCredentials } from "./sealed-credentials.js";
import { PackageRegistries } from "./web-registries.js";

const silent = { debug() {}, info() {}, warn() {}, error() {} };
const URL_A = "https://npm.acme.test/";

describe("package registries set up in the web interface", () => {
  let directory: string;
  let key: SealingKey;
  let credentials: SealedCredentials;

  const registries = (web = true) =>
    new PackageRegistries({
      file: { files: { url: "https://pypi.acme.test/", credential: "none" } },
      secretsDirectory: join(directory, "secrets"),
      sealed: credentials,
      stateDirectory: join(directory, "state"),
      web,
      logger: silent,
    });

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), "nightmill-registries-"));
    key = await SealingKey.fromPem((await newSealingKey()).privateKey);
    credentials = new SealedCredentials({
      files: join(directory, "secrets"),
      directory: join(directory, "state"),
      key,
    });
  });
  afterEach(() => rm(directory, { recursive: true, force: true }));

  it("keeps the credential sealed, bound to the address, and takes effect at once", async () => {
    const set = registries();
    await set.init();
    expect(set.names()).toEqual(["files"]);
    const sealed = await sealSecret(
      key.publicKey,
      packageRegistrySeal("npm-internal", URL_A),
      "t0k",
    );
    await set.set("npm-internal", { url: URL_A, credential: "bearer", sealed });
    expect(set.names()).toEqual(["files", "npm-internal"]);
    expect(set.webRegistries()).toEqual({ "npm-internal": { url: URL_A, credential: "bearer" } });
    const live = set.live.get("npm-internal");
    expect((await live?.headers())?.authorization?.reveal()).toBe("Bearer t0k");
    // Only the address and the kind are in the state file; the credential stays sealed.
    const state = await readFile(join(directory, "state", "registries.json"), "utf8");
    expect(state).not.toContain("t0k");
    expect(packageRegistryCredential("npm-internal")).toBe("registry_npm_internal_token");

    // Another replica takes it up from the shared volume.
    const other = registries();
    await other.init();
    expect((await other.live.get("npm-internal")?.headers())?.authorization?.reveal()).toBe(
      "Bearer t0k",
    );

    await set.remove("npm-internal");
    expect(set.names()).toEqual(["files"]);
    await other.refresh();
    expect(other.names()).toEqual(["files"]);
  });

  it("refuses a credential sealed for another address, and addresses it may not reach", async () => {
    const set = registries();
    await set.init();
    const elsewhere = await sealSecret(
      key.publicKey,
      packageRegistrySeal("npm", "https://evil.test/"),
      "t0k",
    );
    await expect(
      set.set("npm", { url: URL_A, credential: "bearer", sealed: elsewhere }),
    ).rejects.toMatchObject({ code: "invalid" });
    for (const url of [
      "http://169.254.169.254/",
      "https://metadata.google.internal/",
      "http://127.0.0.1:2375/",
    ]) {
      await expect(set.set("npm", { url, credential: "none" })).rejects.toMatchObject({
        code: "invalid",
      });
    }
    await expect(
      set.set("npm", { url: "https://u:p@npm.acme.test/", credential: "none" }),
    ).rejects.toMatchObject({ code: "invalid" });
    await expect(set.set("npm", { url: URL_A, credential: "bearer" })).rejects.toMatchObject({
      code: "invalid",
    });
    // The config file's stay the config file's.
    await expect(set.set("files", { url: URL_A, credential: "none" })).rejects.toMatchObject({
      code: "conflict",
    });
    await expect(set.remove("files")).rejects.toMatchObject({ code: "conflict" });
    await expect(set.remove("nope")).rejects.toMatchObject({ code: "missing" });
    expect(set.names()).toEqual(["files"]);
  });

  it("without TLS, only within your own network; with `webRegistries: false`, none", async () => {
    const set = registries();
    await set.init();
    await set.set("local", { url: "http://verdaccio:4873/", credential: "none" });
    const allow = set.live.get("local")?.allowAddress;
    expect(allow?.("10.0.0.5")).toBe(true);
    expect(allow?.("8.8.8.8")).toBe(false);
    expect(allow?.("169.254.169.254")).toBe(false);
    expect(set.live.get("files")?.allowAddress).toBeUndefined();

    const off = registries(false);
    await off.init();
    expect(off.names()).toEqual(["files"]);
    await expect(off.set("npm", { url: URL_A, credential: "none" })).rejects.toMatchObject({
      code: "conflict",
    });
  });

  it("is set up through the admin API, and runs may use it at once", async () => {
    const set = registries();
    await set.init();
    const token = new Secret("e".repeat(40));
    const admin = new AdminServer({
      registry: new Registry(),
      providers: [],
      registries: () => set.names(),
      webRegistries: set,
      token,
    });
    const socket = join(directory, "admin.sock");
    await admin.listen(socket);
    try {
      const client = new EgressAdminClient(socket, token);
      const sealed = await sealSecret(key.publicKey, packageRegistrySeal("npm", URL_A), "t0k");
      await client.setRegistry("npm", { url: URL_A, credential: "bearer", sealed });
      const health = await client.health();
      expect(health.registries).toEqual(["files", "npm"]);
      expect(health.webRegistries).toEqual({ npm: { url: URL_A, credential: "bearer" } });
      expect(JSON.stringify(health)).not.toContain("t0k");
      const about = { project: "p", stage: "s", agent: "a", model: "m", task: "t" };
      await client.register("run-1", {
        address: "10.0.0.2",
        hosts: [],
        models: [],
        mcp: [],
        registries: ["npm"],
        about,
      });
      await expect(
        client.setRegistry("x", { url: "ftp://x", credential: "none" }),
      ).rejects.toMatchObject({ status: 400 });
      await expect(client.removeRegistry("files")).rejects.toMatchObject({ status: 409 });
      await expect(client.removeRegistry("nope")).rejects.toMatchObject({ status: 404 });
      await client.removeRegistry("npm");
      expect((await client.health()).registries).toEqual(["files"]);
    } finally {
      await admin.close();
    }
  });

  it("leaves out a kept registry that no longer parses", async () => {
    const set = registries();
    await set.init();
    await set.set("ok", { url: URL_A, credential: "none" });
    await writeFile(
      join(directory, "state", "registries.json"),
      JSON.stringify({ ok: { url: URL_A, credential: "none" }, bad: { url: "ftp://x" } }),
    );
    const other = registries();
    await other.init();
    expect(other.names()).toEqual(["files", "ok"]);
  });
});
