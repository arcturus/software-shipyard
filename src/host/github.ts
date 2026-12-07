/**
 * GitHub as the place where pull requests live, through the `gh` command-line tool and git.
 * This is the only part of the shipyard that writes outside the machine.
 *
 * Every command is run with an argument array, never a shell string. Repository and branch
 * names are checked against strict patterns before they reach a command line, and long text
 * (pull request bodies, comments) is sent on standard input, never as an argument.
 */
import { spawn } from "node:child_process";
import { tmpdir } from "node:os";
import { z } from "zod";
import { ShipyardError, type ChangeHost, type PullRequestRef } from "../core/types.js";

// ------------------------------------------------------------- validation

/** `owner/repo`, each part starting with a letter or digit. */
const REPO_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.-]*\/[A-Za-z0-9][A-Za-z0-9_.-]*$/;
const BRANCH_PATTERN = /^[A-Za-z0-9._/-]+$/;

/** Branches the shipyard creates. Only these are ever pushed, because a push replaces the remote branch. */
export const SHIPYARD_BRANCH_PREFIX = "shipyard/";

export function assertRepo(repo: string): void {
  if (typeof repo !== "string" || !REPO_PATTERN.test(repo) || repo.split("/").some((part) => part === "." || part === "..")) {
    throw new ShipyardError("invalid", `"${String(repo)}" is not a GitHub repository name. Expected owner/repo.`);
  }
}

export function assertBranch(branch: string): void {
  const bad =
    typeof branch !== "string" ||
    !BRANCH_PATTERN.test(branch) ||
    branch.startsWith("-") ||
    branch.startsWith("/") ||
    branch.endsWith("/") ||
    branch.endsWith(".") ||
    branch.endsWith(".lock") ||
    branch.includes("..") ||
    branch.includes("//") ||
    branch.length > 200;
  if (bad) throw new ShipyardError("invalid", `"${String(branch)}" is not a branch name the shipyard will use.`);
}

function assertPr(pr: PullRequestRef): void {
  assertRepo(pr.repo);
  if (!Number.isInteger(pr.number) || pr.number <= 0) {
    throw new ShipyardError("invalid", `"${String(pr.number)}" is not a pull request number.`);
  }
}

function assertText(value: string, what: string, max: number): string {
  const text = typeof value === "string" ? value.replace(/[\r\n]+/g, " ").trim() : "";
  if (!text) throw new ShipyardError("invalid", `The ${what} is empty.`);
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

export function repoUrl(repo: string): string {
  assertRepo(repo);
  return `https://github.com/${repo}.git`;
}

// --------------------------------------------------------------- executor

export interface ExecOptions {
  cwd?: string;
  /** Sent on standard input. */
  input?: string;
}

/** Runs one command. Rejects with the tool's own message when it exits with an error. */
export type Exec = (file: string, args: string[], options?: ExecOptions) => Promise<{ stdout: string; stderr: string }>;

const MAX_OUTPUT = 8 * 1024 * 1024;
const COMMAND_TIMEOUT_MS = 2 * 60 * 1000;

/** The real executor: no shell, no prompts, a two minute limit. */
export const execCommand: Exec = (file, args, options = {}) =>
  new Promise((resolve, reject) => {
    const child = spawn(file, args, {
      cwd: options.cwd ?? tmpdir(),
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GH_PROMPT_DISABLED: "1", GH_NO_UPDATE_NOTIFIER: "1", NO_COLOR: "1" },
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    let done = false;
    const finish = (error?: Error) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (error) reject(error);
      else resolve({ stdout, stderr });
    };
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      finish(new Error(`${file} ${args[0] ?? ""} did not finish in ${COMMAND_TIMEOUT_MS / 1000} seconds.`));
    }, COMMAND_TIMEOUT_MS);
    child.stdout.on("data", (chunk: Buffer) => {
      if (stdout.length < MAX_OUTPUT) stdout += chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk: Buffer) => {
      if (stderr.length < MAX_OUTPUT) stderr += chunk.toString("utf8");
    });
    child.on("error", (error) => finish(new Error(`Could not run ${file}: ${error.message}`)));
    child.on("close", (code) => {
      if (code === 0) finish();
      else finish(new Error((stderr.trim() || stdout.trim() || `${file} exited with ${String(code)}`).slice(-2000)));
    });
    child.stdin.on("error", () => undefined);
    child.stdin.end(options.input ?? "");
  });

