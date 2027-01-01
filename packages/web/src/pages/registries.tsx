import {
  imageRegistry,
  packageRegistrySeal,
  registryLoginSeal,
  sealSecret,
} from "@nightmill/sdk/sealed";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { type FormEvent, useId, useState } from "react";
import { Message } from "../components/message.js";
import { PageHeader } from "../components/page-header.js";
import { Button } from "../components/ui/button.js";
import { Card } from "../components/ui/card.js";
import { Input } from "../components/ui/input.js";
import {
  agentsQuery,
  type RegistriesView,
  registriesQuery,
  removeImageRegistry,
  removePackageRegistry,
  sessionQuery,
  setImageRegistry,
  setPackageRegistry,
} from "../lib/api.js";
import { SettingInFile } from "./new-project.js";

/** As images name a registry: its host, with a port if it has one. */
const REGISTRY =
  /^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)*[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?::\d{1,5})?$/;

export function RegistriesPage() {
  const { data: session } = useQuery(sessionQuery);
  const admin = session?.role === "admin";
  const registries = useQuery({ ...registriesQuery, enabled: admin });
  const agents = useQuery({ ...agentsQuery, enabled: admin });
  const [adding, setAdding] = useState<{ registry?: string; username?: string }>();
  const [saved, setSaved] = useState<string>();
  if (!admin) return <Message>Only an administrator can change the registries.</Message>;
  const view = registries.data;
  // Where the company's own agents come from, to offer them first.
  const used = [
    ...new Set(
      (agents.data?.agents ?? [])
        .flatMap((agent) =>
          agent.custom?.image ? [imageRegistry(agent.custom.image) ?? "docker.io"] : [],
        )
        .filter((registry) => !view?.images.some((each) => each.registry === registry)),
    ),
  ];
  return (
    <>
      <PageHeader
        title="Registries"
        description="Private registries: of your agents' images, and of the packages runs install."
        docs="custom-agents.md#private-registries"
      />
      {registries.isError && (
        <Message error>Cannot load the registries: {registries.error.message}</Message>
      )}
      {saved && (
        <p role="status" className="mb-4 text-sm">
          {saved} nightmill restarts to apply it.
        </p>
      )}
      {view && (
        <section aria-labelledby="image-registries" className="space-y-4">
          <div className="max-w-3xl">
            <h2 id="image-registries" className="font-medium text-lg">
              Image registries
            </h2>
            <p className="mt-1 text-muted-foreground text-sm">
              An agent of your own image from a private registry, such as your company's, needs a
              login to it. Runs of that image pull with it, on Docker and on Kubernetes. Use a token
              that can only read. Your browser encrypts it for nightmill's runner: nightmill stores
              and passes it on, but cannot read it, and it works only for that registry and user.
            </p>
          </div>
          {view.source === "file" && (
            <Card className="max-w-2xl p-4 text-sm">
              <SettingInFile setting="imageRegistries">
                Your <code>nightmill.yaml</code> is configuration as code (
                <code>settings.fromFile</code>) and sets the image registries, so they are changed
                there. To change them here instead, move them into nightmill once:
              </SettingInFile>
            </Card>
          )}
          {view.sealingKey === null && (
            <Message error>
              nightmill's runner has no key to seal logins for: run <code>./setup.sh</code> again,
              or update the Helm release.
            </Message>
          )}
          {view.images.length === 0 && (
            <p className="text-sm">
              No logins. Public images need none: the runner pulls an image named by its digest the
              first time a run needs it.
            </p>
          )}
          <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-3">
            {view.images.map((login) => (
              <RegistryCard
                key={login.registry}
                login={login}
                changeable={view.changeable && view.sealingKey !== null}
                onChange={() => {
                  setSaved(undefined);
                  setAdding({ registry: login.registry, username: login.username });
                }}
                onSaved={setSaved}
              />
            ))}
            {view.changeable && view.sealingKey !== null && adding === undefined && (
              <button
                id="add-registry"
                type="button"
                onClick={() => {
                  setSaved(undefined);
                  setAdding({});
                }}
                className="flex min-h-28 items-center justify-center rounded-md border border-dashed p-4 text-muted-foreground text-sm hover:bg-muted hover:text-foreground"
              >
                + Add a login
              </button>
            )}
          </div>
          {adding !== undefined && view.sealingKey !== null && (
            <Card className="max-w-2xl p-4 text-sm">
              <h3 className="mb-2 font-medium text-base">
                {adding.registry ? `The login to ${adding.registry}` : "A login to a registry"}
              </h3>
              <RegistryForm
                sealingKey={view.sealingKey}
                initial={adding}
                suggestions={used}
                onDone={(done) => {
                  setAdding(undefined);
                  if (done) setSaved(done);
                }}
              />
            </Card>
          )}
        </section>
      )}
      {view && <PackageRegistries view={view} />}
    </>
  );
}

