import { execFileSync } from "node:child_process";
import { describe, expect, it } from "vitest";
import {
  imageRegistry,
  newSealingKey,
  registryLoginSeal,
  SealedSecretError,
  SealingKey,
  sealSecret,
} from "./sealed.js";

describe("sealed secrets", () => {
  it("opens only for its key and its name", async () => {
    const pair = await newSealingKey();
    const key = await SealingKey.fromPem(pair.privateKey);
    expect(key.publicKey).toBe(pair.publicKey);

    const sealed = await sealSecret(key.publicKey, "anthropic_api_key", "sk-ant-secret");
    expect(JSON.stringify(sealed)).not.toContain("sk-ant-secret");
    expect(await key.open("anthropic_api_key", sealed)).toBe("sk-ant-secret");
    // Each seal is different.
    const again = await sealSecret(key.publicKey, "anthropic_api_key", "sk-ant-secret");
    expect(again.key).not.toBe(sealed.key);

    await expect(key.open("anthropic_oauth_token", sealed)).rejects.toThrow(SealedSecretError);
    const other = await SealingKey.fromPem((await newSealingKey()).privateKey);
    await expect(other.open("anthropic_api_key", sealed)).rejects.toThrow(/another key or name/);
    const flipped = sealed.data.startsWith("A")
      ? `B${sealed.data.slice(1)}`
      : `A${sealed.data.slice(1)}`;
    await expect(key.open("anthropic_api_key", { ...sealed, data: flipped })).rejects.toThrow(
      SealedSecretError,
    );
    for (const bad of [null, "x", {}, { ...sealed, v: 2 }, { ...sealed, nonce: "%%" }]) {
      await expect(key.open("anthropic_api_key", bad)).rejects.toThrow(SealedSecretError);
    }
  });

  it("takes a key that openssl made", async () => {
    const pem = execFileSync(
      "openssl",
      ["genpkey", "-algorithm", "EC", "-pkeyopt", "ec_paramgen_curve:P-256"],
      { encoding: "utf8" },
    );
    const key = await SealingKey.fromPem(pem);
    const sealed = await sealSecret(key.publicKey, "x_token", "value");
    expect(await key.open("x_token", sealed)).toBe("value");
    await expect(
      SealingKey.fromPem("-----BEGIN PRIVATE KEY-----\nAAAA\n-----END PRIVATE KEY-----"),
    ).rejects.toThrow(/PKCS#8/);
  });
});

describe("the registry of an image", () => {
  it("is the first part of its name where that is a host, otherwise Docker Hub", () => {
    const at = `@sha256:${"a".repeat(64)}`;
    expect(imageRegistry(`ghcr.io/acme/agent${at}`)).toBe("ghcr.io");
    expect(imageRegistry(`Registry.Example.com:5000/agent${at}`)).toBe("registry.example.com:5000");
    expect(imageRegistry(`localhost/agent${at}`)).toBe("localhost");
    expect(imageRegistry(`acme/agent${at}`)).toBe("docker.io");
    expect(imageRegistry(`node${at}`)).toBe("docker.io");
    expect(imageRegistry(`sha256:${"a".repeat(64)}`)).toBeUndefined();
  });

  it("is part of what a login is sealed under, with the user", () => {
    expect(registryLoginSeal("ghcr.io", "bot")).toBe("registry login ghcr.io for bot");
  });
});
