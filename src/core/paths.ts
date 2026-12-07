/**
 * How repo paths map to code areas and tiers. This is a policy rule, so it lives in
 * the core: the MCP layer, the build job and the worker's write gate all use it.
 */
import nodePath from "node:path";
import type { ChangedFile, CodeArea, Policy, Tier } from "./types.js";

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

/** Classifies the paths of a change against the policy. */
export function classifyPaths(
  policy: Policy,
  paths: { path: string; status: ChangedFile["status"] }[],
): ChangedFile[] {
  return paths.map((entry) => ({ ...entry, ...governingTier(policy, entry.path) }));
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
