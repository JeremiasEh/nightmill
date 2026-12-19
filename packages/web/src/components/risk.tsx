import type { TicketView } from "@nightmill/server/api";
import { Badge, type Tone } from "./ui/badge.js";

type Risk = NonNullable<TicketView["risk"]>;
const TONES: Record<Risk["level"], Tone> = {
  low: "success",
  medium: "warning",
  high: "destructive",
};
const MAX_PATHS = 5;

export function RiskBadge({ risk }: { risk: Risk }) {
  return <Badge tone={TONES[risk.level]}>Risk: {risk.level}</Badge>;
}

/** What makes the change risky. */
export function RiskReasons({ risk }: { risk: Risk }) {
  const { rated } = risk;
  if (risk.reasons.length === 0 && rated === undefined) return null;
  return (
    <ul className="space-y-1 text-sm" aria-label="Why it is risky">
      {rated && (
        <li className="whitespace-pre-wrap break-words">
          An agent rated it {rated.level}: {rated.summary}
        </li>
      )}
      {risk.reasons.map(({ text, paths }) => (
        <li key={text} className="break-words">
          This {text}
          {paths.length > 0 && (
            <>
              :{" "}
              <span className="text-muted-foreground" title={paths.join("\n")}>
                {paths.slice(0, MAX_PATHS).join(", ")}
                {paths.length > MAX_PATHS && ` and ${paths.length - MAX_PATHS} more`}
              </span>
            </>
          )}
        </li>
      ))}
    </ul>
  );
}
