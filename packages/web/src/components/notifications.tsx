import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { type FormEvent, useState } from "react";
import {
  notificationsQuery,
  removeSecret,
  setSecret,
  settingsQuery,
  storeSettings,
  testNotification,
} from "../lib/api.js";
import { Button } from "./ui/button.js";
import { Card } from "./ui/card.js";
import { Input } from "./ui/input.js";

const KINDS = { slack: "Slack", teams: "Microsoft Teams", webhook: "Webhook" } as const;
const EVENTS = {
  gate: "gates",
  question: "questions",
  blocked: "blocked tickets",
  budget: "budgets",
  autonomy: "tightened autonomy",
} as const;

/** For administrators: where nightmill tells that a ticket waits for a person, and a test message. */
export function Notifications() {
  const channels = useQuery(notificationsQuery).data?.channels;
  const settings = useQuery(settingsQuery).data;
  const test = useMutation({ mutationFn: testNotification });
  const [editing, setEditing] = useState<string | null>(null);
  const [saved, setSaved] = useState<string>();
  if (channels === undefined) return null;
  const changeable =
    settings !== undefined && !settings.locked && settings.sources.notifications !== "file";
  return (
    <section className="mb-6 max-w-4xl" aria-labelledby="notifications">
      <h2 id="notifications" className="mb-2 font-medium text-base">
        Notifications
      </h2>
      <Card className="p-4 text-sm">
        <p className="mb-3 text-muted-foreground">
          Messages to Slack, Microsoft Teams or a webhook when a ticket waits for a person: at a
          gate, with a question, or blocked, and when a budget or autonomy changes. Its address is
          the secret <code>notifications_&lt;name&gt;</code>, stored encrypted.
          {settings !== undefined && !changeable && (
            <> nightmill.yaml sets them: change them there.</>
          )}
        </p>
        {channels.length === 0 ? (
          <p>No channel is set up.</p>
        ) : (
          <ul className="space-y-2">
            {channels.map((channel) => (
              <li key={channel.name} className="flex flex-wrap items-center gap-x-3 gap-y-1">
                <span>
                  <strong>{channel.name}</strong>: {KINDS[channel.kind]}, for{" "}
                  {channel.events.map((event) => EVENTS[event]).join(", ")}
                  {channel.projects.length > 0 && ` of ${channel.projects.join(", ")}`}
                </span>
                <Button
                  variant="outline"
                  className="h-7 px-2"
                  disabled={test.isPending}
                  onClick={() => test.mutate(channel.name)}
                >
                  Send a test message
                </Button>
                {changeable && editing !== channel.name && (
                  <Button
                    variant="outline"
                    className="h-7 px-2"
                    onClick={() => setEditing(channel.name)}
                  >
                    Change
                  </Button>
                )}
                {editing === channel.name && (
                  <ChannelForm
                    channel={channel}
                    onDone={(text) => {
                      setEditing(null);
                      if (text) setSaved(text);
                    }}
                  />
                )}
              </li>
            ))}
          </ul>
        )}
        {test.isError && (
          <p role="alert" className="mt-2 text-destructive">
            {test.error.message}
          </p>
        )}
        {test.isSuccess && (
          <p role="status" className="mt-2">
            Sent to {test.variables}.
          </p>
        )}
        {saved && (
          <p role="status" className="mt-2">
            {saved}. nightmill restarts to apply it, in a few seconds.
          </p>
        )}
        {changeable &&
          (editing === "" ? (
            <ChannelForm
              onDone={(text) => {
                setEditing(null);
                if (text) setSaved(text);
              }}
            />
          ) : (
            <Button variant="outline" className="mt-3" onClick={() => setEditing("")}>
              Add a channel
            </Button>
          ))}
      </Card>
    </section>
  );
}

type Channel = {
  name: string;
  kind: keyof typeof KINDS;
  events: (keyof typeof EVENTS)[];
  projects: string[];
};

const NAME = /^[a-z0-9]+(_[a-z0-9]+)*$/;

