import { parseFactoryYaml } from "@nightmill/core";
import { describe, expect, it } from "vitest";
import {
  checkOffer,
  type Offer,
  organizationPrinciples,
  resolveApprovers,
  resolveHosts,
  resolvePrinciples,
} from "./resolve.js";

const offer = {
  agents: ["developer"],
  mcp: ["issues"],
  principles: ["security", "style"],
  skills: ["release-notes"],
  networks: { npm: ["registry.npmjs.org"], empty: [] },
  approvers: { "role:architect": ["alice"], "role:nobody": [] },
};

function problems(yaml: string, elsewhere?: Offer["elsewhere"]): string[] {
  const result = parseFactoryYaml(
    `version: 1\nmodels: { default: anthropic/claude-opus-5-5 }\n${yaml}`,
  );
  if (!result.ok) throw new Error(JSON.stringify(result.errors));
  return checkOffer(result.config, { ...offer, ...(elsewhere && { elsewhere }) });
}

describe("resolving what factory.yaml names", () => {
  it("turns network profiles into hosts", () => {
    expect(resolveHosts(["npm", "npm", "empty"], offer.networks)).toEqual(["registry.npmjs.org"]);
    expect(() => resolveHosts(["vpn"], offer.networks)).toThrow(/unknown network profile/);
    expect(() => resolveHosts(["constructor"], offer.networks)).toThrow(/unknown network profile/);
  });

  it("turns principals into logins, and never into nobody", () => {
    expect(resolveApprovers([], offer.approvers)).toBeUndefined();
    expect(resolveApprovers(["user:bob", "role:architect"], offer.approvers)).toEqual([
      "bob",
      "alice",
    ]);
    expect(() => resolveApprovers(["role:nobody"], offer.approvers)).toThrow(/nobody/);
    expect(() => resolveApprovers(["group:x"], offer.approvers)).toThrow(/nobody/);
  });

  it("expands principles", () => {
    const files = ["docs/b.md", "docs/a.md", "docs/deep/c.md", "src/x.ts"];
    expect(resolvePrinciples(["repo://docs/*.md"], files)).toEqual(["docs/a.md", "docs/b.md"]);
    expect(resolvePrinciples(["repo://docs/**/*.md"], files)).toHaveLength(3);
    expect(resolvePrinciples(["repo://src/x.ts"], files)).toEqual(["src/x.ts"]);
    expect(() => resolvePrinciples(["repo://none.md"], files)).toThrow(/no file matches/);
  });
});

