import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { type FormEvent, type ReactNode, useState } from "react";
import { ExternalLink } from "../components/external-link.js";
import { Button } from "../components/ui/button.js";
import { Input } from "../components/ui/input.js";
import { addProject, type NewProjectInput, repositoriesQuery } from "../lib/api.js";
import { useDocs } from "../lib/docs.js";
import { cn } from "../lib/utils.js";
import {
  isOwnTracker,
  OWN_TRACKERS,
  storeTrackerToken,
  TrackerFields,
  type TrackerValues,
  trackerSettings,
} from "./tracker-fields.js";

/** The code hosts whose repositories have issues: the host's name is that of its issues' plugin. */
const ISSUES: Record<string, string> = { github: "GitHub issues", gitlab: "GitLab issues" };

const PRESETS: { value: NewProjectInput["preset"]; title: string; text: string }[] = [
  {
    value: "direct",
    title: "Straight to code",
    text: "An agent implements the ticket; you review the pull request.",
  },
  {
    value: "story",
    title: "Story first",
    text: "An agent writes a user story and may ask questions; you approve it, then the code follows.",
  },
  {
    value: "architecture",
    title: "Story and architecture first",
    text: "After the story, an agent proposes the change to the architecture model; you see it drawn and approve it, then the code follows.",
  },
];

const AUTONOMY: { value: NewProjectInput["autonomy"]; title: string; text: string }[] = [
  { value: "none", title: "Every change waits for me", text: "Nothing is merged without a human." },
  {
    value: "low",
    title: "Small changes merge by themselves",
    text: "A model rates each change; low risk is merged once the checks pass.",
  },
  {
    value: "medium",
    title: "Low and medium risk merge by themselves",
    text: "Only high risk, such as changes to logins or secrets, waits for a human.",
  },
];

/** From this many repositories on, a search field narrows the list. */
const SEARCH_FROM = 10;

/** A slug from the repository's name: `github.com/acme/My_Shop` → `my-shop`. */
function slugOf(repository: string): string {
  const name = repository.split("/").at(-1) ?? "";
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^[^a-z]+|-+$/g, "");
  return slug.slice(0, 40) || "project";
}

/** Adds a project: what it works on, how, and how much without a human. */
/** What the form starts with, such as the answers of the guided setup. */
export interface NewProjectDefaults {
  preset?: NewProjectInput["preset"] | undefined;
  autonomy?: NewProjectInput["autonomy"] | undefined;
  monthUsd?: number | undefined;
  tracker?: NewProjectInput["tracker"] | undefined;
}

