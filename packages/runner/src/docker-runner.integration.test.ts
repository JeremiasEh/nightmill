/**
 * Runs against a real Docker daemon. Needs:
 *
 * - NIGHTMILL_TEST_RUNTIME: the OCI runtime to test, such as `runsc`
 * - NIGHTMILL_TEST_HELPER_IMAGE: id (`sha256:...`) of an image built from
 *   `images/git-helper`; it also serves as the agent image here
 *
 * Skipped when they are not set, except in CI.
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { release, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { type RunnerEvent, RunRejectedError, type RunSpec, Secret } from "@nightmill/sdk";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { DirectoryBundleStore } from "./bundle-store.js";
import { LABEL_INSTANCE, LABEL_RUN } from "./containers.js";
import { DockerClient } from "./docker/client.js";
import { DockerRunner } from "./docker-runner.js";
import { ProxyEgressGateway } from "./egress-proxy.js";
import { RemoteRunner } from "./service/client.js";
import { RunnerService } from "./service/server.js";

const runtime = process.env.NIGHTMILL_TEST_RUNTIME;
const helperImage = process.env.NIGHTMILL_TEST_HELPER_IMAGE;
const enabled = runtime !== undefined && helperImage !== undefined;

if (!enabled && process.env.CI) {
  throw new Error("set NIGHTMILL_TEST_RUNTIME and NIGHTMILL_TEST_HELPER_IMAGE in CI");
}

const BRANCH = "nightmill/ticket-1";
/** Runs the built egress proxy in the tests. */
const NODE_IMAGE = "node@sha256:115c0283a4266dd3efe6c0cd3841738842d8fd66fb8b4fd2eebbaee2ff7d27b8";
const REPOSITORY = fileURLToPath(new URL("../../..", import.meta.url));
const EGRESS_TOKEN = new Secret("g".repeat(40));
const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-c", "commit.gpgsign=false", ...args], {
    cwd,
    encoding: "utf8",
    env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
  });

