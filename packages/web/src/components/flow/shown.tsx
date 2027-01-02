import type { FlowPicture } from "@nightmill/server/api";
import { useQuery } from "@tanstack/react-query";
import { lazy, Suspense, useState } from "react";
import { stringify } from "yaml";
import { checkFlow } from "../../lib/api.js";
import { Button } from "../ui/button.js";
import type { Progress } from "./picture.js";

// Loaded only when a flow is shown: the board and most pages need none of it.
const Picture = lazy(() => import("./picture.js"));

/** A flow's stages and edges, as `factory.yaml` writes them. */
export function yamlOf(content: { stages: Record<string, unknown>; edges?: unknown[] | null }) {
  return stringify(
    content.edges === null || content.edges === undefined
      ? { stages: content.stages }
      : { stages: content.stages, edges: content.edges },
  );
}

/** The stage a problem's path is about, such as `build` of `stages.build.agent`. */
export function stageOf(path: string): string | undefined {
  return /^stages\.([^.]+)/.exec(path)?.[1];
}

/** A picture the server drew, loaded when it is shown. */
export function PictureOf({ picture, progress }: { picture: FlowPicture; progress?: Progress }) {
  return (
    <Suspense fallback={<p className="mt-2 text-muted-foreground text-sm">Drawing the flow…</p>}>
      <Picture picture={picture} {...(progress && { progress })} />
    </Suspense>
  );
}

/** A flow drawn by the server already, such as nightmill's own, or its YAML. */
export function FlowDrawn({
  picture,
  content,
}: {
  picture: FlowPicture | null;
  content: { stages: Record<string, unknown>; edges?: unknown[] | null };
}) {
  const [asYaml, setAsYaml] = useState(false);
  return (
    <div className="mt-2">
      <Toggle asYaml={asYaml} setAsYaml={setAsYaml} />
      {asYaml || picture === null ? (
        <pre className="mt-2 max-h-96 overflow-auto whitespace-pre-wrap text-muted-foreground text-sm">
          {yamlOf(content)}
        </pre>
      ) : (
        <Suspense
          fallback={<p className="mt-2 text-muted-foreground text-sm">Drawing the flow…</p>}
        >
          <Picture picture={picture} />
        </Suspense>
      )}
    </div>
  );
}

function Toggle({ asYaml, setAsYaml }: { asYaml: boolean; setAsYaml: (value: boolean) => void }) {
  return (
    <div className="flex gap-2">
      <Button
        className="h-7"
        variant={asYaml ? "outline" : "default"}
        aria-pressed={!asYaml}
        onClick={() => setAsYaml(false)}
      >
        Picture
      </Button>
      <Button
        className="h-7"
        variant={asYaml ? "default" : "outline"}
        aria-pressed={asYaml}
        onClick={() => setAsYaml(true)}
      >
        YAML
      </Button>
    </div>
  );
}

/**
 * A flow of the library: as a picture of how it runs for projects of the
 * scope, with what is wrong with it, or as YAML.
 */
export function FlowShown({
  content,
  group,
}: {
  content: { stages: Record<string, unknown>; edges?: unknown[] | null };
  group: string | undefined;
}) {
  const [asYaml, setAsYaml] = useState(false);
  const check = useQuery({
    queryKey: ["flow-check", group ?? null, content],
    queryFn: () => checkFlow(content, group),
    staleTime: 60_000,
  });
  const problems = check.data?.problems ?? [];
  return (
    <div className="mt-2">
      <Toggle asYaml={asYaml} setAsYaml={setAsYaml} />
      {asYaml ? (
        <pre className="mt-2 max-h-96 overflow-auto whitespace-pre-wrap text-muted-foreground text-sm">
          {yamlOf(content)}
        </pre>
      ) : check.isPending ? (
        <p className="mt-2 text-muted-foreground text-sm">Drawing the flow…</p>
      ) : check.isError ? (
        <p role="alert" className="mt-2 text-destructive text-sm">
          {check.error.message}
        </p>
      ) : check.data.picture === null ? (
        <p className="mt-2 text-muted-foreground text-sm">
          It cannot be drawn until what is below is fixed.
        </p>
      ) : (
        <Suspense
          fallback={<p className="mt-2 text-muted-foreground text-sm">Drawing the flow…</p>}
        >
          <Picture
            picture={check.data.picture}
            wrong={new Set(problems.flatMap(({ path }) => stageOf(path) ?? []))}
          />
        </Suspense>
      )}
      {problems.length > 0 && (
        <div role="alert" className="mt-2 text-sm">
          <p className="text-destructive">Projects could not take it as it is:</p>
          <ul className="mt-1 list-disc pl-5">
            {problems.map(({ path, message }) => (
              <li key={`${path} ${message}`}>
                {path && <code>{path}</code>}
                {path && ": "}
                {message}
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}
