import { execFile } from "node:child_process";
import { z } from "zod";
import { ShipyardError } from "../core/types.js";

/** An open issue, as the intake job needs it. */
export interface Issue {
  number: number;
  title: string;
  body: string;
  url: string;
  labels: string[];
  author?: string;
}

/** Where open issues come from. The shipyard only ever reads from it. */
export interface IssueSource {
  listOpenIssues(repo: string): Promise<Issue[]>;
}

/** `owner/repo`, each part starting with a letter or digit. Nothing else is ever passed to gh. */
const REPO_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.-]*\/[A-Za-z0-9][A-Za-z0-9_.-]*$/;

/** How many open issues one check reads per repository. */
export const ISSUE_LIMIT = 200;

export function isRepoName(repo: string): boolean {
  return REPO_PATTERN.test(repo);
}

export function assertRepoName(repo: string): void {
  if (!isRepoName(repo)) {
    throw new ShipyardError("invalid", `"${repo}" is not a GitHub repository name. Expected owner/repo.`);
  }
}

/**
 * The arguments of the one gh call the intake makes. It is a read: `issue list`
 * returns open issues only and never pull requests.
 */
export function issueListArgs(repo: string): string[] {
  assertRepoName(repo);
  return [
    "issue",
    "list",
    "--repo",
    repo,
    "--state",
    "open",
    "--json",
    "number,title,body,url,labels,author",
    "--limit",
    String(ISSUE_LIMIT),
  ];
}

const ghIssuesSchema = z.array(
  z.object({
    number: z.number().int(),
    title: z.string(),
    body: z.string().nullish(),
    url: z.string(),
    labels: z.array(z.object({ name: z.string() })).nullish(),
    author: z.object({ login: z.string().nullish() }).nullish(),
  }),
);

/** Turns gh's JSON into issues. Throws when the output is not what `gh issue list --json` returns. */
export function parseIssues(json: string): Issue[] {
  let raw: unknown;
  try {
    raw = JSON.parse(json);
  } catch {
    throw new Error("GitHub's answer was not JSON.");
  }
  const parsed = ghIssuesSchema.safeParse(raw);
  if (!parsed.success) throw new Error("GitHub's answer was not a list of issues in the expected format.");
  return parsed.data.map((issue) => ({
    number: issue.number,
    title: issue.title,
    body: issue.body ?? "",
    url: issue.url,
    labels: (issue.labels ?? []).map((label) => label.name),
    ...(issue.author?.login ? { author: issue.author.login } : {}),
  }));
}

export type GhExec = (file: string, args: string[]) => Promise<string>;

const defaultExec: GhExec = (file, args) =>
  new Promise((resolve, reject) => {
    // An argument array and no shell: nothing in a repository name can become a command.
    execFile(
      file,
      args,
      { timeout: 60_000, maxBuffer: 32 * 1024 * 1024, env: { ...process.env, GH_PROMPT_DISABLED: "1", NO_COLOR: "1" } },
      (error, stdout, stderr) => {
        if (error) {
          const detail = String(stderr || error.message).trim().split("\n")[0] ?? "";
          reject(new Error(detail || "the gh command failed"));
        } else {
          resolve(String(stdout));
        }
      },
    );
  });

/**
 * Reads open issues with the `gh` command-line tool and the login it already has.
 * It makes read-only calls only.
 */
export function createGhIssueSource(options: { bin?: string; exec?: GhExec } = {}): IssueSource {
  const bin = options.bin ?? "gh";
  const exec = options.exec ?? defaultExec;
  return {
    async listOpenIssues(repo: string): Promise<Issue[]> {
      const args = issueListArgs(repo);
      let stdout: string;
      try {
        stdout = await exec(bin, args);
      } catch (error) {
        throw new Error(`Could not read the open issues of ${repo}: ${error instanceof Error ? error.message : String(error)}`);
      }
      return parseIssues(stdout);
    },
  };
}
