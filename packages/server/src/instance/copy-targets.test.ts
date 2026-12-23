import { Secret } from "@nightmill/sdk";
import { describe, expect, it } from "vitest";
import { AzureBlobTarget, copyTarget, copyWhere, WebDavTarget } from "./copy-targets.js";
import { S3Error } from "./s3.js";

interface Seen {
  method: string;
  url: URL;
  headers: Record<string, string>;
  body: string;
}

/** Answers requests from a handler, and remembers them with their bodies. */
function fakeFetch(answer: (request: Seen) => Response) {
  const seen: Seen[] = [];
  const fake = (async (url: string | URL, init?: RequestInit) => {
    const body =
      init?.body === undefined
        ? ""
        : await new Response(init.body as ConstructorParameters<typeof Response>[0]).text();
    const request = {
      method: init?.method ?? "GET",
      url: new URL(String(url)),
      headers: { ...(init?.headers as Record<string, string>) },
      body,
    };
    seen.push(request);
    expect(init?.redirect).toBe("error");
    return answer(request);
  }) as typeof fetch;
  return { fake, seen };
}

const file = (text: string) => ({ bytes: Buffer.byteLength(text), open: () => [text] });

describe("Azure Blob Storage", () => {
  const location = {
    endpoint: "https://acme.blob.core.windows.net",
    container: "backups",
    prefix: "nightmill/",
  };
  const sas = new Secret("sv=2024-11-04&sp=rwdl&sig=s%2Bg");

  it("writes, lists page by page and deletes, with the SAS token on each request", async () => {
    const { fake, seen } = fakeFetch(({ method, url }) => {
      if (method === "GET" && !url.searchParams.has("marker")) {
        return new Response(
          "<EnumerationResults><Blobs><Blob><Name>nightmill/a.dump.enc</Name></Blob><Blob><Name>nightmill/old/b</Name></Blob></Blobs><NextMarker>m&amp;2</NextMarker></EnumerationResults>",
        );
      }
      if (method === "GET") {
        return new Response(
          "<EnumerationResults><Blobs><Blob><Name>nightmill/c &amp; d.enc</Name></Blob></Blobs><NextMarker/></EnumerationResults>",
        );
      }
      return new Response(null, { status: method === "PUT" ? 201 : 202 });
    });
    const target = new AzureBlobTarget(location, sas, fake);
    expect(target.where).toBe("https://acme.blob.core.windows.net/backups/nightmill/");

    await target.put("nightmill-x.dump.enc", file("secret bytes"));
    const put = seen[0] as Seen;
    expect(put.url.pathname).toBe("/backups/nightmill/nightmill-x.dump.enc");
    expect(put.url.searchParams.get("sig")).toBe("s+g");
    expect(put.headers).toMatchObject({
      "x-ms-blob-type": "BlockBlob",
      "x-ms-version": "2023-11-03",
      "content-length": "12",
    });
    expect(put.body).toBe("secret bytes");

    expect(await target.list()).toEqual(["a.dump.enc", "c & d.enc"]);
    expect(seen[1]?.url.searchParams.get("prefix")).toBe("nightmill/");
    expect(seen[1]?.url.searchParams.get("comp")).toBe("list");
    expect(seen[2]?.url.searchParams.get("marker")).toBe("m&2");
    expect(seen[2]?.url.searchParams.get("sig")).toBe("s+g");

    await target.delete("a.dump.enc");
    expect(seen.at(-1)).toMatchObject({ method: "DELETE" });
  });

  it("says what Azure answered, and never shows the token", async () => {
    const { fake } = fakeFetch(
      () =>
        new Response(
          '<?xml version="1.0"?><Error><Code>AuthorizationPermissionMismatch</Code><Message>This request is not authorized.\nRequestId:1</Message></Error>',
          { status: 403 },
        ),
    );
    const error = await new AzureBlobTarget(location, sas, fake).check().catch((e: unknown) => e);
    expect(error).toBeInstanceOf(S3Error);
    expect((error as Error).message).toBe(
      "acme.blob.core.windows.net answered 403 AuthorizationPermissionMismatch: This request is not authorized.",
    );
    expect((error as Error).message).not.toContain("sig");
  });
});

