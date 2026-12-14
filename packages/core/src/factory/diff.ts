/**
 * Prepares a diff for the person who reviews it: takes it apart, and says
 * which files are most likely not worth a look. Fixed rules again, and only
 * from what the change itself cannot claim: an agent that calls its new file
 * generated does not get it out of sight.
 */
import { type ChangedFile, isLockFile } from "./risk.js";

export interface DiffLine {
  kind: "same" | "added" | "deleted";
  /** Its number before and after the change. */
  old?: number;
  new?: number;
  text: string;
}

export interface DiffHunk {
  /** The function or section it is in, as far as git can tell. */
  title: string;
  lines: DiffLine[];
}

export interface FilePatch {
  /** What the lines do not show, such as `is a symbolic link now`. */
  notes: string[];
  binary: boolean;
  hunks: DiffHunk[];
}

/** They can make code look different from what it does. */
const INVISIBLE = /[­​-‏‪-‮⁠-⁩﻿]/;
const MODES: Record<string, string> = {
  "100644": "is an ordinary file now",
  "100755": "is executable now",
  "120000": "is a symbolic link now",
  "160000": "is a submodule now",
};

function parseFile(lines: readonly string[]): FilePatch {
  const patch: FilePatch = { notes: [], binary: false, hunks: [] };
  let hunk: DiffHunk | undefined;
  let before = 0;
  let after = 0;
  for (const line of lines) {
    const start = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@ ?(.*)$/s.exec(line);
    if (start !== null) {
      before = Number(start[1]);
      after = Number(start[2]);
      hunk = { title: start[3] ?? "", lines: [] };
      patch.hunks.push(hunk);
      continue;
    }
    if (hunk === undefined) {
      const mode = /^new (file )?mode (\d+)$/.exec(line);
      // That a file is new and an ordinary one is no news.
      if (mode !== null && !(mode[1] && mode[2] === "100644")) {
        patch.notes.push(MODES[mode[2] as string] ?? `has the mode ${mode[2]} now`);
      }
      if (line.startsWith("Binary files ")) patch.binary = true;
      continue;
    }
    const text = line.slice(1);
    if (line[0] === "+") hunk.lines.push({ kind: "added", new: after++, text });
    else if (line[0] === "-") hunk.lines.push({ kind: "deleted", old: before++, text });
    else if (line[0] === " ") hunk.lines.push({ kind: "same", old: before++, new: after++, text });
  }
  const invisible = patch.hunks.some(({ lines: all }) =>
    all.some(({ kind, text }) => kind === "added" && INVISIBLE.test(text)),
  );
  if (invisible) patch.notes.push("has invisible characters in new lines");
  return patch;
}

/** The files of what `git diff` prints, in its order. */
export function parsePatch(text: string): FilePatch[] {
  const files: string[][] = [];
  for (const line of text.split("\n")) {
    // Lines of a file's content never start like this: they have a sign in front.
    if (line.startsWith("diff --git ")) files.push([]);
    else files.at(-1)?.push(line);
  }
  return files.map(parseFile);
}

const SNAPSHOT = /(^|\/)__snapshots__\/|\.snap$/;
/** Spaces at the start of a line mean something there. */
const INDENTED =
  /(^|\/)makefile$|\.(py|pyi|ya?ml|mk|coffee|fs|fsx|nim|haml|slim|pug|sass|styl|gd|hs|elm|md|rst)$/i;

/** A part of the file as it was or is, without the spaces around lines and without empty ones. */
const squeezed = ({ lines }: DiffHunk, without: DiffLine["kind"]) =>
  lines
    .filter(({ kind }) => kind !== without)
    .map(({ text }) => text.replace(/^[ \t\r]+|[ \t\r]+$/g, ""))
    .filter((text) => text !== "")
    .join("\n");

/**
 * Why a file can stay collapsed at first; undefined if it has to be seen.
 * `generated`: it said so before this change already.
 */
export function quietReason(
  file: ChangedFile,
  patch: FilePatch,
  { highRisk, generated }: { highRisk: boolean; generated: boolean },
): string | undefined {
  if (highRisk || patch.binary || patch.notes.length > 0) return undefined;
  if (isLockFile(file.path)) return "Lock file";
  if (SNAPSHOT.test(file.path)) return "Snapshot of a test";
  if (generated && !file.removed) return "Generated, as it was before";
  if (file.added + file.deleted === 0) return file.from ? "Moved, not changed" : undefined;
  const paths = [file.path, file.from ?? file.path];
  if (
    !file.removed &&
    !paths.some((path) => INDENTED.test(path)) &&
    // Part by part and with the lines around, so that a line that moved counts.
    patch.hunks.every((hunk) => squeezed(hunk, "added") === squeezed(hunk, "deleted"))
  ) {
    return "Only spaces around lines, or empty lines";
  }
  return undefined;
}

/** Whether a file says that a program writes it. */
export const saysGenerated = (text: string) =>
  /@generated\b|\bDO NOT EDIT\b/i.test(text.slice(0, 2000));
