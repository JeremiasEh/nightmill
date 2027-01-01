/**
 * A secret sealed for one recipient, such as the egress proxy: whoever passes
 * it on cannot read it. Web Crypto only, so that a browser seals and Node opens
 * with the same code.
 *
 * ECDH on P-256 with a key made for each seal, HKDF-SHA-256 and AES-256-GCM:
 * HPKE's base mode in essence, which Web Crypto does not offer itself. The
 * secret's name is authenticated with it, so a blob sealed for one name is
 * refused under another.
 */

// Web Crypto's own types, which a browser and Node name differently.
type CryptoKey = Awaited<ReturnType<typeof crypto.subtle.deriveKey>>;
type CryptoKeyPair = { publicKey: CryptoKey; privateKey: CryptoKey };

const CURVE = { name: "ECDH", namedCurve: "P-256" } as const;
const INFO = new TextEncoder().encode("nightmill sealed v1");

/** What travels: all base64url. */
export interface SealedSecret {
  v: 1;
  /** The sender's public key for this one seal, raw (65 bytes). */
  key: string;
  nonce: string;
  data: string;
}

export class SealedSecretError extends Error {}

function base64url(bytes: Uint8Array): string {
  let text = "";
  for (const byte of bytes) text += String.fromCharCode(byte);
  return btoa(text).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function fromBase64url(text: string): Uint8Array<ArrayBuffer> {
  if (!/^[A-Za-z0-9_-]*$/.test(text)) throw new SealedSecretError("not base64url");
  const binary = atob(text.replace(/-/g, "+").replace(/_/g, "/"));
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

const aad = (name: string) => new TextEncoder().encode(`nightmill sealed ${name}`);

async function aesKey(
  privateKey: CryptoKey,
  publicKey: CryptoKey,
  senderRaw: Uint8Array<ArrayBuffer>,
  recipientRaw: Uint8Array<ArrayBuffer>,
): Promise<CryptoKey> {
  const shared = await crypto.subtle.deriveBits(
    { name: "ECDH", public: publicKey },
    privateKey,
    256,
  );
  const material = await crypto.subtle.importKey("raw", shared, "HKDF", false, ["deriveKey"]);
  const salt = new Uint8Array(senderRaw.length + recipientRaw.length);
  salt.set(senderRaw);
  salt.set(recipientRaw, senderRaw.length);
  return crypto.subtle.deriveKey(
    { name: "HKDF", hash: "SHA-256", salt, info: INFO },
    material,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"],
  );
}

/** Seals `value` under `name` for the holder of the private key to `recipient` (raw, base64url). */
export async function sealSecret(
  recipient: string,
  name: string,
  value: string,
): Promise<SealedSecret> {
  const recipientRaw = fromBase64url(recipient);
  const recipientKey = await crypto.subtle.importKey("raw", recipientRaw, CURVE, false, []);
  const sender = (await crypto.subtle.generateKey(CURVE, true, ["deriveBits"])) as CryptoKeyPair;
  const senderRaw = new Uint8Array(await crypto.subtle.exportKey("raw", sender.publicKey));
  const key = await aesKey(sender.privateKey, recipientKey, senderRaw, recipientRaw);
  const nonce = crypto.getRandomValues(new Uint8Array(12));
  const data = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv: nonce, additionalData: aad(name) },
    key,
    new TextEncoder().encode(value),
  );
  return {
    v: 1,
    key: base64url(senderRaw),
    nonce: base64url(nonce),
    data: base64url(new Uint8Array(data)),
  };
}

/** The recipient's side: a key pair, its private key in PKCS#8 (PEM) to keep. */
export async function newSealingKey(): Promise<{ privateKey: string; publicKey: string }> {
  const pair = (await crypto.subtle.generateKey(CURVE, true, ["deriveBits"])) as CryptoKeyPair;
  const pkcs8 = new Uint8Array(await crypto.subtle.exportKey("pkcs8", pair.privateKey));
  const lines = btoa(String.fromCharCode(...pkcs8)).match(/.{1,64}/g) ?? [];
  return {
    privateKey: `-----BEGIN PRIVATE KEY-----\n${lines.join("\n")}\n-----END PRIVATE KEY-----\n`,
    publicKey: base64url(new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey))),
  };
}

