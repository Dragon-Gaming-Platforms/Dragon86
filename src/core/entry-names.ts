/**
 * Renaming and restoring without silently replacing anything.
 *
 * ZenFS's `rename` follows POSIX: it overwrites whatever already sits at the
 * destination, with no warning. Every "Rename" and "Restore" goes through
 * here so that a name collision is either confirmed by the user or resolved
 * with a new name — never a quiet overwrite.
 *
 * Kept free of DOM imports so Node can test it (tools/test-entry-names.mjs);
 * the caller passes the confirmation dialog in.
 */

import { fs } from "@zenfs/core";

/** Why `name` cannot be a file or folder name here, or null when it can. */
export function entryNameProblem(name: string): string | null {
  if (!name || name === "." || name === "..") return "that name is reserved";
  if (name.includes("/") || name.includes("\\")) return "a name cannot contain / or \\";
  if (name.includes("\0")) return "a name cannot contain a NUL character";
  return null;
}

async function exists(path: string): Promise<boolean> {
  try {
    await fs.promises.stat(path);
    return true;
  } catch {
    return false;
  }
}

/**
 * A path in the same folder as `path` that nothing occupies yet:
 * `notes.txt` → `notes (2).txt` → `notes (3).txt`. Used when a restore would
 * otherwise overwrite a file that now sits at the original location.
 */
export async function freeSiblingPath(path: string): Promise<string> {
  if (!(await exists(path))) return path;
  const slash = path.lastIndexOf("/");
  const dir = slash <= 0 ? "/" : path.slice(0, slash);
  const base = path.slice(slash + 1);
  const dot = base.lastIndexOf(".");
  const stem = dot > 0 ? base.slice(0, dot) : base;
  const ext = dot > 0 ? base.slice(dot) : "";
  const join = (name: string) => (dir === "/" ? `/${name}` : `${dir}/${name}`);
  for (let n = 2; n < 999; n++) {
    const candidate = join(`${stem} (${n})${ext}`);
    if (!(await exists(candidate))) return candidate;
  }
  return join(`${stem}-${Date.now()}${ext}`);
}

export type RenameOutcome =
  | { ok: true; to: string }
  | { ok: false; message: string };

/**
 * Rename `from` to `name` inside `dir`.
 *
 * - An invalid name is refused with the reason.
 * - A folder already called `name` is refused: it is never replaced.
 * - A file already called `name` is replaced only if `confirmReplace` says so.
 */
export async function renameEntry(
  from: string,
  dir: string,
  name: string,
  confirmReplace: (name: string) => Promise<boolean>,
): Promise<RenameOutcome> {
  const problem = entryNameProblem(name);
  if (problem) return { ok: false, message: `Cannot rename: ${problem}.` };
  const to = dir === "/" ? `/${name}` : `${dir.replace(/\/$/, "")}/${name}`;
  if (to === from) return { ok: false, message: "Nothing to rename." };
  if (await exists(to)) {
    const st = await fs.promises.stat(to);
    if (st.isDirectory()) return { ok: false, message: `A folder named "${name}" is already here, so nothing was renamed.` };
    if (!(await confirmReplace(name))) return { ok: false, message: "Rename cancelled; nothing was replaced." };
  }
  await fs.promises.rename(from, to);
  return { ok: true, to };
}
