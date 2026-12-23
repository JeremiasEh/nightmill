import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Secret } from "@nightmill/sdk";
import { describe, expect, it } from "vitest";
import { objectUrl, S3Bucket, S3Error, signature } from "./s3.js";

// The examples of AWS's documentation of Signature Version 4 for S3.
const credentials = {
  accessKeyId: "AKIAIOSFODNN7EXAMPLE",
  secretAccessKey: new Secret("wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY"),
};
const EMPTY = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";

describe("signature", () => {
  it("signs as AWS's example of getting an object", () => {
    expect(
      signature({
        method: "GET",
        url: new URL("https://examplebucket.s3.amazonaws.com/test.txt"),
        headers: {
          host: "examplebucket.s3.amazonaws.com",
          range: "bytes=0-9",
          "x-amz-content-sha256": EMPTY,
          "x-amz-date": "20130524T000000Z",
        },
        region: "us-east-1",
        credentials,
      }),
    ).toBe(
      "AWS4-HMAC-SHA256 Credential=AKIAIOSFODNN7EXAMPLE/20130524/us-east-1/s3/aws4_request, " +
        "SignedHeaders=host;range;x-amz-content-sha256;x-amz-date, " +
        "Signature=f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41",
    );
  });

  it("signs as AWS's example of listing objects", () => {
    const header = signature({
      method: "GET",
      url: new URL("https://examplebucket.s3.amazonaws.com/?max-keys=2&prefix=J"),
      headers: {
        host: "examplebucket.s3.amazonaws.com",
        "x-amz-content-sha256": EMPTY,
        "x-amz-date": "20130524T000000Z",
      },
      region: "us-east-1",
      credentials,
    });
    expect(header).toMatch(
      /Signature=34b48302e7b5fa45bde8084f4b7868a86f0a534bc59db6670ed5711ef69dc6f7$/,
    );
  });
});

describe("objectUrl", () => {
  const location = {
    endpoint: "https://s3.example.com",
    region: "us-east-1",
    bucket: "backups",
    pathStyle: false,
  };

  it("puts the bucket in the host, or in the path", () => {
    expect(objectUrl(location, "a/b c+d.dump").href).toBe(
      "https://backups.s3.example.com/a/b%20c%2Bd.dump",
    );
    expect(objectUrl({ ...location, pathStyle: true }, "a/b.dump").href).toBe(
      "https://s3.example.com/backups/a/b.dump",
    );
    expect(
      objectUrl({ ...location, endpoint: "http://localhost:9000", pathStyle: true }, "").href,
    ).toBe("http://localhost:9000/backups/");
  });

  it("sorts and encodes the query", () => {
    expect(objectUrl(location, "", { prefix: "a b/", "list-type": "2" }).search).toBe(
      "?list-type=2&prefix=a%20b%2F",
    );
  });
});

describe("S3Bucket", () => {
  const location = {
    endpoint: "https://s3.example.com",
    region: "eu-central-1",
    bucket: "backups",
    pathStyle: true,
  };
  type Call = { url: string; method: string; headers: Record<string, string>; body?: string };
  const fake = (answers: Array<[number, string]>) => {
    const calls: Call[] = [];
    const fetchImpl = (async (url: URL, init: RequestInit) => {
      const body =
        init.body === undefined
          ? undefined
          : await new Response(init.body as ReadableStream).text();
      calls.push({
        url: url.href,
        method: init.method ?? "GET",
        headers: init.headers as Record<string, string>,
        ...(body === undefined ? {} : { body }),
      });
      const [status, text] = answers.shift() ?? [200, ""];
      return new Response(text, { status });
    }) as unknown as typeof fetch;
    return { calls, bucket: new S3Bucket(location, credentials, fetchImpl) };
  };

  it("lists all pages of objects", async () => {
    const { calls, bucket } = fake([
      [
        200,
        "<ListBucketResult><IsTruncated>true</IsTruncated><NextContinuationToken>t+1</NextContinuationToken>" +
          "<Contents><Key>n/a&amp;b.dump</Key><Size>10</Size></Contents></ListBucketResult>",
      ],
      [
        200,
        "<ListBucketResult><IsTruncated>false</IsTruncated>" +
          "<Contents><Key>n/c.dump</Key><Size>20</Size></Contents></ListBucketResult>",
      ],
    ]);
    expect(await bucket.list("n/")).toEqual([
      { key: "n/a&b.dump", bytes: 10 },
      { key: "n/c.dump", bytes: 20 },
    ]);
    expect(calls.map((call) => call.url)).toEqual([
      "https://s3.example.com/backups/?list-type=2&prefix=n%2F",
      "https://s3.example.com/backups/?continuation-token=t%2B1&list-type=2&prefix=n%2F",
    ]);
    expect(calls[0]?.headers.authorization).toMatch(
      /^AWS4-HMAC-SHA256 Credential=AKIAIOSFODNN7EXAMPLE\/\d{8}\/eu-central-1\/s3\/aws4_request, SignedHeaders=host;x-amz-content-sha256;x-amz-date, Signature=[0-9a-f]{64}$/,
    );
  });

  it("uploads a file with its length and hash signed", async () => {
    const directory = await mkdtemp(join(tmpdir(), "s3-"));
    await writeFile(join(directory, "b.dump"), "backup");
    const { calls, bucket } = fake([[200, ""]]);
    await bucket.putFile("n/b.dump", join(directory, "b.dump"));
    expect(calls[0]).toMatchObject({
      method: "PUT",
      url: "https://s3.example.com/backups/n/b.dump",
      body: "backup",
      headers: {
        "content-length": "6",
        // sha256 of "backup"
        "x-amz-content-sha256": "54d00d867758cef816bc4685f58e327b949712b07ebd17c3485f3ffc9e9f5133",
      },
    });
    expect(calls[0]?.headers.authorization).toContain(
      "SignedHeaders=content-length;host;x-amz-content-sha256;x-amz-date",
    );
  });

  it("gets an object, and nothing where there is none", async () => {
    const { calls, bucket } = fake([
      [200, "video"],
      [404, "<Error><Code>NoSuchKey</Code></Error>"],
    ]);
    expect((await bucket.get("n/v.webm"))?.toString()).toBe("video");
    expect(await bucket.get("n/gone.webm")).toBeUndefined();
    expect(calls[0]).toMatchObject({
      method: "GET",
      url: "https://s3.example.com/backups/n/v.webm",
    });
  });

  it("says what the storage answered", async () => {
    const { bucket } = fake([
      [403, "<Error><Code>AccessDenied</Code><Message>Access Denied</Message></Error>"],
    ]);
    const error = await bucket.delete("n/b.dump").catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(S3Error);
    expect(error).toMatchObject({
      status: 403,
      code: "AccessDenied",
      message: "s3.example.com answered 403 AccessDenied: Access Denied",
    });
  });

  it("says when the storage cannot be reached", async () => {
    const bucket = new S3Bucket(location, credentials, (async () => {
      throw new TypeError("fetch failed", { cause: new Error("getaddrinfo ENOTFOUND") });
    }) as unknown as typeof fetch);
    await expect(bucket.list("")).rejects.toThrow(
      "s3.example.com cannot be reached: getaddrinfo ENOTFOUND",
    );
  });
});
