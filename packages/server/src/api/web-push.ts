import {
  createCipheriv,
  createECDH,
  createPrivateKey,
  hkdfSync,
  type KeyObject,
  randomBytes,
  sign,
} from "node:crypto";

/**
 * Web Push without a library: messages encrypted for the browser (RFC 8291,
 * `aes128gcm`), and the server named by a key of its own (VAPID, RFC 8292),
 * which the browser learned when it allowed the messages.
 */

const b64 = (bytes: Uint8Array) => Buffer.from(bytes).toString("base64url");
const unb64 = (text: string) => Buffer.from(text, "base64url");

/** The push services of the browsers' makers: nightmill sends to no other address. */
const PUSH_SERVICES = [
  /^fcm\.googleapis\.com$/, // Chrome, Edge on Android, Samsung Internet
  /^android\.googleapis\.com$/,
  /^updates\.push\.services\.mozilla\.com$/, // Firefox
  /^web\.push\.apple\.com$/, // Safari, also on iPhone and iPad
  /^[a-z0-9-]+\.notify\.windows\.com$/, // Edge on Windows
];

/** Whether an endpoint is a push service's, over HTTPS: anything else is refused. */
export function isPushService(endpoint: string): boolean {
  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    return false;
  }
  return (
    url.protocol === "https:" &&
    url.port === "" &&
    url.username === "" &&
    PUSH_SERVICES.some((host) => host.test(url.hostname))
  );
}

export interface VapidKeys {
  /** Uncompressed P-256 point, base64url: what browsers take as `applicationServerKey`. */
  publicKey: string;
  privateKey: KeyObject;
}

/** The server's key pair, from a 32-byte seed: the same for as long as the seed is. */
export function vapidKeys(seed: Uint8Array): VapidKeys {
  const ecdh = createECDH("prime256v1");
  ecdh.setPrivateKey(Buffer.from(seed).subarray(0, 32));
  const point = ecdh.getPublicKey();
  const privateKey = createPrivateKey({
    key: {
      kty: "EC",
      crv: "P-256",
      d: b64(ecdh.getPrivateKey()),
      x: b64(point.subarray(1, 33)),
      y: b64(point.subarray(33, 65)),
    },
    format: "jwk",
  });
  return { publicKey: b64(point), privateKey };
}

/** The `Authorization` header for a push service: a signed token, valid for 12 hours. */
export function vapidAuthorization(
  endpoint: string,
  keys: VapidKeys,
  subject: string,
  now = Date.now(),
): string {
  const header = b64(Buffer.from(JSON.stringify({ typ: "JWT", alg: "ES256" })));
  const claims = b64(
    Buffer.from(
      JSON.stringify({
        aud: new URL(endpoint).origin,
        exp: Math.floor(now / 1000) + 12 * 3600,
        sub: subject,
      }),
    ),
  );
  const signature = sign("sha256", Buffer.from(`${header}.${claims}`), {
    key: keys.privateKey,
    dsaEncoding: "ieee-p1363",
  });
  return `vapid t=${header}.${claims}.${b64(signature)}, k=${keys.publicKey}`;
}

export interface BrowserKeys {
  /** The browser's public key, base64url. */
  p256dh: string;
  /** Its authentication secret, base64url. */
  auth: string;
}

/**
 * The message, encrypted for one browser, in a single record. `sender` and
 * `salt` are random unless given, as only tests do.
 */
export function encryptPush(
  plaintext: Uint8Array,
  browser: BrowserKeys,
  given: { sender?: Uint8Array; salt?: Uint8Array } = {},
): Buffer {
  const browserKey = unb64(browser.p256dh);
  const auth = unb64(browser.auth);
  if (browserKey.length !== 65 || browserKey[0] !== 4) throw new Error("not a P-256 public key");
  if (auth.length !== 16) throw new Error("the authentication secret is not 16 bytes");
  const ecdh = createECDH("prime256v1");
  if (given.sender) ecdh.setPrivateKey(Buffer.from(given.sender));
  else ecdh.generateKeys();
  const senderKey = ecdh.getPublicKey();
  const shared = ecdh.computeSecret(browserKey);
  const salt = Buffer.from(given.salt ?? randomBytes(16));

  const keyInfo = Buffer.concat([Buffer.from("WebPush: info\0"), browserKey, senderKey]);
  const ikm = Buffer.from(hkdfSync("sha256", shared, auth, keyInfo, 32));
  const cek = Buffer.from(hkdfSync("sha256", ikm, salt, "Content-Encoding: aes128gcm\0", 16));
  const nonce = Buffer.from(hkdfSync("sha256", ikm, salt, "Content-Encoding: nonce\0", 12));

  const cipher = createCipheriv("aes-128-gcm", cek, nonce);
  // The last (and only) record ends with the delimiter 2.
  const body = Buffer.concat([
    cipher.update(Buffer.concat([Buffer.from(plaintext), Buffer.from([2])])),
    cipher.final(),
    cipher.getAuthTag(),
  ]);
  const recordSize = Buffer.alloc(4);
  recordSize.writeUInt32BE(4096);
  return Buffer.concat([salt, recordSize, Buffer.from([senderKey.length]), senderKey, body]);
}

/** What a push service said: `gone` means the browser no longer takes messages. */
export type PushOutcome = { sent: true } | { sent: false; gone: boolean; reason: string };

/** Sends one message to one browser. */
export async function sendPush(
  subscription: { endpoint: string } & BrowserKeys,
  message: unknown,
  options: { keys: VapidKeys; subject: string; ttlSeconds?: number; fetch?: typeof fetch },
): Promise<PushOutcome> {
  if (!isPushService(subscription.endpoint)) {
    return { sent: false, gone: true, reason: "not a push service's address" };
  }
  const body = encryptPush(Buffer.from(JSON.stringify(message)), subscription);
  const response = await (options.fetch ?? fetch)(subscription.endpoint, {
    method: "POST",
    headers: {
      authorization: vapidAuthorization(subscription.endpoint, options.keys, options.subject),
      "content-encoding": "aes128gcm",
      "content-type": "application/octet-stream",
      ttl: String(options.ttlSeconds ?? 24 * 3600),
      urgency: "high",
    },
    body,
    redirect: "error",
    signal: AbortSignal.timeout(10_000),
  });
  if (response.ok) return { sent: true };
  // 404 and 410: the browser unsubscribed, or the subscription expired.
  const gone = response.status === 404 || response.status === 410;
  return { sent: false, gone, reason: `the push service answered ${response.status}` };
}
