import type { Role } from "@nightmill/server/api";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { type FormEvent, useState } from "react";
import { Message } from "../components/message.js";
import { Button } from "../components/ui/button.js";
import { Card } from "../components/ui/card.js";
import { Input } from "../components/ui/input.js";
import {
  type GateKind,
  type RoleDefinition,
  type RoleView,
  rolesQuery,
  setRoles,
} from "../lib/api.js";
import { useDocs } from "../lib/docs.js";

/** The kinds of gates, in the order of a ticket's way, and what deciding them means. */
export const GATE_KINDS: readonly { kind: GateKind; label: string; means: string }[] = [
  { kind: "requirements", label: "Requirements", means: "stories and other documents" },
  { kind: "architecture", label: "Architecture", means: "the model and decision records" },
  { kind: "code", label: "Code", means: "changes to the code, and merging them" },
  { kind: "verification", label: "Verification", means: "whether the work does what was asked" },
  { kind: "deploy", label: "Deployments", means: "each environment" },
];

export const ACCESS: Record<Role, string> = {
  viewer: "looks",
  reviewer: "decides",
  admin: "administers",
};

/** A role, as one reads it: its title, or its name if there is none. */
export const titleOf = (roles: readonly RoleView[] | undefined, name: string) =>
  roles?.find((role) => role.name === name)?.title ?? name;

/** What a role decides, in words: of it ("decides …"), or to the person who has it ("decide …"). */
export function decidesText(
  role: Pick<RoleView, "gates" | "answers"> & { access: Role | undefined },
  you = false,
): string {
  const s = you ? "" : "s";
  if (role.access === undefined || role.access === "viewer") {
    return `see${s} everything, decide${s} nothing`;
  }
  const gates = GATE_KINDS.filter(({ kind }) => role.gates.includes(kind)).map(({ label }) =>
    label.toLowerCase(),
  );
  const decides = `decide${s} ${gates.length > 0 ? `${gates.join(", ")} gates` : "no gates"}`;
  const answers = role.answers ? `; answer${s} the agents` : "";
  const admin = role.access === "admin" ? "; also people, settings and setup" : "";
  return `${decides}${answers}${admin}`;
}

const NAME = /^[a-z][a-z0-9-]{0,39}$/;

/**
 * The company's roles: what each one decides. Administrators rename them,
 * change what they decide, and add others; viewer, reviewer and admin are
 * built in and stay.
 */
