/**
 * Helpers for guides: checking a guide payload, naming and linking a guide's file, and the diff
 * between two versions.
 */
import { GUIDE_ROLES, ShipyardError, type Guide, type GuidePayload, type GuideRole, type ProjectGuides } from "./types.js";
import { SAFE_ID, isText } from "./validate.js";

/** `owner/repo`, each part starting with a letter or digit. */
const GUIDE_REPO = /^[A-Za-z0-9][A-Za-z0-9_.-]*\/[A-Za-z0-9][A-Za-z0-9_.-]*$/;
/** A file path inside a repository: plain segments, no `..`, no leading slash. */
const GUIDE_PATH = /^[A-Za-z0-9._@+-][A-Za-z0-9._@+ -]*(?:\/[A-Za-z0-9._@+-][A-Za-z0-9._@+ -]*)*$/;
/**
 * Above this many pairs of changed lines, the guide diff stops looking for lines the two texts
 * share and shows the old part as removed and the new part as added.
 */
const MAX_DIFF_CELLS = 4_000_000;

export function isCommit(value: unknown): value is string {
  return typeof value === "string" && /^[0-9a-f]{7,64}$/.test(value);
}

export function firstLine(text: string): string {
  return text.split("\n").find((line) => line.trim() !== "")?.trim() ?? text;
}

export function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function checkGuideRepo(repo: unknown): string {
  const text = typeof repo === "string" ? repo.trim() : "";
  if (!GUIDE_REPO.test(text) || text.split("/").some((part) => part === "." || part === "..")) {
    throw new ShipyardError("invalid", `"${String(repo)}" is not a GitHub repository. Give it as owner/repo.`);
  }
  return text;
}

