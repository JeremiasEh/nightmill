import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { type FormEvent, useState } from "react";
import { BrandMark } from "../components/brand.js";
import { Picker } from "../components/picker.js";
import { Badge } from "../components/ui/badge.js";
import { Button } from "../components/ui/button.js";
import { Input } from "../components/ui/input.js";
import { setSecret, settingsQuery, storeSettings } from "../lib/api.js";
import { useDocs } from "../lib/docs.js";
import { GitHubApp } from "./setup-steps.js";

type Host = "github" | "gitlab" | "bitbucket";

interface Scm {
  github?: { appId?: string };
  gitlab?: { url?: string };
  bitbucket?: object;
}

/** Where the code lives: choose GitHub, GitLab, Bitbucket or several, then connect each. */
export function CodeHosts({ returnTo = "/setup" }: { returnTo?: "/setup" | "/welcome" }) {
  const settings = useQuery(settingsQuery).data;
  const [chosen, setChosen] = useState<Host[]>([]);
  const docs = useDocs();
  if (settings === undefined) return null;
  const scm = (settings.settings.scm ?? {}) as Scm;
  const connected = {
    github: scm.github?.appId !== undefined,
    gitlab: scm.gitlab !== undefined,
    bitbucket: scm.bitbucket !== undefined,
  };
  if (settings.sources.scm === "file") {
    return (
      <p className="flex flex-wrap items-center gap-2">
        {connected.github && <Badge tone="success">GitHub connected</Badge>}
        {connected.gitlab && <Badge tone="success">GitLab connected</Badge>}
        {connected.bitbucket && <Badge tone="success">Bitbucket connected</Badge>}
        nightmill.yaml sets the code hosts: change them there.
      </p>
    );
  }
  return (
    <div className="space-y-4">
      <Picker<Host>
        legend="Where does your code live? Choose one or more."
        chosen={chosen}
        onChange={setChosen}
        options={[
          {
            id: "github",
            title: "GitHub",
            text: "github.com or GitHub Enterprise Server, through a GitHub App of yours.",
            brand: "github",
            done: connected.github,
          },
          {
            id: "gitlab",
            title: "GitLab",
            text: "gitlab.com or your own instance, with an access token.",
            brand: "gitlab",
            done: connected.gitlab,
          },
          {
            id: "bitbucket",
            title: "Bitbucket",
            text: "Bitbucket Cloud, with an access token.",
            initials: "BB",
            done: connected.bitbucket,
          },
        ]}
      />
      {chosen.includes("github") && (
        <section id="github" aria-label="GitHub" className="space-y-3 rounded-md border p-4">
          <h3 className="flex items-center gap-2 font-medium">
            <BrandMark brand="github" /> GitHub
          </h3>
          {connected.github ? (
            <p>
              <Badge tone="success">connected</Badge> through the GitHub App {scm.github?.appId}. To
              let it work on more repositories, change the app's installation on GitHub.
            </p>
          ) : (
            <GitHubApp returnTo={returnTo} />
          )}
        </section>
      )}
      {chosen.includes("gitlab") && (
        <section id="gitlab" aria-label="GitLab" className="space-y-3 rounded-md border p-4">
          <h3 className="flex items-center gap-2 font-medium">
            <BrandMark brand="gitlab" /> GitLab
          </h3>
          {connected.gitlab ? (
            <p>
              <Badge tone="success">connected</Badge> {scm.gitlab?.url ?? "https://gitlab.com"}. Add
              its projects in nightmill.yaml for now:{" "}
              <a
                href={docs("scm-gitlab.md")}
                target="_blank"
                rel="noreferrer"
                className="underline"
              >
                how
              </a>
              .
            </p>
          ) : (
            <GitLabForm />
          )}
        </section>
      )}
      {chosen.includes("bitbucket") && (
        <section id="bitbucket" aria-label="Bitbucket" className="space-y-3 rounded-md border p-4">
          <h3 className="flex items-center gap-2 font-medium">
            <BrandMark initials="BB" /> Bitbucket
          </h3>
          {connected.bitbucket ? (
            <p>
              <Badge tone="success">connected</Badge> Bitbucket Cloud. Add its repositories under
              Projects.
            </p>
          ) : (
            <BitbucketForm />
          )}
        </section>
      )}
    </div>
  );
}

