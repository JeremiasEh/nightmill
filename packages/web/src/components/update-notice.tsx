import type { UpdatesView } from "@nightmill/server/api";
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { updatesQuery } from "../lib/api.js";
import { formatDateTime } from "../lib/format.js";
import { ExternalLink } from "./external-link.js";
import { Button } from "./ui/button.js";
import { Card } from "./ui/card.js";

const INSTALL =
  "curl -fsSL https://github.com/JeremiasEh/nightmill/releases/latest/download/install.sh | sh";

/** On Setup: a newer release and how to install it, or which version runs. */
export function UpdateNotice() {
  const updates = useQuery(updatesQuery).data;
  if (updates === undefined) return null;
  if (!updates.available || updates.latest === null) return <Version updates={updates} />;
  const { latest } = updates;
  return (
    <Card role="status" className="mb-5 max-w-2xl border-primary p-4 text-sm">
      <p className="font-medium">
        nightmill {latest.version} is out; this is {updates.current}.
      </p>
      <p className="mt-1">
        <ExternalLink href={latest.url}>What is new</ExternalLink>, and what an update changes, is
        in its release notes.
      </p>
      {updates.kubernetes ? (
        <p className="mt-3">
          To update, set the images to {latest.version} and run <code>helm upgrade</code> with the
          same values.
        </p>
      ) : (
        <>
          <p className="mt-3">
            To update, run this on the host, as the user who installed nightmill. The configuration,
            the secrets and the data stay; the database is backed up every day and migrated at the
            start.
          </p>
          <Command text={INSTALL} />
          <p className="mt-3 text-muted-foreground">
            Then <code>deploy/update.sh --nightly</code>, where nightmill is installed, lets it
            update itself every night when a release is out. It backs up first, and runs on the
            host: nightmill itself gets no hold on Docker.
          </p>
        </>
      )}
    </Card>
  );
}

function Version({ updates }: { updates: UpdatesView }) {
  const checked = updates.checkedAt && ` Checked ${formatDateTime(updates.checkedAt)}.`;
  return (
    <p className="mb-5 max-w-2xl text-muted-foreground text-xs">
      Version {updates.current}.
      {!updates.enabled
        ? " Checks for new releases are off (updates.check)."
        : updates.error
          ? ` Cannot check for new releases: ${updates.error}.`
          : updates.latest
            ? ` The latest release is ${updates.latest.version}.${checked ?? ""}`
            : " nightmill looks for new releases a minute after it starts, then twice a day."}
    </p>
  );
}

function Command({ text }: { text: string }) {
  const [copied, setCopied] = useState(false);
  const copy = () =>
    navigator.clipboard.writeText(text).then(
      () => setCopied(true),
      () => setCopied(false),
    );
  return (
    <p className="mt-2 flex items-center gap-2">
      <code className="break-all rounded bg-muted px-2 py-1 text-xs">{text}</code>
      <Button variant="outline" onClick={copy}>
        {copied ? "Copied" : "Copy"}
      </Button>
    </p>
  );
}
