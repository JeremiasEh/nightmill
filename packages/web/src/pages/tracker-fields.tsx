import { useQuery } from "@tanstack/react-query";
import { Input } from "../components/ui/input.js";
import { secretQuery, setSecret } from "../lib/api.js";
import { useDocs } from "../lib/docs.js";

/** The trackers with settings of their own, set in the web interface. */
export type OwnTracker = "jira" | "linear";

export const OWN_TRACKERS: Record<
  OwnTracker,
  { title: string; secret: string; tokenName: string; doc: string }
> = {
  jira: {
    title: "Jira issues",
    secret: "jira_api_token",
    tokenName: "API token",
    doc: "tracker-jira.md",
  },
  linear: {
    title: "Linear issues",
    secret: "linear_api_key",
    tokenName: "API key",
    doc: "tracker-linear.md",
  },
};

export const isOwnTracker = (plugin: string): plugin is OwnTracker => plugin in OWN_TRACKERS;

/** The settings to send: without the email of Jira Cloud once it is Data Center. */
export function trackerSettings(
  plugin: OwnTracker,
  settings: Record<string, string>,
): Record<string, unknown> {
  const { email, ...rest } = settings;
  const kept = plugin === "jira" && settings.api === "data-center" ? rest : settings;
  // `false`: nightmill leaves the status in the tracker as it is.
  return Object.fromEntries(
    Object.entries(kept).map(([key, value]) => [
      key,
      STATUS_FIELDS[plugin].includes(key) && value === "false" ? false : value,
    ]),
  );
}

/** The settings that move an issue on in the tracker; each can be `false`. */
const STATUS_FIELDS: Record<OwnTracker, string[]> = {
  jira: ["progressTransition", "doneTransition"],
  linear: ["progressState"],
};

/** A tracker's settings and the token typed in, which goes into nightmill's secrets. */
export interface TrackerValues {
  settings: Record<string, string>;
  token: string;
}

/**
 * Stores the token, if one was typed in, before the settings that use it:
 * storing those restarts nightmill, which then reads both.
 */
export async function storeTrackerToken(plugin: OwnTracker, token: string) {
  const value = token.trim();
  if (value === "") return;
  if (value.length < 10) throw new Error(`paste the whole ${OWN_TRACKERS[plugin].tokenName}`);
  await setSecret(OWN_TRACKERS[plugin].secret, value);
}

/** Whether the tracker's token is there already: stored in nightmill, or a file. */
export function useTrackerToken(plugin: OwnTracker) {
  const secret = useQuery(secretQuery(OWN_TRACKERS[plugin].secret)).data;
  return {
    loaded: secret !== undefined,
    available: secret?.available ?? true,
    stored: secret?.stored ?? false,
    file: secret?.file ?? false,
  };
}

