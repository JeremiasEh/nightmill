/**
 * Runs against a real cluster. Needs NIGHTMILL_TEST_KUBERNETES: a JSON file with
 *
 * - `server`, `caFile`, `tokenFile`: the API server and a token of a service
 *   account with the runner's rights in the namespace `nightmill-runs`
 *   (see the Helm chart), which has a default-deny network policy
 * - `helperImage`: `images/git-helper` in a registry, pinned by digest
 * - `agentImage`: any image with a POSIX shell, pinned by digest
 * - `runtimeClass`: such as `gvisor`
 * - `namespace`: optional, `nightmill-runs` by default
 * - `requireNetworkPolicy`: optional; false where the network plugin ignores policies
 *
 * Skipped when it is not set.
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type RunnerEvent, RunRejectedError, type RunSpec } from "@nightmill/sdk";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { DirectoryBundleStore } from "./bundle-store.js";
import { LABEL_INSTANCE } from "./containers.js";
import { proxyEnv } from "./egress.js";
import { KubernetesClient } from "./kubernetes/client.js";
import type { PodEgress } from "./kubernetes/egress.js";
import { KubernetesRunner } from "./kubernetes-runner.js";

const file = process.env.NIGHTMILL_TEST_KUBERNETES;
const cluster =
  file === undefined
    ? undefined
    : (JSON.parse(readFileSync(file, "utf8")) as {
        server: string;
        caFile: string;
        tokenFile: string;
        helperImage: string;
        agentImage: string;
        runtimeClass: string;
        namespace?: string;
        requireNetworkPolicy?: boolean;
      });

const BRANCH = "nightmill/ticket-1";
const NAMESPACE = cluster?.namespace ?? "nightmill-runs";
const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-c", "commit.gpgsign=false", ...args], {
    cwd,
    encoding: "utf8",
    env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
  });

/** Records what the runner registers, instead of a proxy. */
class RecordingEgress implements PodEgress {
  readonly registered: { runId: string; address: string; hosts: readonly string[] }[] = [];
  readonly closed: string[] = [];
  async attachment() {
    return { env: proxyEnv(), hosts: { "nightmill-egress": "10.96.0.123" } };
  }
  async register(request: { runId: string; hosts: readonly string[] }, address: string) {
    this.registered.push({ runId: request.runId, address, hosts: request.hosts });
  }
  async follow(request: { runId: string; hosts: readonly string[] }, address: string) {
    await this.register(request, address);
  }
  async close(runId: string) {
    this.closed.push(runId);
    return [];
  }
}

