import type { ComponentProps } from "react";
import { cn } from "../../lib/utils.js";

const TONES = {
  neutral: "text-muted-foreground",
  info: "text-info",
  warning: "text-warning",
  success: "text-success",
  destructive: "text-destructive",
};
export type Tone = keyof typeof TONES;

export function Badge({
  className,
  tone = "neutral",
  ...props
}: ComponentProps<"span"> & { tone?: Tone }) {
  return (
    <span
      className={cn(
        "inline-flex shrink-0 items-center rounded-full border border-current/30 bg-current/8 px-2 py-0.5 font-medium text-xs",
        TONES[tone],
        className,
      )}
      {...props}
    />
  );
}
