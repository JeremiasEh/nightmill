import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { DockerClient } from "./client.js";
import { Demuxer, LineSplitter } from "./stream.js";
import { packTar, unpackTar } from "./tar.js";

function frame(type: number, text: string): Buffer {
  const data = Buffer.from(text);
  const header = Buffer.alloc(8);
  header[0] = type;
  header.writeUInt32BE(data.length, 4);
  return Buffer.concat([header, data]);
}

describe("Demuxer", () => {
  it("splits frames by stream, also across chunk borders", () => {
    const bytes = Buffer.concat([frame(1, "out\n"), frame(2, "err\n"), frame(1, "more")]);
    const demuxer = new Demuxer();
    const chunks = [
      ...demuxer.push(bytes.subarray(0, 5)),
      ...demuxer.push(bytes.subarray(5, 13)),
      ...demuxer.push(bytes.subarray(13)),
    ];
    expect(chunks.map((chunk) => [chunk.stream, chunk.data.toString()])).toEqual([
      ["stdout", "out\n"],
      ["stderr", "err\n"],
      ["stdout", "more"],
    ]);
  });
});

describe("LineSplitter", () => {
  it("joins pieces into lines and keeps the last unterminated line for the end", () => {
    const splitter = new LineSplitter(100);
    expect(splitter.push("a\r\nb")).toEqual(["a"]);
    expect(splitter.push("c\n\nd")).toEqual(["bc", ""]);
    expect(splitter.end()).toEqual(["d"]);
    expect(splitter.end()).toEqual([]);
  });

  it("cuts long lines once and drops the rest of them", () => {
    const splitter = new LineSplitter(4);
    expect(splitter.push("abcdefgh")).toEqual(["abcd [line truncated]"]);
    expect(splitter.push("ijk\nok\n")).toEqual(["ok"]);
    expect(splitter.push("abcdefgh")).toEqual(["abcd [line truncated]"]);
    expect(splitter.end()).toEqual([]);
  });
});

describe("tar", () => {
  it("round-trips files, also with long paths", () => {
    const long = `${"directory/".repeat(12)}file.txt`;
    const archive = packTar([
      { name: "dir/" },
      { name: "dir/a.txt", content: Buffer.from("hello") },
      { name: long, content: Buffer.alloc(1000, 1) },
    ]);
    const files = unpackTar(archive);
    expect([...files.keys()]).toEqual(["dir/a.txt", long]);
    expect(files.get("dir/a.txt")?.toString()).toBe("hello");
    expect(files.get(long)?.length).toBe(1000);
  });

  it("writes archives that tar reads, with modes", () => {
    const directory = mkdtempSync(join(tmpdir(), "nightmill-tar-"));
    try {
      const archive = join(directory, "test.tar");
      const out = join(directory, "out");
      execFileSync("mkdir", [out]);
      const tar = packTar([
        { name: ".claude/", mode: 0o700 },
        { name: ".claude/settings.json", content: Buffer.from("{}\n"), mode: 0o600 },
      ]);
      execFileSync("sh", ["-c", 'cat > "$1"', "sh", archive], { input: tar });
      execFileSync("tar", ["-xf", archive, "-C", out]);
      expect(readFileSync(join(out, ".claude/settings.json"), "utf8")).toBe("{}\n");
      expect(statSync(join(out, ".claude")).mode & 0o777).toBe(0o700);
      expect(statSync(join(out, ".claude/settings.json")).mode & 0o777).toBe(0o600);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("rejects truncated archives", () => {
    const archive = packTar([{ name: "a", content: Buffer.alloc(2000) }]);
    expect(() => unpackTar(archive.subarray(0, 1024))).toThrow("truncated");
  });
});

describe("DockerClient", () => {
  it("takes a container that is not connected to the network as disconnected", async () => {
    const directory = mkdtempSync(join(tmpdir(), "nightmill-docker-"));
    const socket = join(directory, "docker.sock");
    let message = "container abc is not connected to network run-1";
    const docker = createServer((_request, response) => {
      response.writeHead(500, { "content-type": "application/json" });
      response.end(JSON.stringify({ message }));
    });
    try {
      docker.listen(socket);
      await once(docker, "listening");
      const client = new DockerClient(socket);
      await client.disconnectNetwork("run-1", "abc");
      message = "out of memory";
      await expect(client.disconnectNetwork("run-1", "abc")).rejects.toThrow("out of memory");
    } finally {
      docker.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });
});
