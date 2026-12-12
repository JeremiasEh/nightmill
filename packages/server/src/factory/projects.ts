import type { FactoryConfig } from "@nightmill/core";
import type { AgentRuntime, RepoRef, ScmHost, Tracker } from "@nightmill/sdk";

/** A project with everything resolved that the factory needs to work on it. */
export interface Project {
  id: string;
  orgId: string;
  config: FactoryConfig;
  repo: RepoRef;
  scm: ScmHost;
  tracker: Tracker;
  /** Name of the tracker plugin, as stored with the tickets. */
  trackerName: string;
  /** The agent runtime a stage names. */
  agent(name: string): AgentRuntime;
}

export interface Projects {
  get(projectId: string): Promise<Project>;
  list(): Promise<Project[]>;
}