/** The private key to open sealed secrets with, and its public key to tell senders. */
export class SealingKey {
  readonly publicKey: string;
  readonly #privateKey: CryptoKey;

  private constructor(publicKey: string, privateKey: CryptoKey) {
    this.publicKey = publicKey;
    this.#privateKey = privateKey;
  }

  /** From PKCS#8 in PEM, as `openssl genpkey -algorithm EC -pkeyopt ec_paramgen_curve:P-256` writes it. */
  static async fromPem(pem: string): Promise<SealingKey> {
    const body = pem.replace(/-----(BEGIN|END) PRIVATE KEY-----/g, "").replace(/\s+/g, "");
    let privateKey: CryptoKey;
    try {
      const der = Uint8Array.from(atob(body), (char) => char.charCodeAt(0));
      privateKey = await crypto.subtle.importKey("pkcs8", der, CURVE, true, ["deriveBits"]);
    } catch {
      throw new SealedSecretError("the sealing key is not a P-256 private key in PKCS#8 PEM");
    }
    // The public key is in the private one; JWK is the way out of it.
    const { x, y } = await crypto.subtle.exportKey("jwk", privateKey);
    if (x === undefined || y === undefined) throw new SealedSecretError("not an EC key");
    const publicJwk = { kty: "EC", crv: "P-256", x, y, ext: true };
    const publicKey = await crypto.subtle.importKey("jwk", publicJwk, CURVE, true, []);
    const raw = new Uint8Array(await crypto.subtle.exportKey("raw", publicKey));
    return new SealingKey(base64url(raw), privateKey);
  }

  /** The value, if it was sealed for this key under this name; throws otherwise. */
  async open(name: string, sealed: unknown): Promise<string> {
    const blob = sealed as Partial<SealedSecret> | null;
    if (
      typeof blob !== "object" ||
      blob === null ||
      blob.v !== 1 ||
      typeof blob.key !== "string" ||
      typeof blob.nonce !== "string" ||
      typeof blob.data !== "string" ||
      blob.data.length > 64 * 1024
    ) {
      throw new SealedSecretError("not a sealed secret");
    }
    try {
      const senderRaw = fromBase64url(blob.key);
      const senderKey = await crypto.subtle.importKey("raw", senderRaw, CURVE, false, []);
      const key = await aesKey(
        this.#privateKey,
        senderKey,
        senderRaw,
        fromBase64url(this.publicKey),
      );
      const plain = await crypto.subtle.decrypt(
        { name: "AES-GCM", iv: fromBase64url(blob.nonce), additionalData: aad(name) },
        key,
        fromBase64url(blob.data),
      );
      return new TextDecoder("utf-8", { fatal: true }).decode(plain);
    } catch {
      throw new SealedSecretError(`cannot open the secret ${name}: sealed for another key or name`);
    }
  }
}

/**
 * The registry an image comes from, as Docker reads a reference: the first
 * part of the name if it looks like a host (a dot, a port or `localhost`),
 * otherwise Docker Hub. Undefined for a local image id (`sha256:...`).
 */
export function imageRegistry(image: string): string | undefined {
  if (image.startsWith("sha256:")) return undefined;
  const name = image.split("@")[0] ?? image;
  const slash = name.indexOf("/");
  if (slash === -1) return "docker.io";
  const first = name.slice(0, slash).toLowerCase();
  return first.includes(".") || first.includes(":") || first === "localhost" ? first : "docker.io";
}

/**
 * The name a registry's password or token is sealed under for the runner: the
 * registry and the user, so that a sealed login works for them only.
 */
export const registryLoginSeal = (registry: string, username: string) =>
  `registry login ${registry} for ${username}`;

/** The credential of a package registry set up in the web interface, as the egress proxy names it. */
export const packageRegistryCredential = (name: string) =>
  `registry_${name.replace(/-/g, "_")}_token`;

/**
 * What a package registry's credential is sealed under for the egress proxy:
 * the credential and the registry's address, so that a registry whose address
 * is changed afterwards has no credential.
 */
export const packageRegistrySeal = (name: string, url: string) =>
  `${packageRegistryCredential(name)} for ${url}`;
