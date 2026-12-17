import type { Role, UserView } from "@nightmill/server/api";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { type FormEvent, useState } from "react";
import { Message } from "../components/message.js";
import { Button } from "../components/ui/button.js";
import { Card } from "../components/ui/card.js";
import { Input } from "../components/ui/input.js";
import {
  addUser,
  removeUser,
  resetUserPassword,
  sessionQuery,
  setUserRole,
  usersQuery,
} from "../lib/api.js";
import { formatAge } from "../lib/format.js";
import { useNow } from "../lib/use-now.js";

const ROLES: { role: Role; label: string; may: string }[] = [
  { role: "viewer", label: "Viewer", may: "sees everything, changes nothing" },
  { role: "reviewer", label: "Reviewer", may: "also approves and rejects the work" },
  { role: "admin", label: "Administrator", may: "may do everything, also here" },
];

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
      <h1 className="font-semibold text-xl">People</h1>
      <p className="mt-1 mb-4 max-w-2xl text-muted-foreground text-sm">
        Who may use nightmill, and as what:{" "}
        {ROLES.map(({ label, may }) => `${label.toLowerCase()} ${may}`).join("; ")}. People who sign
        in through your identity provider get their role from it.
      </p>
      {handover && <PasswordHandover {...handover} onDone={() => setHandover(undefined)} />}
      {users.isError && <Message error>Cannot load the accounts: {users.error.message}</Message>}
      {users.data && (
        <Card className="mb-6 overflow-x-auto">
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
    </>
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
  const role = useMutation({
    mutationFn: (next: Role) => setUserRole(user.email, next),
    onSettled: refresh,
  });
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
          <span title={provider ? "Your identity provider decides this role" : undefined}>
            {ROLES.find(({ role: r }) => r === user.role)?.label ?? "none"}
            {provider && <span className="text-muted-foreground"> · identity provider</span>}
          </span>
        ) : (
          <select
            aria-label={`Role of ${user.email}`}
            value={user.role ?? ""}
            disabled={role.isPending}
            onChange={(event) => role.mutate(event.target.value as Role)}
            className="rounded-md border bg-card px-2 py-1"
          >
            {ROLES.map(({ role: r, label }) => (
              <option key={r} value={r}>
                {label}
              </option>
            ))}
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

function AddForm({ onAdded }: { onAdded: (handover: Handover) => void }) {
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
        role: String(data.get("role")) as Role,
      },
      { onSuccess: () => form.reset() },
    );
  };

  return (
    <Card className="max-w-xl p-4">
      <h2 className="mb-1 font-medium">Add someone</h2>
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
            defaultValue="reviewer"
            className="w-full rounded-md border bg-card px-2 py-2"
          >
            {ROLES.map(({ role, label }) => (
              <option key={role} value={role}>
                {label}
              </option>
            ))}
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
