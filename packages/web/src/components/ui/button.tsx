import type { ComponentProps } from "react";
import { cn } from "../../lib/utils.js";

const VARIANTS = {
  default: "bg-accent text-accent-foreground hover:brightness-105",
  outline: "border bg-card hover:bg-muted",
  ghost: "hover:bg-muted",
  destructive: "bg-destructive text-primary-foreground hover:opacity-90",
};

/** For links that look like buttons. */
export const buttonClass = (variant: keyof typeof VARIANTS = "default", className?: string) =>
  cn(
    "inline-flex h-9 cursor-pointer items-center justify-center rounded-md px-3 font-medium text-sm",
    "disabled:pointer-events-none disabled:opacity-50",
    VARIANTS[variant],
    className,
  );

export function Button({
  className,
  variant,
  type = "button",
  ...props
}: ComponentProps<"button"> & { variant?: keyof typeof VARIANTS }) {
  return <button type={type} className={buttonClass(variant, className)} {...props} />;
}
