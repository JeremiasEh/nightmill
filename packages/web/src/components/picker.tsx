import type { ReactNode } from "react";
import { cn } from "../lib/utils.js";
import { BrandMark } from "./brand.js";
import { Badge } from "./ui/badge.js";

export interface PickerOption<T extends string> {
  id: T;
  title: string;
  /** One line on what it is. */
  text: string;
  brand?: string | undefined;
  initials?: string | undefined;
  /** Why it cannot be chosen, if it cannot. */
  blocked?: string | undefined;
  /** Already set up: shown, not chosen again. */
  done?: boolean | undefined;
}

/**
 * Cards to choose products from, one or several, before their forms show:
 * what to fill in follows from what was chosen.
 */
export function Picker<T extends string>({
  legend,
  options,
  chosen,
  multiple = true,
  onChange,
  footer,
}: {
  legend: string;
  options: readonly PickerOption<T>[];
  chosen: readonly T[];
  multiple?: boolean;
  onChange: (chosen: T[]) => void;
  footer?: ReactNode;
}) {
  const toggle = (id: T) => {
    if (!multiple) return onChange(chosen.includes(id) ? [] : [id]);
    onChange(chosen.includes(id) ? chosen.filter((each) => each !== id) : [...chosen, id]);
  };
  return (
    <fieldset className="space-y-2">
      <legend className="mb-2 font-medium">{legend}</legend>
      <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
        {options.map((option) => {
          const on = chosen.includes(option.id);
          const blocked = option.blocked !== undefined;
          return (
            <button
              key={option.id}
              type="button"
              aria-pressed={on}
              disabled={blocked}
              onClick={() => toggle(option.id)}
              className={cn(
                "flex min-w-0 items-start gap-3 rounded-md border p-3 text-left hover:bg-muted disabled:cursor-not-allowed disabled:opacity-60 disabled:hover:bg-transparent",
                on && "border-primary bg-primary/5 ring-1 ring-primary",
              )}
            >
              <BrandMark brand={option.brand} initials={option.initials} className="mt-0.5" />
              <span className="min-w-0">
                <span className="flex flex-wrap items-center gap-2 font-medium">
                  {option.title}
                  {option.done && <Badge tone="success">set up</Badge>}
                </span>
                {/* Long addresses, such as a storage's, break anywhere rather than overflow. */}
                <span className="block text-muted-foreground text-xs [overflow-wrap:anywhere]">
                  {option.blocked ?? option.text}
                </span>
              </span>
            </button>
          );
        })}
      </div>
      {footer}
    </fieldset>
  );
}
