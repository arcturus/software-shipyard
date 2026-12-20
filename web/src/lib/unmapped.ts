import type { UnmappedFile, UnmappedFiles } from "../../../src/core/types";

/** What the "Files in no area" section shows: nothing to map, the whole list, or the first part of it. */
export type UnmappedState = "none" | "some" | "over-limit";

export function unmappedState(list: UnmappedFiles): UnmappedState {
  if (list.total === 0) return "none";
  return list.total > list.files.length ? "over-limit" : "some";
}

/** The files by folder, in the order the folders first appear. Files at the root are in the folder "". */
export function groupByFolder(files: UnmappedFile[]): { folder: string; files: UnmappedFile[] }[] {
  const groups = new Map<string, UnmappedFile[]>();
  for (const file of files) {
    const slash = file.path.lastIndexOf("/");
    const folder = slash === -1 ? "" : file.path.slice(0, slash);
    groups.set(folder, [...(groups.get(folder) ?? []), file]);
  }
  return [...groups].map(([folder, list]) => ({ folder, files: list }));
}

/** False for a name with `*` or `?`: an area's paths would read it as a glob. */
export function canAddExactly(path: string): boolean {
  return !/[*?]/.test(path);
}

/** The paths to send for an area: its existing paths, then the added exact paths it does not have yet. */
export function pathsToSend(existing: string[], added: string[]): string[] {
  return [...new Set([...existing, ...added.filter(canAddExactly)])];
}
