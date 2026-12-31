import { ContractRuntime, PROVIDER_NAME } from "@nightmill/sdk";
import { z } from "zod";

const PINNED_IMAGE = /^(?:[^\s@]+@)?sha256:[0-9a-f]{64}$/;

/**
 * An agent of the company's own, or of the community: an image that keeps to
 * the agent contract (`docs/custom-agents.md`). Only administrators set it up.
 */
export const CustomSettings = z.strictObject({
  /** The image, pinned by digest, from any registry the runner can pull from. */
  image: z.string().regex(PINNED_IMAGE, "pin the image by digest: `name@sha256:<digest>`"),
  /** What starts the agent in the image. */
  command: z.array(z.string().min(1).max(1000)).min(1).max(50).default(["nightmill-agent"]),
  /**
   * The model providers of the egress proxy whose API it speaks, such as
   * `anthropic` or `openai`: it runs their models.
   */
  providers: z.array(z.string().regex(PROVIDER_NAME, "use a provider's name")).min(1).max(50),
  /** The run user's home, as set by the runner. */
  home: z.string().startsWith("/").default("/home/nightmill"),
  /** Passed to the agent in the task, as they are: its own settings. Never credentials. */
  settings: z.record(z.string(), z.unknown()).default({}),
});
export type CustomSettings = z.infer<typeof CustomSettings>;
export type CustomSettingsInput = z.input<typeof CustomSettings>;

/** A custom agent, by the agent contract: the task in a file, its events from its output. */
export class CustomRuntime extends ContractRuntime {
  constructor(settings: CustomSettingsInput) {
    const { image, command, providers, home, settings: own } = CustomSettings.parse(settings);
    super({
      image,
      agent: "custom",
      command,
      home,
      settings: own,
      supports: (model) => {
        const [provider, ...rest] = model.split("/");
        return provider !== undefined && rest.join("/") !== "" && providers.includes(provider);
      },
    });
  }
}
