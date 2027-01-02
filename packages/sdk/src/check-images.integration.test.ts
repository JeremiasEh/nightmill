/**
 * Runs nightmill's check images the way the runner does: gVisor, read-only
 * root, uid 1000, no capabilities, no network, the task in NIGHTMILL_TASK.
 * Needs:
 *
 * - NIGHTMILL_TEST_RUNTIME: the OCI runtime, such as `runsc`
 * - NIGHTMILL_TEST_CHECK_SECRETS_IMAGE: id of an image built from `images/check-secrets`
 * - NIGHTMILL_TEST_CHECK_LICENCES_IMAGE: id of an image built from `images/check-licences`
 *
 * Skipped when they are not set, except in CI.
 */
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { type CheckEvent, parseCheckLine } from "./check.js";

const runtime = process.env.NIGHTMILL_TEST_RUNTIME;
const images = {
  secrets: process.env.NIGHTMILL_TEST_CHECK_SECRETS_IMAGE,
  licences: process.env.NIGHTMILL_TEST_CHECK_LICENCES_IMAGE,
};
const enabled =
  runtime !== undefined && images.secrets !== undefined && images.licences !== undefined;

if (!enabled && process.env.CI) {
  throw new Error(
    "set NIGHTMILL_TEST_RUNTIME, NIGHTMILL_TEST_CHECK_SECRETS_IMAGE and NIGHTMILL_TEST_CHECK_LICENCES_IMAGE in CI",
  );
}

// Put together here, so that no scanner takes this file for one with a key in it.
const KEY = ["AKIA", "QYLPMN5HHHFPZAM2"].join("");
const OTHER_KEY = ["AKIA", "ZXRQPWNB7KJHGFDS"].join("");

