import { describe, expect, it } from "vitest";
import { parseInstanceConfig } from "./config.js";
import { neededSecrets } from "./needed-secrets.js";

const base = {
  http: { publicUrl: "https://nightmill.example.com" },
  agents: { developer: { plugin: "claude-code" } },
};

describe("the secrets the configuration uses", () => {
  it("names the secret each external stage of the library and the flows signs with", () => {
    const board = { kind: "external", url: "https://changes.example.com/n", secret: "board" };
    const config = parseInstanceConfig(
      {
        ...base,
        policies: {
          stages: { board },
          groups: {
            payments: {
              flows: {
                regulated: {
                  versions: [
                    {
                      version: 1,
                      stages: {
                        build: { agent: "developer" },
                        cab: { ...board, secret: "cab" },
                      },
                    },
                  ],
                },
              },
            },
          },
        },
      },
      "nightmill.yaml",
    );
    expect(neededSecrets(config).filter(({ name }) => name.startsWith("stages_"))).toEqual([
      {
        name: "stages_board",
        for: "The external stage `board`: signs its calls and answers",
        optional: false,
      },
      {
        name: "stages_cab",
        for: "The external stage `cab`: signs its calls and answers",
        optional: false,
      },
    ]);
  });

  it("names each with what it is for, and which ones are optional", () => {
    const config = parseInstanceConfig(
      {
        ...base,
        scm: { github: { appId: "1" }, gitlab: { url: "https://gitlab.com" } },
        projects: [
          {
            slug: "shop",
            repository: "github.com/acme/shop",
            scm: "github",
            tracker: {
              plugin: "jira",
              with: { url: "https://acme.atlassian.net", project: "SHOP", email: "a@acme.com" },
            },
          },
          {
            slug: "web",
            repository: "gitlab.com/acme/web",
            scm: "gitlab",
            tracker: { plugin: "gitlab" },
          },
        ],
        notifications: { team: { kind: "slack" }, hook: { kind: "webhook" } },
        audit: { forward: { splunk: { kind: "https", format: "splunk" } } },
      },
      "nightmill.yaml",
    );
    expect(neededSecrets(config)).toEqual([
      { name: "github_private_key", for: "GitHub: the app's private key", optional: false },
      { name: "gitlab_token", for: "GitLab: the access token", optional: false },
      {
        name: "jira_api_token",
        for: "Jira: the API token or personal access token",
        optional: false,
      },
      { name: "notifications_team", for: "Notifications to team: the address", optional: false },
      { name: "notifications_hook", for: "Notifications to hook: the address", optional: false },
      {
        name: "notifications_hook_signing_key",
        for: "Notifications to hook: signs them",
        optional: true,
      },
      { name: "audit_splunk", for: "Audit log to splunk: the address", optional: false },
      {
        name: "audit_splunk_header",
        for: "Audit log to splunk: a header, such as a token",
        optional: true,
      },
      { name: "audit_splunk_signing_key", for: "Audit log to splunk: signs it", optional: true },
    ]);
  });

  it("needs nothing for a configuration without secrets", () => {
    expect(neededSecrets(parseInstanceConfig(base, "nightmill.yaml"))).toEqual([]);
  });
});
