import { type FlowPolicy, parseFactoryYaml } from "@nightmill/core";
import { describe, expect, it } from "vitest";
import { readModel } from "../architecture/read.js";
import {
  AUTONOMY,
  type Autonomy,
  C4_SPEC,
  PRESET_FLOWS,
  PRESETS,
  type Preset,
  projectFiles,
} from "./presets.js";

const STAGES: Record<Preset, string[]> = {
  direct: ["implementation"],
  story: ["story", "implementation"],
  architecture: ["story", "architecture", "implementation"],
};
const FILES: Record<Preset, string[]> = {
  direct: ["factory.yaml"],
  story: ["factory.yaml"],
  architecture: ["architecture/spec.c4", "factory.yaml"],
};

const models = {
  agent: "developer",
  model: "anthropic/claude-opus-5-5",
  rater: "anthropic/claude-haiku-5-5",
};

describe("project presets", () => {
  for (const preset of Object.keys(PRESETS) as Preset[]) {
    for (const autonomy of Object.keys(AUTONOMY) as Autonomy[]) {
      it(`makes a valid factory.yaml: ${preset}, ${autonomy}`, () => {
        const files = projectFiles({ preset, autonomy, ...models });
        const parsed = parseFactoryYaml(files["factory.yaml"] as string);
        if (!parsed.ok) throw new Error(JSON.stringify(parsed.errors));
        const { config } = parsed;
        expect(config.stages.map(({ name }) => name)).toEqual(STAGES[preset]);
        if (autonomy === "none") {
          expect(config.risk).toBeUndefined();
        } else {
          expect(config.risk).toMatchObject({ autoApprove: autonomy, autoMerge: true });
        }
        expect(Object.keys(files).sort()).toEqual(FILES[preset]);
        // nightmill's flow, linked, done by the agent chosen.
        expect(config.flowRef).toBe(`nightmill://${PRESET_FLOWS[preset]}@1`);
        expect(
          config.stages.every((stage) => !("agent" in stage) || stage.agent === "developer"),
        ).toBe(true);
      });
    }
  }

  it("takes a flow the organization lets it take", () => {
    const read = (flowPolicy: FlowPolicy) => {
      const text = projectFiles({ preset: "story", autonomy: "none", ...models, flowPolicy })[
        "factory.yaml"
      ] as string;
      const parsed = parseFactoryYaml(text, { flowPolicy, flows: {} });
      if (!parsed.ok) throw new Error(JSON.stringify(parsed.errors));
      return parsed.config.flowRef;
    };
    expect(read({ mode: "enforced", flow: "nightmill://quick" })).toBe("nightmill://quick@1");
    expect(read({ mode: "choose", offer: ["nightmill://reviewed", "nightmill://story@1"] })).toBe(
      "nightmill://story@1",
    );
    expect(read({ mode: "choose", offer: ["nightmill://reviewed"] })).toBe(
      "nightmill://reviewed@1",
    );
  });

  it("follows the company's models where it has them", () => {
    const company = { default: "openai/gpt-a", fast: "openai/gpt-mini" };
    const withFast = projectFiles({
      preset: "direct",
      autonomy: "low",
      agent: "developer",
      rater: "fast",
    });
    const text = withFast["factory.yaml"] as string;
    expect(text).not.toMatch(/^models:/m);
    const parsed = parseFactoryYaml(text, { models: company });
    if (!parsed.ok) throw new Error(JSON.stringify(parsed.errors));
    expect(parsed.config.stages[0]).toMatchObject({ model: "openai/gpt-a" });
    expect(parsed.config.risk?.assess).toEqual({ model: "openai/gpt-mini" });
    // Without a fast one, the stage's model rates.
    const plain = projectFiles({ preset: "direct", autonomy: "low", agent: "developer" });
    const rated = parseFactoryYaml(plain["factory.yaml"] as string, {
      models: { default: "openai/gpt-a" },
    });
    expect(rated.ok && rated.config.risk?.assess).toEqual({});
  });

  it("lets a human read the story before anything is built", () => {
    const text = projectFiles({ preset: "story", autonomy: "medium", ...models })["factory.yaml"];
    const parsed = parseFactoryYaml(text as string);
    if (!parsed.ok) throw new Error("invalid");
    const story = parsed.config.stages[0] as { autoApprove?: boolean; questions?: boolean };
    expect(story).toMatchObject({ autoApprove: false });
  });

  it("lets a human approve the change to the architecture model before it is built", () => {
    const text = projectFiles({ preset: "architecture", autonomy: "low", ...models })[
      "factory.yaml"
    ];
    const parsed = parseFactoryYaml(text as string);
    if (!parsed.ok) throw new Error("invalid");
    expect(parsed.config.stages[1]).toMatchObject({
      name: "architecture",
      autoApprove: false,
      delivers: ["architecture/", "docs/adr/<ticket>.md"],
    });
  });

  it("starts the model with the C4 kinds of elements, which LikeC4 reads", async () => {
    const model = await readModel({
      "architecture/spec.c4": C4_SPEC,
      "architecture/model.c4": `model {
  customer = person 'Customer'
  shop = softwareSystem 'Shop' {
    api = container 'API' { api = component 'Orders' }
    db = database 'Orders'
  }
  customer -> shop.api
  shop.api -> shop.db
}`,
    });
    expect(model.errors).toEqual([]);
    expect(model.elements.map(({ kind }) => kind)).toEqual([
      "person",
      "softwareSystem",
      "container",
      "database",
      "component",
    ]);
  }, 30_000);
});