// -------------------------------------------------------------- arguments

/**
 * Git options that make a fetch or push independent of the checkout's remotes and of the
 * user's git configuration: the `gh` login supplies the credentials, and no hook runs.
 */
export const GIT_NETWORK_OPTIONS = [
  "-c",
  "credential.helper=",
  "-c",
  "credential.helper=!gh auth git-credential",
  "-c",
  "core.hooksPath=/dev/null",
];

export function fetchArgs(repo: string, checkoutPath: string, branch: string): string[] {
  assertBranch(branch);
  return ["-C", checkoutPath, ...GIT_NETWORK_OPTIONS, "fetch", "--no-tags", "--quiet", repoUrl(repo), `refs/heads/${branch}`];
}

export function pushArgs(repo: string, checkoutPath: string, branch: string): string[] {
  assertBranch(branch);
  if (!branch.startsWith(SHIPYARD_BRANCH_PREFIX)) {
    throw new ShipyardError("invalid", `The shipyard only pushes its own branches (${SHIPYARD_BRANCH_PREFIX}...), not "${branch}".`);
  }
  return [
    "-C",
    checkoutPath,
    ...GIT_NETWORK_OPTIONS,
    "push",
    "--force",
    "--quiet",
    repoUrl(repo),
    `refs/heads/${branch}:refs/heads/${branch}`,
  ];
}

export function createArgs(repo: string, input: { head: string; base: string; title: string }): string[] {
  assertRepo(repo);
  assertBranch(input.head);
  assertBranch(input.base);
  return [
    "pr",
    "create",
    "--repo",
    repo,
    "--head",
    input.head,
    "--base",
    input.base,
    `--title=${assertText(input.title, "pull request title", 240)}`,
    "--body-file",
    "-",
  ];
}

export function viewArgs(repo: string, selector: string): string[] {
  assertRepo(repo);
  return ["pr", "view", selector, "--repo", repo, "--json", "number,url,state,mergeCommit"];
}

export function commentArgs(pr: PullRequestRef): string[] {
  assertPr(pr);
  return ["pr", "comment", String(pr.number), "--repo", pr.repo, "--body-file", "-"];
}

export function mergeArgs(pr: PullRequestRef, title: string): string[] {
  assertPr(pr);
  return [
    "pr",
    "merge",
    String(pr.number),
    "--repo",
    pr.repo,
    "--merge",
    "--delete-branch",
    `--subject=${assertText(title, "merge title", 240)}`,
    "--body-file",
    "-",
  ];
}

export function closeArgs(pr: PullRequestRef): string[] {
  assertPr(pr);
  return ["pr", "close", String(pr.number), "--repo", pr.repo, "--delete-branch"];
}

// ------------------------------------------------------------------- host

const viewSchema = z.object({
  number: z.number().int().positive(),
  url: z.string(),
  state: z.string(),
  mergeCommit: z.object({ oid: z.string() }).nullish(),
});

type View = { number: number; url: string; state: "open" | "merged" | "closed"; mergeCommit?: string };

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** A person reads these, so they say what was being attempted and give the tool's own words. */
function refused(what: string, error: unknown): ShipyardError {
  if (error instanceof ShipyardError) return error;
  return new ShipyardError("conflict", `GitHub: could not ${what}. ${message(error)}`);
}

