/**
 * Logins to private image registries, sealed for the runner: it opens one only
 * to pull the image it came with, from that image's registry, and never keeps
 * or logs what it opened.
 */
import { createPrivateKey } from "node:crypto";
import { readFile } from "node:fs/promises";
import type { RegistryLogin } from "@nightmill/sdk";
import { imageRegistry, registryLoginSeal, SealingKey } from "@nightmill/sdk/sealed";

export interface OpenedLogin {
  username: string;
  password: string;
  /** Where Docker and Kubernetes look for it: Docker Hub under its old address. */
  server: string;
}

export class RegistryLoginError extends Error {}

export class RegistryLogins {
  readonly #key: SealingKey | undefined;

  constructor(key?: SealingKey) {
    this.#key = key;
  }

  /**
   * From a file with the private key: PKCS#8, as `setup.sh` makes it, or
   * SEC1 (`EC PRIVATE KEY`), as Helm's `genPrivateKey "ecdsa"` does. Without
   * the file, the runner takes no logins.
   */
  static async fromFile(path: string | undefined): Promise<RegistryLogins> {
    if (path === undefined) return new RegistryLogins();
    let pem: string;
    try {
      pem = await readFile(path, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return new RegistryLogins();
      throw error;
    }
    if (pem.trim() === "") return new RegistryLogins();
    const pkcs8 = pem.includes("BEGIN PRIVATE KEY")
      ? pem
      : createPrivateKey({ key: pem, format: "pem" })
          .export({ type: "pkcs8", format: "pem" })
          .toString();
    return new RegistryLogins(await SealingKey.fromPem(pkcs8));
  }

  /** What browsers seal logins for. */
  get publicKey(): string | undefined {
    return this.#key?.publicKey;
  }

  /** The login, opened, if it is for the registry `image` comes from. */
  async open(login: RegistryLogin, image: string): Promise<OpenedLogin> {
    if (login.registry !== imageRegistry(image)) {
      throw new RegistryLoginError(`the login for ${login.registry} is not for ${image}`);
    }
    if (this.#key === undefined) {
      throw new RegistryLoginError(
        "the runner has no sealing key for registry logins: run ./setup.sh again",
      );
    }
    let password: string;
    try {
      password = await this.#key.open(
        registryLoginSeal(login.registry, login.username),
        login.password,
      );
    } catch {
      throw new RegistryLoginError(
        `the login for ${login.registry} cannot be opened: enter it again under Agents → Registries`,
      );
    }
    return {
      username: login.username,
      password,
      server: login.registry === "docker.io" ? "https://index.docker.io/v1/" : login.registry,
    };
  }
}

/** `X-Registry-Auth` for Docker's API: the login as base64url JSON. */
export function dockerRegistryAuth(login: OpenedLogin): string {
  return Buffer.from(
    JSON.stringify({
      username: login.username,
      password: login.password,
      serveraddress: login.server,
    }),
  ).toString("base64url");
}

/** The content of a `kubernetes.io/dockerconfigjson` Secret with the login. */
export function dockerConfigJson(login: OpenedLogin): string {
  const auth = Buffer.from(`${login.username}:${login.password}`).toString("base64");
  return JSON.stringify({
    auths: { [login.server]: { username: login.username, password: login.password, auth } },
  });
}
