import { tmpdir } from "node:os";
import { z } from "zod";
import type { IssueReader, IssueSnapshot } from "../core/types.js";
import { execCommand, type Exec } from "../host/github.js";
import { assertRepoName, downloadIssueImages } from "./github.js";

// shortcut: lives here because src/jobs/github.ts (where the spec puts it) is closed; move it next to listOpenIssues when that opens.

/** The arguments of the one gh call a reread makes. It is a read. */
export function issueViewArgs(repo: string, number: number): string[] {
  assertRepoName(repo);
  if (!Number.isInteger(number) || number < 1) throw new Error(`"${String(number)}" is not an issue number.`);
  return ["issue", "view", String(number), "--repo", repo, "--json", "number,title,body,url,labels,author,state"];
}

const ghIssueSchema = z.object({
  number: z.number().int(),
  title: z.string(),
  body: z.string().nullish(),
  url: z.string(),
  labels: z.array(z.object({ name: z.string() })).nullish(),
  author: z.object({ login: z.string().nullish() }).nullish(),
  state: z.string(),
});

/** Turns gh's JSON into one issue. Throws when the output is not what `gh issue view --json` returns. */
export function parseIssue(json: string): IssueSnapshot {
  let raw: unknown;
  try {
    raw = JSON.parse(json);
  } catch {
    throw new Error("GitHub's answer was not JSON.");
  }
  const parsed = ghIssueSchema.safeParse(raw);
  if (!parsed.success) throw new Error("GitHub's answer was not an issue in the expected format.");
  const issue = parsed.data;
  return {
    number: issue.number,
    title: issue.title,
    body: issue.body ?? "",
    url: issue.url,
    labels: (issue.labels ?? []).map((label) => label.name),
    ...(issue.author?.login ? { author: issue.author.login } : {}),
    state: issue.state,
  };
}

/** Reads one issue and its images with the `gh` command-line tool and the login it already has. Read-only. */
export function createGhIssueReader(options: { exec?: Exec; fetch?: typeof fetch } = {}): IssueReader {
  const exec = options.exec ?? execCommand;
  return {
    async getIssue(repo, number) {
      const args = issueViewArgs(repo, number);
      let stdout: string;
      try {
        stdout = (await exec("gh", args, { cwd: tmpdir() })).stdout;
      } catch (error) {
        throw new Error(`Could not read issue ${repo}#${number}: ${error instanceof Error ? error.message : String(error)}`);
      }
      const issue = parseIssue(stdout);
      // Read now, at reread time: a private image's signed address expires within minutes.
      const images = await downloadIssueImages(repo, number, issue.body, {
        gh: async (ghArgs) => (await exec("gh", ghArgs, { cwd: tmpdir() })).stdout,
        ...(options.fetch ? { fetch: options.fetch } : {}),
      });
      return images ? { ...issue, images } : issue;
    },
  };
}