export function NewProjectForm({
  defaults = {},
  onAdded,
}: {
  defaults?: NewProjectDefaults;
  onAdded?: (project: { slug: string; tracker: NewProjectInput["tracker"] }) => void;
} = {}) {
  const client = useQueryClient();
  const repositories = useQuery(repositoriesQuery);
  const [repository, setRepository] = useState("");
  const [slug, setSlug] = useState("");
  const [search, setSearch] = useState("");
  const [picked, setTracker] = useState<NewProjectInput["tracker"]>(defaults.tracker ?? "issues");
  const [trackerValues, setTrackerValues] = useState<Record<string, TrackerValues>>({});
  const [preset, setPreset] = useState<NewProjectInput["preset"]>(defaults.preset ?? "direct");
  const [autonomy, setAutonomy] = useState<NewProjectInput["autonomy"]>(
    defaults.autonomy ?? "none",
  );
  const add = useMutation({
    mutationFn: async (input: NewProjectInput) => {
      // The token first: adding the project restarts nightmill, which then reads both.
      if (isOwnTracker(input.tracker)) {
        await storeTrackerToken(input.tracker, trackerValues[input.tracker]?.token ?? "");
      }
      return addProject(input);
    },
    onSuccess: (added) => {
      onAdded?.({ slug: added.slug, tracker });
      return Promise.all([
        client.invalidateQueries({ queryKey: ["secrets"] }),
        client.invalidateQueries({ queryKey: ["setup"] }),
        client.invalidateQueries({ queryKey: ["projects"] }),
      ]);
    },
  });

  const free = repositories.data?.repositories.filter(({ project }) => project === null) ?? [];
  const words = search.toLowerCase().split(/\s+/).filter(Boolean);
  // The chosen one stays in the list, so that the list still shows it.
  const shown = free.filter(
    (each) =>
      each.repository === repository ||
      words.every((word) => each.repository.toLowerCase().includes(word)),
  );
  const chosen = free.find((each) => each.repository === repository);
  // Issues only where the repository has them.
  const issues = chosen === undefined ? undefined : ISSUES[chosen.scm];
  const tracker = picked === "issues" && chosen !== undefined && !issues ? "git" : picked;

  if (add.isSuccess) {
    const { slug: added, pullRequest } = add.data;
    return (
      <div role="status" className="space-y-2">
        <p>
          <strong>{added}</strong> is added. nightmill restarts to take it on.
        </p>
        {pullRequest ? (
          <p>
            Review and merge the{" "}
            <ExternalLink href={pullRequest}>pull request with factory.yaml</ExternalLink>:
            nightmill starts working once it is merged.
          </p>
        ) : (
          <p>The repository has a factory.yaml already: nightmill works with it.</p>
        )}
        <p>
          How ready the repository is for agents, with tests, CI and instructions, says{" "}
          <strong>Check readiness</strong> on the{" "}
          <Link to="/projects" className="text-primary underline underline-offset-4">
            Projects
          </Link>{" "}
          page, once nightmill has restarted.
        </p>
        <Button variant="outline" onClick={() => add.reset()}>
          Add another project
        </Button>
      </div>
    );
  }

  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (chosen === undefined) return;
    const budget = Number(new FormData(event.currentTarget).get("budget"));
    add.mutate({
      repository: chosen.repository,
      scm: chosen.scm,
      slug,
      tracker,
      ...(isOwnTracker(tracker) && {
        trackerWith: trackerSettings(tracker, trackerValues[tracker]?.settings ?? {}),
      }),
      preset,
      autonomy,
      ...(budget > 0 ? { monthUsd: budget } : {}),
    });
  };

  return (
    <form onSubmit={submit} className="space-y-5">
      <h3 className="font-medium">Add a project</h3>
      <div className="space-y-2">
        <label htmlFor="repository" className="block">
          Repository
        </label>
        {repositories.isError ? (
          <p role="alert" className="text-destructive">
            Cannot list the repositories: {repositories.error.message}
          </p>
        ) : (
          <>
            {free.length > SEARCH_FROM && (
              <Input
                type="search"
                aria-label="Search the repositories"
                placeholder={`Search ${free.length} repositories`}
                value={search}
                onChange={(event) => setSearch(event.target.value)}
              />
            )}
            <select
              id="repository"
              required
              value={repository}
              onChange={(event) => {
                setRepository(event.target.value);
                setSlug(slugOf(event.target.value));
              }}
              className="h-9 w-full rounded-md border bg-background px-2"
            >
              <option value="">
                {repositories.isPending
                  ? "Loading…"
                  : free.length === 0
                    ? "None: install the GitHub App on a repository"
                    : "Choose a repository"}
              </option>
              {shown.map((each) => (
                <option key={each.repository} value={each.repository}>
                  {each.repository.split("/").slice(1).join("/")}
                  {each.private ? " (private)" : ""}
                </option>
              ))}
            </select>
            {words.length > 0 && shown.length === 0 && (
              <p className="text-muted-foreground text-xs">No repository matches.</p>
            )}
          </>
        )}
      </div>

      {chosen && (
        <>
          <div className="space-y-2">
            <label htmlFor="slug" className="block">
              Short name
            </label>
            <Input
              id="slug"
              value={slug}
              onChange={(event) => setSlug(event.target.value)}
              pattern="[a-z][a-z0-9]*(-[a-z0-9]+)*"
              maxLength={40}
              aria-describedby="slug-hint"
              required
            />
            <p id="slug-hint" className="text-muted-foreground text-xs">
              Lowercase letters, digits and dashes. Tickets are named after it.
            </p>
          </div>

          <Choices legend="Tickets">
            {(issues || chosen === undefined) && (
              <Choice
                name="tracker"
                checked={tracker === "issues"}
                onChange={() => setTracker("issues")}
                title={issues ?? "Issues of the repository"}
                text="Issues of this repository with the label nightmill, set by someone with write access."
              />
            )}
            <Choice
              name="tracker"
              checked={tracker === "git"}
              onChange={() => setTracker("git")}
              title="Files in the repository"
              text="Markdown files under .nightmill/tickets/ on the default branch."
            />
            <Choice
              name="tracker"
              checked={tracker === "jira"}
              onChange={() => setTracker("jira")}
              title={OWN_TRACKERS.jira.title}
              text="Issues of a Jira Cloud or Data Center project with a label, set by a person."
            />
            <Choice
              name="tracker"
              checked={tracker === "linear"}
              onChange={() => setTracker("linear")}
              title={OWN_TRACKERS.linear.title}
              text="Issues of a Linear team with a label, set by a person."
            />
            {isOwnTracker(tracker) && (
              <TrackerFields
                plugin={tracker}
                id="new-tracker"
                values={trackerValues[tracker] ?? { settings: {}, token: "" }}
                onChange={(values) => setTrackerValues((all) => ({ ...all, [tracker]: values }))}
              />
            )}
          </Choices>

          <Choices legend="How nightmill works">
            {PRESETS.map((each) => (
              <Choice
                key={each.value}
                name="preset"
                checked={preset === each.value}
                onChange={() => setPreset(each.value)}
                title={each.title}
                text={each.text}
              />
            ))}
          </Choices>

          <Choices legend="Without a human">
            {AUTONOMY.map((each) => (
              <Choice
                key={each.value}
                name="autonomy"
                checked={autonomy === each.value}
                onChange={() => setAutonomy(each.value)}
                title={each.title}
                text={each.text}
              />
            ))}
          </Choices>

          <div className="space-y-2">
            <label htmlFor="budget" className="block">
              Budget per month in US dollars{" "}
              <span className="text-muted-foreground">(empty: no limit)</span>
            </label>
            <Input
              id="budget"
              name="budget"
              type="number"
              min={1}
              step={1}
              className="w-32"
              defaultValue={defaults.monthUsd}
            />
          </div>

          <p className="text-muted-foreground">
            nightmill proposes its factory.yaml as a pull request in the repository. You can change
            it there before you merge it.
          </p>
          {add.isError && (
            <p role="alert" className="text-destructive">
              {add.error.message}
            </p>
          )}
          <Button type="submit" disabled={add.isPending}>
            Add project
          </Button>
        </>
      )}
    </form>
  );
}

