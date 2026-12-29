/**
 * GitHub as the place where pull requests live, through the `gh` command-line tool and git.
 * This is the only part of the shipyard that writes outside the machine.
 *
 * Every command is run with an argument array, never a shell string. Repository and branch
 * names are checked against strict patterns before they reach a command line, and long text
 * (pull request bodies, comments) is sent on standard input, never as an argument.
 *
 * It is also where guides are read from (`createGhGuideSource`), and where the project's chat
 * reads pull requests, CI runs, issues and commits (`createGhReader`). Those parts only read, so
 * they are used whatever SHIPYARD_GITHUB_WRITE says.
 */
import { spawn } from "node:child_process";
import { copyFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { z } from "zod";
import {
  GITHUB_RUN_STATUSES,
  ISSUE_CLOSE_REASONS,
  NoAttachError,
  ShipyardError,
  type ChangeHost,
  type GithubCheck,
  type GithubPullRequest,
  type GithubReader,
  type GithubRun,
  type GithubRunDetail,
  type GithubRunStatus,
  type GuideSource,
  type IssueCloseReason,
  type PullRequestRef,
} from "../core/types.js";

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

/** The `gh pr comment` option that uploads pictures. Older gh versions do not have it. */
export const ATTACH_FLAG = "--attach";

/**
 * A comment that uploads pictures: one `--attach ./<file>#<alt>` each, the file in the working
 * directory. gh rewrites the body's `![alt](./<file>)` to the uploaded picture.
 */
export function commentImagesArgs(pr: PullRequestRef, images: { file: string; alt: string }[]): string[] {
  const attach = images.flatMap(({ file, alt }) => {
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(file)) throw new ShipyardError("invalid", `"${file}" is not a picture name the shipyard will upload.`);
    return [ATTACH_FLAG, `./${file}#${alt.replace(/\s+/g, " ").trim()}`];
  });
  return [...commentArgs(pr), ...attach];
}

export function issueCommentArgs(repo: string, issue: number): string[] {
  assertRepo(repo);
  if (!Number.isInteger(issue) || issue < 1) throw new ShipyardError("invalid", `"${String(issue)}" is not an issue number.`);
  return ["issue", "comment", String(issue), "--repo", repo, "--body-file", "-"];
}

/** Opens an issue; its body goes through standard input. Labels are added in the same call, so the issue never exists unlabelled. */
export function issueCreateArgs(repo: string, title: string, labels: string[] = []): string[] {
  assertRepo(repo);
  return ["issue", "create", "--repo", repo, `--title=${assertText(title, "issue title", 240)}`, ...labels.map((label) => `--label=${label}`), "--body-file", "-"];
}

/** Creates a label; without `--force`, so an existing label (its colour and description) is never changed. */
export function labelCreateArgs(repo: string, name: string): string[] {
  assertRepo(repo);
  // The name is a positional argument: one starting with "-" would be read by gh as an option.
  if (name.startsWith("-")) throw new ShipyardError("invalid", `"${name}" cannot be a label: it starts with "-".`);
  return ["label", "create", name, "--repo", repo];
}

/** Closes an issue; its comment is posted first, through standard input, with `issueCommentArgs`. */
export function closeIssueArgs(repo: string, issue: number, reason?: IssueCloseReason): string[] {
  issueCommentArgs(repo, issue);
  if (reason !== undefined) assertOneOf(reason, ISSUE_CLOSE_REASONS, "reason to close an issue");
  return ["issue", "close", String(issue), "--repo", repo, ...(reason !== undefined ? [`--reason=${reason}`] : [])];
}

/** Reopens an issue; a comment is posted after it, through standard input, with `issueCommentArgs`. */
export function reopenIssueArgs(repo: string, issue: number): string[] {
  issueCommentArgs(repo, issue);
  return ["issue", "reopen", String(issue), "--repo", repo];
}

/** Reads one issue through the REST API, which also answers for a pull request's number (it then has `pull_request`). */
export function issueKindArgs(repo: string, issue: number): string[] {
  issueCommentArgs(repo, issue);
  return ["api", "-X", "GET", `repos/${repo}/issues/${issue}`];
}