type PackageView = NonNullable<RegistriesView["packages"]>;
type PackageRegistry = PackageView["registries"][number];

/** Runs install packages through the egress proxy, which adds the credential. */
function PackageRegistries({ view }: { view: RegistriesView }) {
  const [editing, setEditing] = useState<PackageRegistry | "new">();
  const [saved, setSaved] = useState<string>();
  const packages = view.packages ?? null;
  const changeable = packages?.changeable === true && packages.sealingKey !== null;
  return (
    <section aria-labelledby="package-registries" className="mt-10 space-y-4">
      <div className="max-w-3xl">
        <h2 id="package-registries" className="font-medium text-lg">
          Package registries
        </h2>
        <p className="mt-1 text-muted-foreground text-sm">
          Your company's npm, PyPI, Maven or other registry, for the packages runs install. Runs
          read it through nightmill's egress proxy, which adds the credential: they never see it,
          and can only read. Your browser encrypts the credential for the proxy, bound to the
          registry's address. Which projects may use a registry is set under{" "}
          <Link to="/policies" hash="registries-title" className="underline">
            Policies
          </Link>{" "}
          or in a project's settings.
        </p>
      </div>
      {view.packageProblem !== undefined && (
        <Message error>Cannot ask the egress proxy: {view.packageProblem}</Message>
      )}
      {packages === null && view.packageProblem === undefined && (
        <p className="text-sm">This nightmill has no egress proxy, so runs reach no registry.</p>
      )}
      {saved && (
        <p role="status" className="text-sm">
          {saved}
        </p>
      )}
      {packages && (
        <>
          {packages.sealingKey === null && packages.changeable && (
            <Message error>
              The egress proxy has no key to seal credentials for: run <code>./setup.sh</code>{" "}
              again, or update the Helm release.
            </Message>
          )}
          {!packages.changeable && (
            <p className="max-w-3xl text-muted-foreground text-sm">
              The egress proxy takes its package registries only from its file,{" "}
              <code>egress.json</code> (<code>webRegistries: false</code>).
            </p>
          )}
          {packages.registries.length === 0 && <p className="text-sm">No package registries.</p>}
          <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-3">
            {packages.registries.map((registry) => (
              <PackageCard
                key={registry.name}
                registry={registry}
                changeable={changeable}
                onChange={() => {
                  setSaved(undefined);
                  setEditing(registry);
                }}
                onSaved={setSaved}
              />
            ))}
            {changeable && editing === undefined && (
              <button
                id="add-package-registry"
                type="button"
                onClick={() => {
                  setSaved(undefined);
                  setEditing("new");
                }}
                className="flex min-h-28 items-center justify-center rounded-md border border-dashed p-4 text-muted-foreground text-sm hover:bg-muted hover:text-foreground"
              >
                + Add a package registry
              </button>
            )}
          </div>
          {editing !== undefined && packages.sealingKey !== null && (
            <Card className="max-w-2xl p-4 text-sm">
              <h3 className="mb-2 font-medium text-base">
                {editing === "new" ? "A package registry" : `The package registry ${editing.name}`}
              </h3>
              <PackageForm
                sealingKey={packages.sealingKey}
                initial={editing === "new" ? undefined : editing}
                taken={packages.registries.map((each) => each.name)}
                onDone={(done) => {
                  setEditing(undefined);
                  if (done) setSaved(done);
                }}
              />
            </Card>
          )}
        </>
      )}
    </section>
  );
}

function credentialText(credential: PackageRegistry["credential"]): string {
  if (credential === undefined) return "a file of the egress proxy";
  if (credential === "none") return "none";
  if (credential === "bearer") return "token (Bearer)";
  if (credential === "basic") return "user and password (Basic)";
  return `header ${credential.header}`;
}

