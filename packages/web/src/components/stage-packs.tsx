import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { type FormEvent, useState } from "react";
import { stringify } from "yaml";
import {
  type PackView,
  previewStagePack,
  removeStagePack,
  setStagePack,
  stagePackTags,
} from "../lib/api.js";
import { Badge } from "./ui/badge.js";
import { Button } from "./ui/button.js";
import { Card } from "./ui/card.js";
import { Input } from "./ui/input.js";

/**
 * Stage packs: git repositories of stages and flows, at a tag or commit. Their
 * stages and flows are in the library as `<pack>/<name>`, and change there.
 */
export function StagePacksSection({
  packs,
  changeable,
}: {
  packs: PackView[];
  changeable: boolean;
}) {
  const [adding, setAdding] = useState(false);
  return (
    <section className="mb-8" aria-labelledby="packs-title">
      <h2 id="packs-title" className="font-semibold text-lg">
        Stage packs
      </h2>
      <p className="mt-1 mb-3 max-w-2xl text-muted-foreground text-sm">
        Git repositories with <code>stages/&lt;name&gt;.yaml</code> and{" "}
        <code>flows/&lt;name&gt;.yaml</code>, at a tag or commit. Projects use their stages as{" "}
        <code>uses: org://&lt;pack&gt;/&lt;stage&gt;</code> and their flows as{" "}
        <code>org://&lt;pack&gt;/&lt;flow&gt;</code>. A pack changes in its repository; here you
        choose which tag counts. A change counts once nightmill restarts, which it does by itself.
      </p>
      {packs.length === 0 && !adding && (
        <Card className="mb-3 p-4 text-sm">
          No stage packs. Keep your stages and flows in git when more than one nightmill uses them,
          or when they go through pull requests.
        </Card>
      )}
      <div className="space-y-3">
        {packs.map((pack) => (
          <PackCard key={pack.name} pack={pack} changeable={changeable} />
        ))}
      </div>
      {adding && <PackForm onDone={() => setAdding(false)} />}
      {changeable && !adding && (
        <Button className="mt-3" onClick={() => setAdding(true)}>
          Add a stage pack
        </Button>
      )}
    </section>
  );
}

function PackForm({ onDone }: { onDone: () => void }) {
  const client = useQueryClient();
  const [name, setName] = useState("");
  const [repository, setRepository] = useState("");
  const [ref, setRef] = useState("");
  const [scm, setScm] = useState("");
  const save = useMutation({
    mutationFn: () =>
      setStagePack(name.trim(), {
        repository: repository.trim(),
        ref: ref.trim(),
        ...(scm.trim() && { scm: scm.trim() }),
      }),
    onSuccess: async () => {
      await client.invalidateQueries({ queryKey: ["policies"] });
      onDone();
    },
  });
  const submit = (event: FormEvent) => {
    event.preventDefault();
    save.mutate();
  };
  return (
    <Card className="mt-3 p-4">
      <form className="space-y-3" onSubmit={submit}>
        <div className="space-y-1 text-sm">
          <label htmlFor="pack-name" className="block">
            Name, as projects use it: org://&lt;name&gt;/…
          </label>
          <Input
            id="pack-name"
            maxLength={40}
            value={name}
            onChange={(event) => setName(event.target.value.toLowerCase())}
          />
        </div>
        <div className="space-y-1 text-sm">
          <label htmlFor="pack-repository" className="block">
            Repository
          </label>
          <Input
            id="pack-repository"
            value={repository}
            onChange={(event) => setRepository(event.target.value)}
            placeholder="github.com/acme/nightmill-stages"
          />
        </div>
        <div className="space-y-1 text-sm">
          <label htmlFor="pack-ref" className="block">
            Tag or commit
          </label>
          <Input
            id="pack-ref"
            value={ref}
            onChange={(event) => setRef(event.target.value)}
            placeholder="v1.0.0"
          />
        </div>
        <div className="space-y-1 text-sm">
          <label htmlFor="pack-scm" className="block">
            Code host (github, gitlab or bitbucket); only if no project is on the repository&apos;s
            host
          </label>
          <Input id="pack-scm" value={scm} onChange={(event) => setScm(event.target.value)} />
        </div>
        {save.isError && (
          <p role="alert" className="text-destructive text-sm">
            {save.error.message}
          </p>
        )}
        <div className="flex gap-2">
          <Button
            type="submit"
            disabled={save.isPending || !name.trim() || !repository.trim() || !ref.trim()}
          >
            {save.isPending ? "Reading the pack…" : "Add"}
          </Button>
          <Button type="button" variant="outline" onClick={onDone}>
            Cancel
          </Button>
        </div>
      </form>
    </Card>
  );
}

