import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

/**
 * What the web app is built from: the checkout's commit and a hash of the web app's sources (the
 * files under `web/` that git tracks or would add, so the lock file and local edits count).
 * `npm run web:build` writes it to `web/dist/build-info.json`; the "Web app built" setup check compares.
 */

/** Runs one command, no shell; the same shape as the setup check's `SetupExec`. */
export type StampExec = (file: string, args: string[]) => Promise<{ code: number; stdout: string; stderr: string }>;

export interface WebSources {
  commit: string;
  hash: string;
}

export interface BuildInfo extends WebSources {
  builtAt: string;
}

export const BUILD_INFO = "web/dist/build-info.json";

/** The commit and source hash of the checkout at `root`, or undefined when git or the checkout is missing. */
export async function webSources(root: string, exec: StampExec): Promise<WebSources | undefined> {
  try {
    const head = await exec("git", ["-C", root, "rev-parse", "HEAD"]);
    const listed = await exec("git", ["-C", root, "ls-files", "-z", "-co", "--exclude-standard", "web"]);
    if (head.code !== 0 || listed.code !== 0) return undefined;
    const hash = createHash("sha256");
    // A tracked file deleted locally is listed but cannot be read: its name alone counts.
    for (const file of [...new Set(listed.stdout.split("\0").filter(Boolean))].sort()) {
      hash.update(`${file}\0`);
      const full = path.join(root, file);
      if (existsSync(full)) hash.update(readFileSync(full));
      hash.update("\0");
    }
    return { commit: head.stdout.trim(), hash: hash.digest("hex") };
  } catch {
    return undefined;
  }
}

/** The stamp the last `npm run web:build` wrote, or undefined when there is none or it cannot be read. */
export function readBuildInfo(root: string): BuildInfo | undefined {
  try {
    const info = JSON.parse(readFileSync(path.join(root, BUILD_INFO), "utf8")) as Partial<BuildInfo>;
    return typeof info.commit === "string" && typeof info.hash === "string" ? { commit: info.commit, hash: info.hash, builtAt: String(info.builtAt) } : undefined;
  } catch {
    return undefined;
  }
}

/** Writes the stamp for the checkout at `root`; writes nothing without git (as in the Docker build). */
export async function writeBuildInfo(root: string, exec: StampExec, now: Date = new Date()): Promise<BuildInfo | undefined> {
  const sources = await webSources(root, exec);
  if (!sources) return undefined;
  const info: BuildInfo = { ...sources, builtAt: now.toISOString() };
  writeFileSync(path.join(root, BUILD_INFO), `${JSON.stringify(info, null, 2)}\n`);
  return info;
}

const execGit: StampExec = (file, args) =>
  new Promise((resolve, reject) => {
    execFile(file, args, { maxBuffer: 16 * 1024 * 1024 }, (error, stdout, stderr) => {
      if (!error) return resolve({ code: 0, stdout, stderr });
      if (typeof error.code === "number") return resolve({ code: error.code, stdout, stderr });
      reject(error);
    });
  });

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
  const info = await writeBuildInfo(root, execGit);
  console.log(info ? `Wrote ${BUILD_INFO} (commit ${info.commit.slice(0, 7)}).` : `No git checkout here: ${BUILD_INFO} not written.`);
}
