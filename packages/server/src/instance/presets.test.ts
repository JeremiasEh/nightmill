import { parseFactoryYaml } from "@nightmill/core";
import { describe, expect, it } from "vitest";
import { AUTONOMY, type Autonomy, PRESETS, type Preset, projectFiles } from "./presets.js";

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
        expect(config.stages.map(({ name }) => name)).toEqual(
          preset === "story" ? ["story", "implementation"] : ["implementation"],
        );
        if (autonomy === "none") {
          expect(config.risk).toBeUndefined();
        } else {
          expect(config.risk).toMatchObject({ autoApprove: autonomy, autoMerge: true });
        }
        expect(Object.keys(files).sort()).toEqual(
          preset === "story" ? [".nightmill/story.md", "factory.yaml"] : ["factory.yaml"],
        );
      });
    }
  }

  it("lets a human read the story before anything is built", () => {
    const text = projectFiles({ preset: "story", autonomy: "medium", ...models })["factory.yaml"];
    const parsed = parseFactoryYaml(text as string);
    if (!parsed.ok) throw new Error("invalid");
    const story = parsed.config.stages[0] as { autoApprove?: boolean; questions?: boolean };
    expect(story).toMatchObject({ autoApprove: false });
  });
});
