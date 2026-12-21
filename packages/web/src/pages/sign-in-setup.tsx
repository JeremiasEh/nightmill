import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { type FormEvent, useState } from "react";
import { Picker } from "../components/picker.js";
import { Button } from "../components/ui/button.js";
import { Input } from "../components/ui/input.js";
import { type RoleView, rolesQuery, setUpLogin } from "../lib/api.js";

/** The roles nightmill gives through the provider, by name, as `login.oidc.roles` holds them. */
type Roles = Record<string, string[] | undefined>;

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

/** What everyone else who signs in becomes: the role that has `everyone`. */
function othersOf(roles: Roles): string {
  return Object.entries(roles).find(([, rules]) => rules?.includes("everyone"))?.[0] ?? "";
}

/**
 * The roles the form has fields for, administrators first: the company's,
 * then the built-in ones, then any the settings name that no longer exist.
 */
function fieldsOf(known: readonly RoleView[] | undefined, roles: Roles) {
  const listed = (known ?? BUILT_IN).filter(({ name }) => name !== "admin");
  const names = new Set(listed.map(({ name }) => name));
  const rest = Object.keys(roles)
    .filter((name) => name !== "admin" && !names.has(name))
    .map((name) => ({ name, title: name, builtIn: false }));
  return [
    ...listed.filter(({ builtIn }) => !builtIn),
    ...rest,
    ...listed.filter(({ builtIn }) => builtIn),
  ];
}
const BUILT_IN = [
  { name: "reviewer", title: "Reviewer", builtIn: true },
  { name: "viewer", title: "Viewer", builtIn: true },
];

/**
 * Sign-in through the company's identity provider. Password login stays, for
 * the day the provider is down.
 */
/** What each identity provider needs, to fill in less and know where to look. */
export interface IdentityProvider {
  id: string;
  title: string;
  text: string;
  brand?: string;
  initials?: string;
  name: string;
  issuer: string;
  /** Fixed for everyone, such as Google's. */
  fixedIssuer?: boolean;
  groupsClaim?: string;
  /** Where to create the client, step by step. */
  howTo: string;
}

export const IDENTITY_PROVIDERS: readonly IdentityProvider[] = [
  {
    id: "entra",
    title: "Microsoft Entra ID",
    text: "Azure AD, Microsoft 365 accounts.",
    initials: "MS",
    name: "Microsoft",
    issuer: "https://login.microsoftonline.com/<tenant id>/v2.0",
    groupsClaim: "groups",
    howTo:
      "Entra admin center → App registrations → New registration, platform Web, with the redirect address below. Then Certificates & secrets → New client secret, and Token configuration → Add groups claim.",
  },
  {
    id: "okta",
    title: "Okta",
    text: "Okta Workforce Identity.",
    brand: "okta",
    name: "Okta",
    issuer: "https://<your org>.okta.com",
    groupsClaim: "groups",
    howTo:
      "Applications → Create App Integration → OIDC, Web Application, with the redirect address below as sign-in redirect. For roles by group, add a groups claim to its ID token.",
  },
  {
    id: "google",
    title: "Google Workspace",
    text: "Google accounts of your domain.",
    brand: "google",
    name: "Google",
    issuer: "https://accounts.google.com",
    fixedIssuer: true,
    howTo:
      "Google Cloud console → APIs & Services → Credentials → Create credentials → OAuth client ID, type Web application, with the redirect address below. Google sends no groups: give roles under People, or to everyone else below.",
  },
  {
    id: "keycloak",
    title: "Keycloak",
    text: "Your own Keycloak realm.",
    brand: "keycloak",
    name: "Keycloak",
    issuer: "https://<host>/realms/<realm>",
    groupsClaim: "groups",
    howTo:
      "In the realm: Clients → Create client, OpenID Connect, Client authentication on, with the redirect address below. For roles by group, add the mapper Group Membership (Full group path off) to its dedicated scope.",
  },
  {
    id: "auth0",
    title: "Auth0",
    text: "An Auth0 tenant.",
    brand: "auth0",
    name: "Auth0",
    issuer: "https://<tenant>.auth0.com/",
    howTo:
      "Applications → Create Application → Regular Web Application; add the redirect address below to Allowed Callback URLs. Groups need an Action that adds them to the ID token, under a claim you name below.",
  },
  {
    id: "oidc",
    title: "Another provider",
    text: "Any provider with OpenID Connect.",
    brand: "openid",
    name: "single sign-on",
    issuer: "https://login.example.com",
    howTo:
      "Create a client for the authorization code flow with the redirect address below; the issuer address must have /.well-known/openid-configuration.",
  },
];