function GitLabForm() {
  const client = useQueryClient();
  const docs = useDocs();
  const [url, setUrl] = useState("https://gitlab.com");
  const [token, setToken] = useState("");
  const save = useMutation({
    mutationFn: async () => {
      const address = url.trim().replace(/\/+$/, "");
      if (!/^https:\/\/[^\s/]+/.test(address)) throw new Error("the address starts with https://");
      if (token.trim().length < 20) throw new Error("paste the whole access token");
      // The token first: storing the settings restarts nightmill, which then reads both.
      await setSecret("gitlab_token", token.trim());
      const current = await client.fetchQuery(settingsQuery);
      const stored = current.stored;
      const scm = (stored.scm ?? {}) as Record<string, unknown>;
      await storeSettings({
        base: current.version,
        settings: { ...stored, scm: { ...scm, gitlab: { url: address } } },
        comment: `scm: GitLab at ${address}`,
      });
    },
    onSuccess: () => {
      setToken("");
      return client.invalidateQueries({ queryKey: settingsQuery.queryKey });
    },
  });
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    save.mutate();
  };
  return (
    <form onSubmit={submit} className="space-y-3">
      <div className="space-y-1">
        <label htmlFor="gitlab-url" className="block">
          Address
        </label>
        <Input id="gitlab-url" value={url} onChange={(event) => setUrl(event.target.value)} />
      </div>
      <div className="space-y-1">
        <label htmlFor="gitlab-token" className="block">
          Access token
        </label>
        <Input
          id="gitlab-token"
          type="password"
          autoComplete="off"
          spellCheck={false}
          value={token}
          onChange={(event) => setToken(event.target.value)}
          aria-describedby="gitlab-token-hint"
        />
        <p id="gitlab-token-hint" className="text-muted-foreground text-xs">
          A project or group access token with the role Developer and the scopes api and
          write_repository. Stored encrypted; nobody can read it back.{" "}
          <a
            href={docs("scm-gitlab.md#the-token")}
            target="_blank"
            rel="noreferrer"
            className="underline"
          >
            More on the token
          </a>
          .
        </p>
      </div>
      {save.isError && (
        <p role="alert" className="text-destructive">
          {save.error.message}
        </p>
      )}
      {save.isSuccess && (
        <p role="status">Stored. nightmill restarts to connect, in a few seconds.</p>
      )}
      <Button type="submit" disabled={save.isPending}>
        Connect GitLab
      </Button>
    </form>
  );
}

function BitbucketForm() {
  const client = useQueryClient();
  const docs = useDocs();
  const [token, setToken] = useState("");
  const save = useMutation({
    mutationFn: async () => {
      if (token.trim().length < 20) throw new Error("paste the whole access token");
      // The token first: storing the settings restarts nightmill, which then reads it.
      await setSecret("bitbucket_token", token.trim());
      const current = await client.fetchQuery(settingsQuery);
      const stored = current.stored;
      const scm = (stored.scm ?? {}) as Record<string, unknown>;
      await storeSettings({
        base: current.version,
        settings: { ...stored, scm: { ...scm, bitbucket: {} } },
        comment: "scm: Bitbucket",
      });
    },
    onSuccess: () => {
      setToken("");
      return client.invalidateQueries({ queryKey: settingsQuery.queryKey });
    },
  });
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    save.mutate();
  };
  return (
    <form onSubmit={submit} className="space-y-3">
      <div className="space-y-1">
        <label htmlFor="bitbucket-token" className="block">
          Access token
        </label>
        <Input
          id="bitbucket-token"
          type="password"
          autoComplete="off"
          spellCheck={false}
          value={token}
          onChange={(event) => setToken(event.target.value)}
          aria-describedby="bitbucket-token-hint"
        />
        <p id="bitbucket-token-hint" className="text-muted-foreground text-xs">
          A repository, project or workspace access token with the scopes Repositories: Write, Pull
          requests: Write and Pipelines: Read. Stored encrypted; nobody can read it back.{" "}
          <a
            href={docs("scm-bitbucket.md#the-token")}
            target="_blank"
            rel="noreferrer"
            className="underline"
          >
            More on the token
          </a>
          .
        </p>
      </div>
      {save.isError && (
        <p role="alert" className="text-destructive">
          {save.error.message}
        </p>
      )}
      {save.isSuccess && (
        <p role="status">Stored. nightmill restarts to connect, in a few seconds.</p>
      )}
      <Button type="submit" disabled={save.isPending}>
        Connect Bitbucket
      </Button>
    </form>
  );
}
