import { useState } from "react";
import type { LineComment } from "./api.js";

const MAX = 50;

const isComment = (value: unknown): value is LineComment => {
  const { path, line, body } = (value ?? {}) as Partial<LineComment>;
  const fits = line === undefined || Number.isInteger(line);
  return typeof path === "string" && typeof body === "string" && fits;
};

function read(key: string): LineComment[] {
  try {
    const stored: unknown = JSON.parse(sessionStorage.getItem(key) ?? "[]");
    return Array.isArray(stored) ? stored.filter(isComment) : [];
  } catch {
    return [];
  }
}

/** Comments that are not sent yet. They survive a reload, and belong to one state of the work. */
export function useDrafts(ticketId: string, sha: string) {
  const key = `nightmill.review.${ticketId}.${sha}`;
  const [drafts, setDrafts] = useState(() => read(key));
  const change = (next: LineComment[]) => {
    setDrafts(next);
    try {
      if (next.length === 0) sessionStorage.removeItem(key);
      else sessionStorage.setItem(key, JSON.stringify(next));
    } catch {
      // Full or forbidden: they are still on the page.
    }
  };
  return {
    drafts,
    full: drafts.length >= MAX,
    add: (comment: LineComment) => change([...drafts, comment]),
    remove: (comment: LineComment) => change(drafts.filter((other) => other !== comment)),
    clear: () => change([]),
  };
}
export type Drafts = ReturnType<typeof useDrafts>;