/** Changes an issue's title and/or body; the body goes through standard input. */
export function issueEditArgs(repo: string, issue: number, input: { title?: string; body?: boolean }): string[] {
  issueCommentArgs(repo, issue);
  return [
    "issue",
    "edit",
    String(issue),
    "--repo",
    repo,
    ...(input.title !== undefined ? [`--title=${assertText(input.title, "issue title", 240)}`] : []),
    ...(input.body ? ["--body-file", "-"] : []),
  ];
}

/** Adds and removes labels on an issue, in one call. */
export function issueLabelArgs(repo: string, issue: number, input: { add: string[]; remove: string[] }): string[] {
  issueCommentArgs(repo, issue);
  return ["issue", "edit", String(issue), "--repo", repo, ...input.add.map((label) => `--add-label=${label}`), ...input.remove.map((label) => `--remove-label=${label}`)];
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

export function closeArgs(pr: PullRequestRef, options: { keepBranch?: boolean } = {}): string[] {
  assertPr(pr);
  return ["pr", "close", String(pr.number), "--repo", pr.repo, ...(options.keepBranch ? [] : ["--delete-branch"])];
}

/** Deletes a branch on GitHub. Only the shipyard's own branches, as for a push. */
export function deleteBranchArgs(repo: string, branch: string): string[] {
  assertRepo(repo);
  assertBranch(branch);
  if (!branch.startsWith(SHIPYARD_BRANCH_PREFIX)) {
    throw new ShipyardError("invalid", `The shipyard only deletes its own branches (${SHIPYARD_BRANCH_PREFIX}...), not "${branch}".`);
  }
  return ["api", "-X", "DELETE", `repos/${repo}/git/refs/heads/${branch}`];
}

/** The head commit and the checks of a pull request (check runs and commit statuses, as `gh pr checks` reads them). */
export function checksArgs(pr: PullRequestRef): string[] {
  assertPr(pr);
  return ["pr", "view", String(pr.number), "--repo", pr.repo, "--json", "headRefOid,statusCheckRollup"];
}

/** A GitHub Actions run, for its workflow file. */
export function runArgs(repo: string, runId: string): string[] {
  assertRepo(repo);
  assertRunId(runId);
  return ["api", "-X", "GET", `repos/${repo}/actions/runs/${runId}`];
}

/** The failed steps' log of a GitHub Actions run. */
export function failedLogArgs(repo: string, runId: string): string[] {
  assertRepo(repo);
  assertRunId(runId);
  return ["run", "view", runId, "--repo", repo, "--log-failed"];
}

function assertRunId(runId: string): void {
  if (typeof runId !== "string" || !/^[0-9]{1,20}$/.test(runId)) throw new ShipyardError("invalid", `"${String(runId)}" is not a workflow run id.`);
}

/** The run id in a GitHub Actions link of this repository, or undefined for any other check. */
export function actionsRunId(repo: string, url: string): string | undefined {
  const match = /^https:\/\/github\.com\/([^/]+\/[^/]+)\/actions\/runs\/([0-9]{1,20})(?:[/?#]|$)/.exec(url);
  return match && match[1]!.toLowerCase() === repo.toLowerCase() ? match[2] : undefined;
}

/** The failed log tail kept per check, as for the output of a check command. */
export const FAILED_LOG_CHARS = 4000;

// ---------------------------------------------------- reading, for the chat

function assertLimit(limit: number): string {
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw new ShipyardError("invalid", `"${String(limit)}" is not a list length from 1 to 100.`);
  return String(limit);
}

function assertOneOf<T extends string>(value: T, allowed: readonly T[], what: string): T {
  if (!allowed.includes(value)) throw new ShipyardError("invalid", `"${String(value)}" is not a ${what}.`);
  return value;
}

const PR_FIELDS = "number,title,author,headRefName,baseRefName,isDraft,state,reviewDecision,statusCheckRollup,createdAt,updatedAt,url";
const RUN_FIELDS = "databaseId,workflowName,displayTitle,headBranch,event,status,conclusion,headSha,createdAt,startedAt,updatedAt,url";

export function prListArgs(repo: string, input: { state: "open" | "closed" | "merged" | "all"; limit: number }): string[] {
  assertRepo(repo);
  const state = assertOneOf(input.state, ["open", "closed", "merged", "all"], "pull request state");
  return ["pr", "list", "--repo", repo, "--state", state, "--limit", assertLimit(input.limit), "--json", PR_FIELDS];
}

export function prViewDetailArgs(repo: string, number: number): string[] {
  assertPr({ repo, number, url: "" });
  return ["pr", "view", String(number), "--repo", repo, "--json", `${PR_FIELDS},body,files,reviews,comments`];
}

export function runListArgs(repo: string, input: { branch?: string; status?: GithubRunStatus; limit: number }): string[] {
  assertRepo(repo);
  if (input.branch !== undefined) assertBranch(input.branch);
  if (input.status !== undefined) assertOneOf(input.status, GITHUB_RUN_STATUSES, "workflow run status");
  return [
    "run",
    "list",
    "--repo",
    repo,
    "--limit",
    assertLimit(input.limit),
    ...(input.branch !== undefined ? ["--branch", input.branch] : []),
    ...(input.status !== undefined ? ["--status", input.status] : []),
    "--json",
    RUN_FIELDS,
  ];
}

export function runViewArgs(repo: string, runId: string): string[] {
  assertRepo(repo);
  assertRunId(runId);
  return ["run", "view", runId, "--repo", repo, "--json", `${RUN_FIELDS},jobs`];
}

export function issueListArgs(repo: string, input: { state: "open" | "closed" | "all"; limit: number }): string[] {
  assertRepo(repo);
  const state = assertOneOf(input.state, ["open", "closed", "all"], "issue state");
  return ["issue", "list", "--repo", repo, "--state", state, "--limit", assertLimit(input.limit), "--json", "number,title,author,labels,state,createdAt,closedAt,url"];
}

/** Recent commits on the default branch. */
export function commitListArgs(repo: string, input: { limit: number }): string[] {
  assertRepo(repo);
  return ["api", "-X", "GET", `repos/${repo}/commits`, "-f", `per_page=${assertLimit(input.limit)}`];
}

// ------------------------------------------------------------------- host

const viewSchema = z.object({
  number: z.number().int().positive(),
  url: z.string(),
  state: z.string(),
  mergeCommit: z.object({ oid: z.string() }).nullish(),
});

const rollupSchema = z.object({
  headRefOid: z.string().regex(/^[0-9a-f]{40,64}$/),
  statusCheckRollup: z
    .array(
      z.object({
        __typename: z.string().nullish(),
        // CheckRun
        name: z.string().nullish(),
        workflowName: z.string().nullish(),
        status: z.string().nullish(),
        conclusion: z.string().nullish(),
        detailsUrl: z.string().nullish(),
        // StatusContext
        context: z.string().nullish(),
        state: z.string().nullish(),
        targetUrl: z.string().nullish(),
      }),
    )
    .nullish(),
});

const issueKindSchema = z.object({
  state: z.string(),
  labels: z.array(z.union([z.string(), z.object({ name: z.string() })])),
  pull_request: z.unknown().optional(),
});

type RollupEntry = NonNullable<z.infer<typeof rollupSchema>["statusCheckRollup"]>[number];

/** Skipped and neutral count as passed; cancelled, timed out and anything else that ended badly, as failed. */
function checkOf(entry: RollupEntry, fallbackUrl: string): GithubCheck {
  const upper = (value: string | null | undefined) => (value ?? "").toUpperCase();
  if (entry.__typename === "StatusContext" || (entry.context && !entry.name)) {
    const state = upper(entry.state);
    return {
      name: entry.context || "(unnamed status)",
      state: state === "SUCCESS" ? "passed" : state === "PENDING" || state === "EXPECTED" ? "running" : "failed",
      url: entry.targetUrl || fallbackUrl,
    };
  }
  const name = entry.workflowName ? `${entry.workflowName} / ${entry.name ?? "(unnamed)"}` : entry.name || "(unnamed check)";
  const conclusion = upper(entry.conclusion);
  const state = upper(entry.status) !== "COMPLETED" ? "running" : ["SUCCESS", "NEUTRAL", "SKIPPED"].includes(conclusion) ? "passed" : "failed";
  return { name, state, url: entry.detailsUrl || fallbackUrl };
}

type View = { number: number; url: string; state: "open" | "merged" | "closed"; mergeCommit?: string };

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** What gh and git say when the gh login is missing or no longer valid. Matched on their wording, which may change. */
const GH_SIGNED_OUT = /gh auth login|not logged in|authentication required|bad credentials|HTTP 401|could not read Username/i;

/** The tool's own text, with a sentence in front of it naming `gh auth login` when the cause is a missing gh login. */
export function withGhLoginHint(text: string): string {
  if (!GH_SIGNED_OUT.test(text)) return text;
  return `gh is not signed in to GitHub: run \`gh auth login\` on the shipyard's machine, then try again. ${text}`;
}

/** A person reads these, so they say what was being attempted and give the tool's own words. */
function refused(what: string, error: unknown): ShipyardError {
  if (error instanceof ShipyardError) return error;
  return new ShipyardError("conflict", `GitHub: could not ${what}. ${withGhLoginHint(message(error))}`);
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

    async commentWithImages(pr, body, images) {
      // A folder of its own: gh reads the pictures from its working directory, and nothing else is in it.
      const dir = mkdtempSync(join(tmpdir(), "shipyard-attach-"));
      try {
        const attached = images.map(({ path, alt }) => {
          const file = basename(path);
          copyFileSync(path, join(dir, file));
          return { file, alt };
        });
        await exec("gh", commentImagesArgs(pr, attached), { cwd: dir, input: body });
      } catch (error) {
        if (message(error).includes(`unknown flag: ${ATTACH_FLAG}`)) {
          throw new NoAttachError("GitHub: the installed gh has no --attach option, so it cannot upload pictures.");
        }
        throw refused(`comment with pictures on pull request #${pr.number} of ${pr.repo}`, error);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },

    async commentOnIssue(repo, issue, body) {
      const args = issueCommentArgs(repo, issue);
      try {
        await gh(args, body);
      } catch (error) {
        throw refused(`comment on issue #${issue} of ${repo}`, error);
      }
    },

    async createIssue(repo, input) {
      const labels = input.labels ?? [];
      const args = issueCreateArgs(repo, input.title, labels);
      let created: string;
      try {
        // gh issue create fails on an unknown label, so each one is created first; gh's wording for one that is already there is matched.
        for (const label of labels) {
          await gh(labelCreateArgs(repo, label)).catch((error: unknown) => {
            if (!/already exists/i.test(message(error))) throw error;
          });
        }
        created = (await gh(args, input.body)).stdout;
      } catch (error) {
        throw refused(`open an issue on ${repo}`, error);
      }
      // gh prints the new issue's address.
      const match = /https:\/\/github\.com\/[^\s/]+\/[^\s/]+\/issues\/(\d+)/.exec(created);
      if (!match) throw new ShipyardError("conflict", `GitHub: an issue was opened on ${repo}, but gh did not print its address: ${created.trim().slice(0, 200)}`);
      return { number: Number(match[1]), url: match[0] };
    },

    async closeIssue(repo, issue, comment, reason) {
      const args = closeIssueArgs(repo, issue, reason);
      try {
        if (comment.trim()) await gh(issueCommentArgs(repo, issue), comment);
        await gh(args);
      } catch (error) {
        throw refused(`close issue #${issue} of ${repo}`, error);
      }
    },

    async issueKind(repo, issue) {
      const args = issueKindArgs(repo, issue);
      try {
        const parsed = issueKindSchema.parse(JSON.parse((await gh(args)).stdout));
        return {
          pullRequest: parsed.pull_request != null,
          labels: parsed.labels.map((label) => (typeof label === "string" ? label : label.name)),
          state: parsed.state.toLowerCase() === "closed" ? "closed" : "open",
        };
      } catch (error) {
        throw refused(`read issue #${issue} of ${repo}`, error);
      }
    },

    async editIssue(repo, issue, input) {
      const args = issueEditArgs(repo, issue, { ...(input.title !== undefined ? { title: input.title } : {}), body: input.body !== undefined });
      try {
        await gh(args, input.body);
      } catch (error) {
        throw refused(`edit issue #${issue} of ${repo}`, error);
      }
    },

    async labelIssue(repo, issue, input) {
      const args = issueLabelArgs(repo, issue, input);
      try {
        // As for createIssue: gh fails on an unknown label, so each one to add is created first.
        for (const label of input.add) {
          await gh(labelCreateArgs(repo, label)).catch((error: unknown) => {
            if (!/already exists/i.test(message(error))) throw error;
          });
        }
        await gh(args);
      } catch (error) {
        throw refused(`change the labels of issue #${issue} of ${repo}`, error);
      }
    },

    async reopenIssue(repo, issue, comment) {
      const args = reopenIssueArgs(repo, issue);
      try {
        await gh(args);
        if (comment.trim()) await gh(issueCommentArgs(repo, issue), comment);
      } catch (error) {
        throw refused(`reopen issue #${issue} of ${repo}`, error);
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

    async close(pr, comment, options = {}) {
      const args = closeArgs(pr, options);
      try {
        const before = await view(pr.repo, String(pr.number));
        if (before.state === "merged") throw new Error("It was already merged.");
        if (comment.trim()) await gh(commentArgs(pr), comment);
        if (before.state === "open") await gh(args);
      } catch (error) {
        throw refused(`close pull request #${pr.number} of ${pr.repo}`, error);
      }
    },

    async deleteBranch(repo, branch) {
      const args = deleteBranchArgs(repo, branch);
      try {
        await gh(args);
      } catch (error) {
        throw refused(`delete the branch ${branch} of ${repo}`, error);
      }
    },

    async getChecks(pr) {
      const args = checksArgs(pr);
      let parsed: z.infer<typeof rollupSchema>;
      try {
        parsed = rollupSchema.parse(JSON.parse((await gh(args)).stdout));
      } catch (error) {
        throw refused(`read the checks of pull request #${pr.number} of ${pr.repo}`, error);
      }
      const checks = (parsed.statusCheckRollup ?? []).map((entry) => checkOf(entry, `${pr.url}/checks`));
      // A failed GitHub Actions check also gets its workflow file, so the agent fixing it knows what ran.
      const paths = new Map<string, string | undefined>();
      for (const check of checks) {
        const runId = check.state === "failed" ? actionsRunId(pr.repo, check.url) : undefined;
        if (!runId) continue;
        if (!paths.has(runId)) {
          const found = await gh(runArgs(pr.repo, runId)).then(
            ({ stdout }) => z.object({ path: z.string() }).parse(JSON.parse(stdout)).path.replace(/@.*$/, ""),
            () => undefined,
          );
          paths.set(runId, found && isFilePath(found) ? found : undefined);
        }
        const workflowPath = paths.get(runId);
        if (workflowPath) check.workflowPath = workflowPath;
      }
      return { headCommit: parsed.headRefOid, checks };
    },

    async failedLog(pr, check) {
      assertPr(pr);
      const runId = actionsRunId(pr.repo, check.url);
      if (!runId) return undefined;
      try {
        return (await gh(failedLogArgs(pr.repo, runId))).stdout.slice(-FAILED_LOG_CHARS);
      } catch (error) {
        throw refused(`read the failed log of ${check.name} on pull request #${pr.number} of ${pr.repo}`, error);
      }
    },
  };
}

// ----------------------------------------------------------------- reader

const login = z.object({ login: z.string() }).nullish();
const text = z.string().nullish();

const prSchema = z.object({
  number: z.number().int(),
  title: z.string(),
  author: login,
  headRefName: text,
  baseRefName: text,
  isDraft: z.boolean().nullish(),
  state: text,
  reviewDecision: text,
  statusCheckRollup: rollupSchema.shape.statusCheckRollup,
  createdAt: text,
  updatedAt: text,
  url: z.string(),
});

const prDetailSchema = prSchema.extend({
  body: text,
  files: z.array(z.object({ path: z.string(), additions: z.number().nullish(), deletions: z.number().nullish() })).nullish(),
  reviews: z.array(z.object({ author: login, state: text, body: text, submittedAt: text })).nullish(),
  comments: z.array(z.object({ author: login, body: text, createdAt: text })).nullish(),
});

const runSchema = z.object({
  databaseId: z.number().int(),
  workflowName: text,
  displayTitle: text,
  headBranch: text,
  event: text,
  status: text,
  conclusion: text,
  headSha: text,
  createdAt: text,
  startedAt: text,
  updatedAt: text,
  url: z.string(),
});

const runDetailSchema = runSchema.extend({
  jobs: z
    .array(
      z.object({
        name: text,
        status: text,
        conclusion: text,
        startedAt: text,
        completedAt: text,
        url: text,
        steps: z.array(z.object({ number: z.number().int(), name: text, status: text, conclusion: text })).nullish(),
      }),
    )
    .nullish(),
});

const issueSchema = z.object({
  number: z.number().int(),
  title: z.string(),
  author: login,
  labels: z.array(z.object({ name: z.string() })).nullish(),
  state: text,
  createdAt: text,
  closedAt: text,
  url: z.string(),
});

const commitListSchema = z.array(
  z.object({
    sha: z.string(),
    html_url: text,
    author: login,
    commit: z.object({ message: z.string(), author: z.object({ name: text, date: text }).nullish() }),
  }),
);

function pullRequestOf(pr: z.infer<typeof prSchema>): GithubPullRequest {
  const checks = (pr.statusCheckRollup ?? []).map((entry) => checkOf(entry, `${pr.url}/checks`));
  const count = (state: GithubCheck["state"]) => checks.filter((check) => check.state === state).length;
  return {
    number: pr.number,
    title: pr.title,
    author: pr.author?.login ?? "",
    branch: pr.headRefName ?? "",
    base: pr.baseRefName ?? "",
    draft: pr.isDraft === true,
    state: pr.state ?? "",
    reviewDecision: pr.reviewDecision ?? "",
    checks: { passed: count("passed"), failed: count("failed"), running: count("running") },
    createdAt: pr.createdAt ?? "",
    updatedAt: pr.updatedAt ?? "",
    url: pr.url,
  };
}

function runOf(run: z.infer<typeof runSchema>): GithubRun {
  const seconds = run.status === "completed" && run.startedAt && run.updatedAt ? Math.round((Date.parse(run.updatedAt) - Date.parse(run.startedAt)) / 1000) : NaN;
  return {
    id: String(run.databaseId),
    workflow: run.workflowName ?? "",
    title: run.displayTitle ?? "",
    branch: run.headBranch ?? "",
    event: run.event ?? "",
    status: run.status ?? "",
    conclusion: run.conclusion ?? "",
    commit: run.headSha ?? "",
    createdAt: run.createdAt ?? "",
    ...(Number.isFinite(seconds) && seconds >= 0 ? { durationSeconds: seconds } : {}),
    url: run.url,
  };
}

/**
 * Reads a project's own repository for the chat, through `gh`. It only reads: every command is
 * a list or view, or `gh api -X GET`. Lengths are GitHub's; the core cuts them.
 */
export function createGhReader(options: { exec?: Exec } = {}): GithubReader {
  const exec = options.exec ?? execCommand;
  // As for pull requests: gh runs outside any checkout.
  const read = async <T>(args: string[], schema: z.ZodType<T>, what: string): Promise<T> => {
    try {
      return schema.parse(JSON.parse((await exec("gh", args, { cwd: tmpdir() })).stdout));
    } catch (error) {
      throw refused(what, error);
    }
  };

  return {
    async listPullRequests(repo, input) {
      const args = prListArgs(repo, input);
      return (await read(args, z.array(prSchema), `list the pull requests of ${repo}`)).map(pullRequestOf);
    },

    async getPullRequest(repo, number) {
      const args = prViewDetailArgs(repo, number);
      const pr = await read(args, prDetailSchema, `read pull request #${number} of ${repo}`);
      return {
        ...pullRequestOf(pr),
        body: pr.body ?? "",
        files: (pr.files ?? []).map((file) => ({ path: file.path, additions: file.additions ?? 0, deletions: file.deletions ?? 0 })),
        reviews: (pr.reviews ?? []).map((review) => ({
          author: review.author?.login ?? "",
          state: review.state ?? "",
          body: review.body ?? "",
          submittedAt: review.submittedAt ?? "",
        })),
        comments: (pr.comments ?? []).map((comment) => ({ author: comment.author?.login ?? "", body: comment.body ?? "", createdAt: comment.createdAt ?? "" })),
        checkResults: (pr.statusCheckRollup ?? []).map((entry) => checkOf(entry, `${pr.url}/checks`)),
      };
    },

    async listRuns(repo, input) {
      const args = runListArgs(repo, input);
      return (await read(args, z.array(runSchema), `list the workflow runs of ${repo}`)).map(runOf);
    },

    async getRun(repo, runId) {
      const args = runViewArgs(repo, runId);
      const run = await read(args, runDetailSchema, `read workflow run ${runId} of ${repo}`);
      const detail: GithubRunDetail = {
        ...runOf(run),
        jobs: (run.jobs ?? []).map((job) => ({
          name: job.name ?? "",
          status: job.status ?? "",
          conclusion: job.conclusion ?? "",
          startedAt: job.startedAt ?? "",
          completedAt: job.completedAt ?? "",
          url: job.url ?? "",
          steps: (job.steps ?? []).map((step) => ({ number: step.number, name: step.name ?? "", status: step.status ?? "", conclusion: step.conclusion ?? "" })),
        })),
      };
      if (["failure", "timed_out", "startup_failure"].includes(detail.conclusion)) {
        // The whole log: the core hides secrets in it before cutting it to its end.
        try {
          detail.failedLog = (await exec("gh", failedLogArgs(repo, runId), { cwd: tmpdir() })).stdout;
        } catch (error) {
          detail.failedLogError = withGhLoginHint(message(error)).slice(0, 500);
        }
      }
      return detail;
    },

    async listIssues(repo, input) {
      const args = issueListArgs(repo, input);
      return (await read(args, z.array(issueSchema), `list the issues of ${repo}`)).map((issue) => ({
        number: issue.number,
        title: issue.title,
        author: issue.author?.login ?? "",
        labels: (issue.labels ?? []).map((label) => label.name),
        state: issue.state ?? "",
        createdAt: issue.createdAt ?? "",
        closedAt: issue.closedAt ?? "",
        url: issue.url,
      }));
    },

    async listCommits(repo, input) {
      const args = commitListArgs(repo, input);
      return (await read(args, commitListSchema, `list the commits of ${repo}`)).map((entry) => ({
        sha: entry.sha,
        message: entry.commit.message.split("\n")[0] ?? "",
        author: entry.author?.login ?? entry.commit.author?.name ?? "",
        date: entry.commit.author?.date ?? "",
        url: entry.html_url ?? "",
      }));
    },
  };
}

// ----------------------------------------------------------------- guides

/** A file path inside a repository: plain segments, no `..`, no leading slash. */
const FILE_PATH_PATTERN = /^[A-Za-z0-9._@+-][A-Za-z0-9._@+ -]*(?:\/[A-Za-z0-9._@+-][A-Za-z0-9._@+ -]*)*$/;
const COMMIT_PATTERN = /^[0-9a-fA-F]{7,40}$/;
/** GitHub's contents API gives a file's text only up to this size. */
const MAX_FILE_BYTES = 1024 * 1024;

export function assertFilePath(file: string): void {
  const bad =
    typeof file !== "string" ||
    !FILE_PATH_PATTERN.test(file) ||
    file.length > 300 ||
    file.split("/").some((part) => part === "." || part === "..");
  if (bad) throw new ShipyardError("invalid", `"${String(file)}" is not a file path the shipyard will read.`);
}

function isFilePath(file: string): boolean {
  try {
    assertFilePath(file);
    return true;
  } catch {
    return false;
  }
}

export function assertCommit(commit: string): void {
  if (typeof commit !== "string" || !COMMIT_PATTERN.test(commit)) {
    throw new ShipyardError("invalid", `"${String(commit)}" is not a commit hash.`);
  }
}

export function repoInfoArgs(repo: string): string[] {
  assertRepo(repo);
  return ["api", "-X", "GET", `repos/${repo}`];
}

export function commitArgs(repo: string, commit: string): string[] {
  assertRepo(repo);
  assertCommit(commit);
  return ["api", "-X", "GET", `repos/${repo}/commits/${commit}`];
}

export function contentsArgs(repo: string, file: string, commit: string): string[] {
  assertRepo(repo);
  assertFilePath(file);
  assertCommit(commit);
  const encoded = file.split("/").map(encodeURIComponent).join("/");
  return ["api", "-X", "GET", `repos/${repo}/contents/${encoded}`, "-f", `ref=${commit}`];
}

/** The latest commit on the default branch that changed the file. */
export function latestCommitArgs(repo: string, file: string): string[] {
  assertRepo(repo);
  assertFilePath(file);
  return ["api", "-X", "GET", `repos/${repo}/commits`, "-f", `path=${file}`, "-f", "per_page=1"];
}

const repoInfoSchema = z.object({
  private: z.boolean().optional(),
  visibility: z.string().optional(),
  license: z.object({ spdx_id: z.string().nullish(), name: z.string().nullish() }).nullish(),
});
const commitSchema = z.object({ sha: z.string().regex(/^[0-9a-f]{40,64}$/) });
const contentsSchema = z.object({
  type: z.string(),
  size: z.number().optional(),
  encoding: z.string().optional(),
  content: z.string().optional(),
});

function isNotFound(error: unknown): boolean {
  return /HTTP 404|Not Found/i.test(message(error));
}

/**
 * Guides from public GitHub repositories, through `gh api`. It only reads. A missing file or
 * commit is ShipyardError("not_found"); a repository that cannot be read, or is not public, is
 * ShipyardError("conflict"); a file too large to fetch is ShipyardError("invalid").
 */
export function createGhGuideSource(options: { exec?: Exec } = {}): GuideSource {
  const exec = options.exec ?? execCommand;
  // As for pull requests: gh runs outside any checkout.
  const ghJson = async (args: string[]): Promise<unknown> => JSON.parse((await exec("gh", args, { cwd: tmpdir() })).stdout) as unknown;

  /** Checks that the repository can be read and is public; returns the licence it states. */
  const repository = async (repo: string): Promise<{ licence?: string }> => {
    const args = repoInfoArgs(repo);
    let info: z.infer<typeof repoInfoSchema>;
    try {
      info = repoInfoSchema.parse(await ghJson(args));
    } catch (error) {
      throw refused(`read the repository ${repo}`, error);
    }
    if (info.private === true || (info.visibility !== undefined && info.visibility !== "public")) {
      throw new ShipyardError("conflict", `GitHub: ${repo} is not a public repository.`);
    }
    const spdx = info.license?.spdx_id;
    const licence = spdx && spdx !== "NOASSERTION" ? spdx : info.license?.name || undefined;
    return licence ? { licence } : {};
  };

  return {
    async getFile(repo, file, commit) {
      contentsArgs(repo, file, commit); // checks every argument before anything runs
      const { licence } = await repository(repo);
      let full: string;
      try {
        full = commitSchema.parse(await ghJson(commitArgs(repo, commit))).sha;
      } catch (error) {
        if (isNotFound(error) || /No commit found/i.test(message(error))) {
          throw new ShipyardError("not_found", `GitHub: ${repo} has no commit ${commit}.`);
        }
        throw refused(`read commit ${commit} of ${repo}`, error);
      }
      let raw: unknown;
      try {
        raw = await ghJson(contentsArgs(repo, file, full));
      } catch (error) {
        if (isNotFound(error)) throw new ShipyardError("not_found", `GitHub: ${repo} has no file ${file} at ${commit}.`);
        throw refused(`read ${file} from ${repo}`, error);
      }
      const parsed = Array.isArray(raw) ? undefined : contentsSchema.safeParse(raw);
      if (!parsed?.success || parsed.data.type !== "file") {
        throw new ShipyardError("not_found", `GitHub: ${file} in ${repo} is not a file.`);
      }
      const found = parsed.data;
      if ((found.size ?? 0) > MAX_FILE_BYTES || found.encoding !== "base64" || found.content === undefined) {
        throw new ShipyardError("invalid", `GitHub: ${file} in ${repo} is too large to be a guide (${found.size ?? "unknown"} bytes).`);
      }
      const text = Buffer.from(found.content, "base64").toString("utf8");
      return { text, commit: full, ...(licence ? { licence } : {}) };
    },

    async latestCommit(repo, file) {
      const args = latestCommitArgs(repo, file);
      await repository(repo);
      let list: z.infer<typeof commitSchema>[];
      try {
        list = z.array(commitSchema).parse(await ghJson(args));
      } catch (error) {
        throw refused(`list the commits of ${file} in ${repo}`, error);
      }
      const latest = list[0]?.sha;
      if (!latest) throw new ShipyardError("not_found", `GitHub: no commit on the default branch of ${repo} changed ${file}.`);
      return latest;
    },
  };
}