describe("checkOffer", () => {
  it("accepts what the instance can do", () => {
    expect(
      problems(
        "stages:\n  implement: { agent: developer, network: npm, mcp: [issues], approvers: [role:architect] }\n",
      ),
    ).toEqual([]);
  });

  it("names everything it cannot do, instead of ignoring it", () => {
    expect(
      problems(`extends: org://team
stages:
  implement: { agent: ghost, network: vpn, approvers: [role:cto], mcp: [issues, github] }
principles: [org://security, org://naming]
skills: [org://release-notes, org://deploy]
`),
    ).toEqual([
      "extends: there is only org://defaults, the organization's policies",
      "principles: the organization's policies have no principle org://naming",
      "skills: the organization's policies have no skill org://deploy",
      "stages.implement.network: unknown network profile `vpn`",
      "stages.implement.approvers: nobody is configured for `role:cto`",
      "stages.implement.agent: no agent `ghost` is configured",
      "stages.implement.mcp: this project may not use an MCP server `github`",
    ]);
  });

  it("checks the stages of the other flows a project's tickets may get", () => {
    const result = parseFactoryYaml(
      `version: 1
models: { default: anthropic/claude-opus-5-5 }
stages:
  implement: { agent: developer }
flows:
  rules: [{ when: { labels: [bug] }, flow: org://bugfix }]
`,
      {
        flows: {
          bugfix: {
            versions: [{ version: 1, stages: { fix: { agent: "ghost", network: "vpn" } } }],
          },
        },
      },
    );
    if (!result.ok) throw new Error(JSON.stringify(result.errors));
    expect(checkOffer(result.config, offer)).toEqual([
      "flows: org://bugfix@1: stages.fix.network: unknown network profile `vpn`",
      "flows: org://bugfix@1: stages.fix.agent: no agent `ghost` is configured",
    ]);
  });

  it("checks the agent, model and prompt a review stage names, as those of an agent stage", () => {
    const yaml = (review: string) =>
      `stages:\n  implement: { agent: developer }\n  look: { kind: review${review} }\n`;
    expect(problems(yaml(""))).toEqual([]);
    expect(problems(yaml(", agent: ghost"))).toEqual([
      "stages.look.agent: no agent `ghost` is configured",
    ]);
    const cannotRun = (agent: string, model: string) =>
      model.startsWith("other/") ? `${agent} may not use ${model}` : undefined;
    const result = parseFactoryYaml(
      `version: 1\nmodels: { default: anthropic/claude-opus-5-5 }\n${yaml(", model: other/x")}`,
    );
    if (!result.ok) throw new Error("invalid");
    expect(checkOffer(result.config, { ...offer, cannotRun })).toEqual([
      "stages.look.model: developer may not use other/x",
    ]);
  });

  it("says which project group an entry is for", () => {
    const elsewhere = { principle: { pci: "regulated" }, skill: { audit: "regulated" } };
    expect(
      problems(
        "stages: { implement: { agent: developer } }\nprinciples: [org://pci]\nskills: [org://audit]",
        elsewhere,
      ),
    ).toEqual([
      "principles: org://pci is for the project group regulated, which this project is not in",
      "skills: org://audit is for the project group regulated, which this project is not in",
    ]);
  });

  it("gives a project the required principles, and those it asks for", () => {
    const policies = {
      security: { text: "s", required: true },
      style: { text: "t", required: false },
      testing: { text: "u", required: false },
    };
    expect(organizationPrinciples({ principles: [] }, policies)).toEqual(["security"]);
    expect(
      organizationPrinciples({ principles: ["repo://docs/a.md", "org://testing"] }, policies),
    ).toEqual(["security", "testing"]);
    expect(organizationPrinciples({ extends: "org://defaults", principles: [] }, policies)).toEqual(
      ["security", "style", "testing"],
    );
    expect(resolvePrinciples(["org://style", "repo://a.md"], ["a.md"])).toEqual(["a.md"]);
  });
});

describe("the network profiles the organization allows", () => {
  const check = (yaml: string, allowedNetworks: string[], minimum = {}) => {
    const result = parseFactoryYaml(
      `version: 1\nmodels: { default: anthropic/claude-opus-5-5 }\n${yaml}`,
      { minimum },
    );
    if (!result.ok) throw new Error(JSON.stringify(result.errors));
    return checkOffer(result.config, { ...offer, allowedNetworks });
  };

  it("refuses a factory.yaml that names another, wherever it does", () => {
    const yaml = `sandbox: { dockerfile: repo://.nightmill/Dockerfile, network: [empty] }
suites: { unit: { command: pnpm test, network: [npm] } }
stages:
  implement: { agent: developer, network: [empty], agentReview: { network: [empty] } }
  tests: { suites: [unit] }
`;
    expect(check(yaml, ["npm", "empty"])).toEqual([]);
    expect(check(yaml, ["npm"])).toEqual([
      "sandbox.network: the organization does not allow the network profile `empty`; it allows only `npm`",
      "stages.implement.network: the organization does not allow the network profile `empty`; it allows only `npm`",
      "stages.implement.agentReview.network: the organization does not allow the network profile `empty`; it allows only `npm`",
    ]);
    expect(check(yaml, [])).toContain(
      "suites.unit.network: the organization does not allow the network profile `npm`; it allows none",
    );
  });

  it("lets its own required checks use what it gives them", () => {
    const yaml = "stages:\n  implement: { agent: developer }\n";
    const minimum = { suites: { licences: { command: "license-check", network: ["npm"] } } };
    expect(check(yaml, [], minimum)).toEqual([]);
  });
});
