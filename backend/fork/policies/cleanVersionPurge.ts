// Optional file quarantine for clean versions. OFF by default and opt-in per
// apply. Files are MOVED (never deleted, never copied-then-deleted) into the
// quarantine folder the user configured, keeping their path below the library
// root so revert can move them straight back. A move that would cross
// filesystems, overwrite anything, or land outside the quarantine folder is
// refused.

import fs from "node:fs";
import path from "node:path";

export type QuarantineMove = { from: string; to: string };

const within = (root: string, target: string) => {
  const relative = path.relative(root, target);
  return relative !== "" && !relative.startsWith("..") && !path.isAbsolute(relative);
};

/** Where `filePath` goes inside `folder` (path below `libraryRoot`, else its last two parts). */
export function quarantineTarget(folder: string, filePath: string, libraryRoot: string | null) {
  const root = path.resolve(folder);
  const resolved = path.resolve(filePath);
  const relative =
    libraryRoot && within(path.resolve(libraryRoot), resolved)
      ? path.relative(path.resolve(libraryRoot), resolved)
      : path.join(path.basename(path.dirname(resolved)), path.basename(resolved));
  const target = path.join(root, relative);
  if (!within(root, target)) throw new Error(`Refusing quarantine target outside ${root}.`);
  return target;
}

/** Move one file into quarantine. Throws without touching anything when unsafe. */
export function moveIntoQuarantine(
  folder: string,
  filePath: string,
  libraryRoot: string | null,
): QuarantineMove {
  const root = path.resolve(folder);
  const from = path.resolve(filePath);
  if (within(root, from)) throw new Error("File is already in the quarantine folder.");
  if (!fs.existsSync(from)) throw new Error(`File not found: ${from}`);
  const to = quarantineTarget(root, from, libraryRoot);
  if (fs.existsSync(to)) throw new Error(`Refusing to overwrite ${to}.`);
  fs.mkdirSync(path.dirname(to), { recursive: true });
  try {
    fs.renameSync(from, to);
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "EXDEV")
      throw new Error(
        "Quarantine folder is on another filesystem; pick one on the same disk as the library.",
      );
    throw error;
  }
  return { from, to };
}

/** Move a quarantined file back. Refuses when its old place is taken again. */
export function restoreFromQuarantine(folder: string, move: QuarantineMove) {
  const root = path.resolve(folder);
  if (!within(root, path.resolve(move.to))) throw new Error("Not a quarantine path.");
  if (!fs.existsSync(move.to)) throw new Error(`Quarantined file is gone: ${move.to}`);
  if (fs.existsSync(move.from)) throw new Error(`Something is already at ${move.from}.`);
  fs.mkdirSync(path.dirname(move.from), { recursive: true });
  fs.renameSync(move.to, move.from);
}
