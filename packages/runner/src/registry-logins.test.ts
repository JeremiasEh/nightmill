import { generateKeyPairSync } from "node:crypto";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { newSealingKey, registryLoginSeal, sealSecret } from "@nightmill/sdk/sealed";
import { describe, expect, it } from "vitest";
import { dockerConfigJson, RegistryLogins } from "./registry-logins.js";

const image = `ghcr.io/acme/agent@sha256:${"a".repeat(64)}`;

async function keyFile(pem: string): Promise<string> {
  const file = path.join(await mkdtemp(path.join(tmpdir(), "logins-")), "sealing_key");
  await writeFile(file, pem);
  return file;
}

describe("registry logins", () => {
  it("opens a login sealed for the runner, for its registry and user only", async () => {
    const { privateKey, publicKey } = await newSealingKey();
    const logins = await RegistryLogins.fromFile(await keyFile(privateKey));
    expect(logins.publicKey).toBe(publicKey);
    const login = {
      registry: "ghcr.io",
      username: "bot",
      password: await sealSecret(publicKey, registryLoginSeal("ghcr.io", "bot"), "token"),
    };
    expect(await logins.open(login, image)).toEqual({
      username: "bot",
      password: "token",
      server: "ghcr.io",
    });
    // Not for an image of another registry, nor under another user.
    await expect(logins.open(login, `quay.io/acme/agent@sha256:${"a".repeat(64)}`)).rejects.toThrow(
      /not for/,
    );
    await expect(logins.open({ ...login, username: "root" }, image)).rejects.toThrow(
      /cannot be opened/,
    );
  });

  it("reads the key as Helm makes it, and takes none without a file", async () => {
    const { privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
    const sec1 = privateKey.export({ type: "sec1", format: "pem" }).toString();
    expect((await RegistryLogins.fromFile(await keyFile(sec1))).publicKey).toMatch(/^[\w-]{80,}$/);
    const none = await RegistryLogins.fromFile("/nonexistent/sealing_key");
    expect(none.publicKey).toBeUndefined();
    await expect(
      none.open({ registry: "ghcr.io", username: "bot", password: {} as never }, image),
    ).rejects.toThrow(/no sealing key/);
  });

  it("writes Docker Hub's login under its old address, as Kubernetes wants it", () => {
    expect(
      JSON.parse(
        dockerConfigJson({ username: "u", password: "p", server: "https://index.docker.io/v1/" }),
      ),
    ).toEqual({
      auths: { "https://index.docker.io/v1/": { username: "u", password: "p", auth: "dTpw" } },
    });
  });
});