describe.skipIf(!enabled)(
  "DockerRunner on Docker",
  () => {
    const docker = new DockerClient();
    // Created in beforeAll, so a skipped suite does nothing.
    let root: string;
    let runner: DockerRunner;
    let counter = 0;

    beforeAll(async () => {
      root = mkdtempSync(join(tmpdir(), "nightmill-runner-"));
      runner = new DockerRunner(
        {
          instance: `it-${process.pid}`,
          helperImage: helperImage as string,
          runtimes: { gvisor: runtime as string },
          helperTimeoutSeconds: 120,
        },
        { bundles: new DirectoryBundleStore(join(root, "bundles")) },
      );
      await runner.verify();
      const source = join(root, "source");
      mkdirSync(source);
      git(source, "init", "--quiet", "--initial-branch", BRANCH);
      execFileSync("sh", ["-c", "echo '# Playground' > README.md"], { cwd: source });
      git(source, "add", "README.md");
      git(
        source,
        "-c",
        "user.name=test",
        "-c",
        "user.email=test@invalid",
        "commit",
        "-qm",
        "Initial",
      );
      mkdirSync(join(root, "bundles", "input"), { recursive: true });
      git(
        source,
        "bundle",
        "create",
        "--quiet",
        join(root, "bundles", "input", "repo.bundle"),
        BRANCH,
      );
    });

    afterAll(() => rmSync(root, { recursive: true, force: true }));

    function spec(script: string, changes: Partial<RunSpec> = {}): RunSpec {
      return {
        runId: `it-${process.pid}-${++counter}`,
        image: helperImage as string,
        command: ["/bin/sh", "-c", script],
        env: {},
        files: [],
        workspace: { bundle: "file:input/repo.bundle", branch: BRANCH, path: "/work" },
        egress: [],
        models: [],
        mcp: [],
        about: { project: "shop", stage: "build", agent: "developer", model: "a/b", task: "" },
        isolation: "gvisor",
        limits: { cpus: 1, memoryMb: 512, pids: 128, timeoutSeconds: 60 },
        ...changes,
      };
    }

    async function collect(events: AsyncIterable<RunnerEvent>) {
      const lines: { stream: string; line: string }[] = [];
      let end: Extract<RunnerEvent, { type: "end" }> | undefined;
      for await (const event of events) {
        if (event.type === "output") lines.push({ stream: event.stream, line: event.line });
        else end = event;
      }
      if (end === undefined) throw new Error("no end event");
      return { lines, end, stdout: lines.filter((l) => l.stream === "stdout").map((l) => l.line) };
    }

    async function leftovers(runId: string): Promise<number> {
      const label = `${LABEL_RUN}=${runId}`;
      const [containers, networks, volumes] = await Promise.all([
        docker.listContainers(label),
        docker.listNetworks(label),
        docker.listVolumes(label),
      ]);
      return containers.length + networks.length + volumes.length;
    }

    function logOf(location: string): string {
      const clone = mkdtempSync(join(root, "clone-"));
      const path = join(root, "bundles", location.slice("file:".length));
      git(clone, "clone", "--quiet", "--branch", BRANCH, path, ".");
      return git(clone, "log", "--format=%s", "--name-only");
    }

    it("runs in the workspace, as non-root, and returns the branch with all changes", async () => {
      const run = spec(
        [
          "set -e",
          'echo "uid=$(id -u) cwd=$(pwd) home=$HOME"',
          'cat "$HOME/.config/agent/settings.json"',
          "echo change >> README.md",
          "git -c user.name=agent -c user.email=agent@invalid commit -qam 'Agent change'",
          "echo new > untracked.txt",
          "echo to-stderr >&2",
        ].join("\n"),
        {
          files: [{ path: "/home/nightmill/.config/agent/settings.json", content: '{"ok":true}' }],
        },
      );
      const { lines, end, stdout } = await collect((await runner.start(run)).events());
      expect(end).toMatchObject({ reason: "exited", exitCode: 0 });
      expect(stdout).toEqual(["uid=1000 cwd=/work home=/home/nightmill", '{"ok":true}']);
      expect(lines).toContainEqual({ stream: "stderr", line: "to-stderr" });
      expect(end.resultBundle).toBe(`file:runs/${run.runId}/result.bundle`);
      expect(logOf(end.resultBundle as string)).toBe(
        `Uncommitted changes of run ${run.runId}\n\nuntracked.txt\nAgent change\n\nREADME.md\nInitial\n\nREADME.md\n`,
      );
      expect(await leftovers(run.runId)).toBe(0);
    });

    it("isolates the run: own kernel, read-only system, no network", async () => {
      const run = spec(
        [
          'echo "kernel=$(uname -r)"',
          'awk \'$2 == "/" { split($4, o, ","); print "root=" o[1] }\' /proc/mounts',
          "git ls-remote https://1.1.1.1/ >/dev/null 2>&1 && echo net-open || echo net-closed",
          "getent hosts github.com >/dev/null && echo dns-open || echo dns-closed",
          "grep -E '^Cap(Eff|Bnd)' /proc/self/status",
        ].join("\n"),
      );
      const { end, stdout } = await collect((await runner.start(run)).events());
      expect(end.reason).toBe("exited");
      // A separate kernel (gVisor, microVM): the run does not see the host's.
      expect(stdout[0]).not.toBe(`kernel=${release()}`);
      expect(stdout.slice(1)).toEqual([
        "root=ro",
        "net-closed",
        "dns-closed",
        "CapEff:\t0000000000000000",
        "CapBnd:\t0000000000000000",
      ]);
    });

    it("stops a run at its time limit and still collects the work", async () => {
      const run = spec("echo started; echo partial > partial.txt; sleep 60", {
        limits: { cpus: 1, memoryMb: 256, pids: 64, timeoutSeconds: 3 },
      });
      const { end, stdout } = await collect((await runner.start(run)).events());
      expect(stdout).toEqual(["started"]);
      expect(end.reason).toBe("timeout");
      expect(logOf(end.resultBundle as string)).toContain("partial.txt");
      expect(await leftovers(run.runId)).toBe(0);
    });

    it("cancels a run without collecting", async () => {
      const run = spec("echo started; sleep 60");
      const handle = await runner.start(run);
      const events: RunnerEvent[] = [];
      for await (const event of handle.events()) {
        events.push(event);
        if (event.type === "output" && event.line === "started") await handle.cancel();
      }
      expect(events.at(-1)).toEqual({ type: "end", reason: "cancelled", exitCode: 137 });
      expect(await leftovers(run.runId)).toBe(0);
    });

    it("reports a failing workspace preparation", async () => {
      const run = spec("true", {
        workspace: { bundle: "file:input/repo.bundle", branch: "missing", path: "/work" },
      });
      const { end, lines } = await collect((await runner.start(run)).events());
      expect(end).toEqual({
        type: "end",
        reason: "error",
        message: "preparing the workspace failed",
      });
      expect(lines.some((line) => line.line.startsWith("[prepare] "))).toBe(true);
      expect(await leftovers(run.runId)).toBe(0);
    });

    it("creates nothing for a rejected run", async () => {
      const run = spec("true", { image: "debian:latest" });
      await expect(runner.start(run)).rejects.toBeInstanceOf(RunRejectedError);
      expect(await leftovers(run.runId)).toBe(0);
    });

    it("runs through the runner service, as the control plane does", async () => {
      const token = new Secret("s".repeat(40));
      const socketPath = join(root, "runner.sock");
      const service = new RunnerService(runner, { token });
      await service.listen(socketPath);
      try {
        const remote = await RemoteRunner.connect({ socketPath, token });
        expect(remote.isolations).toEqual(["gvisor"]);
        const run = spec("echo via-service; echo more >> README.md");
        const { end, stdout } = await collect((await remote.start(run)).events());
        expect(end).toMatchObject({ reason: "exited", exitCode: 0 });
        expect(stdout).toEqual(["via-service"]);
        expect(logOf(end.resultBundle as string)).toMatch(/^Uncommitted changes of run/);
        expect(await leftovers(run.runId)).toBe(0);
      } finally {
        await service.close();
      }
    });

    describe("behind the egress proxy", () => {
      const proxyName = `nightmill-it-egress-${process.pid}`;
      let gated: DockerRunner;

      beforeAll(async () => {
        // The built proxy, in a plain Node container with the repository mounted read-only.
        const config = join(root, "egress");
        mkdirSync(config);
        writeFileSync(join(config, "token"), EGRESS_TOKEN.reveal());
        writeFileSync(
          join(config, "config.json"),
          JSON.stringify({
            adminSocket: "/config/admin.sock",
            tokenFile: "/config/token",
            secretsDirectory: "/config",
          }),
        );
        execFileSync("docker", [
          "run",
          "--detach",
          "--name",
          proxyName,
          "--label",
          "io.nightmill.test=true",
          "--user",
          `${process.getuid?.()}:${process.getgid?.()}`,
          "--read-only",
          "--cap-drop",
          "ALL",
          "--volume",
          `${REPOSITORY}:${REPOSITORY}:ro`,
          "--volume",
          `${config}:/config`,
          NODE_IMAGE,
          "node",
          join(REPOSITORY, "packages/egress/dist/main.js"),
          "/config/config.json",
        ]);
        const gateway = new ProxyEgressGateway(
          { container: proxyName, adminSocket: join(config, "admin.sock"), token: EGRESS_TOKEN },
          docker,
        );
        for (let attempt = 0; ; attempt++) {
          try {
            await gateway.verify();
            break;
          } catch (error) {
            if (attempt > 100) throw error;
            await new Promise((resolve) => setTimeout(resolve, 100));
          }
        }
        gated = new DockerRunner(
          {
            instance: `it-${process.pid}`,
            helperImage: helperImage as string,
            runtimes: { gvisor: runtime as string },
            helperTimeoutSeconds: 120,
          },
          { bundles: new DirectoryBundleStore(join(root, "bundles")), egress: gateway },
        );
        // Starting a container on a busy CI machine can take longer than the default 10 s.
      }, 60_000);

      afterAll(() => {
        execFileSync("docker", ["rm", "--force", proxyName], { stdio: "ignore" });
      });

      it("reaches allowed hosts only, through the proxy found by name", async () => {
        const run = spec(
          [
            "getent hosts nightmill-egress >/dev/null && echo proxy-named || echo proxy-unnamed",
            "git ls-remote https://github.com/git/git HEAD >/dev/null 2>&1 && echo allowed-open || echo allowed-closed",
            "git ls-remote https://gitlab.com/gitlab-org/gitlab HEAD >/dev/null 2>&1 && echo other-open || echo other-closed",
            "getent hosts github.com >/dev/null && echo dns-open || echo dns-closed",
          ].join("\n"),
          { egress: ["github.com"] },
        );
        const { end, stdout } = await collect((await gated.start(run)).events());
        expect(end).toMatchObject({ reason: "exited", exitCode: 0 });
        expect(end.message).toBeUndefined();
        expect(stdout).toEqual(["proxy-named", "allowed-open", "other-closed", "dns-closed"]);
        // The proxy left the run's network, so it could be removed.
        expect(await leftovers(run.runId)).toBe(0);
        const networks = execFileSync(
          "docker",
          ["inspect", "--format", "{{len .NetworkSettings.Networks}}", proxyName],
          { encoding: "utf8" },
        );
        expect(networks.trim()).toBe("1");
      });

      it("keeps a run without egress or models off the proxy", async () => {
        const run = spec("getent hosts nightmill-egress >/dev/null && echo named || echo unnamed");
        const { stdout } = await collect((await gated.start(run)).events());
        expect(stdout).toEqual(["unnamed"]);
      });
    });

    it("removes what a crashed process left behind", async () => {
      const runId = `it-orphan-${process.pid}`;
      const leave = (id: string, instance: string) =>
        docker.createVolume({
          Name: `nightmill-${id}-repo`,
          Labels: { [LABEL_INSTANCE]: instance, [LABEL_RUN]: id },
        });
      await leave(runId, `it-${process.pid}`);
      const other = await leave(`${runId}-other`, "another-nightmill");
      try {
        expect(await runner.removeOrphans()).toBe(1);
        expect(await leftovers(runId)).toBe(0);
        // Another instance's run may be alive.
        expect(await leftovers(`${runId}-other`)).toBe(1);
      } finally {
        await docker.removeVolume(other);
      }
    });
  },
  300_000,
);
