import type { ApiTokenView, NewApiTokenView, Role, UserView } from "@nightmill/server/api";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { type FormEvent, useState } from "react";
import { Message } from "../components/message.js";
import { Button } from "../components/ui/button.js";
import { Card } from "../components/ui/card.js";
import { Input } from "../components/ui/input.js";
import {
  addUser,
  createToken,
  type RoleView,
  removeUser,
  resetUserPassword,
  revokeToken,
  rolesQuery,
  sessionQuery,
  setUserRole,
  tokensQuery,
  usersQuery,
} from "../lib/api.js";
import { formatAge } from "../lib/format.js";
import { useNow } from "../lib/use-now.js";
import { RolesEditor, titleOf } from "./roles-editor.js";

/** The roles a token can have: the built-in ones. */
const ROLES: { role: Role; label: string; may: string }[] = [
  { role: "viewer", label: "Viewer", may: "sees everything, changes nothing" },
  { role: "reviewer", label: "Reviewer", may: "also approves and rejects the work" },
  { role: "admin", label: "Administrator", may: "may do everything, also here" },
];

/** A token of its own kind: it reads the audit log, such as for a SIEM, and nothing else. */
const AUDIT_TOKEN = { label: "Audit log only (for a SIEM)" };

/** A password nightmill picked, to hand over once. */
interface Handover {
  email: string;
  password: string;
}

/** Who may use nightmill, and as what. */
export function PeoplePage() {
  const { data: session } = useQuery(sessionQuery);
  if (session?.role !== "admin") {
    return <Message>Only an administrator can manage who may use nightmill.</Message>;
  }
  return <People you={session.user.email} />;
}

function People({ you }: { you: string }) {
  const users = useQuery(usersQuery);
  const [handover, setHandover] = useState<Handover>();
  const now = useNow(60_000);

  return (
    <>
      <title>People · nightmill</title>
      <h1 className="font-semibold text-2xl tracking-tight">People</h1>
      <p className="mt-1 mb-4 max-w-2xl text-muted-foreground text-sm">
        Who may use nightmill, and in which role. Roles say what someone decides, below. People who
        sign in through your identity provider get their roles from it.
      </p>
      {handover && <PasswordHandover {...handover} onDone={() => setHandover(undefined)} />}
      {users.isError && <Message error>Cannot load the accounts: {users.error.message}</Message>}
      {users.data && (
        <Card className="relative mb-6 overflow-x-auto">
          <table className="w-full text-sm">
            <thead className="text-left text-muted-foreground">
              <tr>
                <th className="p-3 font-normal">Name</th>
                <th className="p-3 font-normal">Role</th>
                <th className="p-3 font-normal">Last seen</th>
                <th className="p-3 font-normal">
                  <span className="sr-only">Actions</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {users.data.users.map((user) => (
                <Row
                  key={user.email}
                  user={user}
                  you={user.email.toLowerCase() === you.toLowerCase()}
                  lastSeen={user.lastSeenAt ? formatAge(user.lastSeenAt, now) : "never"}
                  onPassword={setHandover}
                />
              ))}
            </tbody>
          </table>
        </Card>
      )}
      <AddForm onAdded={setHandover} />
      <div className="mt-6">
        <RolesEditor />
      </div>
      <Tokens />
    </>
  );
}

