import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { Message } from "../components/message.js";
import { Badge, type Tone } from "../components/ui/badge.js";
import { Card } from "../components/ui/card.js";
import { Input } from "../components/ui/input.js";
import { type ApiOperation, type JsonSchema, openApiQuery } from "../lib/api.js";
import { useDocs } from "../lib/docs.js";

const METHOD_TONES: Record<string, Tone> = {
  get: "info",
  post: "success",
  put: "warning",
  delete: "destructive",
};

interface Entry {
  method: string;
  path: string;
  operation: ApiOperation;
}

/**
 * The API, as this instance describes it in /api/v1/openapi.json: every
 * route, what it takes, who may call it, and whether a token reaches it.
 */
export function ApiReferencePage() {
  const spec = useQuery(openApiQuery);
  const docs = useDocs();
  const [filter, setFilter] = useState("");

  const entries: Entry[] = Object.entries(spec.data?.paths ?? {}).flatMap(([path, methods]) =>
    Object.entries(methods).map(([method, operation]) => ({ method, path, operation })),
  );
  const words = filter.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const shown = entries.filter(({ method, path, operation }) => {
    const text = `${method} ${path} ${operation.summary} ${operation.tags.join(" ")}`.toLowerCase();
    return words.every((word) => text.includes(word));
  });
  const tags = [...new Set(shown.map(({ operation }) => operation.tags[0] ?? "Other"))];

  return (
    <>
      <title>API · nightmill</title>
      <h1 className="font-semibold text-2xl tracking-tight">API</h1>
      <div className="mt-1 mb-5 max-w-3xl space-y-2 text-muted-foreground text-sm">
        <p>
          What scripts and other tools can do with nightmill, as this instance has it. Routes marked{" "}
          <Badge tone="success">token</Badge> also take an API token, sent as{" "}
          <code>Authorization: Bearer nmt_…</code>; the others need someone logged in.
        </p>
        <p>
          <a
            href="/api/v1/openapi.json"
            download="nightmill-openapi.json"
            className="text-primary underline underline-offset-4"
          >
            Download openapi.json
          </a>{" "}
          (OpenAPI 3.1) for tools such as Swagger UI, Postman or a client generator.{" "}
          <a
            href={docs("api.md")}
            target="_blank"
            rel="noreferrer"
            className="text-primary underline underline-offset-4"
          >
            More on the API
          </a>
          .
        </p>
      </div>
      {spec.isError && <Message error>Cannot load the API: {spec.error.message}</Message>}
      {spec.data && (
        <>
          <div className="mb-4 max-w-sm">
            <label htmlFor="api-filter" className="sr-only">
              Find a route
            </label>
            <Input
              id="api-filter"
              type="search"
              placeholder="Find a route, such as tickets or PUT"
              value={filter}
              onChange={(event) => setFilter(event.target.value)}
            />
          </div>
          {shown.length === 0 && <p className="text-muted-foreground text-sm">No route matches.</p>}
          <div className="max-w-5xl space-y-6">
            {tags.map((tag) => (
              <section key={tag} aria-label={tag}>
                <h2 className="mb-2 font-medium text-lg">{tag}</h2>
                <Card className="divide-y">
                  {shown
                    .filter(({ operation }) => (operation.tags[0] ?? "Other") === tag)
                    .map((entry) => (
                      <Route key={`${entry.method} ${entry.path}`} {...entry} />
                    ))}
                </Card>
              </section>
            ))}
          </div>
        </>
      )}
    </>
  );
}