function PackageCard({
  registry,
  changeable,
  onChange,
  onSaved,
}: {
  registry: PackageRegistry;
  changeable: boolean;
  onChange: () => void;
  onSaved: (saved: string) => void;
}) {
  const client = useQueryClient();
  const remove = useMutation({
    mutationFn: () => removePackageRegistry(registry.name),
    onSuccess: async () => {
      onSaved(`The package registry ${registry.name} is removed.`);
      await client.invalidateQueries({ queryKey: registriesQuery.queryKey });
    },
  });
  const titleId = useId();
  return (
    <Card role="region" aria-labelledby={titleId} className="flex flex-col p-4 text-sm">
      <h3 id={titleId} className="break-all font-medium font-mono">
        {registry.name}
      </h3>
      <dl className="mt-2 grid grid-cols-[auto_1fr] gap-x-3 gap-y-1">
        <dt className="text-muted-foreground">At</dt>
        <dd className="break-all">{registry.url ?? "set in egress.json"}</dd>
        <dt className="text-muted-foreground">Login</dt>
        <dd>{credentialText(registry.credential)}</dd>
        <dt className="text-muted-foreground">For</dt>
        <dd>{registry.grantedTo.length > 0 ? registry.grantedTo.join(", ") : "no project yet"}</dd>
      </dl>
      {remove.isError && (
        <p role="alert" className="mt-2 text-destructive">
          {remove.error.message}
        </p>
      )}
      {changeable && registry.source === "web" && (
        <div className="mt-auto flex gap-2 pt-3">
          <Button type="button" variant="outline" onClick={onChange}>
            Change
          </Button>
          <Button
            type="button"
            variant="ghost"
            disabled={remove.isPending}
            onClick={() => {
              if (window.confirm(`Remove the package registry ${registry.name}?`)) remove.mutate();
            }}
          >
            Remove
          </Button>
        </div>
      )}
    </Card>
  );
}

const PACKAGE_NAME = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

