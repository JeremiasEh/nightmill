import { useQuery } from "@tanstack/react-query";
import { updatesQuery } from "./api.js";

const SITE = "https://nightmill.io/docs";

/**
 * Where the documentation of a version is, on nightmill's website: a release's
 * own (by its minor version, such as `0.6`), else that of `main`.
 */
export const docsBase = (version: string | undefined) => {
  const release = version?.match(/^(\d+\.\d+)\.\d+$/);
  return `${SITE}/${release ? release[1] : "main"}`;
};

/** A page of the docs, written as its file (`login.md#roles`), as its address on the website. */
export const docsPage = (base: string, page: string) =>
  `${base}/${page.replace(/\.md(?=#|$)/, ".html")}`;

/** Links into the documentation of the version that runs, such as `docs("login.md#roles")`. */
export function useDocs(): (page: string) => string {
  const version = useQuery(updatesQuery).data?.current;
  const base = docsBase(version);
  return (page) => docsPage(base, page);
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
  policies: "deployment.md#company-policies",
  updates: "deployment.md#updates",
};