/** The provider a configuration is for, by its issuer. */
export function providerOfIssuer(issuer: unknown): IdentityProvider | undefined {
  if (typeof issuer !== "string" || issuer === "") return undefined;
  const host = (() => {
    try {
      return new URL(issuer).hostname;
    } catch {
      return "";
    }
  })();
  const id = host.endsWith("microsoftonline.com")
    ? "entra"
    : host.endsWith("okta.com") || host.endsWith("oktapreview.com")
      ? "okta"
      : host === "accounts.google.com"
        ? "google"
        : host.endsWith("auth0.com")
          ? "auth0"
          : issuer.includes("/realms/")
            ? "keycloak"
            : "oidc";
  return IDENTITY_PROVIDERS.find((each) => each.id === id);
}

export function SignInForm({
  current,
  provider,
}: {
  current: Record<string, unknown> | undefined;
  /** Whose sign-in it is: fills in what it can, and says where to find the rest. */
  provider?: IdentityProvider | undefined;
}) {
  const client = useQueryClient();
  const roles = (current?.roles ?? {}) as Roles;
  const fields = fieldsOf(useQuery(rolesQuery).data?.roles, roles);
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
    const role = (name: string, groups: string, everyone: boolean) => {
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
      roles: Object.assign(
        role("admin", field("admins"), false),
        ...fields.map(({ name }) => role(name, field(`groups-${name}`), others === name)),
      ),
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
      {provider && <p className="text-muted-foreground">{provider.howTo}</p>}
      <Field
        id="name"
        label="Name on the login button"
        defaultValue={text("name") || provider?.name || ""}
        placeholder="single sign-on"
      />
      <Field
        id="issuer"
        label="Issuer address"
        hint={
          provider?.fixedIssuer
            ? "The same for everyone."
            : `The provider's address, such as ${provider?.issuer ?? "https://login.example.com/realms/acme"}; it must have /.well-known/openid-configuration.`
        }
        defaultValue={text("issuer") || (provider?.fixedIssuer ? provider.issuer : "")}
        placeholder={provider?.issuer ?? "https://login.example.com/realms/acme"}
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
      {fields.map(({ name, title, builtIn }) => (
        <Field
          key={name}
          id={`groups-${name}`}
          label={`Groups of the role ${title} (optional)`}
          hint={
            builtIn
              ? name === "reviewer"
                ? "Built in: decides every kind of gate. Your company's roles above decide only theirs."
                : "Built in: may look at everything."
              : "Someone in several groups has every role they give. Roles in single projects are under projects in the settings."
          }
          defaultValue={groupsOf(roles[name])}
        />
      ))}
      <div className="space-y-2">
        <label htmlFor="others" className="block">
          Everyone else the provider lets in
        </label>
        <select
          id="others"
          name="others"
          // Mounted again once the roles are there, for its default.
          key={fields.map(({ name }) => name).join(" ")}
          defaultValue={othersOf(roles)}
          className="h-9 rounded-md border bg-background px-2"
        >
          <option value="">may not sign in</option>
          {fields.map(({ name, title }) => (
            <option key={name} value={name}>
              gets the role {title}
            </option>
          ))}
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
          defaultValue={text("groupsClaim") || provider?.groupsClaim || ""}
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

/** Sign-in for the team: first whose accounts, then what that provider needs. */
export function SignInSetup({ current }: { current: Record<string, unknown> | undefined }) {
  const known = providerOfIssuer(current?.issuer);
  const [chosen, setChosen] = useState<string[]>(known ? [known.id] : []);
  const provider = IDENTITY_PROVIDERS.find((each) => each.id === chosen[0]);
  return (
    <div className="space-y-4">
      <Picker
        legend="Where are your company's accounts?"
        multiple={false}
        chosen={chosen}
        onChange={setChosen}
        options={IDENTITY_PROVIDERS.map((each) => ({
          id: each.id,
          title: each.title,
          text: each.text,
          brand: each.brand,
          initials: each.initials,
          done: known?.id === each.id,
        }))}
      />
      {provider && <SignInForm key={provider.id} current={current} provider={provider} />}
    </div>
  );
}