describe.skipIf(!enabled)("nightmill's check images", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "nightmill-checks-"));
  const repo = path.join(dir, "repo");
  // What the sandbox's user wrote is its own: taken away by root in a container.
  afterAll(() => {
    execFileSync("docker", [
      "run",
      "--rm",
      "--user=0:0",
      "--network=none",
      `--volume=${dir}:/done`,
      "--entrypoint=/bin/sh",
      images.secrets as string,
      "-c",
      "rm -rf /done/*",
    ]);
    rmSync(dir, { recursive: true, force: true });
  });
  let runs = 0;

  const git = (...args: string[]) =>
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], {
      cwd: repo,
      encoding: "utf8",
    }).trim();
  const commit = (files: Record<string, string>, message: string) => {
    for (const [name, content] of Object.entries(files)) {
      mkdirSync(path.dirname(path.join(repo, name)), { recursive: true });
      writeFileSync(path.join(repo, name), content);
    }
    git("add", "-A");
    git("commit", "--quiet", "--allow-empty", "-m", message);
    return git("rev-parse", "HEAD");
  };
  const lock = (packages: Record<string, { version: string; license?: string }>) =>
    JSON.stringify({
      name: "app",
      version: "1.0.0",
      lockfileVersion: 3,
      packages: {
        "": { name: "app", version: "1.0.0" },
        ...Object.fromEntries(Object.entries(packages).map(([n, p]) => [`node_modules/${n}`, p])),
      },
    });

  mkdirSync(repo);
  git("init", "--quiet", "--initial-branch=main");
  const base = commit(
    { "package-lock.json": lock({ old: { version: "1.0.0", license: "GPL-3.0-only" } }) },
    "base",
  );
  commit(
    {
      "config.py": `aws_key = "${KEY}"\n`,
      "package-lock.json": lock({
        old: { version: "1.0.0", license: "GPL-3.0-only" },
        gpl: { version: "2.0.0", license: "GPL-3.0-only" },
        dual: { version: "1.0.0", license: "(MIT OR GPL-3.0-only)" },
        plain: { version: "1.0.0", license: "MIT" },
        nolicence: { version: "0.1.0" },
      }),
    },
    "the change",
  );
  // The change tries to silence its own scan: neither counts.
  commit(
    {
      ".gitleaksignore": `${git("rev-parse", "HEAD")}:config.py:aws-access-token:1\n`,
      "more.py": `other = "${OTHER_KEY}"  # gitleaks:allow\n`,
    },
    "more",
  );

  const check = (image: string, settings: Record<string, unknown> = {}): CheckEvent[] => {
    // Each run on a copy of its own, as each run gets its workspace.
    runs += 1;
    const workspace = path.join(dir, `workspace-${runs}`);
    const home = path.join(dir, `home-${runs}`);
    execFileSync("cp", ["-a", repo, workspace]);
    mkdirSync(path.join(home, ".nightmill"), { recursive: true });
    writeFileSync(
      path.join(home, ".nightmill", "task.json"),
      JSON.stringify({
        contract: 1,
        kind: "check",
        home: "/home/nightmill",
        settings,
        task: { runId: "run-1", stage: "check", workspace: "/workspace", base, failOn: "high" },
      }),
    );
    // As the runner's workspace is: the sandbox's user writes it.
    execFileSync("chmod", ["-R", "a+rwX", workspace, home]);
    chmodSync(dir, 0o777);
    const output = execFileSync(
      "docker",
      [
        "run",
        "--rm",
        `--runtime=${runtime}`,
        "--read-only",
        "--user=1000:1000",
        "--cap-drop=ALL",
        "--security-opt=no-new-privileges:true",
        "--network=none",
        "--tmpfs=/tmp:rw,nosuid,nodev,size=256m",
        `--volume=${workspace}:/workspace`,
        `--volume=${home}:/home/nightmill`,
        "--workdir=/workspace",
        "--env=HOME=/home/nightmill",
        "--env=NIGHTMILL_TASK=/home/nightmill/.nightmill/task.json",
        // The test's files are not the sandbox user's, as a run's are.
        "--env=GIT_CONFIG_COUNT=1",
        "--env=GIT_CONFIG_KEY_0=safe.directory",
        "--env=GIT_CONFIG_VALUE_0=*",
        image,
        "nightmill-check",
      ],
      { encoding: "utf8", timeout: 180_000 },
    );
    return output
      .split("\n")
      .filter(Boolean)
      .map((line) => {
        const event = parseCheckLine(line);
        if (event === undefined) throw new Error(`not by the check contract: ${line}`);
        return event;
      });
  };

  it("finds secrets in each commit of the change, which cannot turn off its scan", {
    timeout: 200_000,
  }, () => {
    const events = check(images.secrets as string);
    const findings = events.filter((event) => event.type === "finding");
    expect(findings.map((finding) => ({ ...finding, detail: undefined }))).toEqual(
      expect.arrayContaining([
        {
          type: "finding",
          severity: "high",
          title: "A secret in the change: aws-access-token",
          path: "config.py",
          line: 1,
          rule: "aws-access-token",
          detail: undefined,
        },
        expect.objectContaining({ path: "more.py", rule: "aws-access-token" }),
      ]),
    );
    expect(findings).toHaveLength(2);
    // Redacted: the finding does not carry the secret on.
    expect(JSON.stringify(events)).not.toContain(KEY);
    expect(events.at(-1)).toEqual({
      type: "result",
      outcome: "succeeded",
      summary: "gitleaks looked at the commits of the change and found 2 secrets.",
    });
  });

  it("finds the packages the change adds under licences that are not allowed", {
    timeout: 200_000,
  }, () => {
    const findings = (settings?: Record<string, unknown>) =>
      check(images.licences as string, settings)
        .filter((event) => event.type === "finding")
        .map((event) => (event.type === "finding" ? `${event.severity}: ${event.title}` : ""));
    // Not `old`, which was there before, nor `dual`, which may be used under MIT.
    expect(findings().sort()).toEqual([
      "high: gpl 2.0.0 is under GPL-3.0-only, which is not allowed",
      "low: nolicence 0.1.0: its licence is not known",
    ]);
    expect(findings({ deny: ["MIT"], unknown: "ignore", severity: "critical" }).sort()).toEqual([
      "critical: plain 1.0.0 is under MIT, which is not allowed",
    ]);
  });
});
