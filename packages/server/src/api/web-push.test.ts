import {
  createDecipheriv,
  createECDH,
  createPublicKey,
  hkdfSync,
  randomBytes,
  verify,
} from "node:crypto";
import { describe, expect, it } from "vitest";
import { encryptPush, isPushService, sendPush, vapidAuthorization, vapidKeys } from "./web-push.js";

const unb64 = (text: string) => Buffer.from(text, "base64url");

/** What a browser does with a message: the other side of RFC 8291, written apart from it. */
function decrypt(body: Buffer, browserPrivate: Buffer, auth: Buffer): string {
  const salt = body.subarray(0, 16);
  const idLength = body[20] as number;
  const senderKey = body.subarray(21, 21 + idLength);
  const ecdh = createECDH("prime256v1");
  ecdh.setPrivateKey(browserPrivate);
  const shared = ecdh.computeSecret(senderKey);
  const info = Buffer.concat([Buffer.from("WebPush: info\0"), ecdh.getPublicKey(), senderKey]);
  const ikm = Buffer.from(hkdfSync("sha256", shared, auth, info, 32));
  const key = Buffer.from(hkdfSync("sha256", ikm, salt, "Content-Encoding: aes128gcm\0", 16));
  const nonce = Buffer.from(hkdfSync("sha256", ikm, salt, "Content-Encoding: nonce\0", 12));
  const record = body.subarray(21 + idLength);
  const decipher = createDecipheriv("aes-128-gcm", key, nonce);
  decipher.setAuthTag(record.subarray(-16));
  const padded = Buffer.concat([decipher.update(record.subarray(0, -16)), decipher.final()]);
  expect(padded.at(-1)).toBe(2);
  return padded.subarray(0, -1).toString();
}

describe("Web Push", () => {
  it("encrypts as RFC 8291's example does", () => {
    const body = encryptPush(
      Buffer.from("When I grow up, I want to be a watermelon"),
      {
        p256dh:
          "BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4",
        auth: "BTBZMqHH6r4Tts7J_aSIgg",
      },
      {
        sender: unb64("yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw"),
        salt: unb64("DGv6ra1nlYgDCS1FRnbzlw"),
      },
    );
    expect(body.toString("base64url")).toBe(
      "DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN",
    );
  });

  it("encrypts so that the browser can read it, and only it", () => {
    const browser = createECDH("prime256v1");
    browser.generateKeys();
    const auth = randomBytes(16);
    const keys = {
      p256dh: browser.getPublicKey().toString("base64url"),
      auth: auth.toString("base64url"),
    };
    const body = encryptPush(Buffer.from('{"title":"SHOP-1"}'), keys);
    expect(decrypt(body, browser.getPrivateKey(), auth)).toBe('{"title":"SHOP-1"}');
    expect(() => decrypt(body, browser.getPrivateKey(), randomBytes(16))).toThrow();
  });

  it("signs for the push service's origin with the server's key, the same from the same seed", () => {
    const seed = randomBytes(32);
    const keys = vapidKeys(seed);
    expect(vapidKeys(seed).publicKey).toBe(keys.publicKey);
    expect(unb64(keys.publicKey)).toHaveLength(65);
    const header = vapidAuthorization(
      "https://fcm.googleapis.com/fcm/send/abc",
      keys,
      "https://nightmill.example.com",
      Date.UTC(2026, 11, 31),
    );
    const [, token, key] = /^vapid t=([^,]+), k=(.+)$/.exec(header) ?? [];
    expect(key).toBe(keys.publicKey);
    const [head, claims, signature] = (token ?? "").split(".");
    expect(JSON.parse(unb64(claims ?? "").toString())).toEqual({
      aud: "https://fcm.googleapis.com",
      exp: Date.UTC(2026, 11, 31) / 1000 + 12 * 3600,
      sub: "https://nightmill.example.com",
    });
    const point = unb64(keys.publicKey);
    const publicKey = createPublicKey({
      key: {
        kty: "EC",
        crv: "P-256",
        x: point.subarray(1, 33).toString("base64url"),
        y: point.subarray(33).toString("base64url"),
      },
      format: "jwk",
    });
    expect(
      verify(
        "sha256",
        Buffer.from(`${head}.${claims}`),
        { key: publicKey, dsaEncoding: "ieee-p1363" },
        unb64(signature ?? ""),
      ),
    ).toBe(true);
  });

  it("sends only to the browsers' push services", async () => {
    expect(isPushService("https://fcm.googleapis.com/fcm/send/x")).toBe(true);
    expect(isPushService("https://web.push.apple.com/QH")).toBe(true);
    expect(isPushService("https://wns2-am3p.notify.windows.com/w/?token=x")).toBe(true);
    expect(isPushService("http://fcm.googleapis.com/x")).toBe(false);
    expect(isPushService("https://fcm.googleapis.com:8443/x")).toBe(false);
    expect(isPushService("https://fcm.googleapis.com.evil.example/x")).toBe(false);
    expect(isPushService("https://169.254.169.254/latest")).toBe(false);
    expect(isPushService("not a url")).toBe(false);

    const browser = createECDH("prime256v1");
    browser.generateKeys();
    const subscription = {
      endpoint: "https://updates.push.services.mozilla.com/wpush/v2/x",
      p256dh: browser.getPublicKey().toString("base64url"),
      auth: randomBytes(16).toString("base64url"),
    };
    const keys = vapidKeys(randomBytes(32));
    const seen: { url: string; init: RequestInit }[] = [];
    const answer = (status: number) =>
      (async (url: string, init: RequestInit) => {
        seen.push({ url, init });
        return new Response(null, { status });
      }) as unknown as typeof fetch;
    const options = { keys, subject: "https://nightmill.example.com" };
    expect(
      await sendPush(subscription, { title: "t" }, { ...options, fetch: answer(201) }),
    ).toEqual({ sent: true });
    expect(seen[0]?.init.headers).toMatchObject({ "content-encoding": "aes128gcm", ttl: "86400" });
    expect(await sendPush(subscription, {}, { ...options, fetch: answer(410) })).toMatchObject({
      sent: false,
      gone: true,
    });
    expect(await sendPush(subscription, {}, { ...options, fetch: answer(429) })).toMatchObject({
      sent: false,
      gone: false,
    });
    expect(
      await sendPush(
        { ...subscription, endpoint: "https://internal.example/x" },
        {},
        { ...options, fetch: answer(201) },
      ),
    ).toMatchObject({ sent: false, gone: true });
    expect(seen).toHaveLength(3);
  });
});
