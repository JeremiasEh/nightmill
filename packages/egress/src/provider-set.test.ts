import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Logger, PluginRegistry, Secret } from "@nightmill/sdk";
import { newSealingKey, SealingKey, sealSecret } from "@nightmill/sdk/sealed";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { EgressAdminClient } from "./admin/client.js";
import { AdminServer } from "./admin/server.js";
import anthropic from "./anthropic.js";
import bedrock from "./bedrock.js";
import { customAddressAllowed, ManagedProviders } from "./managed-providers.js";
import openai from "./openai.js";
import { ProviderSet } from "./provider-set.js";
import { Registry } from "./registry.js";
import { SealedCredentials } from "./sealed-credentials.js";
import vertex from "./vertex.js";

const quiet: Logger = { debug() {}, info() {}, warn() {}, error() {} };

describe("model providers set up in the web interface", () => {
  let directory: string;
  let key: SealingKey;

  const make = async (
    options: {
      allowSubscription?: boolean;
      webProviders?: "all" | "known" | "none";
      logger?: Logger;
    } = {},
  ) => {
    const plugins = new PluginRegistry();
    for (const plugin of [anthropic, openai, bedrock, vertex]) plugins.register(plugin);
    const set = new ProviderSet({
      plugins,
      credentials: new SealedCredentials({
        files: directory,
        directory: join(directory, "state"),
        key,
      }),
      managed: new ManagedProviders(join(directory, "state")),
      file: { anthropic: { credential: "api-key" } },
      allowSubscription: options.allowSubscription ?? false,
      ...(options.webProviders ? { webProviders: options.webProviders } : {}),
      logger: options.logger ?? quiet,
    });
    await set.init();
    return set;
  };

  beforeEach(async () => {
    directory = mkdtempSync(join(tmpdir(), "nightmill-providers-"));
    key = await SealingKey.fromPem((await newSealingKey()).privateKey);
  });
  afterEach(() => rmSync(directory, { recursive: true, force: true }));

  it("seals a provider's key with its address, so that another address cannot use it", async () => {
    const set = await make();
    const managed = set.managed();
    await managed.set("ollama", { kind: "custom", upstream: "http://ollama:11434/v1" });
    const status = (await set.status()).ollama;
    expect(status).toEqual({
      name: "ollama_api_key",
      source: "missing",
      seal: "ollama_api_key for http://ollama:11434/v1",
    });

    // Sealed under the name alone, as for a provider of the config file: refused.
    await expect(
      set.setCredential("ollama_api_key", await sealSecret(key.publicKey, "ollama_api_key", "k1")),
    ).rejects.toThrow(/cannot open/);
    await set.setCredential(
      "ollama_api_key",
      await sealSecret(key.publicKey, status?.seal ?? "", "k1"),
    );
    const credential = await set.providers.get("ollama")?.credential();
    expect(credential?.type === "api-key" && credential.key.reveal()).toBe("k1");

    // Another address: the key is gone, and has to be entered again.
    await managed.set("ollama", { kind: "custom", upstream: "https://models.example.com/v1" });
    expect((await set.status()).ollama).toMatchObject({ source: "missing" });
    await expect(set.providers.get("ollama")?.credential()).rejects.toThrow(/missing/);
  });

  it("checks a sealed key at start under its address: no false warning, and the real one", async () => {
    await (await make())
      .managed()
      .set("ollama", { kind: "custom", upstream: "http://ollama:11434/v1" });
    const warnings: string[] = [];
    // Only the provider of the web interface: the config file's anthropic has no key here.
    const logger = {
      ...quiet,
      warn: (message: string) => void (message.includes("ollama") && warnings.push(message)),
    };
    await make({ logger });
    expect(warnings).toEqual([expect.stringMatching(/^the credential ollama_api_key is missing/)]);
    expect(warnings.join()).not.toMatch(/cannot open/);

    const set = await make();
    const seal = (await set.status()).ollama?.seal ?? "";
    await set.setCredential("ollama_api_key", await sealSecret(key.publicKey, seal, "k1"));
    warnings.length = 0;
    const again = await make({ logger });
    expect(warnings).toEqual([]);
    const credential = await again.providers.get("ollama")?.credential();
    expect(credential?.type === "api-key" && credential.key.reveal()).toBe("k1");
  });

  it("names the provider in what its plugin logs", async () => {
    await (await make())
      .managed()
      .set("ollama", { kind: "custom", upstream: "http://ollama:11434/v1" });
    const warnings: [string, unknown][] = [];
    await make({
      logger: { ...quiet, warn: (message, fields) => void warnings.push([message, fields]) },
    });
    expect(warnings).toEqual(
      expect.arrayContaining([
        [expect.stringMatching(/ollama_api_key is missing/), { provider: "ollama" }],
        [expect.stringMatching(/anthropic_api_key is missing/), { provider: "anthropic" }],
      ]),
    );
  });

  it("keeps Vertex AI's key in another region, not in another project", async () => {
    const set = await make();
    await set.managed().set("vertex", { kind: "vertex", project: "shop-prod" });
    expect(set.providers.get("vertex")?.upstream).toBe("https://aiplatform.googleapis.com/v1");
    const status = (await set.status()).vertex;
    expect(status?.seal).toBe("vertex_service_account for Vertex AI project shop-prod");
    await set.setCredential(
      "vertex_service_account",
      await sealSecret(key.publicKey, status?.seal ?? "", "{}"),
    );

    await set
      .managed()
      .set("vertex", { kind: "vertex", project: "shop-prod", region: "europe-west1" });
    expect(set.providers.get("vertex")?.upstream).toBe(
      "https://europe-west1-aiplatform.googleapis.com/v1",
    );
    expect((await set.status()).vertex).toMatchObject({ source: "sealed" });
    expect(await (await make()).status()).toMatchObject({ vertex: { source: "sealed" } });

    await set.managed().set("vertex", { kind: "vertex", project: "shop-test", region: "global" });
    expect((await set.status()).vertex).toMatchObject({ source: "missing" });
  });

  it("seals a Vertex AI key of an earlier version, bound to its address, again for its project", async () => {
    await (await make()).managed().set("vertex", { kind: "vertex", project: "shop-prod" });
    const state = join(directory, "state", "sealed");
    mkdirSync(state, { recursive: true });
    const old = await sealSecret(
      key.publicKey,
      "vertex_service_account for https://aiplatform.googleapis.com/v1",
      "the key file",
    );
    writeFileSync(join(state, "vertex_service_account"), JSON.stringify(old));

    await make();
    const now = JSON.parse(readFileSync(join(state, "vertex_service_account"), "utf8"));
    expect(await key.open("vertex_service_account for Vertex AI project shop-prod", now)).toBe(
      "the key file",
    );
    await expect(
      key.open("vertex_service_account for https://aiplatform.googleapis.com/v1", now),
    ).rejects.toThrow();
  });

  it("gives known providers their addresses itself, and keeps them across restarts", async () => {
    const set = await make();
    await set.managed().set("openai", { kind: "openai" });
    await set.managed().set("bedrock", { kind: "bedrock", region: "eu-central-1" });
    expect(set.providers.get("openai")?.upstream).toBe("https://api.openai.com/v1");
    expect(set.providers.get("bedrock")?.upstream).toBe(
      "https://bedrock-runtime.eu-central-1.amazonaws.com",
    );
    // No address of its own can be given.
    await expect(
      set.managed().set("openai", { kind: "openai", upstream: "https://evil.example.com" }),
    ).rejects.toThrow(/upstream/);

    const again = await make();
    expect(again.names().sort()).toEqual(["anthropic", "bedrock", "openai"]);
    expect(again.providers.get("bedrock")?.upstream).toBe(
      "https://bedrock-runtime.eu-central-1.amazonaws.com",
    );
    await again.managed().remove("bedrock");
    expect((await make()).names().sort()).toEqual(["anthropic", "openai"]);
  });

  it("takes up what another replica on the same volume set up or removed", async () => {
    const one = await make();
    const two = await make();
    await one.managed().set("openai", { kind: "openai" });
    expect(await two.refresh()).toBe(true);
    expect(two.names().sort()).toEqual(["anthropic", "openai"]);
    expect(await two.refresh()).toBe(false);

    // Each writes what the other did first, and nothing is lost.
    await two.managed().set("ollama", { kind: "custom", upstream: "http://ollama:11434/v1" });
    await one.managed().set("bedrock", { kind: "bedrock", region: "eu-central-1" });
    expect(Object.keys(one.managed().all()).sort()).toEqual(["bedrock", "ollama", "openai"]);
    await two.refresh();
    expect(two.names().sort()).toEqual(["anthropic", "bedrock", "ollama", "openai"]);
    expect((await two.status()).ollama?.seal).toBe("ollama_api_key for http://ollama:11434/v1");

    await one.managed().remove("ollama");
    await two.refresh();
    expect(two.names().sort()).toEqual(["anthropic", "bedrock", "openai"]);
    expect((await two.status()).ollama).toBeUndefined();
  });

  it.each([
    ["the config file's own", "anthropic", { kind: "anthropic" }, /config file/],
    [
      "a custom one named as a known one",
      "openai",
      { kind: "custom", upstream: "https://x.example.com/v1" },
      /known provider/,
    ],
    [
      "the cloud's metadata service",
      "meta",
      { kind: "custom", upstream: "http://169.254.169.254/v1" },
      /metadata/,
    ],
    [
      "the metadata service by name",
      "meta",
      { kind: "custom", upstream: "http://metadata.google.internal/v1" },
      /metadata/,
    ],
    [
      "the proxy's own host",
      "self",
      { kind: "custom", upstream: "http://127.0.0.1:3129/v1" },
      /own host/,
    ],
    [
      "a subscription the operator did not allow",
      "claude",
      { kind: "anthropic", credential: "oauth" },
      /allowSubscription/,
    ],
    ["an unknown kind", "x", { kind: "telnet" }, /kind/],
  ])("refuses %s", async (_what, name, input, problem) => {
    const set = await make();
    await expect(set.managed().set(name, input)).rejects.toThrow(problem);
    expect(set.names()).toEqual(["anthropic"]);
  });

  it("is set up through the admin API, and runs may use it at once", async () => {
    const set = await make();
    const token = new Secret("e".repeat(40));
    const admin = new AdminServer({
      registry: new Registry(),
      providers: () => set.names(),
      managed: set.managed(),
      token,
      credentials: {
        publicKey: key.publicKey,
        status: () => set.status(),
        set: (name, sealed) => set.setCredential(name, sealed),
      },
    });
    const socket = join(directory, "admin.sock");
    await admin.listen(socket);
    try {
      const client = new EgressAdminClient(socket, token);
      await client.setProvider("vllm", {
        kind: "custom",
        upstream: "http://vllm:8000/v1",
        credential: "none",
      });
      const health = await client.health();
      expect(health.providers).toEqual(["anthropic", "vllm"]);
      expect(health.managed).toEqual({
        vllm: { kind: "custom", upstream: "http://vllm:8000/v1", credential: "none" },
      });
      expect(health.allowSubscription).toBe(false);
      const about = { project: "p", stage: "s", agent: "a", model: "m", task: "t" };
      await client.register("run-1", {
        address: "10.0.0.2",
        hosts: [],
        models: ["vllm"],
        mcp: [],
        about,
      });

      await expect(
        client.setProvider("x", { kind: "custom", upstream: "ftp://x" }),
      ).rejects.toMatchObject({
        status: 400,
      });
      await expect(client.removeProvider("anthropic")).rejects.toMatchObject({ status: 409 });
      await client.removeProvider("vllm");
      expect((await client.health()).providers).toEqual(["anthropic"]);
    } finally {
      await admin.close();
    }
  });

  it("sends over plain http only within your own network", async () => {
    const set = await make();
    await set.managed().set("plain", { kind: "custom", upstream: "http://models.example.com/v1" });
    await set.managed().set("tls", { kind: "custom", upstream: "https://models.example.com/v1" });
    const plain = set.providers.get("plain")?.allowAddress;
    const tls = set.providers.get("tls")?.allowAddress;
    expect([plain?.("192.168.1.5"), plain?.("8.8.8.8"), plain?.("169.254.169.254")]).toEqual([
      true,
      false,
      false,
    ]);
    expect([tls?.("192.168.1.5"), tls?.("8.8.8.8"), tls?.("169.254.169.254")]).toEqual([
      true,
      true,
      false,
    ]);
  });

  it("takes only what the operator allows: webProviders", async () => {
    const known = await make({ webProviders: "known" });
    expect(known.managed().allowCustom).toBe(false);
    await known.managed().set("openai", { kind: "openai" });
    await expect(
      known.managed().set("ollama", { kind: "custom", upstream: "http://ollama:11434/v1" }),
    ).rejects.toThrow(/only known providers/);
    await expect(
      (await make({ webProviders: "none" })).managed().set("x", { kind: "openai" }),
    ).rejects.toThrow(/no providers/);
  });

  it("takes a subscription where the operator allows it", async () => {
    const set = await make({ allowSubscription: true });
    await set.managed().set("claude", { kind: "anthropic", credential: "oauth" });
    expect((await set.status()).claude).toMatchObject({ name: "claude_oauth_token" });
  });
});

describe("where a custom provider may point", () => {
  it.each([
    ["10.0.0.5", true],
    ["192.168.1.20", true],
    ["203.0.113.7", true],
    ["127.0.0.1", false],
    ["169.254.169.254", false],
    ["::1", false],
    ["::ffff:169.254.169.254", false],
    ["fe80::1", false],
    ["fd00:ec2::254", false],
    ["0.0.0.0", false],
    ["not-an-address", false],
  ])("%s: %s", (address, allowed) => {
    expect(customAddressAllowed(address)).toBe(allowed);
  });
});
