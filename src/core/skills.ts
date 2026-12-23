import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { parse as parseYaml } from "yaml";
import type { InstalledSkill } from "./types.js";

/** A skill name that is safe as a folder name and in a `plugin:skill` reference. */
export const SKILL_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;

/** An installed skill and the folder that holds its `SKILL.md`. */
export interface SkillFolder extends InstalledSkill {
  dir: string;
}

/**
 * The skills installed for Claude under `claudeDir` (normally `~/.claude`): each folder with a
 * readable `SKILL.md` in `skills/`, source `user`, and in the `skills/` folder of each plugin listed
 * in `plugins/installed_plugins.json`, source the plugin's identifier there. A skill's name is the
 * `name` in its front matter, or its folder name; one that is not a plain name is left out.
 */
export function findSkills(claudeDir: string): SkillFolder[] {
  const found = skillsIn(path.join(claudeDir, "skills"), "user");
  for (const [id, installPath] of installedPlugins(claudeDir)) found.push(...skillsIn(path.join(installPath, "skills"), id));
  return found;
}

/** Plugin identifier and install folder of each installed plugin. Nothing when the file is missing or unreadable. */
function installedPlugins(claudeDir: string): [string, string][] {
  let data: unknown;
  try {
    data = JSON.parse(fs.readFileSync(path.join(claudeDir, "plugins", "installed_plugins.json"), "utf8"));
  } catch {
    return [];
  }
  const plugins = (data as { plugins?: unknown } | null)?.plugins;
  if (!plugins || typeof plugins !== "object" || Array.isArray(plugins)) return [];
  const result: [string, string][] = [];
  for (const [id, value] of Object.entries(plugins)) {
    // Version 2 of the file lists one install per scope; version 1 has a single object.
    const installs = (Array.isArray(value) ? value : [value]) as { installPath?: unknown; scope?: unknown }[];
    const install = installs.find((entry) => entry?.scope === "user") ?? installs[0];
    if (typeof install?.installPath === "string" && path.isAbsolute(install.installPath)) result.push([id, install.installPath]);
  }
  return result;
}

function skillsIn(dir: string, source: string): SkillFolder[] {
  let entries: string[];
  try {
    entries = fs.readdirSync(dir).sort();
  } catch {
    return [];
  }
  const found: SkillFolder[] = [];
  for (const entry of entries) {
    const skillDir = path.join(dir, entry);
    let text: string;
    try {
      text = fs.readFileSync(path.join(skillDir, "SKILL.md"), "utf8");
    } catch {
      continue;
    }
    const meta = frontMatter(text);
    const name = typeof meta["name"] === "string" && meta["name"].trim() ? meta["name"].trim() : entry;
    if (!SKILL_NAME.test(name)) continue;
    const description = typeof meta["description"] === "string" ? meta["description"].trim() : "";
    const body = skillBody(text);
    found.push({ name, description, source, dir: skillDir, size: body.length, refs: skillRefs(body) });
  }
  return found;
}

/** A `SKILL.md` text without its front matter, trimmed: what an always-loaded skill puts into a prompt. */
export function skillBody(text: string): string {
  return text.replace(/^---\r?\n[\s\S]*?\r?\n---\r?(?:\n|$)/, "").trim();
}

/**
 * The skill names a skill's text points to, in order of first appearance: each name in backticks, and
 * the first name-shaped word after `→` or `->` inside a fenced code block. Names only in prose are not counted.
 */
export function skillRefs(body: string): string[] {
  const refs = new Set<string>();
  for (const [, name] of body.matchAll(/`([^`\n]+)`/g)) if (SKILL_NAME.test(name!)) refs.add(name!);
  for (const [, block] of body.matchAll(/^[ \t]*```[^\n]*\n([\s\S]*?)^[ \t]*```/gm)) {
    for (const [, name] of block!.matchAll(/(?:→|->)\s*([A-Za-z0-9][A-Za-z0-9._-]*)/g)) refs.add(name!);
  }
  return [...refs];
}

function frontMatter(text: string): Record<string, unknown> {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?(?:\n|$)/.exec(text);
  if (!match) return {};
  try {
    const meta: unknown = parseYaml(match[1]!);
    return meta && typeof meta === "object" && !Array.isArray(meta) ? (meta as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

function isInside(root: string, target: string): boolean {
  const rel = path.relative(root, target);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

/**
 * Copies a skill's folder to `target`. A symlink that resolves inside the skill's folder is
 * recreated as a relative link; one that resolves outside it, or nowhere, is left out, as is
 * anything that is not a file, a folder or a link.
 */
export function copySkill(source: string, target: string): void {
  const root = fs.realpathSync(source);
  copyDir(root, root, target);
}

function copyDir(root: string, dir: string, target: string): void {
  fs.mkdirSync(target, { recursive: true });
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const from = path.join(dir, entry.name);
    const to = path.join(target, entry.name);
    if (entry.isSymbolicLink()) {
      let real: string;
      try {
        real = fs.realpathSync(from);
      } catch {
        continue;
      }
      if (isInside(root, real)) fs.symlinkSync(path.relative(dir, real) || ".", to);
    } else if (entry.isDirectory()) {
      copyDir(root, from, to);
    } else if (entry.isFile()) {
      fs.copyFileSync(from, to);
    }
  }
}

/**
 * A sha256 over a staged skill folder: its files' and links' relative paths, sorted, each with
 * the file's bytes or the link's target. The same content gives the same hash, wherever it lies.
 */
export function hashSkill(dir: string): string {
  const entries: string[] = [];
  const walk = (rel: string) => {
    for (const entry of fs.readdirSync(path.join(dir, rel), { withFileTypes: true })) {
      const child = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) walk(child);
      else entries.push(child);
    }
  };
  walk("");
  const hash = createHash("sha256");
  for (const rel of entries.sort()) {
    const full = path.join(dir, rel);
    if (fs.lstatSync(full).isSymbolicLink()) {
      hash.update(`link\0${rel}\0${fs.readlinkSync(full)}\0`);
    } else {
      const bytes = fs.readFileSync(full);
      hash.update(`file\0${rel}\0${bytes.length}\0`);
      hash.update(bytes);
    }
  }
  return hash.digest("hex");
}