function PackageForm({
  sealingKey,
  initial,
  taken,
  onDone,
}: {
  sealingKey: string;
  initial: PackageRegistry | undefined;
  taken: string[];
  onDone: (saved?: string) => void;
}) {
  const id = useId();
  const client = useQueryClient();
  const [problem, setProblem] = useState<string>();
  const start = initial?.credential;
  const [kind, setKind] = useState<"bearer" | "basic" | "header" | "none">(
    typeof start === "object" ? "header" : (start ?? "bearer"),
  );
  const save = useMutation({
    mutationFn: async (input: {
      name: string;
      url: string;
      credential: "none" | "bearer" | "basic" | { header: string };
      secret: string;
    }) => {
      // Sealed here, bound to the address: only the egress proxy can open it, and only for there.
      const sealed =
        input.credential === "none"
          ? undefined
          : await sealSecret(sealingKey, packageRegistrySeal(input.name, input.url), input.secret);
      await setPackageRegistry(input.name, {
        url: input.url,
        credential: input.credential,
        ...(sealed && { sealed }),
      });
      return input.name;
    },
    onSuccess: async (name) => {
      await client.invalidateQueries({ queryKey: registriesQuery.queryKey });
      onDone(`The package registry ${name} is saved. Runs that start from now on use it.`);
    },
  });
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const name = String(form.get("name") ?? "").trim();
    const url = String(form.get("url") ?? "").trim();
    const header = String(form.get("header") ?? "").trim();
    const user = String(form.get("user") ?? "");
    const secret = String(form.get("secret") ?? "");
    if (!PACKAGE_NAME.test(name)) {
      setProblem("Name it with lowercase letters, digits and dashes, such as npm-internal.");
      return;
    }
    if (initial === undefined && taken.includes(name)) {
      setProblem(`There is a package registry ${name} already.`);
      return;
    }
    let address: URL;
    try {
      address = new URL(url);
    } catch {
      setProblem("Give its address, such as https://npm.example.com/.");
      return;
    }
    if (!/^https?:$/.test(address.protocol) || address.search !== "" || address.hash !== "") {
      setProblem("Give an https address, without a query or fragment.");
      return;
    }
    if (kind === "header" && !/^[A-Za-z][A-Za-z0-9-]*$/.test(header)) {
      setProblem("Give the header's name, such as X-JFrog-Art-Api.");
      return;
    }
    if (kind === "basic" && (user === "" || user.includes(":"))) {
      setProblem("Give the user name, without a colon.");
      return;
    }
    if (kind !== "none" && secret === "") {
      setProblem("Give the token or password.");
      return;
    }
    setProblem(undefined);
    save.mutate({
      name,
      url,
      credential: kind === "header" ? { header } : kind,
      secret: kind === "basic" ? `${user}:${secret}` : secret,
    });
  };
  return (
    <form onSubmit={submit} className="grid gap-3 sm:grid-cols-[10rem_1fr] sm:items-start">
      <label htmlFor={`${id}-name`} className="pt-2">
        Name
      </label>
      <div>
        <Input
          id={`${id}-name`}
          name="name"
          defaultValue={initial?.name ?? ""}
          readOnly={initial !== undefined}
          placeholder="npm-internal"
          autoComplete="off"
          spellCheck={false}
          required
          aria-describedby={`${id}-name-hint`}
        />
        <p id={`${id}-name-hint`} className="mt-1 text-muted-foreground text-xs">
          Runs reach it as <code>$NIGHTMILL_REGISTRY_&lt;NAME&gt;</code>.
        </p>
      </div>
      <label htmlFor={`${id}-url`} className="pt-2">
        Address
      </label>
      <div>
        <Input
          id={`${id}-url`}
          name="url"
          type="url"
          defaultValue={initial?.url ?? ""}
          placeholder="https://npm.example.com/"
          autoComplete="off"
          spellCheck={false}
          required
          aria-describedby={`${id}-url-hint`}
        />
        <p id={`${id}-url-hint`} className="mt-1 text-muted-foreground text-xs">
          Also a path under a server, such as
          https://acme.jfrog.io/artifactory/api/pypi/pypi/simple. A changed address needs the
          credential again.
        </p>
      </div>
      <label htmlFor={`${id}-kind`} className="pt-2">
        Login
      </label>
      <select
        id={`${id}-kind`}
        name="kind"
        value={kind}
        onChange={(event) => setKind(event.target.value as typeof kind)}
        className="h-9 rounded-md border bg-background px-2"
      >
        <option value="bearer">Token (Authorization: Bearer)</option>
        <option value="basic">User and password (Basic)</option>
        <option value="header">Token in a header of its own</option>
        <option value="none">None</option>
      </select>
      {kind === "header" && (
        <>
          <label htmlFor={`${id}-header`} className="pt-2">
            Header
          </label>
          <Input
            id={`${id}-header`}
            name="header"
            defaultValue={typeof start === "object" ? start.header : ""}
            placeholder="X-JFrog-Art-Api"
            autoComplete="off"
            spellCheck={false}
            required
          />
        </>
      )}
      {kind === "basic" && (
        <>
          <label htmlFor={`${id}-user`} className="pt-2">
            User
          </label>
          <Input id={`${id}-user`} name="user" autoComplete="off" spellCheck={false} required />
        </>
      )}
      {kind !== "none" && (
        <>
          <label htmlFor={`${id}-secret`} className="pt-2">
            {kind === "basic" ? "Password" : "Token"}
          </label>
          <div>
            <Input
              id={`${id}-secret`}
              name="secret"
              type="password"
              autoComplete="new-password"
              required
              aria-describedby={`${id}-secret-hint`}
            />
            <p id={`${id}-secret-hint`} className="mt-1 text-muted-foreground text-xs">
              One that can only read. Encrypted in your browser for the egress proxy.
            </p>
          </div>
        </>
      )}
      {(problem || save.isError) && (
        <p role="alert" className="text-destructive sm:col-span-2">
          {problem ?? save.error?.message}
        </p>
      )}
      <div className="flex gap-2 sm:col-start-2">
        <Button type="submit" disabled={save.isPending}>
          {save.isPending ? "Saving…" : "Save registry"}
        </Button>
        <Button type="button" variant="ghost" onClick={() => onDone()}>
          Cancel
        </Button>
      </div>
    </form>
  );
}

function RegistryCard({
  login,
  changeable,
  onChange,
  onSaved,
}: {
  login: RegistriesView["images"][number];
  changeable: boolean;
  onChange: () => void;
  onSaved: (saved: string) => void;
}) {
  const client = useQueryClient();
  const remove = useMutation({
    mutationFn: () => removeImageRegistry(login.registry),
    onSuccess: async () => {
      onSaved(`The login to ${login.registry} is removed.`);
      await client.invalidateQueries({ queryKey: registriesQuery.queryKey });
    },
  });
  const titleId = useId();
  return (
    <Card role="region" aria-labelledby={titleId} className="flex flex-col p-4 text-sm">
      <h3 id={titleId} className="break-all font-medium font-mono">
        {login.registry}
      </h3>
      <dl className="mt-2 grid grid-cols-[auto_1fr] gap-x-3 gap-y-1">
        <dt className="text-muted-foreground">As</dt>
        <dd className="break-all">{login.username}</dd>
        <dt className="text-muted-foreground">For</dt>
        <dd>{login.agents.length > 0 ? login.agents.join(", ") : "no agent yet"}</dd>
      </dl>
      {remove.isError && (
        <p role="alert" className="mt-2 text-destructive">
          {remove.error.message}
        </p>
      )}
      {changeable && (
        <div className="mt-auto flex gap-2 pt-3">
          <Button type="button" variant="outline" onClick={onChange}>
            Change login
          </Button>
          <Button
            type="button"
            variant="ghost"
            disabled={remove.isPending}
            onClick={() => {
              if (window.confirm(`Remove the login to ${login.registry}?`)) remove.mutate();
            }}
          >
            Remove
          </Button>
        </div>
      )}
    </Card>
  );
}

