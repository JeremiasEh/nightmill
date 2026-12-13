import type { ComponentProps } from "react";
import { cn } from "../../lib/utils.js";

export function Textarea({ className, ...props }: ComponentProps<"textarea">) {
  return (
    <textarea
      className={cn("min-h-24 w-full rounded-md border bg-background px-3 py-2 text-sm", className)}
      {...props}
    />
  );
}