/** Adds a channel, or changes or removes one: its settings, and its address as a secret. */
function ChannelForm({ channel, onDone }: { channel?: Channel; onDone: (saved?: string) => void }) {
  const client = useQueryClient();
  const [name, setName] = useState(channel?.name ?? "");
  const [kind, setKind] = useState<Channel["kind"]>(channel?.kind ?? "slack");
  const [events, setEvents] = useState<Channel["events"]>(
    channel?.events ?? (Object.keys(EVENTS) as Channel["events"]),
  );
  const [projects, setProjects] = useState(channel?.projects.join(", ") ?? "");
  const [address, setAddress] = useState("");
  const id = `channel-${channel?.name ?? "new"}`;

  const store = async (next: Record<string, unknown>, comment: string) => {
    const current = await client.fetchQuery(settingsQuery);
    await storeSettings({
      base: current.version,
      settings: { ...current.stored, notifications: next },
      comment,
    });
  };
  const channels = async () => {
    const current = await client.fetchQuery(settingsQuery);
    return { ...((current.stored.notifications ?? {}) as Record<string, unknown>) };
  };
  const done = (text: string) => {
    onDone(text);
    return Promise.all([
      client.invalidateQueries({ queryKey: settingsQuery.queryKey }),
      client.invalidateQueries({ queryKey: notificationsQuery.queryKey }),
      client.invalidateQueries({ queryKey: ["secrets"] }),
    ]);
  };
  const save = useMutation({
    mutationFn: async () => {
      const key = name.trim();
      if (!NAME.test(key)) throw new Error("the name: lowercase letters, digits and underscores");
      const all = await channels();
      if (channel === undefined && key in all) throw new Error(`there is a channel ${key} already`);
      if (events.length === 0) throw new Error("choose at least one reason");
      const url = address.trim();
      if (channel === undefined && url === "") throw new Error("paste the channel's address");
      if (url !== "" && !/^https:\/\/\S+$/.test(url)) {
        throw new Error("the address starts with https://");
      }
      // The address first: storing the settings restarts nightmill, which then reads both.
      if (url !== "") await setSecret(`notifications_${key}`, url);
      const list = projects
        .split(",")
        .map((each) => each.trim())
        .filter(Boolean);
      all[key] = {
        kind,
        ...(list.length > 0 && { projects: list }),
        ...(events.length < Object.keys(EVENTS).length && { events }),
      };
      await store(all, `notifications: ${key}`);
      return key;
    },
    onSuccess: (key) => done(`${key} is stored`),
  });
  const remove = useMutation({
    mutationFn: async () => {
      const key = channel?.name as string;
      const all = await channels();
      delete all[key];
      await store(all, `notifications: ${key} removed`);
      await removeSecret(`notifications_${key}`).catch(() => undefined);
      return key;
    },
    onSuccess: (key) => done(`${key} is removed`),
  });
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    save.mutate();
  };

  return (
    <form onSubmit={submit} className="mt-3 w-full space-y-3 rounded-md border p-3">
      {channel === undefined && (
        <div className="space-y-1">
          <label htmlFor={`${id}-name`} className="block">
            Name
          </label>
          <Input
            id={`${id}-name`}
            value={name}
            placeholder="team"
            spellCheck={false}
            onChange={(event) => setName(event.target.value)}
          />
        </div>
      )}
      <div className="space-y-1">
        <label htmlFor={`${id}-kind`} className="block">
          Where
        </label>
        <select
          id={`${id}-kind`}
          value={kind}
          onChange={(event) => setKind(event.target.value as Channel["kind"])}
          className="h-9 rounded-md border bg-background px-2"
        >
          {Object.entries(KINDS).map(([value, title]) => (
            <option key={value} value={value}>
              {title}
            </option>
          ))}
        </select>
      </div>
      <div className="space-y-1">
        <label htmlFor={`${id}-address`} className="block">
          Address
          {channel && <span className="text-muted-foreground"> (stored: empty keeps it)</span>}
        </label>
        <Input
          id={`${id}-address`}
          type="password"
          autoComplete="off"
          spellCheck={false}
          value={address}
          placeholder="https://"
          onChange={(event) => setAddress(event.target.value)}
          aria-describedby={`${id}-address-hint`}
        />
        <p id={`${id}-address-hint`} className="text-muted-foreground text-xs">
          {kind === "slack"
            ? "The address of a Slack incoming webhook."
            : kind === "teams"
              ? 'The address of a Teams workflow "when a Teams webhook request is received".'
              : "Any https address; it gets JSON. A signing key is set on the Secrets page."}
        </p>
      </div>
      <fieldset className="space-y-1">
        <legend>For</legend>
        {(Object.keys(EVENTS) as Channel["events"]).map((event) => (
          <label key={event} className="mr-4 inline-flex items-center gap-2">
            <input
              type="checkbox"
              checked={events.includes(event)}
              onChange={(change) =>
                setEvents((all) =>
                  change.target.checked ? [...all, event] : all.filter((each) => each !== event),
                )
              }
            />
            {EVENTS[event]}
          </label>
        ))}
      </fieldset>
      <div className="space-y-1">
        <label htmlFor={`${id}-projects`} className="block">
          Only these projects <span className="text-muted-foreground">(empty: all)</span>
        </label>
        <Input
          id={`${id}-projects`}
          value={projects}
          placeholder="shop, blog"
          spellCheck={false}
          onChange={(event) => setProjects(event.target.value)}
        />
      </div>
      {(save.isError || remove.isError) && (
        <p role="alert" className="text-destructive">
          {(save.error ?? remove.error)?.message}
        </p>
      )}
      <div className="flex flex-wrap gap-2">
        <Button type="submit" disabled={save.isPending}>
          {channel ? "Save" : "Add channel"}
        </Button>
        <Button type="button" variant="outline" onClick={() => onDone()}>
          Cancel
        </Button>
        {channel && (
          <Button
            type="button"
            variant="outline"
            disabled={remove.isPending}
            onClick={() => {
              if (window.confirm(`Remove the channel ${channel.name}?`)) remove.mutate();
            }}
          >
            Remove
          </Button>
        )}
      </div>
    </form>
  );
}