describe("WebDAV", () => {
  const location = {
    url: "https://cloud.example.com/remote.php/dav/files/mill/back ups/",
    user: "mill",
  };
  const password = new Secret("pa:ss");

  it("makes the folder, writes, lists and deletes, as the user", async () => {
    const { fake, seen } = fakeFetch(({ method }) => {
      if (method === "MKCOL") return new Response(null, { status: 405 });
      if (method === "PROPFIND") {
        return new Response(
          `<?xml version="1.0"?>
<d:multistatus xmlns:d="DAV:">
  <d:response><d:href>/remote.php/dav/files/mill/back%20ups/</d:href></d:response>
  <d:response><d:href>/remote.php/dav/files/mill/back%20ups/nightmill-1.dump.enc</d:href></d:response>
  <d:response><d:href>https://cloud.example.com/remote.php/dav/files/mill/back%20ups/a%26b.enc</d:href></d:response>
  <d:response><d:href>/remote.php/dav/files/mill/back%20ups/folder/</d:href></d:response>
  <d:response><d:href>/elsewhere/x.enc</d:href></d:response>
</d:multistatus>`,
          { status: 207 },
        );
      }
      return new Response(null, { status: method === "PUT" ? 201 : 204 });
    });
    const target = new WebDavTarget(location, password, fake);
    expect(target.where).toBe("https://cloud.example.com/remote.php/dav/files/mill/back%20ups/");
    await target.check();
    expect(seen.map(({ method }) => method)).toEqual(["MKCOL", "PUT", "PROPFIND", "DELETE"]);
    expect(seen[0]?.headers.authorization).toBe(
      `Basic ${Buffer.from("mill:pa:ss").toString("base64")}`,
    );
    expect(seen[1]?.url.pathname).toBe("/remote.php/dav/files/mill/back%20ups/.nightmill-check");
    expect(seen[2]?.headers.depth).toBe("1");
    expect(await target.list()).toEqual(["nightmill-1.dump.enc", "a&b.enc"]);
    await target.put("a&b.enc", file("x"));
    expect(seen.at(-1)?.url.pathname).toBe("/remote.php/dav/files/mill/back%20ups/a%26b.enc");
  });

  it("reads what was put there, and nothing where nothing is", async () => {
    const { fake, seen } = fakeFetch(({ url }) =>
      url.pathname.endsWith("there.webm")
        ? new Response(Buffer.from([0, 255]))
        : new Response("not found", { status: 404 }),
    );
    const target = new WebDavTarget(location, password, fake);
    expect(await target.get("there.webm")).toEqual(Buffer.from([0, 255]));
    expect(await target.get("gone.webm")).toBeUndefined();
    expect(seen[0]?.headers.authorization).toMatch(/^Basic /);
    const azure = new AzureBlobTarget(
      { endpoint: "https://acme.blob.core.windows.net", container: "c", prefix: "r/" },
      new Secret("sig=x"),
      fake,
    );
    expect(await azure.get("there.webm")).toEqual(Buffer.from([0, 255]));
    expect(seen.at(-1)?.url.pathname).toBe("/c/r/there.webm");
    expect(await azure.get("gone.webm")).toBeUndefined();
  });

  it("says what the server answered", async () => {
    const { fake } = fakeFetch(() => new Response("no", { status: 401 }));
    await expect(new WebDavTarget(location, password, fake).list()).rejects.toThrow(
      "cloud.example.com answered 401",
    );
  });
});

describe("the target of the settings", () => {
  it("is the kind they name, with its secrets", () => {
    const azure = { azure: { account: "acme", container: "backups", prefix: "n/" }, keep: 3 };
    expect(copyWhere(azure)).toBe("https://acme.blob.core.windows.net/backups/n/");
    expect(copyTarget(azure, { sas_token: new Secret("s") })).toBeInstanceOf(AzureBlobTarget);
    expect(() => copyTarget(azure, {})).toThrow("the secret azure_sas_token is missing");
    const webdav = { webdav: { url: "https://dav.example.com/b/", user: "u" }, keep: 3 };
    expect(copyTarget(webdav, { password: new Secret("p") }).where).toBe(
      "https://dav.example.com/b/",
    );
    const s3 = {
      s3: {
        endpoint: "https://s3.example.com",
        region: "us-east-1",
        bucket: "b",
        prefix: "n/",
        pathStyle: false,
      },
      keep: 3,
    };
    expect(copyWhere(s3)).toBe("s3://b/n/");
    expect(
      copyTarget(s3, { access_key_id: new Secret("AKIA"), secret_access_key: new Secret("k") })
        .where,
    ).toBe("s3://b/n/");
  });
});