export function createGhChangeHost(options: { exec?: Exec } = {}): ChangeHost {
  const exec = options.exec ?? execCommand;
  // gh is always run outside any checkout, so it can never act on a local repository or its branches.
  const gh = (args: string[], input?: string) => exec("gh", args, { cwd: tmpdir(), ...(input !== undefined ? { input } : {}) });

  const view = async (repo: string, selector: string): Promise<View> => {
    const { stdout } = await gh(viewArgs(repo, selector));
    const parsed = viewSchema.parse(JSON.parse(stdout));
    const state = parsed.state.toUpperCase() === "MERGED" ? "merged" : parsed.state.toUpperCase() === "CLOSED" ? "closed" : "open";
    return { number: parsed.number, url: parsed.url, state, ...(parsed.mergeCommit?.oid ? { mergeCommit: parsed.mergeCommit.oid } : {}) };
  };

  return {
    async fetchBranch(repo, checkoutPath, branch) {
      const args = fetchArgs(repo, checkoutPath, branch);
      try {
        await exec("git", args);
        const { stdout } = await exec("git", ["-C", checkoutPath, "rev-parse", "--verify", "FETCH_HEAD^{commit}"]);
        const tip = stdout.trim();
        if (!/^[0-9a-f]{40,64}$/.test(tip)) throw new Error(`Unexpected answer from git: ${tip.slice(0, 80)}`);
        return tip;
      } catch (error) {
        throw refused(`fetch ${branch} from ${repo}`, error);
      }
    },

    async pushBranch(repo, checkoutPath, branch) {
      const args = pushArgs(repo, checkoutPath, branch);
      try {
        await exec("git", args);
      } catch (error) {
        throw refused(`push ${branch} to ${repo}`, error);
      }
    },

    async openPullRequest(repo, input) {
      const args = createArgs(repo, input);
      let created: string;
      try {
        created = (await gh(args, input.body)).stdout;
      } catch (error) {
        // An open pull request for this branch already exists (an earlier attempt got that far): use it.
        const existing = await view(repo, input.head).catch(() => undefined);
        if (existing?.state === "open") return { repo, number: existing.number, url: existing.url };
        throw refused(`open a pull request for ${input.head} on ${repo}`, error);
      }
      const match = /https:\/\/github\.com\/[^\s/]+\/[^\s/]+\/pull\/(\d+)/.exec(created);
      if (match) return { repo, number: Number(match[1]), url: match[0] };
      try {
        const found = await view(repo, input.head);
        return { repo, number: found.number, url: found.url };
      } catch (error) {
        throw refused(`find the pull request just opened for ${input.head} on ${repo}`, error);
      }
    },

    async comment(pr, body) {
      const args = commentArgs(pr);
      try {
        await gh(args, body);
      } catch (error) {
        throw refused(`comment on pull request #${pr.number} of ${pr.repo}`, error);
      }
    },

    async getState(pr) {
      assertPr(pr);
      try {
        const found = await view(pr.repo, String(pr.number));
        return { state: found.state, ...(found.mergeCommit ? { mergeCommit: found.mergeCommit } : {}) };
      } catch (error) {
        throw refused(`read pull request #${pr.number} of ${pr.repo}`, error);
      }
    },

    async merge(pr, input) {
      const args = mergeArgs(pr, input.title);
      let failure: unknown;
      try {
        await gh(args, input.body);
      } catch (error) {
        failure = error;
      }
      // Whatever the merge command said, the pull request's own state decides: it may have been merged already.
      let after: View | undefined;
      try {
        after = await view(pr.repo, String(pr.number));
      } catch (error) {
        if (!failure) failure = error;
      }
      if (after?.state === "merged" && after.mergeCommit) return { mergeCommit: after.mergeCommit };
      throw refused(
        `merge pull request #${pr.number} of ${pr.repo}`,
        failure ?? new Error(`It is ${after?.state ?? "in an unknown state"} and has no merge commit.`),
      );
    },

    async close(pr, comment) {
      const args = closeArgs(pr);
      try {
        const before = await view(pr.repo, String(pr.number));
        if (before.state === "merged") throw new Error("It was already merged.");
        if (comment.trim()) await gh(commentArgs(pr), comment);
        if (before.state === "open") await gh(args);
      } catch (error) {
        throw refused(`close pull request #${pr.number} of ${pr.repo}`, error);
      }
    },
  };
}
