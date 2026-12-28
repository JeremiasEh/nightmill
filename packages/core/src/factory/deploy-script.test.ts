import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { deployScript } from "./config.js";
import { parseFactoryYaml } from "./parse.js";

// A clock that moves on 30 seconds each time it is read, and a sleep that does not wait.
const bin = mkdtempSync(path.join(tmpdir(), "nightmill-deploy-"));
writeFileSync(
  path.join(bin, "date"),
  `#!/bin/sh\nn=$(cat "${bin}/now" 2>/dev/null || echo 1000)\necho $((n + 30)) > "${bin}/now"\necho "$n"\n`,
);
writeFileSync(path.join(bin, "sleep"), "#!/bin/sh\nexit 0\n");
chmodSync(path.join(bin, "date"), 0o755);
chmodSync(path.join(bin, "sleep"), 0o755);
afterAll(() => rmSync(bin, { recursive: true, force: true }));

function run(script: string, env: Record<string, string> = {}) {
  rmSync(path.join(bin, "now"), { force: true });
  const { status, stdout } = spawnSync("/bin/sh", ["-e", "-c", script], {
    env: { ...process.env, ...env, PATH: `${bin}:${process.env.PATH}` },
    encoding: "utf8",
  });
  return { status, lines: stdout.split("\n").filter(Boolean) };
}

const steps = {
  canary: {
    command: "echo canary",
    check: 'test "$HEALTH" != bad; echo healthy',
    watch: 2,
    every: 30,
  },
  command: "echo rollout",
  check: 'test "$SMOKE" != bad; echo smoke ok',
  after: ["echo purge", 'test "$NOTIFY" != bad; echo notified'],
  rollback: "echo rolled",
};

describe("the script that deploys to an environment", () => {
  it("watches the canary, rolls out, checks, and runs what comes after", () => {
    const { status, lines } = run(deployScript("production", steps) as string);
    expect(status).toBe(0);
    expect(lines).toEqual([
      "nightmill: step canary of production",
      "canary",
      "nightmill: step watch the canary of production for 2 minutes",
      "healthy",
      "healthy",
      "healthy",
      "healthy",
      "nightmill: the canary of production held",
      "nightmill: step deploy to production",
      "rollout",
      "nightmill: step check production",
      "smoke ok",
      "nightmill: step after production (1)",
      "purge",
      "nightmill: step after production (2)",
      "notified",
      "nightmill: all steps passed",
    ]);
  });

  it("rolls back when the canary or the check fails, but not for what comes after", () => {
    const canary = run(deployScript("production", steps) as string, { HEALTH: "bad" });
    expect(canary.status).not.toBe(0);
    expect(canary.lines).toEqual([
      "nightmill: step canary of production",
      "canary",
      "nightmill: step watch the canary of production for 2 minutes",
      "nightmill: step watch the canary of production failed",
      "nightmill: rolling back production",
      "rolled",
      "nightmill: rolled back production",
    ]);
    const smoke = run(deployScript("production", steps) as string, { SMOKE: "bad" });
    expect(smoke.status).not.toBe(0);
    expect(smoke.lines.slice(-4)).toEqual([
      "nightmill: step check production failed",
      "nightmill: rolling back production",
      "rolled",
      "nightmill: rolled back production",
    ]);
    const after = run(deployScript("production", steps) as string, { NOTIFY: "bad" });
    expect(after.status).not.toBe(0);
    expect(after.lines.at(-1)).toBe("nightmill: step after production (2) failed");
    expect(after.lines).not.toContain("rolled");
  });

  it("stays as it was without them", () => {
    const script = deployScript("staging", { command: "echo up", check: "echo ok" }) as string;
    expect(run(script).lines).toEqual([
      "nightmill: step deploy to staging",
      "up",
      "nightmill: step check staging",
      "ok",
      "nightmill: all steps passed",
    ]);
    expect(deployScript("staging", {})).toBeUndefined();
  });

  it("needs a command for a canary and a rollback", () => {
    const result = parseFactoryYaml(`version: 1
stages:
  deploy:
    environments:
      production:
        check: ./smoke.sh
        canary: { command: ./canary.sh, check: ./health.sh, watch: 10 }
        rollback: ./back.sh
      staging:
        after: ./purge.sh
`);
    expect(
      result.ok ? [] : result.errors.map(({ path, message }) => `${path}: ${message}`),
    ).toEqual([
      "stages.deploy.environments.production.canary: `canary` needs a `command` that deploys",
      "stages.deploy.environments.production.rollback: `rollback` needs a `command` that deploys",
      "stages.deploy.environments.staging.after: `after` follows a `command` or `check`",
    ]);
  });

  it("deploys with a pipeline of the CI, or with scripts, not both", () => {
    const result = parseFactoryYaml(`version: 1
stages:
  deploy:
    environments:
      staging: { pipeline: { workflow: deploy.yml, inputs: { environment: <environment> } } }
      production:
        pipeline: { workflow: deploy.yml, ref: "v1; rm" }
        command: ./deploy.sh
`);
    expect(
      result.ok ? [] : result.errors.map(({ path, message }) => `${path}: ${message}`),
    ).toEqual([
      "stages.deploy.environments.production.pipeline.ref: must be `branch`, `default` or a branch or tag name",
      "stages.deploy.environments.production.command: `command` runs in nightmill's sandbox; with `pipeline`, the CI does it",
    ]);
    const both = parseFactoryYaml(`version: 1
stages:
  deploy:
    environments:
      production: { pipeline: { workflow: deploy.yml }, command: ./deploy.sh }
`);
    expect(both.ok ? [] : both.errors.map(({ path, message }) => `${path}: ${message}`)).toEqual([
      "stages.deploy.environments.production.command: `command` runs in nightmill's sandbox; with `pipeline`, the CI does it",
    ]);
  });
});