function PackCard({ pack, changeable }: { pack: PackView; changeable: boolean }) {
  const client = useQueryClient();
  const done = () => client.invalidateQueries({ queryKey: ["policies"] });
  const [checking, setChecking] = useState(false);
  const [chosen, setChosen] = useState<string>();
  const tags = useQuery({
    queryKey: ["pack-tags", pack.name],
    queryFn: () => stagePackTags(pack.name),
    enabled: checking,
  });
  const preview = useQuery({
    queryKey: ["pack-preview", pack.name, chosen],
    queryFn: () => previewStagePack(pack.name, chosen as string),
    enabled: chosen !== undefined,
  });
  const apply = useMutation({
    mutationFn: () =>
      setStagePack(pack.name, {
        repository: pack.repository,
        ref: chosen as string,
        ...(pack.scm && { scm: pack.scm }),
      }),
    onSuccess: () => {
      setChecking(false);
      setChosen(undefined);
      return done();
    },
  });
  const remove = useMutation({ mutationFn: () => removeStagePack(pack.name), onSuccess: done });
  const error = apply.error ?? remove.error ?? tags.error ?? preview.error;
  return (
    <Card className="p-4">
      <div className="flex flex-wrap items-center gap-2">
        <h3 className="font-medium">{pack.name}</h3>
        <Badge>
          <code>
            {pack.repository} @ {pack.ref}
          </code>
        </Badge>
        {pack.commit && <Badge tone="info">{pack.commit.slice(0, 12)}</Badge>}
        {pack.problem && <Badge tone="warning">{pack.problem}</Badge>}
        {changeable && (
          <span className="ml-auto flex gap-2">
            <Button className="h-8" variant="outline" onClick={() => setChecking(!checking)}>
              Check for updates
            </Button>
            <Button
              className="h-8"
              variant="outline"
              disabled={remove.isPending}
              onClick={() => {
                if (
                  window.confirm(
                    `Remove ${pack.name}? Projects that use its stages or flows stop until they no longer do.`,
                  )
                ) {
                  remove.mutate();
                }
              }}
            >
              Remove
            </Button>
          </span>
        )}
      </div>
      <p className="mt-2 text-muted-foreground text-sm">
        {pack.stages.length === 0 && pack.flows.length === 0
          ? "Nothing read yet."
          : [
              pack.stages.length > 0 &&
                `Stages: ${pack.stages.map((name) => `${pack.name}/${name}`).join(", ")}`,
              pack.flows.length > 0 &&
                `Flows: ${pack.flows.map((name) => `${pack.name}/${name}`).join(", ")}`,
            ]
              .filter(Boolean)
              .join(" · ")}
      </p>
      {checking && (
        <div className="mt-3 space-y-2 text-sm">
          {tags.isLoading && <p>Looking at the repository's tags…</p>}
          {tags.data && (
            <label className="block space-y-1">
              <span>Take it at</span>
              <select
                className="h-9 w-full rounded-md border border-border bg-card px-2 text-sm"
                value={chosen ?? ""}
                onChange={(event) => setChosen(event.target.value || undefined)}
              >
                <option value="">Choose a tag</option>
                {tags.data.tags.map((tag) => (
                  <option key={tag.name} value={tag.name} disabled={tag.name === pack.ref}>
                    {tag.name}
                    {tag.name === pack.ref ? " (now)" : ""}
                  </option>
                ))}
              </select>
            </label>
          )}
          {preview.data && (
            <>
              {preview.data.changes.length === 0 ? (
                <p>Nothing changes in the library.</p>
              ) : (
                <ul className="space-y-2">
                  {preview.data.changes.map((change) => (
                    <li key={`${change.kind} ${change.name}`}>
                      <p className="font-medium">
                        {change.kind} {pack.name}/{change.name}: {change.change}
                      </p>
                      <pre className="max-h-40 overflow-auto whitespace-pre-wrap text-muted-foreground">
                        {stringify(change.after ?? change.before)}
                      </pre>
                    </li>
                  ))}
                </ul>
              )}
              <Button disabled={apply.isPending} onClick={() => apply.mutate()}>
                Take {pack.name} at {chosen}
              </Button>
            </>
          )}
        </div>
      )}
      {error && (
        <p role="alert" className="mt-2 text-destructive text-sm">
          {error.message}
        </p>
      )}
    </Card>
  );
}
