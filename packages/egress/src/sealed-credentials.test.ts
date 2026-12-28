import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Secret } from "@nightmill/sdk";
import { newSealingKey, SealingKey, sealSecret } from "@nightmill/sdk/sealed";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { EgressAdminClient } from "./admin/client.js";
import type { CredentialStatus } from "./admin/protocol.js";
import { AdminServer } from "./admin/server.js";
import { Registry } from "./registry.js";
import { SealedCredentials } from "./sealed-credentials.js";

const NAME = "anthropic_api_key";

describe("sealed credentials", () => {
  let directory: string;
  let key: SealingKey;
  let credentials: SealedCredentials;

  beforeEach(async () => {
    directory = mkdtempSync(join(tmpdir(), "nightmill-sealed-"));
    key = await SealingKey.fromPem((await newSealingKey()).privateKey);
    credentials = new SealedCredentials({
      files: directory,
      directory: join(directory, "state"),
      key,
    });
  });

  afterEach(() => rmSync(directory, { recursive: true, force: true }));

  it("keeps a credential sealed, and opens it for each request", async () => {
    const read = credentials.secrets("anthropic");
    await expect(read("api_key")).rejects.toThrow(/enter it on nightmill's Setup page/);
    expect(await credentials.source(NAME)).toBe("missing");

    await credentials.set(NAME, await sealSecret(key.publicKey, NAME, " sk-ant-1 "));
    expect(await credentials.source(NAME)).toBe("sealed");
    expect((await read("api_key")).reveal()).toBe("sk-ant-1");
    const kept = join(directory, "state", "sealed", NAME);
    expect(readFileSync(kept, "utf8")).not.toContain("sk-ant-1");
    expect(statSync(kept).mode & 0o777).toBe(0o600);
    expect(statSync(join(directory, "state", "sealed")).mode & 0o777).toBe(0o700);

    // A new one takes effect at once; nothing is left half-written.
    await credentials.set(NAME, await sealSecret(key.publicKey, NAME, "sk-ant-2"));
    expect((await read("api_key")).reveal()).toBe("sk-ant-2");
    expect(readdirSync(join(directory, "state", "sealed"))).toEqual([NAME]);
  });

  it("lets a file win, and refuses what it cannot open", async () => {
    await expect(
      credentials.set(NAME, await sealSecret(key.publicKey, "anthropic_oauth_token", "x")),
    ).rejects.toMatchObject({ code: "invalid" });
    const other = await SealingKey.fromPem((await newSealingKey()).privateKey);
    await expect(
      credentials.set(NAME, await sealSecret(other.publicKey, NAME, "x")),
    ).rejects.toMatchObject({ code: "invalid" });
    await expect(
      credentials.set(NAME, await sealSecret(key.publicKey, NAME, "  ")),
    ).rejects.toThrow(/empty/);
    await expect(credentials.set("../x_y", {})).rejects.toMatchObject({ code: "invalid" });

    writeFileSync(join(directory, NAME), "from-file\n");
    expect(await credentials.source(NAME)).toBe("file");
    expect((await credentials.secrets("anthropic")("api_key")).reveal()).toBe("from-file");
    await expect(
      credentials.set(NAME, await sealSecret(key.publicKey, NAME, "x")),
    ).rejects.toMatchObject({ code: "conflict" });
  });

  it("takes nothing sealed without a key", async () => {
    const without = new SealedCredentials({
      files: directory,
      directory: join(directory, "state"),
      key: undefined,
    });
    expect(without.publicKey).toBeUndefined();
    await expect(without.set(NAME, {})).rejects.toThrow(/sealing_key/);
  });

  describe("through the admin API", () => {
    const token = new Secret("e".repeat(40));
    let admin: AdminServer;
    let client: EgressAdminClient;

    beforeEach(async () => {
      admin = new AdminServer({
        registry: new Registry(),
        providers: ["anthropic"],
        token,
        credentials: {
          publicKey: credentials.publicKey,
          status: async (): Promise<Record<string, CredentialStatus>> => ({
            anthropic: { name: NAME, source: await credentials.source(NAME) },
          }),
          set: (name, sealed) => credentials.set(name, sealed),
        },
      });
      await admin.listen(join(directory, "admin.sock"));
      client = new EgressAdminClient(join(directory, "admin.sock"), token);
    });

    afterEach(async () => {
      await admin.close();
    });

    const register = () =>
      client.register("run-1", {
        address: "172.30.0.2",
        hosts: [],
        models: ["anthropic"],
        mcp: [],
        about: { project: "shop", stage: "build", agent: "developer", model: "a/b", task: "" },
      });

    it("says what to seal for, takes the sealed credential, and lets runs use it", async () => {
      expect(await client.health()).toEqual({
        providers: ["anthropic"],
        mcp: [],
        registries: [],
        sealingKey: key.publicKey,
        credentials: { anthropic: { name: NAME, source: "missing" } },
      });
      await expect(register()).rejects.toThrow(/enter them on nightmill's Setup page/);

      await client.setCredential(NAME, await sealSecret(key.publicKey, NAME, "sk-ant"));
      expect((await client.health()).credentials?.anthropic?.source).toBe("sealed");
      await register();
    });

    it("refuses other names and what it cannot open", async () => {
      await expect(client.setCredential("anthropic_oauth_token", {})).rejects.toMatchObject({
        status: 404,
      });
      await expect(client.setCredential(NAME, { v: 1 })).rejects.toMatchObject({ status: 400 });
      writeFileSync(join(directory, NAME), "from-file");
      await expect(
        client.setCredential(NAME, await sealSecret(key.publicKey, NAME, "x")),
      ).rejects.toMatchObject({ status: 409 });
    });
  });
});