function RegistryForm({
  sealingKey,
  initial,
  suggestions,
  onDone,
}: {
  sealingKey: string;
  initial: { registry?: string; username?: string };
  suggestions: string[];
  onDone: (saved?: string) => void;
}) {
  const id = useId();
  const client = useQueryClient();
  const [problem, setProblem] = useState<string>();
  const save = useMutation({
    mutationFn: async (input: { registry: string; username: string; password: string }) => {
      // Sealed here: nightmill's server only ever sees what the runner can open.
      const sealed = await sealSecret(
        sealingKey,
        registryLoginSeal(input.registry, input.username),
        input.password,
      );
      await setImageRegistry(input.registry, { username: input.username, password: sealed });
      return input.registry;
    },
    onSuccess: async (registry) => {
      await client.invalidateQueries({ queryKey: registriesQuery.queryKey });
      onDone(`The login to ${registry} is saved.`);
    },
  });
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const registry = String(form.get("registry") ?? "")
      .trim()
      .toLowerCase();
    const username = String(form.get("username") ?? "").trim();
    const password = String(form.get("password") ?? "");
    if (!REGISTRY.test(registry)) {
      setProblem(
        "Give the registry's host as images name it, such as registry.example.com or ghcr.io.",
      );
      return;
    }
    if (!/^[^\s:]{1,256}$/.test(username)) {
      setProblem("Give the user name, without spaces or colons.");
      return;
    }
    if (password === "") {
      setProblem("Give the password or token.");
      return;
    }
    setProblem(undefined);
    save.mutate({ registry, username, password });
  };
  return (
    <form onSubmit={submit} className="grid gap-3 sm:grid-cols-[10rem_1fr] sm:items-start">
      <label htmlFor={`${id}-registry`} className="pt-2">
        Registry
      </label>
      <div>
        <Input
          id={`${id}-registry`}
          name="registry"
          defaultValue={initial.registry ?? suggestions[0] ?? ""}
          readOnly={initial.registry !== undefined}
          list={`${id}-used`}
          placeholder="registry.example.com"
          autoComplete="off"
          spellCheck={false}
          required
          aria-describedby={`${id}-registry-hint`}
        />
        <datalist id={`${id}-used`}>
          {suggestions.map((registry) => (
            <option key={registry} value={registry} />
          ))}
        </datalist>
        <p id={`${id}-registry-hint`} className="mt-1 text-muted-foreground text-xs">
          Its host as images name it, with the port if it has one: ghcr.io, docker.io,
          registry.example.com:5000.
        </p>
      </div>
      <label htmlFor={`${id}-username`} className="pt-2">
        User
      </label>
      <Input
        id={`${id}-username`}
        name="username"
        defaultValue={initial.username ?? ""}
        autoComplete="off"
        spellCheck={false}
        required
      />
      <label htmlFor={`${id}-password`} className="pt-2">
        Password or token
      </label>
      <div>
        <Input
          id={`${id}-password`}
          name="password"
          type="password"
          autoComplete="new-password"
          required
          aria-describedby={`${id}-password-hint`}
        />
        <p id={`${id}-password-hint`} className="mt-1 text-muted-foreground text-xs">
          One that can only read images. Encrypted in your browser for the runner.
        </p>
      </div>
      {(problem || save.isError) && (
        <p role="alert" className="text-destructive sm:col-span-2">
          {problem ?? save.error?.message}
        </p>
      )}
      <div className="flex gap-2 sm:col-start-2">
        <Button type="submit" disabled={save.isPending}>
          {save.isPending ? "Saving…" : "Save login"}
        </Button>
        <Button type="button" variant="ghost" onClick={() => onDone()}>
          Cancel
        </Button>
      </div>
    </form>
  );
}
