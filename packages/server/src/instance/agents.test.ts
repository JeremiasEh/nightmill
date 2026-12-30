import type { AgentRuntime } from "@nightmill/sdk";
import { describe, expect, it } from "vitest";
import { type ConfiguredAgent, pluginFor, runtimeFor } from "./agents.js";

const runtime = (image: string, supports?: (model: string) => boolean): AgentRuntime => ({
  image,
  invocation: () => {
    throw new Error("not here");
  },
  parseLine: () => [],
  ...(supports && { supports }),
});
const claude = runtime("claude", (model) => model.startsWith("anthropic/"));
const opencode = runtime("opencode", () => true);

describe("which runtime runs a model", () => {
  const agent: ConfiguredAgent = {
    name: "developer",
    plugin: "claude-code",
    runtime: claude,
    other: { plugin: "opencode", runtime: opencode },
  };

  it("keeps the agent's own where it can, and takes the other for the rest", () => {
    expect(runtimeFor(agent, "anthropic/claude-opus-5-5")).toBe(claude);
    expect(runtimeFor(agent, "openai/gpt-x")).toBe(opencode);
    expect(runtimeFor(agent, undefined)).toBe(claude);
    expect(pluginFor(agent, "ollama/qwen3")).toBe("opencode");
  });

  it("says what to change where none can", () => {
    const alone: ConfiguredAgent = { name: "developer", plugin: "claude-code", runtime: claude };
    expect(() => runtimeFor(alone, "openai/gpt-x")).toThrow(
      "the agent `developer` runs with claude-code, which cannot run openai/gpt-x: let it run other models with OpenCode under Agents, or give it `otherModels: { plugin: opencode }`",
    );
    const missing: ConfiguredAgent = {
      ...alone,
      other: { plugin: "opencode", problem: "its image is missing: run ./setup.sh again" },
    };
    expect(() => runtimeFor(missing, "openai/gpt-x")).toThrow(
      "the agent `developer` runs openai/gpt-x with opencode, which is not available: its image is missing: run ./setup.sh again",
    );
    expect(runtimeFor(missing, "anthropic/claude-opus-5-5")).toBe(claude);
    expect(pluginFor(missing, "openai/gpt-x")).toBeUndefined();
  });

  it("refuses the runs of an agent whose runtime could not be made, with why", () => {
    const codex: ConfiguredAgent = {
      name: "codex",
      plugin: "codex",
      problem: "its image is missing: run ./setup.sh again",
    };
    expect(() => runtimeFor(codex, undefined)).toThrow(
      "the agent `codex` runs with codex, which is not available: its image is missing: run ./setup.sh again",
    );
    expect(pluginFor(codex, "openai/gpt-x")).toBeUndefined();
  });

  it("gives every model to a runtime that does not say", () => {
    const any = runtime("any");
    expect(runtimeFor({ name: "a", plugin: "x", runtime: any }, "openai/gpt-x")).toBe(any);
  });
});