function Choices({ legend, children }: { legend: string; children: ReactNode }) {
  return (
    <fieldset className="space-y-2">
      <legend className="mb-2">{legend}</legend>
      {children}
    </fieldset>
  );
}

function Choice({
  name,
  checked,
  onChange,
  title,
  text,
}: {
  name: string;
  checked: boolean;
  onChange: () => void;
  title: string;
  text: string;
}) {
  return (
    <label
      className={cn(
        "flex cursor-pointer gap-3 rounded-md border p-3",
        checked && "border-foreground/40 bg-muted/50",
      )}
    >
      <input type="radio" name={name} checked={checked} onChange={onChange} className="mt-1" />
      <span>
        <span className="block font-medium">{title}</span>
        <span className="block text-muted-foreground text-xs">{text}</span>
      </span>
    </label>
  );
}

/**
 * Where nightmill.yaml lists the projects as configuration as code, they are
 * changed there, and the form cannot add one: says so before anyone fills it
 * in, and how to move them into nightmill instead.
 */
export function ProjectsInFile() {
  return (
    <SettingInFile setting="projects">
      Your <code>nightmill.yaml</code> is configuration as code (<code>settings.fromFile</code>) and
      lists the projects, so they are changed there: add the new one to the file. To add projects
      here instead, move them into nightmill once:
    </SettingInFile>
  );
}

/**
 * How to move a setting that nightmill.yaml sets as configuration as code into
 * nightmill, to change it in the web interface.
 */
export function SettingInFile({ setting, children }: { setting: string; children: ReactNode }) {
  const docs = useDocs();
  return (
    <div className="space-y-2">
      <p>{children}</p>
      <pre className="relative overflow-x-auto rounded bg-muted p-2 text-xs">
        docker compose exec server nightmill config move {setting}
      </pre>
      <p>
        Then remove <code>{setting}:</code> from <code>config/nightmill.yaml</code> and run{" "}
        <code>docker compose restart server</code>. On Kubernetes, run the command in the server
        container and remove <code>config.{setting}</code> from the values;{" "}
        <a
          href={docs("deployment.md#settings-stored-in-nightmill")}
          className="underline"
          target="_blank"
          rel="noreferrer"
        >
          more about it
        </a>
        .
      </p>
    </div>
  );
}
