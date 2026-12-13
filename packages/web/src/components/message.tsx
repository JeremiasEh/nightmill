import type { ReactNode } from "react";
import { cn } from "../lib/utils.js";

/** Why something is missing from the page, in its place. */
export function Message({ error = false, children }: { error?: boolean; children: ReactNode }) {
  return (
    <p
      role={error ? "alert" : undefined}
      className={cn("py-6 text-sm", error ? "text-destructive" : "text-muted-foreground")}
    >
      {children}
    </p>
  );
}
