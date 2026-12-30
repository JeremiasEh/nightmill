import type { Changes, FileChange } from "@nightmill/server/api";
import { type FormEvent, Fragment, type ReactNode, useId, useState } from "react";
import type { LineComment } from "../lib/api.js";
import type { Drafts } from "../lib/use-drafts.js";
import { cn } from "../lib/utils.js";
import { RiskBadge } from "./risk.js";
import { Badge } from "./ui/badge.js";
import { Button } from "./ui/button.js";
import { Card } from "./ui/card.js";
import { Textarea } from "./ui/textarea.js";

type Feedback = NonNullable<Changes["review"]>["feedback"][number];

const INVISIBLE = /[­​-‏‪-‮⁠-⁩﻿]/g;
/** Characters that would hide or turn around what stands next to them. */
const visible = (text: string) =>
  text.replace(
    INVISIBLE,
    (found) => `⟨U+${found.charCodeAt(0).toString(16).toUpperCase().padStart(4, "0")}⟩`,
  );

const ROW = { same: "", added: "bg-success/12", deleted: "bg-destructive/12" };
const SIGN = { same: " ", added: "+", deleted: "-" };

/** A file of a change, with what the agent review and the person in front of it say. */
/** The id of a file's diff on the page, for the list of files to lead to. */
export const fileAnchor = (path: string) => `file-${encodeURIComponent(path)}`;

