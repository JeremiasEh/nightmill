import { useQuery } from "@tanstack/react-query";
import { updatesQuery } from "./api.js";

const REPOSITORY = "https://github.com/JeremiasEh/nightmill/blob";

/** Where the documentation of a version is: a release's own, else that of `main`. */
export const docsBase = (version: string | undefined) =>
  `${REPOSITORY}/${version && /^\d+\.\d+\.\d+/.test(version) ? `v${version}` : "main"}/docs`;

/** Links into the documentation of the version that runs, such as `docs("login.md#roles")`. */
export function useDocs(): (page: string) => string {
  const version = useQuery(updatesQuery).data?.current;
  const base = docsBase(version);
  return (page) => `${base}/${page}`;
}

/** Where each setting of `nightmill.yaml` is explained. */
export const SETTING_DOCS: Readonly<Record<string, string>> = {
  login: "login.md",
  run: "runner.md",
  orchestrator: "orchestrator.md",
  scm: "scm-github.md",
  agents: "agent-claude-code.md",
  prices: "deployment.md#prices",
  networks: "deployment.md#nightmillyaml",
  approvers: "login.md#roles",
  roles: "login.md#roles",
  risk: "factory-yaml.md#risk",
  projects: "deployment.md#adding-projects-in-the-web-interface",
  backups: "deployment.md#backups",
  library: "deployment.md#the-library",
  updates: "deployment.md#updates",
};
