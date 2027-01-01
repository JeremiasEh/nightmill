import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AdminServer, Registry } from "@nightmill/egress";
import { ModelAccessError, Secret } from "@nightmill/sdk";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { DockerClient } from "./docker/client.js";
import { ProxyEgressGateway } from "./egress-proxy.js";

describe("ProxyEgressGateway's model access", () => {
  const token = new Secret("e".repeat(40));
  let directory: string;
  let admin: AdminServer;
  let gateway: ProxyEgressGateway;
  const received: unknown[] = [];

  beforeEach(async () => {
    directory = mkdtempSync(join(tmpdir(), "nightmill-gateway-"));
    admin = new AdminServer({
      registry: new Registry(),
      providers: ["anthropic"],
      token,
      credentials: {
        publicKey: "public",
        status: async () => ({ anthropic: { name: "anthropic_api_key", source: "missing" } }),
        set: async (_name, sealed) => {
          if ((sealed as { bad?: boolean }).bad) {
            throw Object.assign(new Error("cannot open the secret"), { code: "invalid" });
          }
          received.push(sealed);
        },
      },
    });
    await admin.listen(join(directory, "admin.sock"));
    gateway = new ProxyEgressGateway(
      { container: "egress", adminSocket: join(directory, "admin.sock"), token },
      {} as DockerClient,
    );
  });

  afterEach(async () => {
    await admin.close();
    rmSync(directory, { recursive: true, force: true });
  });

  it("tells what to seal for, and passes the sealed credential on", async () => {
    expect(await gateway.modelAccess.status()).toEqual({
      sealingKey: "public",
      credentials: { anthropic: { name: "anthropic_api_key", source: "missing" } },
      registries: [],
    });
    await gateway.modelAccess.set("anthropic_api_key", { v: 1 });
    expect(received).toEqual([{ v: 1 }]);
  });

  it("says what the proxy refused, with its reason only", async () => {
    const refused = gateway.modelAccess.set("anthropic_api_key", { bad: true });
    await expect(refused).rejects.toBeInstanceOf(ModelAccessError);
    await expect(refused).rejects.toMatchObject({ status: 400, message: "cannot open the secret" });
  });
});
