/**
 * The yard on disk: files, front matter and git commits. No rules live here.
 */
import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { parse, stringify } from "yaml";

const GIT_IDENTITY = [
  "-c",
  "user.name=shipyard",
  "-c",
  "user.email=shipyard@localhost",
  "-c",
  "commit.gpgsign=false",
];

export interface Doc<M> {
  meta: M;
  body: string;
}

export function trimEnd(text: string): string {
  return text.replace(/\s+$/, "");
}

export function formatDoc(meta: Record<string, unknown>, body: string): string {
  return `---\n${stringify(meta, { lineWidth: 0 })}---\n\n${trimEnd(body)}\n`;
}

export function parseDoc<M>(text: string, file: string): Doc<M> {
  const normalised = text.replace(/\r\n/g, "\n");
  if (!normalised.startsWith("---\n")) throw new Error(`${file}: missing front matter`);
  const end = normalised.indexOf("\n---\n", 3);
  if (end === -1) throw new Error(`${file}: front matter is not closed`);
  const meta = parse(normalised.slice(4, end + 1)) as M;
  const body = normalised
    .slice(end + 5)
    .replace(/^\n/, "")
    .replace(/\n$/, "");
  return { meta, body };
}

export class Yard {
  private chain: Promise<unknown> = Promise.resolve();
  private pushTimer: NodeJS.Timeout | undefined;
  private pushing = false;
  private pushAgain = false;
  /** Parsed copies of yard files, kept while a file's size and mtime are unchanged. */
  private kept = new Map<string, { size: number; mtimeMs: number; value: unknown }>();

  constructor(public readonly root: string) {}

  path(...parts: string[]): string {
    return path.join(this.root, ...parts);
  }

  /** Creates the yard folder, its .gitignore and the git repository if missing. */
  async ensure(): Promise<void> {
    fs.mkdirSync(this.path(".state", "jobs"), { recursive: true });
    fs.mkdirSync(this.path("projects"), { recursive: true });
    const ignore = this.path(".gitignore");
    if (!fs.existsSync(ignore)) {
      fs.writeFileSync(ignore, ".state/\n");
    } else if (!fs.readFileSync(ignore, "utf8").split("\n").includes(".state/")) {
      fs.appendFileSync(ignore, "\n.state/\n");
    }
    if (!fs.existsSync(this.path(".git"))) {
      await this.git(["init", "-q"]).catch((error: unknown) => {
        console.warn(`shipyard: git init failed in ${this.root}: ${message(error)}`);
      });
    }
  }