export function checkGuidePath(file: unknown): string {
  const text = typeof file === "string" ? file.trim().replace(/^\.\//, "") : "";
  if (!GUIDE_PATH.test(text) || text.length > 300 || text.split("/").some((part) => part === "." || part === "..")) {
    throw new ShipyardError("invalid", `"${String(file)}" is not a file path in a repository, such as docs/rules.md.`);
  }
  return text;
}

export function checkGuideRole(role: unknown): GuideRole {
  if (!(GUIDE_ROLES as readonly unknown[]).includes(role)) {
    throw new ShipyardError("invalid", 'A guide\'s role must be "build" or "review".');
  }
  return role as GuideRole;
}

export function checkGuideCommit(commit: unknown): string {
  const text = typeof commit === "string" ? commit.trim().toLowerCase() : "";
  if (!/^[0-9a-f]{7,40}$/.test(text)) {
    throw new ShipyardError("invalid", `"${String(commit)}" is not a commit. Give its hash, at least 7 characters.`);
  }
  return text;
}

export function checkGuidePayload(payload: unknown): GuidePayload {
  const candidate = payload as Partial<GuidePayload> | undefined;
  if (
    !candidate ||
    (candidate.action !== "add" && candidate.action !== "update") ||
    typeof candidate.guideId !== "string" ||
    !SAFE_ID.test(candidate.guideId) ||
    typeof candidate.text !== "string" ||
    !isCommit(candidate.commit)
  ) {
    throw new ShipyardError("invalid", "This guide item's payload is damaged; it can only be rejected.");
  }
  return {
    ...(candidate as GuidePayload),
    repo: checkGuideRepo(candidate.repo),
    path: checkGuidePath(candidate.path),
    role: checkGuideRole(candidate.role),
    title: isText(candidate.title) ? candidate.title.trim() : candidate.guideId,
  };
}

/** A project's guides with empty roles dropped, or undefined when none is left. */
export function cleanGuides(guides: ProjectGuides): ProjectGuides | undefined {
  const out: ProjectGuides = {};
  for (const role of GUIDE_ROLES) {
    const ids = guides[role];
    if (ids && ids.length > 0) out[role] = ids;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

export function sameFile(guide: Pick<Guide, "repo" | "path">, repo: string, file: string): boolean {
  return guide.repo.toLowerCase() === repo.toLowerCase() && guide.path === file;
}

/** The text's own name: a `name:` in its front matter, else its first heading, else the file's name. */
export function guideTitle(text: string, file: string): string {
  const frontMatter = /^---\n([\s\S]*?)\n---(?:\n|$)/.exec(text)?.[1];
  const named = frontMatter ? /^name:\s*["']?(.+?)["']?\s*$/m.exec(frontMatter)?.[1] : undefined;
  const heading = /^#{1,3}\s+(.+?)\s*#*\s*$/m.exec(text)?.[1];
  const title = (named ?? heading ?? file.split("/").pop() ?? file).trim();
  return title.length > 120 ? `${title.slice(0, 119)}…` : title;
}

export function shortSha(commit: string): string {
  return commit.slice(0, 7);
}

export function githubFileUrl(repo: string, commit: string, file: string): string {
  return `https://github.com/${repo}/blob/${commit}/${file.split("/").map(encodeURIComponent).join("/")}`;
}

/**
 * Turns what the guide source threw into a refusal that says why: no such file, or an unreadable
 * repository. A refusal of the request itself ("invalid", such as a file too large to fetch) stays as it is.
 */
export function guideSourceError(error: unknown, repo: string, file: string, commit?: string): ShipyardError {
  if (error instanceof ShipyardError && error.code === "invalid") return error;
  if (error instanceof ShipyardError && error.code === "not_found") {
    return new ShipyardError(
      "not_found",
      commit
        ? `No file ${file} in ${repo} at commit ${commit}. Check the path and the commit.`
        : `No file ${file} on the default branch of ${repo}. Check the path.`,
    );
  }
  return new ShipyardError(
    "conflict",
    `The repository ${repo} cannot be read: ${firstLine(errorText(error))} Only a public GitHub repository can be a guide's source.`,
  );
}

/** A code fence longer than any run of backticks in the text. */
export function codeFence(text: string): string {
  const longest = Math.max(2, ...[...text.matchAll(/`+/g)].map((match) => match[0].length));
  return "`".repeat(longest + 1);
}

/**
 * A unified diff from one text to another, in one hunk with every line as context, in the form
 * `git diff` uses, so the web app can show it as it shows a change.
 */
export function textDiff(file: string, before: string, after: string): string {
  const a = before === "" ? [] : before.split("\n");
  const b = after === "" ? [] : after.split("\n");
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA--;
    endB--;
  }
  const midA = a.slice(start, endA);
  const midB = b.slice(start, endB);
  const middle: string[] = [];
  if (midA.length * midB.length > MAX_DIFF_CELLS) {
    middle.push(...midA.map((line) => `-${line}`), ...midB.map((line) => `+${line}`));
  } else {
    // Longest common subsequence of the changed middle, then a walk through it.
    const n = midA.length;
    const m = midB.length;
    const table = new Uint32Array((n + 1) * (m + 1));
    for (let i = n - 1; i >= 0; i--) {
      for (let j = m - 1; j >= 0; j--) {
        table[i * (m + 1) + j] =
          midA[i] === midB[j] ? table[(i + 1) * (m + 1) + j + 1]! + 1 : Math.max(table[(i + 1) * (m + 1) + j]!, table[i * (m + 1) + j + 1]!);
      }
    }
    // On a tie, removed lines come before the added lines that replace them.
    let i = 0;
    let j = 0;
    while (i < n || j < m) {
      if (i < n && j < m && midA[i] === midB[j]) {
        middle.push(` ${midA[i]}`);
        i++;
        j++;
      } else if (j < m && (i === n || table[i * (m + 1) + j + 1]! > table[(i + 1) * (m + 1) + j]!)) {
        middle.push(`+${midB[j]}`);
        j++;
      } else {
        middle.push(`-${midA[i]}`);
        i++;
      }
    }
  }
  const lines = [...a.slice(0, start).map((line) => ` ${line}`), ...middle, ...a.slice(endA).map((line) => ` ${line}`)];
  return [
    `diff --git a/${file} b/${file}`,
    `--- a/${file}`,
    `+++ b/${file}`,
    `@@ -${a.length === 0 ? 0 : 1},${a.length} +${b.length === 0 ? 0 : 1},${b.length} @@`,
    ...lines,
  ].join("\n");
}
