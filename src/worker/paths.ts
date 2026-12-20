import path from "node:path";
import { lstatSync, readlinkSync, realpathSync, unlinkSync, type Stats } from "node:fs";

/** Says why an agent may not change a path (relative to the working directory, `/`-separated), or nothing. */
export type WriteGuard = (relativePath: string) => string | undefined;

/**
 * Resolves symlinks in the part of the path that exists, so a link inside the
 * directory that points outside is caught even when the final file is missing.
 */
export function realish(resolved: string): string {
  let existing = resolved;
  const rest: string[] = [];
  for (;;) {
    try {
      return path.join(realpathSync(existing), ...rest);
    } catch {
      const parent = path.dirname(existing);
      if (parent === existing) return resolved;
      rest.unshift(path.basename(existing));
      existing = parent;
    }
  }
}

function isUnder(parent: string, child: string): boolean {
  const rel = path.relative(parent, child);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

/**
 * True when `target`, resolved against `root` with symlinks followed (`realish`), sits inside `root`
 * or inside one of `extraRoots` (each resolved the same way). `root` must already be a real path.
 * A `..` or a link that leads out of every root is refused.
 */
export function checkReadPath(root: string, extraRoots: readonly string[], target: string): boolean {
  if (target.includes("\0")) return false;
  const resolved = realish(path.resolve(root, target));
  return [root, ...extraRoots.map((extra) => realish(path.resolve(extra)))].some((dir) => isUnder(dir, resolved));
}

export type PathCheck ={ ok: true; resolved: string; relative: string } | { ok: false; message: string };

/**
 * The rules for an already resolved path: inside `root` (and not `root` itself), not `.git`
 * or under a `.git`, and not refused by `writeGuard`.
 */
function checkResolved(root: string, resolved: string, writeGuard?: WriteGuard): PathCheck {
  const rel = path.relative(root, resolved);
  if (rel === "" || rel.startsWith("..") || path.isAbsolute(rel)) {
    return { ok: false, message: "Only files inside the working directory can be written." };
  }
  const segments = rel.split(path.sep);
  if (segments.some((segment) => segment.toLowerCase() === ".git")) {
    return { ok: false, message: "The repository's git data cannot be written. The shipyard makes the commits." };
  }
  const relPosix = segments.join("/");
  let refusal: string | undefined;
  try {
    refusal = writeGuard?.(relPosix);
  } catch (error) {
    refusal = `The write could not be checked (${error instanceof Error ? error.message : String(error)}).`;
  }
  if (refusal) return { ok: false, message: `Writing here is not allowed: ${refusal}` };
  return { ok: true, resolved, relative: relPosix };
}

/**
 * The one check for every change an agent makes to a file (Write, Edit and the delete tool).
 * `root` must already be a real path. The target is resolved against `root` with symlinks
 * followed (`realish`), and then must be inside `root`, outside git data and allowed by `writeGuard`.
 */
export function checkWritePath(root: string, target: unknown, writeGuard: WriteGuard | undefined, toolName: string): PathCheck {
  if (typeof target !== "string" || target.trim() === "") {
    return { ok: false, message: `${toolName} needs a file path inside the working directory.` };
  }
  if (target.includes("\0")) return { ok: false, message: "That is not a valid file path." };
  return checkResolved(root, realish(path.resolve(root, target)), writeGuard);
}

export type DeleteResult = { deleted: boolean; message: string };

/**
 * Deletes one file inside `root`, after the same checks as a write. It refuses a missing path,
 * a directory and anything that is not a regular file or a symbolic link. For a link it removes
 * the link itself, and only when both the link and what it points to are inside `root` and allowed.
 * Nothing is deleted recursively and no pattern is expanded.
 */
export function deleteFile(root: string, target: unknown, writeGuard: WriteGuard | undefined, toolName = "delete_file"): DeleteResult {
  const check = checkWritePath(root, target, writeGuard, toolName);
  if (!check.ok) return { deleted: false, message: check.message };

  // The entry itself, with the directories above it resolved: for a link, the link and not what it points to.
  const lexical = path.resolve(root, target as string);
  const entry = path.join(realish(path.dirname(lexical)), path.basename(lexical));
  if (entry !== check.resolved) {
    const own = checkResolved(root, entry, writeGuard);
    if (!own.ok) return { deleted: false, message: own.message };
  }
  const shown = path.relative(root, entry).split(path.sep).join("/");

  let stats: Stats;
  try {
    stats = lstatSync(entry);
  } catch {
    return { deleted: false, message: `${shown} does not exist, so there is nothing to delete.` };
  }
  if (stats.isDirectory()) {
    return { deleted: false, message: `${shown} is a directory. Only single files can be deleted.` };
  }
  if (stats.isSymbolicLink()) {
    let pointsTo: string;
    try {
      pointsTo = realish(path.resolve(path.dirname(entry), readlinkSync(entry)));
    } catch {
      return { deleted: false, message: `${shown} is a symbolic link that could not be read, so it was not deleted.` };
    }
    const rel = path.relative(root, pointsTo);
    if (rel === "" || rel.startsWith("..") || path.isAbsolute(rel)) {
      return { deleted: false, message: `${shown} is a symbolic link that points outside the working directory, so it cannot be deleted.` };
    }
  } else if (!stats.isFile()) {
    return { deleted: false, message: `${shown} is not a regular file, so it cannot be deleted.` };
  }
  try {
    unlinkSync(entry);
  } catch (error) {
    return { deleted: false, message: `${shown} could not be deleted (${error instanceof Error ? error.message : String(error)}).` };
  }
  return { deleted: true, message: `Deleted ${shown}.` };
}
