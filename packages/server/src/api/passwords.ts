import { randomBytes, type ScryptOptions, scrypt, timingSafeEqual } from "node:crypto";

// 32 letters and digits, without the ones that are easily confused (i, l, o, u).
const ALPHABET = "0123456789abcdefghjkmnpqrstvwxyz";
const COST = { N: 2 ** 15, r: 8, p: 1 };
const KEY_BYTES = 32;

/** A random password with 125 bits: guessing is hopeless, however often someone may try. */
export function generatePassword(): string {
  const letters = [...randomBytes(25)].map((byte) => ALPHABET[byte % ALPHABET.length]).join("");
  return (letters.match(/.{5}/g) as string[]).join("-");
}

function derive(password: string, salt: Buffer, cost: typeof COST): Promise<Buffer> {
  const options: ScryptOptions = { ...cost, maxmem: 256 * cost.N * cost.r };
  return new Promise((resolve, reject) => {
    scrypt(password, salt, KEY_BYTES, options, (error, key) =>
      error ? reject(error) : resolve(key),
    );
  });
}

export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  const key = await derive(password, salt, COST);
  const { N, r, p } = COST;
  return ["scrypt", N, r, p, salt.toString("base64url"), key.toString("base64url")].join("$");
}

export async function verifyPassword(password: string, hash: string): Promise<boolean> {
  const [scheme, N, r, p, salt, key] = hash.split("$");
  if (scheme !== "scrypt" || salt === undefined || key === undefined)
    throw new Error("unknown password hash");
  const expected = Buffer.from(key, "base64url");
  const actual = await derive(password, Buffer.from(salt, "base64url"), {
    N: Number(N),
    r: Number(r),
    p: Number(p),
  });
  return expected.length === actual.length && timingSafeEqual(expected, actual);
}
