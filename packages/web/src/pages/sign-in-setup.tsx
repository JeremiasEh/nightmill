import { useMutation, useQueryClient } from "@tanstack/react-query";
import { type FormEvent, useState } from "react";
import { Button } from "../components/ui/button.js";
import { Input } from "../components/ui/input.js";
import { setUpLogin } from "../lib/api.js";

/** The roles nightmill gives through the provider, as `login.oidc.roles` holds them. */
interface Roles {
  admin?: string[];
  reviewer?: string[];
  viewer?: string[];
}

/** The groups of a role, as the form shows them: separated by commas. */
const groupsOf = (rules: string[] | undefined) =>
  (rules ?? [])
    .filter((rule) => rule.startsWith("group:"))
    .map((rule) => rule.slice("group:".length))
    .join(", ");

/** Rules the form does not show, such as `user:`; they stay. */
const kept = (rules: string[] | undefined) =>
  (rules ?? []).filter((rule) => !rule.startsWith("group:") && rule !== "everyone");

const groupRules = (text: string) =>
  text
    .split(",")
    .map((group) => group.trim())
    .filter(Boolean)
    .map((group) => `group:${group}`);

/** What everyone else who signs in becomes. */
function othersOf(roles: Roles): "" | "viewer" | "reviewer" {
  if (roles.reviewer?.includes("everyone")) return "reviewer";
  if (roles.viewer?.includes("everyone")) return "viewer";
  return "";
}

/**
 * Sign-in through the company's identity provider. Password login stays, for
 * the day the provider is down.
 */
export function SignInForm({ current }: { current: Record<string, unknown> | undefined }) {
  const client = useQueryClient();
  const roles = (current?.roles ?? {}) as Roles;
  const [publicClient, setPublicClient] = useState(current?.publicClient === true);
  const save = useMutation({
    mutationFn: setUpLogin,
    onSuccess: () => client.invalidateQueries({ queryKey: ["settings"] }),
  });
  const callback = `${window.location.origin}/api/v1/login/oidc/callback`;
  const text = (name: string) => (typeof current?.[name] === "string" ? current[name] : "");

  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    const field = (name: string) => String(data.get(name) ?? "").trim();
    const others = field("others");
    const role = (name: keyof Roles, groups: string, everyone: boolean) => {
      const rules = [
        ...groupRules(groups),
        ...kept(roles[name]),
        ...(everyone ? ["everyone"] : []),
      ];
      return rules.length > 0 ? { [name]: rules } : {};
    };
    const oidc: Record<string, unknown> = {
      // Settings the form does not show stay as they were.
      ...current,
      name: field("name") || "single sign-on",
      issuer: field("issuer"),
      clientId: field("clientId"),
      publicClient,
      trustEmail: data.get("trustEmail") === "on",
      roles: {
        ...role("admin", field("admins"), false),
        ...role("reviewer", field("reviewers"), others === "reviewer"),
        ...role("viewer", field("viewers"), others === "viewer"),
      },
    };
    if (field("groupsClaim")) oidc.groupsClaim = field("groupsClaim");
    const secret = field("clientSecret");
    save.mutate({ oidc, ...(secret && !publicClient ? { clientSecret: secret } : {}) });
  };

  if (save.isSuccess) {
    return (
      <div role="status" className="space-y-2">
        <p>
          Sign-in is set up. nightmill restarts to use it; the login page then has a button for it.
          Passwords keep working.
        </p>
        <Button variant="outline" onClick={() => save.reset()}>
          Change it
        </Button>
      </div>
    );
  }

  return (
    <form onSubmit={submit} className="space-y-4">
      <p>
        Let your team sign in with the company's identity provider, such as Keycloak, Entra ID, Okta
        or Google. At the provider, create a client for the authorization code flow with this
        redirect address:
      </p>
      <p>
        <code className="break-all">{callback}</code>
      </p>
      <Field
        id="name"
        label="Name on the login button"
        defaultValue={text("name")}
        placeholder="single sign-on"
      />
      <Field
        id="issuer"
        label="Issuer address"
        hint="The provider's address; it must have /.well-known/openid-configuration."
        defaultValue={text("issuer")}
        placeholder="https://login.example.com/realms/acme"
        type="url"
        required
      />
      <Field id="clientId" label="Client ID" defaultValue={text("clientId")} required />
      <label className="flex items-center gap-2">
        <input
          type="checkbox"
          checked={publicClient}
          onChange={(event) => setPublicClient(event.target.checked)}
        />
        The client has no secret
      </label>
      {!publicClient && (
        <Field
          id="clientSecret"
          label="Client secret"
          hint={
            current
              ? "Empty: keep the one stored. Kept encrypted; nobody can read it back."
              : "Kept encrypted; nobody can read it back."
          }
          type="password"
          autoComplete="off"
        />
      )}
      <Field
        id="admins"
        label="Groups of the administrators"
        hint="Their members may change everything here. Several are separated by commas. Ask the provider to send the groups."
        defaultValue={groupsOf(roles.admin)}
        required
      />
      <Field
        id="reviewers"
        label="Groups of the reviewers (optional)"
        hint="Their members approve and reject the work. Roles in single projects are under projects in the settings."
        defaultValue={groupsOf(roles.reviewer)}
      />
      <Field
        id="viewers"
        label="Groups of the viewers (optional)"
        hint="Their members may look at everything."
        defaultValue={groupsOf(roles.viewer)}
      />
      <div className="space-y-2">
        <label htmlFor="others" className="block">
          Everyone else the provider lets in
        </label>
        <select
          id="others"
          name="others"
          defaultValue={othersOf(roles)}
          className="h-9 rounded-md border bg-background px-2"
        >
          <option value="">may not sign in</option>
          <option value="viewer">may look at everything</option>
          <option value="reviewer">may also approve work</option>
        </select>
        <p className="text-muted-foreground text-xs">
          With a public provider such as Google, that is anyone with an account there, unless you
          limit the client to your organization.
        </p>
      </div>
      <details className="space-y-3">
        <summary className="cursor-pointer">More settings</summary>
        <Field
          id="groupsClaim"
          label="Where the provider puts the groups"
          hint="groups for most; roles for app roles in Entra ID."
          defaultValue={text("groupsClaim")}
          placeholder="groups"
        />
        <label className="flex items-start gap-2">
          <input
            type="checkbox"
            name="trustEmail"
            defaultChecked={current?.trustEmail === true}
            className="mt-1"
          />
          <span>
            Trust e-mail addresses the provider does not call verified. Only if people cannot change
            their address themselves, as in Entra ID.
          </span>
        </label>
      </details>
      {save.isError && (
        <p role="alert" className="text-destructive">
          {save.error.message}
        </p>
      )}
      <Button type="submit" disabled={save.isPending}>
        {save.isPending ? "Checking the provider…" : "Save sign-in"}
      </Button>
    </form>
  );
}

function Field({
  id,
  label,
  hint,
  ...input
}: {
  id: string;
  label: string;
  hint?: string;
} & React.ComponentProps<typeof Input>) {
  return (
    <div className="space-y-2">
      <label htmlFor={id} className="block">
        {label}
      </label>
      <Input id={id} name={id} aria-describedby={hint ? `${id}-hint` : undefined} {...input} />
      {hint && (
        <p id={`${id}-hint`} className="text-muted-foreground text-xs">
          {hint}
        </p>
      )}
    </div>
  );
}
