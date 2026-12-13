import type { LogEntry } from "@nightmill/server/api";
import { useEffect, useState } from "react";
import { ApiError, getRunLog } from "./api.js";

const POLL_MS = 2000;

/** The entry with its number in the log, which does not change while the log grows. */
export type NumberedEntry = LogEntry & { key: number };

export interface RunLogState {
  entries: NumberedEntry[];
  /** `loading` until the end of what there is so far was read. */
  status: "loading" | "live" | "ended" | "deleted" | "failed";
  /** Why the last request failed; it is tried again unless `status` is `failed`. */
  error: string | null;
}

const EMPTY: RunLogState = { entries: [], status: "loading", error: null };

/** Reads a run's log and follows it until the run is over. */
export function useRunLog(runId: string, onUnauthorized: () => void): RunLogState {
  const [state, setState] = useState(EMPTY);

  useEffect(() => {
    const abort = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let position = 0;
    let count = 0;
    setState(EMPTY);

    const read = async () => {
      try {
        const part = await getRunLog(runId, position, abort.signal);
        if (abort.signal.aborted) return;
        // The log was started again: what was read before is void.
        const anew = part.start !== position;
        if (anew) count = 0;
        const added = part.entries.map((entry) => ({ ...entry, key: count++ }));
        position = part.next;
        const status = part.deleted
          ? "deleted"
          : part.more
            ? "loading"
            : part.ended
              ? "ended"
              : "live";
        setState((before) => ({
          entries: anew ? added : added.length > 0 ? [...before.entries, ...added] : before.entries,
          status,
          error: null,
        }));
        if (status === "loading") return read();
        if (status === "live") timer = setTimeout(read, POLL_MS);
      } catch (error) {
        if (abort.signal.aborted) return;
        const status = error instanceof ApiError ? error.status : 0;
        if (status === 401) return onUnauthorized();
        const message = error instanceof Error ? error.message : String(error);
        const final = status >= 400 && status < 500;
        setState((before) => ({
          ...before,
          error: message,
          status: final ? "failed" : before.status,
        }));
        if (!final) timer = setTimeout(read, POLL_MS);
      }
    };
    void read();
    return () => {
      abort.abort();
      clearTimeout(timer);
    };
  }, [runId, onUnauthorized]);

  return state;
}