/** The fields of Jira or Linear, with its token: for a new project and for a project's settings. */
export function TrackerFields({
  plugin,
  id,
  values,
  onChange,
}: {
  plugin: OwnTracker;
  /** Prefix of the fields' ids, to keep them apart on a page with several forms. */
  id: string;
  values: TrackerValues;
  onChange: (values: TrackerValues) => void;
}) {
  const docs = useDocs();
  const token = useTrackerToken(plugin);
  const { settings } = values;
  const set = (name: string, value: string) =>
    onChange({ ...values, settings: { ...settings, [name]: value } });
  const field = (
    name: string,
    label: string,
    options: { hint?: string; placeholder?: string; required?: boolean; type?: string } = {},
  ) => (
    <div className="space-y-1">
      <label htmlFor={`${id}-${name}`} className="block">
        {label}
        {!options.required && <span className="text-muted-foreground"> (optional)</span>}
      </label>
      <Input
        id={`${id}-${name}`}
        type={options.type ?? "text"}
        value={settings[name] ?? ""}
        placeholder={options.placeholder}
        required={options.required}
        spellCheck={false}
        onChange={(event) => set(name, event.target.value)}
        aria-describedby={options.hint ? `${id}-${name}-hint` : undefined}
      />
      {options.hint && (
        <p id={`${id}-${name}-hint`} className="text-muted-foreground text-xs">
          {options.hint}
        </p>
      )}
    </div>
  );
  const kept = STATUS_FIELDS[plugin].every((name) => settings[name] === "false");
  const keepStatus = (
    <label className="flex items-center gap-2">
      <input
        type="checkbox"
        checked={kept}
        onChange={(event) =>
          onChange({
            ...values,
            settings: {
              ...settings,
              ...Object.fromEntries(
                STATUS_FIELDS[plugin].map((name) => [name, event.target.checked ? "false" : ""]),
              ),
            },
          })
        }
      />
      Leave the status in {plugin === "jira" ? "Jira" : "Linear"} as it is
    </label>
  );
  const { secret, tokenName, doc } = OWN_TRACKERS[plugin];
  const cloud = (settings.api ?? "cloud") === "cloud";

  return (
    <div className="space-y-3 rounded-md border p-3">
      {plugin === "jira" ? (
        <>
          {field("url", "Address of the site", {
            required: true,
            placeholder: "https://acme.atlassian.net",
            type: "url",
          })}
          <fieldset className="space-y-1">
            <legend className="mb-1">Jira</legend>
            <label className="mr-4 inline-flex items-center gap-2">
              <input
                type="radio"
                name={`${id}-api`}
                checked={cloud}
                onChange={() => set("api", "")}
              />
              Cloud
            </label>
            <label className="inline-flex items-center gap-2">
              <input
                type="radio"
                name={`${id}-api`}
                checked={!cloud}
                onChange={() => set("api", "data-center")}
              />
              Data Center
            </label>
          </fieldset>
          {field("project", "Project key", { required: true, placeholder: "SHOP" })}
          {cloud &&
            field("email", "Email of the account the token belongs to", {
              required: true,
              type: "email",
            })}
          {field("label", "Label that makes an issue a ticket", { placeholder: "nightmill" })}
          {keepStatus}
          {!kept &&
            field("progressTransition", "Transition once nightmill starts", {
              placeholder: "In Progress",
              hint: "By name. Empty: the only one into work; only from a status not yet started.",
            })}
          {!kept &&
            field("doneTransition", "Transition once nightmill is done", {
              placeholder: "Done",
              hint: "By name, as the issue offers it. Empty: the only one to a done status.",
            })}
        </>
      ) : (
        <>
          {field("team", "Team key", { required: true, placeholder: "ENG" })}
          {field("label", "Label that makes an issue a ticket", { placeholder: "nightmill" })}
          {keepStatus}
          {!kept &&
            field("progressState", "State once nightmill starts", {
              placeholder: "In Progress",
              hint: "A workflow state of the team, by name. Empty: its first started state.",
            })}
          {field("doneState", "State once nightmill is done", {
            placeholder: "Done",
            hint: "A workflow state of the team, by name. Empty: Linear closes it when the pull request is merged.",
          })}
        </>
      )}
      <div className="space-y-1">
        <label htmlFor={`${id}-token`} className="block">
          {plugin === "jira" && !cloud ? "Personal access token" : tokenName}
          {token.stored && <span className="text-muted-foreground"> (stored: empty keeps it)</span>}
        </label>
        {token.file ? (
          <p className="text-muted-foreground text-xs">
            The file <code>secrets/server/{secret}</code> sets it on the server.
          </p>
        ) : token.available ? (
          <Input
            id={`${id}-token`}
            type="password"
            autoComplete="off"
            spellCheck={false}
            required={token.loaded && !token.stored}
            value={values.token}
            onChange={(event) => onChange({ ...values, token: event.target.value })}
            aria-describedby={`${id}-token-hint`}
          />
        ) : (
          <p className="text-muted-foreground text-xs">
            nightmill cannot store secrets without its key: put it into the file{" "}
            <code>secrets/server/{secret}</code> on the server.
          </p>
        )}
        <p id={`${id}-token-hint`} className="text-muted-foreground text-xs">
          {plugin === "jira"
            ? "Of an account that may browse the project and comment, and move issues on for the transition."
            : "A personal API key, or an OAuth access token, of a member of the team."}{" "}
          One for all projects on {plugin === "jira" ? "Jira" : "Linear"}. Stored encrypted; nobody
          can read it back.{" "}
          <a href={docs(doc)} target="_blank" rel="noreferrer" className="underline">
            How to set it up
          </a>
          .
        </p>
      </div>
    </div>
  );
}