export function RolesEditor() {
  const roles = useQuery(rolesQuery);
  const docs = useDocs();
  const [editing, setEditing] = useState<Record<string, RoleDefinition>>();
  const client = useQueryClient();
  const save = useMutation({
    mutationFn: setRoles,
    onSuccess: () => {
      setEditing(undefined);
      return client.invalidateQueries({ queryKey: rolesQuery.queryKey });
    },
  });
  if (roles.isError) return <Message error>Cannot load the roles: {roles.error.message}</Message>;
  if (!roles.data) return null;
  const own = roles.data.roles.filter(({ builtIn }) => !builtIn);
  const builtIn = roles.data.roles.filter(({ builtIn }) => builtIn);
  const people = new Map(roles.data.roles.map(({ name, people }) => [name, people]));

  const start = () => {
    save.reset();
    setEditing(
      Object.fromEntries(
        own.map(({ name, title, description, access, gates, answers }) => [
          name,
          { title, access, gates, answers, ...(description ? { description } : {}) },
        ]),
      ),
    );
  };

  return (
    <section className="mb-6" aria-labelledby="roles-heading">
      <h2 id="roles-heading" className="mb-1 font-medium">
        Roles
      </h2>
      <p className="mb-3 max-w-2xl text-muted-foreground text-sm">
        Each role decides some kinds of gates. Which kind a gate is follows from its stage: a stage
        that may change code is always code, so only roles that decide code can merge.{" "}
        <a href={docs("login.md#roles")} className="underline" target="_blank" rel="noreferrer">
          More about roles
        </a>
      </p>
      {editing ? (
        <Editor
          roles={editing}
          people={people}
          pending={save.isPending}
          error={save.error?.message}
          onChange={setEditing}
          onSave={() => save.mutate(editing)}
          onCancel={() => setEditing(undefined)}
        />
      ) : (
        <Card className="relative overflow-x-auto">
          <table className="w-full text-sm">
            <thead className="text-left text-muted-foreground">
              <tr>
                <th className="p-3 font-normal">Role</th>
                <th className="p-3 font-normal">May</th>
                <th className="p-3 font-normal">People</th>
              </tr>
            </thead>
            <tbody>
              {[...own, ...builtIn].map((role) => (
                <tr key={role.name} className="border-t align-top">
                  <td className="p-3">
                    <div className="font-medium">{role.title}</div>
                    <div className="text-muted-foreground">
                      {role.name}
                      {role.builtIn && " · built in"}
                    </div>
                    {role.description && (
                      <div className="mt-1 text-muted-foreground">{role.description}</div>
                    )}
                  </td>
                  <td className="p-3">{decidesText(role)}</td>
                  <td className="p-3">{role.people}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </Card>
      )}
      {save.isSuccess && (
        <p role="status" className="mt-2 text-sm">
          Saved. nightmill restarts to apply it.
        </p>
      )}
      {!editing &&
        (roles.data.changeable ? (
          <Button variant="outline" className="mt-3" onClick={start}>
            Change roles
          </Button>
        ) : (
          <p className="mt-2 text-muted-foreground text-sm">
            nightmill.yaml sets the roles, or the settings are locked: change them there.
          </p>
        ))}
    </section>
  );
}

function Editor({
  roles,
  people,
  pending,
  error,
  onChange,
  onSave,
  onCancel,
}: {
  roles: Record<string, RoleDefinition>;
  people: Map<string, number>;
  pending: boolean;
  error: string | undefined;
  onChange: (roles: Record<string, RoleDefinition>) => void;
  onSave: () => void;
  onCancel: () => void;
}) {
  const [problem, setProblem] = useState<string>();
  const change = (name: string, fields: Partial<RoleDefinition>) => {
    const role = roles[name];
    if (role) onChange({ ...roles, [name]: { ...role, ...fields } });
  };
  const remove = (name: string) => {
    const { [name]: _, ...rest } = roles;
    onChange(rest);
  };
  const add = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const form = event.currentTarget;
    const data = new FormData(form);
    const name = String(data.get("name") ?? "").trim();
    const title = String(data.get("title") ?? "").trim();
    if (!NAME.test(name)) {
      setProblem("A name has small letters, digits and dashes, and starts with a letter.");
      return;
    }
    if (name in roles || people.has(name)) {
      setProblem(`There is a role ${name} already.`);
      return;
    }
    setProblem(undefined);
    onChange({
      ...roles,
      [name]: { title: title || name, access: "reviewer", gates: [], answers: false },
    });
    form.reset();
  };

  return (
    <div className="space-y-3">
      {Object.entries(roles).map(([name, role]) => {
        const held = people.get(name) ?? 0;
        return (
          <Card key={name} className="space-y-3 p-4 text-sm">
            <fieldset className="space-y-3">
              <legend className="font-medium">
                {name}
                {held > 0 && (
                  <span className="font-normal text-muted-foreground">
                    {" "}
                    · {held === 1 ? "1 person" : `${held} people`}
                  </span>
                )}
              </legend>
              <div className="grid gap-3 sm:grid-cols-2">
                <div className="space-y-1">
                  <label htmlFor={`role-${name}-title`} className="block">
                    Title
                  </label>
                  <Input
                    id={`role-${name}-title`}
                    value={role.title}
                    required
                    maxLength={60}
                    onChange={(event) => change(name, { title: event.target.value })}
                  />
                </div>
                <label className="space-y-1">
                  <span className="block">Access</span>
                  <select
                    value={role.access}
                    onChange={(event) => change(name, { access: event.target.value as Role })}
                    className="w-full rounded-md border bg-card px-2 py-2"
                  >
                    <option value="viewer">looks at everything</option>
                    <option value="reviewer">decides the gates below</option>
                    <option value="admin">also administers nightmill</option>
                  </select>
                </label>
                <div className="space-y-1 sm:col-span-2">
                  <label htmlFor={`role-${name}-description`} className="block">
                    Description (optional)
                  </label>
                  <Input
                    id={`role-${name}-description`}
                    value={role.description ?? ""}
                    maxLength={300}
                    onChange={(event) => {
                      const { description: _, ...rest } = role;
                      const text = event.target.value;
                      onChange({ ...roles, [name]: text ? { ...rest, description: text } : rest });
                    }}
                  />
                </div>
              </div>
              {role.access !== "viewer" && (
                <div className="space-y-1">
                  <span className="block">Decides the gates of</span>
                  <div className="flex flex-wrap gap-x-4 gap-y-1">
                    {GATE_KINDS.map(({ kind, label, means }) => (
                      <label key={kind} className="inline-flex items-center gap-2" title={means}>
                        <input
                          type="checkbox"
                          checked={role.gates.includes(kind)}
                          onChange={(event) =>
                            change(name, {
                              gates: event.target.checked
                                ? GATE_KINDS.map((each) => each.kind).filter(
                                    (each) => each === kind || role.gates.includes(each),
                                  )
                                : role.gates.filter((each) => each !== kind),
                            })
                          }
                        />
                        {label}
                      </label>
                    ))}
                  </div>
                  <label className="inline-flex items-center gap-2">
                    <input
                      type="checkbox"
                      checked={role.answers}
                      onChange={(event) => change(name, { answers: event.target.checked })}
                    />
                    Answers what agents ask, also where it decides nothing
                  </label>
                </div>
              )}
            </fieldset>
            <Button
              variant="ghost"
              disabled={held > 0}
              title={held > 0 ? "Give these people another role first" : undefined}
              onClick={() => remove(name)}
            >
              Remove {name}
            </Button>
          </Card>
        );
      })}
      <Card className="p-4 text-sm">
        <form onSubmit={add} className="grid gap-3 sm:grid-cols-3">
          <div className="space-y-1">
            <label htmlFor="new-role-name" className="block">
              New role's name
            </label>
            <Input id="new-role-name" name="name" placeholder="qa" autoComplete="off" required />
          </div>
          <div className="space-y-1">
            <label htmlFor="new-role-title" className="block">
              Its title
            </label>
            <Input
              id="new-role-title"
              name="title"
              placeholder="Quality assurance"
              autoComplete="off"
            />
          </div>
          <div className="flex items-end">
            <Button type="submit" variant="outline">
              Add role
            </Button>
          </div>
          {problem && (
            <p role="alert" className="text-destructive sm:col-span-3">
              {problem}
            </p>
          )}
        </form>
      </Card>
      {error && (
        <p role="alert" className="text-destructive text-sm">
          {error}
        </p>
      )}
      <div className="flex gap-2">
        <Button onClick={onSave} disabled={pending}>
          Save roles
        </Button>
        <Button variant="ghost" onClick={onCancel}>
          Cancel
        </Button>
      </div>
    </div>
  );
}
