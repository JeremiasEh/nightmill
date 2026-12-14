/**
 * Builds images on a real Docker daemon. Needs, besides what
 * `docker-runner.integration.test.ts` needs, NIGHTMILL_TEST_BUILDER_IMAGE: id
 * of an image built from `images/image-builder`. Skipped when they are not
 * set, except in CI.
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { release, tmpdir } from "node:os";
import { join } from "node:path";
import type { ImageBuildSpec, RunnerEvent } from "@nightmill/sdk";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { DirectoryBundleStore } from "./bundle-store.js";
import { LABEL_RUN } from "./containers.js";
import { DockerClient } from "./docker/client.js";
import { packTar } from "./docker/tar.js";
import { DockerRunner } from "./docker-runner.js";
import { LABEL_PROJECT } from "./image-build.js";

const runtime = process.env.NIGHTMILL_TEST_RUNTIME;
const helperImage = process.env.NIGHTMILL_TEST_HELPER_IMAGE;
const builderImage = process.env.NIGHTMILL_TEST_BUILDER_IMAGE;
const enabled = runtime && helperImage && builderImage;
if (!enabled && process.env.CI) throw new Error("set NIGHTMILL_TEST_BUILDER_IMAGE in CI");

describe.skipIf(!enabled)(
  "image builds on Docker",
  () => {
    const docker = new DockerClient();
    const project = `it-${process.pid}`;
    let root: string;
    let runner: DockerRunner;
    let counter = 0;

    beforeAll(() => {
      root = mkdtempSync(join(tmpdir(), "nightmill-image-"));
      runner = new DockerRunner(
        {
          instance: `it-image-${process.pid}`,
          helperImage: helperImage as string,
          builderImage: builderImage as string,
          runtimes: { gvisor: runtime as string },
        },
        { bundles: new DirectoryBundleStore(root) },
      );
    });

    afterAll(async () => {
      rmSync(root, { recursive: true, force: true });
      for (const image of await docker.listImages(`${LABEL_PROJECT}=${project}`)) {
        await docker.removeImage(image.Id);
      }
    });

    async function build(dockerfile: string, contextId: string) {
      const buildId = `image-${process.pid}-${++counter}`;
      mkdirSync(join(root, buildId));
      writeFileSync(
        join(root, buildId, "context.tar"),
        packTar([
          { name: "Dockerfile", content: Buffer.from(dockerfile) },
          { name: "note.txt", content: Buffer.from("from the context\n") },
        ]),
      );
      const spec: ImageBuildSpec = {
        buildId,
        project,
        base: helperImage as string,
        context: `file:${buildId}/context.tar`,
        contextId: contextId.repeat(40),
        dockerfile: "Dockerfile",
        egress: [],
        about: { project: "shop", stage: "build", agent: "developer", model: "a/b", task: "" },
        isolation: "gvisor",
        limits: { cpus: 2, memoryMb: 2048, pids: 256, timeoutSeconds: 540 },
      };
      const lines: string[] = [];
      let end: Extract<RunnerEvent, { type: "end" }> | undefined;
      for await (const event of (await runner.buildImage(spec)).events()) {
        if (event.type === "output") lines.push(event.line);
        else end = event;
      }
      const label = `${LABEL_RUN}=${buildId}`;
      expect(await docker.listContainers(label)).toEqual([]);
      expect(await docker.listNetworks(label)).toEqual([]);
      expect(await docker.listVolumes(label)).toEqual([]);
      return { end, output: lines.join("\n") };
    }

    it("builds a Dockerfile on the agent's image, in a kernel of its own, and only once", async () => {
      const dockerfile = `ARG NIGHTMILL_AGENT
FROM \${NIGHTMILL_AGENT}
USER root
RUN echo "kernel=$(uname -r)" && test ! -e /var/run/docker.sock && mkdir /opt/tool
RUN ! getent hosts example.com && ! git ls-remote https://1.1.1.1/ 2>/dev/null
COPY note.txt /opt/tool/
RUN chown 1000:1000 /opt/tool/note.txt
ENV TOOL_HOME=/opt/tool
USER nightmill
RUN test "$(id -u)" = 1000
`;
      const { end, output } = await build(dockerfile, "a");
      expect(end, output).toMatchObject({ reason: "exited", exitCode: 0 });
      expect(output).toMatch(/^kernel=/m);
      expect(output).not.toContain(`kernel=${release()}`);

      const image = end?.image as string;
      const args = ["run", "--rm", "--network=none", "--user=1000:1000", "--entrypoint=sh"];
      const script =
        'stat -c "%u %n" $TOOL_HOME/note.txt; cat $TOOL_HOME/note.txt; git --version; env';
      const result = execFileSync("docker", [...args, image, "-c", script], { encoding: "utf8" });
      expect(result).toContain("1000 /opt/tool/note.txt\nfrom the context\ngit version");
      expect(result).not.toMatch(/proxy/i);

      const name = ["image", "inspect", "--format", "{{json .RepoTags}}", image];
      expect(execFileSync("docker", name, { encoding: "utf8" })).toMatch(
        /^\["nightmill\/project-image:[0-9a-f]{32}"\]/,
      );

      const started = Date.now();
      const again = await build(dockerfile, "a");
      expect(again.end?.image).toBe(image);
      expect(Date.now() - started).toBeLessThan(5000);
    });

    it("reports what failed, and leaves no image", async () => {
      const before = await docker.listImages(`${LABEL_PROJECT}=${project}`);
      const { end, output } = await build(
        `ARG NIGHTMILL_AGENT\nFROM \${NIGHTMILL_AGENT}\nRUN echo "no such" tool >&2; exit 7\n`,
        "b",
      );
      expect(end?.reason).toBe("exited");
      expect(end?.exitCode).not.toBe(0);
      expect(end?.image).toBeUndefined();
      expect(output).toContain("no such tool");
      expect(await docker.listImages(`${LABEL_PROJECT}=${project}`)).toEqual(before);
    });
  },
  600_000,
);
