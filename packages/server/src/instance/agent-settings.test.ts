import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import {
  AGENT_VERSIONS,
  agentsView,
  changeAgent,
  missingImages,
  removeAgent,
} from "./agent-settings.js";
import { InstanceConfig } from "./config.js";

const STORED = {
  developer: {
    plugin: "claude-code",
    with: { credential: "oauth", maxBudgetUsd: 5, smallModel: "claude-haiku-5-5" },
    otherModels: { plugin: "opencode", with: { limits: { context: 64000, output: 8000 } } },
  },
  local: { plugin: "opencode" },
};

describe("the company's agents", () => {
  it("shows each agent with its limits and the projects that use it", () => {
    const config = InstanceConfig.parse({ agents: STORED });
    expect(
      agentsView(config, [
        { slug: "shop", agents: ["developer"] },
        { slug: "blog", agents: ["developer", "local"] },
      ]),
    ).toEqual([
      {
        name: "developer",
        plugin: "claude-code",
        credential: "oauth",
        maxBudgetUsd: 5,
        otherModels: "opencode",
        settings: ["smallModel"],
        projects: ["blog", "shop"],
      },
      {
        name: "local",
        plugin: "opencode",
        credential: null,
        maxBudgetUsd: null,
        otherModels: null,
        settings: [],
        projects: ["blog"],
      },
    ]);
  });

  it("changes what the page sets, and keeps the rest", () => {
    expect(
      changeAgent(STORED, "developer", {
        plugin: "claude-code",
        credential: "api-key",
        maxBudgetUsd: null,
      }).developer,
    ).toEqual({
      plugin: "claude-code",
      with: { credential: "api-key", smallModel: "claude-haiku-5-5" },
      otherModels: STORED.developer.otherModels,
    });
    expect(
      changeAgent(STORED, "developer", { plugin: "claude-code", otherModels: false }).developer,
    ).not.toHaveProperty("otherModels");
    expect(
      changeAgent(STORED, "local", { plugin: "claude-code", otherModels: true }).local,
    ).toEqual({
      plugin: "claude-code",
      otherModels: { plugin: "opencode" },
    });
    // Another runtime: only what both take stays.
    expect(changeAgent(STORED, "developer", { plugin: "opencode" }).developer).toEqual({
      plugin: "opencode",
    });
    expect(changeAgent(STORED, "developer", { plugin: "codex" }).developer).toEqual({
      plugin: "codex",
    });
    expect(changeAgent({}, "reviewer", { plugin: "claude-code", maxBudgetUsd: 2 })).toEqual({
      reviewer: { plugin: "claude-code", with: { maxBudgetUsd: 2 } },
    });
  });

  it("refuses what the runtime would not take", () => {
    expect(() => changeAgent(STORED, "local", { plugin: "opencode", maxBudgetUsd: 3 })).toThrow(
      /OpenCode has no credential or budget/,
    );
    expect(() => changeAgent(STORED, "local", { plugin: "opencode", otherModels: true })).toThrow(
      "only Claude Code passes other models on; OpenCode runs its own",
    );
    expect(() => changeAgent(STORED, "local", { plugin: "codex", credential: "oauth" })).toThrow(
      /Codex has no credential or budget/,
    );
    expect(() =>
      changeAgent({ x: { plugin: "claude-code", with: { colour: "red" } } }, "x", {
        plugin: "claude-code",
      }),
    ).toThrow(/^x: /);
  });

  it("names the runtimes whose image the deployment has not built", () => {
    expect(
      missingImages({ NIGHTMILL_CLAUDE_CODE_IMAGE: "sha256:1", NIGHTMILL_OPENCODE_IMAGE: "" }),
    ).toEqual(["opencode", "codex", "gemini-cli"]);
  });

  it("removes an agent nobody uses", () => {
    const none = { projects: [], companyRisk: false };
    expect(Object.keys(removeAgent(STORED, "local", none))).toEqual(["developer"]);
    expect(() => removeAgent(STORED, "local", { projects: ["blog"], companyRisk: false })).toThrow(
      "blog works with local: change their factory.yaml first",
    );
    expect(() => removeAgent(STORED, "local", { projects: [], companyRisk: true })).toThrow(
      /risk rating uses local/,
    );
    expect(() => removeAgent({ a: { plugin: "opencode" } }, "a", none)).toThrow(
      "nightmill needs at least one agent",
    );
    expect(() => removeAgent(STORED, "nobody", none)).toThrow("there is no agent nobody");
  });
});

describe("the agents' versions", () => {
  it("are those the agent images pin", async () => {
    const pinned = async (image: string, arg: string) => {
      const file = await readFile(
        new URL(`../../../../images/${image}/Dockerfile`, import.meta.url),
        "utf8",
      );
      return new RegExp(`^ARG ${arg}=(\\S+)$`, "m").exec(file)?.[1];
    };
    expect({
      "claude-code": await pinned("agent-claude-code", "CLAUDE_CODE_VERSION"),
      opencode: await pinned("agent-opencode", "OPENCODE_VERSION"),
      codex: await pinned("agent-codex", "CODEX_VERSION"),
      "gemini-cli": await pinned("agent-gemini-cli", "GEMINI_CLI_VERSION"),
    }).toEqual(AGENT_VERSIONS);
  });
});