export function FileDiff({
  file,
  remarks,
  drafts,
}: {
  file: FileChange;
  /** Of the agent review, about this file. */
  remarks: readonly Feedback[];
  /** Without them, nobody can comment here. */
  drafts: Drafts | undefined;
}) {
  const { path, from, added, deleted, removed, risks, notes, binary, quiet, hunks, cut } = file;
  const [open, setOpen] = useState(quiet === null);
  /** The line someone is commenting on; 0 is the file as a whole. */
  const [writing, setWriting] = useState<number | null>(null);
  const id = useId();
  const mine = drafts?.drafts.filter((draft) => draft.path === path) ?? [];
  const lines = new Set(hunks.flatMap((hunk) => hunk.lines.map((line) => line.new)));
  const isGeneral = ({ line }: { line?: number }) => line === undefined || !lines.has(line);
  const [worst] = risks;

  const form = (line: number) =>
    drafts &&
    writing === line && (
      <CommentForm
        label={line === 0 ? `Comment on ${path}` : `Comment on line ${line}`}
        onClose={() => setWriting(null)}
        onAdd={(body) => {
          drafts.add({ path, ...(line > 0 && { line }), body });
          setWriting(null);
        }}
      />
    );
  const thread = (said: readonly Feedback[], own: readonly LineComment[]) => (
    <>
      {said.map((remark) => (
        <Remark key={`${remark.line} ${remark.body}`} by="Agent review" line={remark.line}>
          {remark.body}
        </Remark>
      ))}
      {own.map((draft, index) => (
        <Remark
          // biome-ignore lint/suspicious/noArrayIndexKey: two may say the same
          key={index}
          by="You, not sent yet"
          line={draft.line}
          action={
            <Button variant="ghost" onClick={() => drafts?.remove(draft)}>
              Remove
            </Button>
          }
        >
          {draft.body}
        </Remark>
      ))}
    </>
  );
  const general = [remarks.filter(isGeneral), mine.filter(isGeneral)] as const;

  return (
    <Card id={fileAnchor(path)} tabIndex={-1} className="scroll-mt-4 overflow-hidden outline-none">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 border-b bg-muted/50 px-3 py-2 text-sm">
        <h3 className="min-w-0 font-mono text-xs">
          <button
            type="button"
            aria-expanded={open}
            aria-controls={id}
            onClick={() => setOpen(!open)}
            className="cursor-pointer break-all text-left hover:underline"
          >
            <svg
              aria-hidden="true"
              viewBox="0 0 8 8"
              className={cn("mr-1.5 inline size-2 fill-current", open && "rotate-90")}
            >
              <path d="M2 0l5 4-5 4z" />
            </svg>
            {visible(path)}
          </button>
        </h3>
        <span className="text-xs tabular-nums">
          <span className="text-success">+{added}</span>{" "}
          <span className="text-destructive">−{deleted}</span>
        </span>
        {worst && <RiskBadge risk={{ level: worst.level, reasons: [] }} />}
        {removed && <Badge>Deleted</Badge>}
        {quiet && <Badge>{quiet}</Badge>}
        {remarks.length + mine.length > 0 && (
          <Badge tone="info">
            {remarks.length + mine.length === 1
              ? "1 comment"
              : `${remarks.length + mine.length} comments`}
          </Badge>
        )}
        {drafts && (
          <Button
            variant="ghost"
            className="ml-auto h-7"
            disabled={drafts.full}
            onClick={() => {
              setOpen(true);
              setWriting(0);
            }}
          >
            Comment on file
          </Button>
        )}
      </div>
      {open && (
        <div id={id}>
          {(risks.length > 0 || notes.length > 0 || from !== null) && (
            <ul className="space-y-1 border-b px-3 py-2 text-sm">
              {risks.map(({ text }) => (
                <li key={text}>This {text}.</li>
              ))}
              {notes.map((note) => (
                <li key={note} className="text-warning">
                  It {note}.
                </li>
              ))}
              {from !== null && <li className="break-all">It was {visible(from)} before.</li>}
            </ul>
          )}
          {thread(...general)}
          {form(0)}
          {hunks.length > 0 && (
            // On a phone, long lines scroll sideways instead of breaking inside words.
            <div className="relative overflow-x-auto">
              <table className="w-full table-fixed border-collapse font-mono text-xs leading-5 max-sm:w-max max-sm:min-w-full max-sm:table-auto">
                <caption className="sr-only">Changes in {path}</caption>
                <colgroup>
                  <col className="w-12" />
                  <col className="w-12" />
                  <col />
                </colgroup>
                <tbody>
                  {hunks.map((hunk) => {
                    const first = hunk.lines[0];
                    return (
                      <Fragment key={`${first?.old} ${first?.new}`}>
                        <tr className="bg-muted text-muted-foreground">
                          <td colSpan={3} className="break-all px-3 py-0.5">
                            … {visible(hunk.title)}
                          </td>
                        </tr>
                        {hunk.lines.map((line) => {
                          const number = line.new;
                          const said = remarks.filter((remark) => remark.line === number);
                          const own = mine.filter((draft) => draft.line === number);
                          const more =
                            number !== undefined &&
                            (said.length + own.length > 0 || writing === number);
                          return (
                            <Fragment key={`${line.old} ${line.new}`}>
                              <tr className={ROW[line.kind]}>
                                <td className="select-none px-2 text-right align-top text-muted-foreground">
                                  {line.old}
                                </td>
                                <td className="select-none px-2 text-right align-top text-muted-foreground">
                                  {drafts && !drafts.full && number !== undefined ? (
                                    <button
                                      type="button"
                                      // Hundreds of stops would be in the way; the file has a button, too.
                                      tabIndex={-1}
                                      aria-label={`Comment on line ${number}`}
                                      onClick={() => setWriting(number)}
                                      className="cursor-pointer hover:text-primary hover:underline"
                                    >
                                      {number}
                                    </button>
                                  ) : (
                                    number
                                  )}
                                </td>
                                <td className="whitespace-pre-wrap break-all pr-3 align-top max-sm:whitespace-pre max-sm:break-normal">
                                  <span className="select-none text-muted-foreground">
                                    {SIGN[line.kind]}{" "}
                                  </span>
                                  {visible(line.text)}
                                </td>
                              </tr>
                              {more && (
                                <tr>
                                  <td colSpan={3} className="font-sans">
                                    {thread(said, own)}
                                    {form(number)}
                                  </td>
                                </tr>
                              )}
                            </Fragment>
                          );
                        })}
                      </Fragment>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
          {binary && <Note>Not a text file. Look at it in the pull request.</Note>}
          {cut > 0 && <Note>{cut} more lines are not shown here. See the pull request.</Note>}
          {!binary && cut === 0 && hunks.length === 0 && <Note>No line has changed.</Note>}
        </div>
      )}
    </Card>
  );
}

const Note = ({ children }: { children: ReactNode }) => (
  <p className="px-3 py-2 text-muted-foreground text-sm">{children}</p>
);

function Remark({
  by,
  line,
  action,
  children,
}: {
  by: string;
  line?: number | undefined;
  action?: ReactNode;
  children: string;
}) {
  return (
    <div className="flex items-start justify-between gap-3 border-info border-y border-l-4 bg-card px-3 py-2 text-sm">
      <div className="min-w-0">
        <p className="text-muted-foreground text-xs">
          {by}
          {line !== undefined && `, line ${line}`}
        </p>
        <p className="whitespace-pre-wrap break-words">{children}</p>
      </div>
      {action}
    </div>
  );
}

function CommentForm({
  label,
  onAdd,
  onClose,
}: {
  label: string;
  onAdd: (body: string) => void;
  onClose: () => void;
}) {
  const [body, setBody] = useState("");
  const id = useId();
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (body.trim() !== "") onAdd(body.trim());
  };
  return (
    <form onSubmit={submit} className="space-y-2 border-y bg-card p-3 text-sm">
      <label htmlFor={id} className="block break-all font-medium">
        {label}
      </label>
      <Textarea
        id={id}
        value={body}
        onChange={({ target }) => setBody(target.value)}
        maxLength={4000}
        autoFocus
        required
      />
      <div className="flex gap-2">
        <Button type="submit" disabled={body.trim() === ""}>
          Add comment
        </Button>
        <Button variant="outline" onClick={onClose}>
          Back
        </Button>
      </div>
    </form>
  );
}