  /** Runs one mutation at a time, so files and git never interleave. */
  exclusive<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.chain.then(fn, fn);
    this.chain = run.catch(() => undefined);
    return run;
  }

  /** Settles once every mutation queued so far has run. Never rejects. */
  idle(): Promise<unknown> {
    return this.chain;
  }

  /** Commits everything that changed. A git failure is reported, never thrown: the files are already written. */
  async commit(commitMessage: string): Promise<void> {
    try {
      await this.git(["add", "-A", "--", "."]);
      await this.git([...GIT_IDENTITY, "commit", "-q", "-m", commitMessage]);
      this.schedulePush();
    } catch (error) {
      const text = message(error);
      if (!/nothing to commit/i.test(text)) {
        console.warn(`shipyard: git commit failed (${commitMessage}): ${text}`);
      }
    }
  }

  /**
   * Backs the yard up to its `origin` remote, if it has one. Runs in the background shortly after a
   * commit, so a burst of commits makes one push and a slow or failing network never blocks an action.
   */
  private schedulePush(): void {
    if (process.env.SHIPYARD_YARD_PUSH === "off") return;
    if (this.pushTimer) clearTimeout(this.pushTimer);
    this.pushTimer = setTimeout(() => void this.push(), 2000);
    this.pushTimer.unref();
  }

  private async push(): Promise<void> {
    if (this.pushing) {
      this.pushAgain = true;
      return;
    }
    this.pushing = true;
    try {
      if (!fs.existsSync(this.root)) return; // the yard was removed (tests)
      const remotes = await this.git(["remote"]);
      if (remotes.split("\n").includes("origin")) await this.git(["push", "-q", "origin", "HEAD"]);
    } catch (error) {
      console.warn(`shipyard: could not push the yard to origin: ${message(error)}`);
    } finally {
      this.pushing = false;
      if (this.pushAgain) {
        this.pushAgain = false;
        this.schedulePush();
      }
    }
  }

  git(args: string[]): Promise<string> {
    return new Promise((resolve, reject) => {
      execFile("git", args, { cwd: this.root, maxBuffer: 16 * 1024 * 1024 }, (error, stdout, stderr) => {
        if (error) reject(new Error(`${stderr || stdout || error.message}`.trim()));
        else resolve(stdout);
      });
    });
  }

  exists(...parts: string[]): boolean {
    return fs.existsSync(this.path(...parts));
  }

  list(...parts: string[]): string[] {
    const dir = this.path(...parts);
    if (!fs.existsSync(dir)) return [];
    return fs.readdirSync(dir).sort();
  }

  readYaml<T>(...parts: string[]): T {
    return this.readParsed(this.path(...parts), (text) => parse(text) as T);
  }

  writeYaml(value: unknown, ...parts: string[]): void {
    this.write(stringify(value, { lineWidth: 0 }), ...parts);
  }

  readDoc<M>(...parts: string[]): Doc<M> {
    const file = this.path(...parts);
    return this.readParsed(file, (text) => parseDoc<M>(text, file));
  }

  writeDoc(meta: Record<string, unknown>, body: string, ...parts: string[]): void {
    this.write(formatDoc(meta, body), ...parts);
  }

  readJson<T>(...parts: string[]): T {
    return this.readParsed(this.path(...parts), (text) => JSON.parse(text) as T);
  }

  writeJson(value: unknown, ...parts: string[]): void {
    this.write(`${JSON.stringify(value, null, 2)}\n`, ...parts);
  }

  /** Binary files, such as a work item's images. */
  readBytes(...parts: string[]): Buffer {
    return fs.readFileSync(this.path(...parts));
  }

  writeBytes(data: Uint8Array, ...parts: string[]): void {
    this.write(data, ...parts);
  }

  /** Deletes a file. Git keeps its history. */
  remove(...parts: string[]): void {
    const file = this.path(...parts);
    fs.rmSync(file, { force: true });
    this.kept.delete(file);
  }

  appendLine(line: string, ...parts: string[]): void {
    const file = this.path(...parts);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.appendFileSync(file, `${line}\n`);
  }

  /** Replaces the file with these lines, through a temporary file like every other write. */
  writeLines(lines: readonly string[], ...parts: string[]): void {
    this.write(lines.map((line) => `${line}\n`).join(""), ...parts);
  }

  readLines(...parts: string[]): string[] {
    const file = this.path(...parts);
    if (!fs.existsSync(file)) return [];
    return fs
      .readFileSync(file, "utf8")
      .split("\n")
      .filter((line) => line.trim() !== "");
  }

  /** Writes through a temporary file so a crash never leaves half a file. */
  private write(text: string | Uint8Array, ...parts: string[]): void {
    const file = this.path(...parts);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const temp = `${file}.tmp-${process.pid}`;
    fs.writeFileSync(temp, text);
    fs.renameSync(temp, file);
    this.kept.delete(file);
  }

  /**
   * Parses a file once and reuses the result while its size and mtime stay the same, so files changed
   * outside the yard (by hand, by `git pull`) are read again. Callers get their own copy.
   */
  private readParsed<T>(file: string, parseText: (text: string) => T): T {
    const { size, mtimeMs } = fs.statSync(file);
    const hit = this.kept.get(file);
    if (hit && hit.size === size && hit.mtimeMs === mtimeMs) return structuredClone(hit.value) as T;
    this.kept.delete(file);
    const value = parseText(fs.readFileSync(file, "utf8"));
    this.kept.set(file, { size, mtimeMs, value });
    return structuredClone(value);
  }
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
