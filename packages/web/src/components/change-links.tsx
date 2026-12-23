import type { TicketDetailView } from "@nightmill/server/api";
import { ExternalLink } from "./external-link.js";

/** The ticket's pull request, and those in the project's other repositories that go with it. */
export function ChangeLinks({ change }: { change: NonNullable<TicketDetailView["change"]> }) {
  return (
    <>
      <ExternalLink href={change.url}>Pull request #{change.id}</ExternalLink>
      {change.related?.map(({ name, id, url }) => (
        <ExternalLink key={name} href={url}>
          {name} #{id}
        </ExternalLink>
      ))}
    </>
  );
}