function Route({ method, path, operation }: Entry) {
  const body = operation.requestBody?.content["application/json"]?.schema;
  const raw = operation.requestBody?.content["*/*"] !== undefined;
  const role = operation["x-nightmill-role"];
  return (
    <details className="group px-4 py-2 text-sm">
      <summary className="flex cursor-pointer flex-wrap items-center gap-x-3 gap-y-1">
        <Badge tone={METHOD_TONES[method] ?? "neutral"} className="w-14 font-mono uppercase">
          {method}
        </Badge>
        <code className="break-all">{path.replace(/^\/api\/v1/, "")}</code>
        <span className="text-muted-foreground">{operation.summary}</span>
        <span className="ml-auto flex gap-1">
          {role === null ? <Badge>no login</Badge> : <Badge>{role}</Badge>}
          {operation["x-nightmill-token"] && <Badge tone="success">token</Badge>}
        </span>
      </summary>
      <div className="mt-3 mb-2 space-y-3 pl-1">
        <p className="whitespace-pre-line">{operation.description}</p>
        <p className="text-muted-foreground">
          <code>
            {method.toUpperCase()} {path}
          </code>
        </p>
        {operation.parameters && operation.parameters.length > 0 && (
          <div>
            <h3 className="mb-1 font-medium">Parameters</h3>
            <ul className="space-y-1">
              {operation.parameters.map((parameter) => (
                <li key={`${parameter.in} ${parameter.name}`}>
                  <code>{parameter.name}</code>{" "}
                  <span className="text-muted-foreground">
                    in the {parameter.in === "path" ? "path" : "query"}
                    {parameter.required ? ", required" : ""}
                  </span>{" "}
                  <Type schema={parameter.schema} />
                  {parameter.description && <span> — {parameter.description}</span>}
                </li>
              ))}
            </ul>
          </div>
        )}
        {body && (
          <div>
            <h3 className="mb-1 font-medium">Body (JSON)</h3>
            <Fields schema={body} />
          </div>
        )}
        {raw && (
          <p>
            <span className="font-medium">Body:</span> {operation.requestBody?.description}
          </p>
        )}
      </div>
    </details>
  );
}

/** The fields of an object schema, nested ones indented. */
function Fields({ schema, depth = 0 }: { schema: JsonSchema; depth?: number }) {
  const variants = schema.anyOf ?? schema.oneOf;
  if (variants !== undefined && schema.properties === undefined) {
    return (
      <div className="space-y-2">
        {variants.map((variant, index) => (
          // biome-ignore lint/suspicious/noArrayIndexKey: the variants do not move
          <div key={index}>
            <p className="text-muted-foreground">{index === 0 ? "One of:" : "or:"}</p>
            <div className="border-l pl-3">
              <Fields schema={variant} depth={depth + 1} />
            </div>
          </div>
        ))}
      </div>
    );
  }
  const properties = Object.entries(schema.properties ?? {});
  if (properties.length === 0) return <Type schema={schema} />;
  const required = new Set(schema.required ?? []);
  return (
    <ul className="space-y-1">
      {properties.map(([name, property]) => {
        const nested =
          depth < 4 && (property.properties !== undefined || property.items?.properties);
        return (
          <li key={name}>
            <code>{name}</code>
            {required.has(name) ? "" : <span className="text-muted-foreground"> (optional)</span>}{" "}
            <Type schema={property} />
            {property.description && <span> — {property.description}</span>}
            {nested && (
              <div className="mt-1 border-l pl-3">
                <Fields schema={property.items ?? property} depth={depth + 1} />
              </div>
            )}
          </li>
        );
      })}
    </ul>
  );
}

/** A schema's type in a few words: `string`, `one of a, b`, `integer 1 to 366`. */
function Type({ schema }: { schema: JsonSchema }) {
  return <span className="text-muted-foreground">{typeOf(schema)}</span>;
}

export function typeOf(schema: JsonSchema): string {
  if (schema.const !== undefined) return JSON.stringify(schema.const);
  if (schema.enum !== undefined)
    return `one of ${schema.enum.map((v) => JSON.stringify(v)).join(", ")}`;
  const variants = schema.anyOf ?? schema.oneOf;
  if (variants !== undefined) return variants.map(typeOf).join(" or ");
  const type = Array.isArray(schema.type) ? schema.type.join(" or ") : (schema.type ?? "any");
  if (type === "array") return `list of ${schema.items ? typeOf(schema.items) : "any"}`;
  const limits = [
    schema.minimum !== undefined && schema.maximum !== undefined
      ? `${schema.minimum} to ${schema.maximum}`
      : schema.minimum !== undefined
        ? `at least ${schema.minimum}`
        : schema.maximum !== undefined
          ? `at most ${schema.maximum}`
          : undefined,
    schema.minLength !== undefined ? `${schema.minLength}+ characters` : undefined,
    schema.maxLength !== undefined ? `up to ${schema.maxLength} characters` : undefined,
    schema.format,
    schema.pattern !== undefined ? `matching ${schema.pattern}` : undefined,
    schema.default !== undefined ? `default ${JSON.stringify(schema.default)}` : undefined,
  ].filter(Boolean);
  return limits.length > 0 ? `${type}, ${limits.join(", ")}` : type;
}
