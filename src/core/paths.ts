/**
 * How repo paths map to code areas and tiers. This is a policy rule, so it lives in
 * the core: the MCP layer, the build job and the worker's write gate all use it.
 */
import nodePath from "node:path";
import { RESTRICTIVENESS, type ChangedFile, type CodeArea, type Policy, type Tier } from "./types.js";

function globToRegExp(glob: string): RegExp {
  let source = "";
  for (let i = 0; i < glob.length; i++) {
    const ch = glob[i]!;
    if (ch === "*") {
      if (glob[i + 1] === "*") {
        i++;
        if (glob[i + 1] === "/") {
          i++;
          source += "(?:.*/)?";
        } else {
          source += ".*";
        }
      } else {
        source += "[^/]*";
      }
    } else if (ch === "?") {
      source += "[^/]";
    } else {
      source += ch.replace(/[.+^${}()|[\]\\]/g, "\\$&");
    }
  }
  // A pattern also covers everything beneath what it matches.
  return new RegExp(`^${source}(?:/.*)?$`);
}

function normalizePath(p: string): string {
  return p.trim().replace(/\\/g, "/").replace(/^\.\//, "").replace(/^\/+/, "").replace(/\/+$/, "");
}

/**
 * A repo path with `.` and `..` segments resolved. Undefined when the path
 * escapes the repository, or names nothing inside it.
 */
function resolveRepoPath(p: string): string | undefined {
  const cleaned = normalizePath(p);
  if (cleaned === "") return undefined;
  const resolved = nodePath.posix.normalize(cleaned).replace(/\/+$/, "");
  if (resolved === "" || resolved === "." || resolved === ".." || resolved.startsWith("../")) return undefined;
  return resolved;
}

/** How specific a pattern is: the number of literal characters in it. */
function specificity(pattern: string): number {
  return pattern.replace(/[*?]/g, "").length;
}

/**
 * The code area a repo path falls in. When several areas match, the one with
 * the most specific matching pattern wins.
 */
export function matchArea(areas: CodeArea[], repoPath: string): { area: CodeArea; pattern: string } | undefined {
  const target = resolveRepoPath(repoPath);
  if (target === undefined) return undefined;
  let best: { area: CodeArea; pattern: string; score: number } | undefined;
  for (const area of areas) {
    for (const raw of area.paths) {
      const pattern = normalizePath(raw);
      if (pattern === "") continue;
      if (!globToRegExp(pattern).test(target)) continue;
      const score = specificity(pattern);
      if (!best || score > best.score) best = { area, pattern: raw, score };
    }
  }
  return best && { area: best.area, pattern: best.pattern };
}

/** The area and tier that govern one path. A path in no area is governed as tier 3. */
export function governingTier(policy: Policy, repoPath: string): { areaId: string | null; tier: Tier } {
  const match = matchArea(policy.codeAreas, repoPath);
  return match ? { areaId: match.area.id, tier: match.area.tierInEffect } : { areaId: null, tier: 3 };
}

/**
 * The area and tier new paths in no area inherit: the strictest among the spec's named areas
 * (those in the policy) and the areas of the modified and deleted paths that are in an area. On a
 * tie the first named area wins, then the first modified path. A modified or deleted path in no area
 * is not a source; it stays governed as tier 3 by itself. None when there is no source, or when the
 * strictest is tier 0.
 */
function inheritedSource(
  policy: Policy,
  governed: { status: ChangedFile["status"]; areaId: string | null; tier: Tier }[],
  specAreaIds: readonly string[],
): { areaId: string; tier: Tier } | undefined {
  const sources: { areaId: string; tier: Tier }[] = [];
  for (const id of specAreaIds) {
    const area = policy.codeAreas.find((entry) => entry.id === id);
    if (area) sources.push({ areaId: area.id, tier: area.tierInEffect });
  }
  for (const file of governed) {
    if (file.status !== "modified" && file.status !== "deleted") continue;
    if (file.areaId === null) continue;
    sources.push({ areaId: file.areaId, tier: file.tier });
  }
  let strictest = sources[0];
  for (const source of sources) if (RESTRICTIVENESS[source.tier] > RESTRICTIVENESS[strictest!.tier]) strictest = source;
  // Tier 0 handling stays as it was: such a path remains in no area, at tier 3.
  if (!strictest || strictest.tier === 0) return undefined;
  return strictest;
}

/**
 * Classifies the paths of a change against the policy. The caller passes the whole change: an
 * added or renamed path in no area takes the tier of the rest of the change (see
 * `inheritedSource`), and is then marked `inherited`.
 */
export function classifyPaths(
  policy: Policy,
  paths: { path: string; status: ChangedFile["status"] }[],
  specAreaIds: readonly string[] = [],
): ChangedFile[] {
  const governed = paths.map((entry) => ({ path: entry.path, status: entry.status, ...governingTier(policy, entry.path) }));
  const source = inheritedSource(policy, governed, specAreaIds);
  return governed.map((file) =>
    source && file.areaId === null && (file.status === "added" || file.status === "renamed") && resolveRepoPath(file.path) !== undefined
      ? { ...file, ...source, inherited: true }
      : file,
  );
}

/**
 * Why an agent may not write to this path during a build, or undefined when it may.
 * Tier 0 areas are observe-only. Every other path is writable; its tier decides who reviews.
 */
export function writeRefusal(policy: Policy, repoPath: string): string | undefined {
  const { areaId, tier } = governingTier(policy, repoPath);
  if (tier === 0) return `"${repoPath}" is in the area "${areaId}", which is tier 0 (observe only).`;
  return undefined;
}