describe.skipIf(cluster === undefined)(
  "KubernetesRunner on a cluster",
  () => {
    const instance = `it-${process.pid}`;
    let root: string;
    let client: KubernetesClient;
    let egress: RecordingEgress;
    let runner: KubernetesRunner;
    let counter = 0;

    beforeAll(async () => {
      const c = cluster as NonNullable<typeof cluster>;
      root = mkdtempSync(join(tmpdir(), "nightmill-kubernetes-"));
      client = await KubernetesClient.fromFiles(c);
      egress = new RecordingEgress();
      runner = new KubernetesRunner(
        {
          instance,
          namespace: NAMESPACE,
          helperImage: c.helperImage,
          runtimeClasses: { gvisor: c.runtimeClass },
          helperTimeoutSeconds: 120,
          startTimeoutSeconds: 120,
          requireNetworkPolicy: c.requireNetworkPolicy ?? true,
        },
        { client, bundles: new DirectoryBundleStore(join(root, "bundles")), egress, pollMs: 250 },
      );
      await runner.verify();
      const source = join(root, "source");
      mkdirSync(source);
      git(source, "init", "--quiet", "--initial-branch", BRANCH);
      execFileSync("sh", ["-c", "echo '# Playground' > README.md"], { cwd: source });
      git(source, "add", "README.md");
      git(source, "-c", "user.name=t", "-c", "user.email=t@invalid", "commit", "-qm", "Initial");
      mkdirSync(join(root, "bundles", "input"), { recursive: true });
      git(source, "bundle", "create", "--quiet", join(root, "bundles/input/repo.bundle"), BRANCH);
    });

    afterAll(async () => {
      rmSync(root, { recursive: true, force: true });
      await client?.close();
    });

    function spec(script: string, changes: Partial<RunSpec> = {}): RunSpec {
      return {
        runId: `it-${process.pid}-${++counter}`,
        image: (cluster as NonNullable<typeof cluster>).agentImage,
        command: ["/bin/sh", "-c", script],
        env: {},
        files: [],
        workspace: { bundle: "file:input/repo.bundle", branch: BRANCH, path: "/work" },
        egress: [],
        models: [],
        mcp: [],
        about: { project: "shop", stage: "build", agent: "developer", model: "a/b", task: "" },
        isolation: "gvisor",
        limits: { cpus: 0.5, memoryMb: 256, pids: 128, timeoutSeconds: 60 },
        ...changes,
      };
    }

    async function finish(events: AsyncIterable<RunnerEvent>) {
      const lines: { stream: string; line: string }[] = [];
      let end: Extract<RunnerEvent, { type: "end" }> | undefined;
      for await (const event of events) {
        if (event.type === "output") lines.push({ stream: event.stream, line: event.line });
        else end = event;
      }
      if (end === undefined) throw new Error("no end event");
      return { lines, end, stdout: lines.filter((l) => l.stream === "stdout").map((l) => l.line) };
    }

    function logOf(location: string): string {
      const clone = mkdtempSync(join(root, "clone-"));
      git(
        clone,
        "clone",
        "--quiet",
        "--branch",
        BRANCH,
        join(root, "bundles", location.slice(5)),
        ".",
      );
      return git(clone, "log", "--format=%s", "--name-only");
    }

    const pods = async () =>
      (await client.listPods(NAMESPACE, `${LABEL_INSTANCE}=${instance}`)).length;

    it("runs in the workspace, as non-root, and returns the branch with all changes", async () => {
      const handle = await runner.start(
        spec(
          [
            "id -u",
            "pwd",
            "cat README.md",
            "cat $HOME/.config/settings.json",
            "echo to-stderr >&2",
            "echo done > result.txt",
          ].join(" && "),
          // With its newline: otherwise stderr may land on the same line.
          { files: [{ path: "/home/nightmill/.config/settings.json", content: '{"a":1}\n' }] },
        ),
      );
      const { end, stdout } = await finish(handle.events());
      expect(end).toMatchObject({ reason: "exited", exitCode: 0 });
      expect(stdout.slice(0, 3)).toEqual(["1000", "/work", "# Playground"]);
      // Kubernetes gives one stream, so the order of stdout and stderr may differ.
      expect(stdout.slice(3).sort()).toEqual(["to-stderr", '{"a":1}']);
      expect(logOf(end.resultBundle as string)).toContain("result.txt");
      expect(await pods()).toBe(0);
    });

    it("registers the pod's own address for egress, and closes it at the end", async () => {
      const run = spec("hostname -i; grep nightmill-egress /etc/hosts; echo $HTTPS_PROXY", {
        egress: ["example.com"],
      });
      const { end, stdout } = await finish((await runner.start(run)).events());
      expect(end.reason).toBe("exited");
      const registered = egress.registered.find((entry) => entry.runId === run.runId);
      expect(registered?.hosts).toEqual(["example.com"]);
      expect(stdout[0]?.trim().split(/\s+/)).toContain(registered?.address);
      expect(stdout[1]).toMatch(/^10\.96\.0\.123\s+nightmill-egress/);
      expect(stdout[2]).toBe("http://nightmill-egress:3128");
      expect(egress.closed).toContain(run.runId);
    });

    it("stops the agent at its time limit and still collects its work", async () => {
      const handle = await runner.start(
        spec("echo partial > partial.txt; echo started; sleep 600 & sleep 600", {
          limits: { cpus: 0.5, memoryMb: 256, pids: 128, timeoutSeconds: 5 },
        }),
      );
      const { end, stdout } = await finish(handle.events());
      expect(stdout).toContain("started");
      expect(end.reason).toBe("timeout");
      expect(logOf(end.resultBundle as string)).toContain("partial.txt");
      expect(await pods()).toBe(0);
    });

    it("cancels a run, without collecting it", async () => {
      const handle = await runner.start(spec("echo started; sleep 600"));
      const events = handle.events();
      const seen: RunnerEvent[] = [];
      for await (const event of events) {
        seen.push(event);
        if (event.type === "output" && event.line === "started") await handle.cancel();
      }
      const end = seen.at(-1);
      expect(end).toMatchObject({ type: "end", reason: "cancelled" });
      expect(end).not.toHaveProperty("resultBundle");
      expect(await pods()).toBe(0);
    });

    it("removes the pods of runs it does not know, as after a restart", async () => {
      const c = cluster as NonNullable<typeof cluster>;
      const handle = await runner.start(spec("echo started; sleep 600"));
      const events = handle.events();
      for await (const event of events) {
        if (event.type === "output" && event.line === "started") break;
      }
      const restarted = new KubernetesRunner(
        { instance, namespace: NAMESPACE, helperImage: c.helperImage },
        { client, bundles: new DirectoryBundleStore(join(root, "bundles")), egress },
      );
      expect(await restarted.removeOrphans()).toBe(1);
      expect(egress.closed).toContain(`it-${process.pid}-${counter}`);
      await handle.cancel();
      for await (const _ of events) {
      }
      expect(await pods()).toBe(0);
    });

    it("refuses an image that a cluster cannot pull by digest", async () => {
      await expect(
        runner.start(spec("true", { image: `sha256:${"a".repeat(64)}` })),
      ).rejects.toThrow(RunRejectedError);
    });
  },
  300_000,
);