/** Tokens for scripts and CI. */
function Tokens() {
  const client = useQueryClient();
  const tokens = useQuery(tokensQuery);
  const [made, setMade] = useState<NewApiTokenView>();
  const now = useNow(60_000);
  const refresh = () => client.invalidateQueries({ queryKey: tokensQuery.queryKey });
  const create = useMutation({
    mutationFn: createToken,
    onSuccess: (token) => {
      setMade(token);
      return refresh();
    },
  });
  const revoke = useMutation({ mutationFn: revokeToken, onSettled: refresh });
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const form = event.currentTarget;
    const data = new FormData(form);
    create.mutate(
      {
        name: String(data.get("name") ?? "").trim(),
        role: String(data.get("role")) as Role | "audit",
        days: Number(data.get("days")),
      },
      { onSuccess: () => form.reset() },
    );
  };

  return (
    <section className="mt-8 max-w-3xl">
      <h2 id="api-tokens" className="font-medium text-lg">
        API tokens
      </h2>
      <p className="mt-1 mb-3 text-muted-foreground text-sm">
        For scripts and CI: send one as <code>Authorization: Bearer …</code>. A token reads tickets,
        runs, projects and costs, and acts on tickets and tasks as far as its role allows; it never
        manages people, tokens, secrets or settings. It belongs to nightmill, not to whoever made
        it, and always expires. What a token can reach is in the{" "}
        <Link to="/api-reference" className="text-primary underline underline-offset-4">
          API reference
        </Link>
        .
      </p>
      {made && <TokenHandover token={made} onDone={() => setMade(undefined)} />}
      {tokens.isError && <Message error>Cannot load the tokens: {tokens.error.message}</Message>}
      {revoke.isError && <Message error>{revoke.error.message}</Message>}
      {tokens.data && tokens.data.tokens.length > 0 && (
        <Card className="relative mb-4 overflow-x-auto">
          <table className="w-full text-sm">
            <thead className="text-left text-muted-foreground">
              <tr>
                <th className="p-3 font-normal">Name</th>
                <th className="p-3 font-normal">Role</th>
                <th className="p-3 font-normal">Expires</th>
                <th className="p-3 font-normal">Last used</th>
                <th className="p-3 font-normal">
                  <span className="sr-only">Actions</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {tokens.data.tokens.map((token: ApiTokenView) => (
                <tr key={token.id} className="border-t align-top">
                  <td className="p-3">
                    <div className="font-medium">{token.name}</div>
                    <div className="text-muted-foreground">by {token.createdBy}</div>
                  </td>
                  <td className="p-3">
                    {token.role === "audit"
                      ? AUDIT_TOKEN.label
                      : (ROLES.find(({ role }) => role === token.role)?.label ?? token.role)}
                  </td>
                  <td className="whitespace-nowrap p-3">
                    {new Date(token.expiresAt).toISOString().slice(0, 10)}
                  </td>
                  <td className="whitespace-nowrap p-3 text-muted-foreground">
                    {token.lastUsedAt ? formatAge(token.lastUsedAt, now) : "never"}
                  </td>
                  <td className="p-3 text-right">
                    <Button
                      variant="ghost"
                      onClick={() => revoke.mutate(token.name)}
                      disabled={revoke.isPending}
                    >
                      Revoke
                    </Button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </Card>
      )}
      <Card className="max-w-xl p-4">
        <h3 className="mb-3 font-medium">Make a token</h3>
        <form onSubmit={submit} className="grid gap-3 sm:grid-cols-3">
          <div className="space-y-1 text-sm">
            <label htmlFor="token-name" className="block">
              Name
            </label>
            <Input
              id="token-name"
              name="name"
              required
              pattern="[a-z0-9][a-z0-9._\-]{0,62}"
              placeholder="ci"
              autoComplete="off"
            />
          </div>
          <label className="space-y-1 text-sm">
            <span className="block">Its role</span>
            <select
              name="role"
              defaultValue="viewer"
              className="w-full rounded-md border bg-card px-2 py-2"
            >
              {ROLES.map(({ role, label }) => (
                <option key={role} value={role}>
                  {label}
                </option>
              ))}
              <option value="audit">{AUDIT_TOKEN.label}</option>
            </select>
          </label>
          <label className="space-y-1 text-sm">
            <span className="block">Expires in</span>
            <select
              name="days"
              defaultValue="90"
              className="w-full rounded-md border bg-card px-2 py-2"
            >
              <option value="30">30 days</option>
              <option value="90">90 days</option>
              <option value="366">a year</option>
            </select>
          </label>
          <div className="sm:col-span-3">
            <Button type="submit" disabled={create.isPending}>
              Make token
            </Button>
          </div>
          {create.isError && (
            <p role="alert" className="text-destructive text-sm sm:col-span-3">
              {create.error.message}
            </p>
          )}
        </form>
      </Card>
    </section>
  );
}

function TokenHandover({ token, onDone }: { token: NewApiTokenView; onDone: () => void }) {
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    await navigator.clipboard.writeText(token.token).then(
      () => setCopied(true),
      () => setCopied(false),
    );
  };
  return (
    <Card role="status" className="mb-4 max-w-xl border-primary p-4 text-sm">
      <p>
        The token <span className="font-medium">{token.name}</span>, shown only now. Keep it as a
        secret of your CI or script:
      </p>
      <p className="my-3 flex items-center gap-2">
        <code className="break-all rounded bg-muted px-2 py-1">{token.token}</code>
        <Button variant="outline" onClick={copy}>
          {copied ? "Copied" : "Copy"}
        </Button>
      </p>
      <Button variant="ghost" onClick={onDone}>
        Done
      </Button>
    </Card>
  );
}

function Row({
  user,
  you,
  lastSeen,
  onPassword,
}: {
  user: UserView;
  you: boolean;
  lastSeen: string;
  onPassword: (handover: Handover) => void;
}) {
  const client = useQueryClient();
  const [removing, setRemoving] = useState(false);
  const refresh = () => client.invalidateQueries({ queryKey: usersQuery.queryKey });
  const roles = useQuery(rolesQuery).data?.roles;
  const role = useMutation({
    mutationFn: (next: string) => setUserRole(user.email, next),
    onSettled: refresh,
  });
  const titles = user.roles.map((name) => titleOf(roles, name)).join(", ");
  const password = useMutation({
    mutationFn: () => resetUserPassword(user.email),
    onSuccess: ({ password }) => onPassword({ email: user.email, password }),
  });
  const remove = useMutation({ mutationFn: () => removeUser(user.email), onSuccess: refresh });
  const provider = user.login === "provider";
  const error = role.error ?? password.error ?? remove.error;

  return (
    <tr className="border-t align-top">
      <td className="p-3">
        <div className="font-medium">
          {user.name}
          {you && <span className="text-muted-foreground"> (you)</span>}
        </div>
        <div className="break-all text-muted-foreground">{user.email}</div>
        {error && (
          <p role="alert" className="mt-1 text-destructive">
            {error.message}
          </p>
        )}
      </td>
      <td className="p-3">
        {you || provider ? (
          <span title={provider ? "Your identity provider decides these roles" : undefined}>
            {titles || "none"}
            {provider && <span className="text-muted-foreground"> · identity provider</span>}
          </span>
        ) : (
          <select
            aria-label={`Role of ${user.email}`}
            value={user.roles.length === 1 ? user.roles[0] : ""}
            disabled={role.isPending}
            onChange={(event) => role.mutate(event.target.value)}
            className="rounded-md border bg-card px-2 py-1"
          >
            {user.roles.length !== 1 && (
              <option value="" disabled>
                {titles || "none"}
              </option>
            )}
            <RoleOptions roles={roles} />
          </select>
        )}
      </td>
      <td className="whitespace-nowrap p-3 text-muted-foreground">{lastSeen}</td>
      <td className="whitespace-nowrap p-3 text-right">
        {!you && removing ? (
          <span className="inline-flex items-center gap-2">
            Remove all access?
            <Button
              variant="destructive"
              onClick={() => remove.mutate()}
              disabled={remove.isPending}
            >
              Remove
            </Button>
            <Button variant="ghost" onClick={() => setRemoving(false)}>
              Keep
            </Button>
          </span>
        ) : (
          !you && (
            <span className="inline-flex gap-2">
              {!provider && (
                <Button
                  variant="outline"
                  onClick={() => password.mutate()}
                  disabled={password.isPending}
                  title="Logs the account out everywhere"
                >
                  New password
                </Button>
              )}
              <Button variant="ghost" onClick={() => setRemoving(true)}>
                Remove
              </Button>
            </span>
          )
        )}
      </td>
    </tr>
  );
}

/** Adding people, with the password shown once: for the guided setup. */
export function InvitePeople() {
  const [handover, setHandover] = useState<Handover>();
  return (
    <>
      {handover && <PasswordHandover {...handover} onDone={() => setHandover(undefined)} />}
      <AddForm onAdded={setHandover} />
    </>
  );
}

/** The company's roles first, then the built-in ones. */
function RoleOptions({ roles }: { roles: readonly RoleView[] | undefined }) {
  const all =
    roles ?? ROLES.map(({ role, label }) => ({ name: role, title: label, builtIn: true }));
  return (
    <>
      {[false, true].map((builtIn) => (
        <optgroup key={String(builtIn)} label={builtIn ? "Built in" : "Your company's"}>
          {all
            .filter((role) => role.builtIn === builtIn)
            .map(({ name, title }) => (
              <option key={name} value={name}>
                {title}
              </option>
            ))}
        </optgroup>
      ))}
    </>
  );
}

function AddForm({ onAdded }: { onAdded: (handover: Handover) => void }) {
  const roles = useQuery(rolesQuery).data?.roles;
  const client = useQueryClient();
  const add = useMutation({
    mutationFn: addUser,
    onSuccess: ({ password }, { email }) => {
      onAdded({ email, password });
      return client.invalidateQueries({ queryKey: usersQuery.queryKey });
    },
  });
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const form = event.currentTarget;
    const data = new FormData(form);
    const name = String(data.get("name") ?? "").trim();
    add.mutate(
      {
        email: String(data.get("email") ?? "").trim(),
        ...(name ? { name } : {}),
        role: String(data.get("role")),
      },
      { onSuccess: () => form.reset() },
    );
  };

  return (
    <Card className="max-w-xl p-4">
      <h2 id="add-person" className="mb-1 font-medium">
        Add someone
      </h2>
      <p className="mb-3 text-muted-foreground text-sm">
        nightmill picks a password and shows it once; they can change it under their name.
      </p>
      <form onSubmit={submit} className="grid gap-3 sm:grid-cols-2">
        <div className="space-y-1 text-sm">
          <label htmlFor="new-email" className="block">
            E-mail address
          </label>
          <Input id="new-email" name="email" type="email" required autoComplete="off" />
        </div>
        <div className="space-y-1 text-sm">
          <label htmlFor="new-name" className="block">
            Name (optional)
          </label>
          <Input id="new-name" name="name" autoComplete="off" />
        </div>
        <label className="space-y-1 text-sm">
          <span className="block">Role</span>
          <select
            name="role"
            key={roles ? "loaded" : "loading"}
            defaultValue={
              roles?.some(({ name }) => name === "developer") ? "developer" : "reviewer"
            }
            className="w-full rounded-md border bg-card px-2 py-2"
          >
            <RoleOptions roles={roles} />
          </select>
        </label>
        <div className="flex items-end">
          <Button type="submit" disabled={add.isPending}>
            Add
          </Button>
        </div>
        {add.isError && (
          <p role="alert" className="text-destructive text-sm sm:col-span-2">
            {add.error.message}
          </p>
        )}
      </form>
    </Card>
  );
}

function PasswordHandover({ email, password, onDone }: Handover & { onDone: () => void }) {
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    await navigator.clipboard.writeText(password).then(
      () => setCopied(true),
      () => setCopied(false),
    );
  };
  return (
    <Card role="status" className="mb-4 max-w-xl border-primary p-4 text-sm">
      <p>
        The password of <span className="break-all font-medium">{email}</span>, shown only now. Hand
        it over in a safe way, such as a password manager:
      </p>
      <p className="my-3 flex items-center gap-2">
        <code className="break-all rounded bg-muted px-2 py-1">{password}</code>
        <Button variant="outline" onClick={copy}>
          {copied ? "Copied" : "Copy"}
        </Button>
      </p>
      <Button variant="ghost" onClick={onDone}>
        Done
      </Button>
    </Card>
  );
}
