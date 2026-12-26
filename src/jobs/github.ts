import { execFile } from "node:child_process";
import { z } from "zod";
import { ShipyardError, type ImageType, type IssueImages } from "../core/types.js";
import { withGhLoginHint } from "../host/github.js";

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
  /** Downloads the images the issue's text links to on GitHub's attachment hosts (see `downloadIssueImages`). */
  readImages?(repo: string, issue: Issue): Promise<IssueImages | undefined>;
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
        throw new Error(`Could not read the open issues of ${repo}: ${withGhLoginHint(error instanceof Error ? error.message : String(error))}`);
      }
      return parseIssues(stdout);
    },
    readImages: (repo, issue) => downloadIssueImages(repo, issue.number, issue.body, { gh: (args) => exec(bin, args) }),
  };
}

// ------------------------------------------------------------------ images

/** The hosts an issue's image is read from. A link or redirect to any other host is never requested. */
export const IMAGE_HOSTS = ["github.com", "private-user-images.githubusercontent.com", "user-images.githubusercontent.com"] as const;

/** How many redirects one download follows, each checked against `IMAGE_HOSTS`. */
const MAX_REDIRECTS = 5;

/** True for an https URL on a GitHub attachment host; on github.com only under `/user-attachments/assets/`. */
export function isAttachmentUrl(raw: string): boolean {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return false;
  }
  if (url.protocol !== "https:" || url.username || url.password || url.port) return false;
  const host = url.hostname.toLowerCase();
  if (!(IMAGE_HOSTS as readonly string[]).includes(host)) return false;
  return host !== "github.com" || url.pathname.startsWith("/user-attachments/assets/");
}

/** The attachment links in an issue's text, in order, each once. Links to other hosts are left out. */
export function attachmentLinks(body: string): string[] {
  const links: string[] = [];
  for (const [raw] of body.matchAll(/https:\/\/[^\s"'<>()[\]]+/g)) {
    if (isAttachmentUrl(raw) && !links.includes(raw)) links.push(raw);
  }
  return links;
}

/** The image type of `data` by its first bytes, or undefined when it is not a PNG, JPEG, GIF or WebP. */
export function sniffImage(data: Uint8Array): ImageType | undefined {
  const starts = (bytes: number[], at = 0) => bytes.every((byte, i) => data[at + i] === byte);
  const ascii = (text: string) => [...text].map((c) => c.charCodeAt(0));
  if (starts([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return "image/png";
  if (starts([0xff, 0xd8, 0xff])) return "image/jpeg";
  if (starts(ascii("GIF87a")) || starts(ascii("GIF89a"))) return "image/gif";
  if (starts(ascii("RIFF")) && starts(ascii("WEBP"), 8)) return "image/webp";
  return undefined;
}

const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

/**
 * The signed address GitHub gives an attachment in the issue's rendered HTML, matched by the
 * attachment's id. A private repository's image can only be read through it, and it expires
 * within minutes, so it is read just before the download.
 */
export function signedUrls(html: string): Map<string, string> {
  const found = new Map<string, string>();
  for (const [, raw] of html.matchAll(/(?:src|href)="([^"]+)"/g)) {
    const url = raw!.replace(/&amp;/g, "&");
    const id = UUID.exec(url)?.[0]?.toLowerCase();
    if (id && isAttachmentUrl(url) && new URL(url).hostname === "private-user-images.githubusercontent.com" && !found.has(id)) found.set(id, url);
  }
  return found;
}

/** Reads one URL, following redirects by hand: every hop must be on `IMAGE_HOSTS`. */
async function fetchImage(start: string, fetcher: typeof fetch, maxBytes: number): Promise<Uint8Array> {
  let url = start;
  for (let hop = 0; ; hop++) {
    // Checked before every request, so no request leaves for another host.
    if (!isAttachmentUrl(url)) throw new Error(`it leads to ${new URL(url).hostname}, which is not a GitHub attachment host`);
    const response = await fetcher(url, { redirect: "manual", signal: AbortSignal.timeout(60_000) });
    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get("location");
      if (!location) throw new Error(`GitHub answered ${response.status} without a location`);
      if (hop >= MAX_REDIRECTS) throw new Error("it redirects too many times");
      url = new URL(location, url).toString();
      continue;
    }
    if (!response.ok) throw new Error(`GitHub answered ${response.status}`);
    if (Number(response.headers.get("content-length") ?? 0) > maxBytes) throw new Error(`it is over the size limit of ${maxBytes} bytes`);
    const chunks: Uint8Array[] = [];
    let size = 0;
    if (response.body) {
      for await (const chunk of response.body) {
        size += chunk.byteLength;
        if (size > maxBytes) throw new Error(`it is over the size limit of ${maxBytes} bytes`);
        chunks.push(chunk);
      }
    }
    return Buffer.concat(chunks);
  }
}

export interface ImageDownloadOptions {
  /** Runs `gh` with these arguments and returns its output, with the shipyard's own login. */
  gh: (args: string[]) => Promise<string>;
  fetch?: typeof fetch;
  /** The owner set no limits; these exist for tests and stay unlimited by default. */
  maxImages?: number;
  maxBytes?: number;
}

/**
 * Downloads the images an issue's text links to on GitHub's attachment hosts. Never throws: a
 * link that cannot be read, is not an allowed image type or is over a limit is skipped with its reason.
 * Only the `gh` call carries the login; the downloads carry no token.
 */
export async function downloadIssueImages(repo: string, number: number, body: string, options: ImageDownloadOptions): Promise<IssueImages | undefined> {
  const links = attachmentLinks(body);
  if (links.length === 0) return undefined;
  const fetcher = options.fetch ?? fetch;
  const maxImages = options.maxImages ?? Infinity;
  const maxBytes = options.maxBytes ?? Infinity;
  const result: IssueImages = { images: [], skipped: [] };

  let signed = new Map<string, string>();
  try {
    assertRepoName(repo);
    const json = await options.gh(["api", `repos/${repo}/issues/${number}`, "-H", "Accept: application/vnd.github.full+json"]);
    const html = (JSON.parse(json) as { body_html?: unknown }).body_html;
    if (typeof html === "string") signed = signedUrls(html);
  } catch {
    // Without the rendered text a public image can still be read from its link; a private one fails below and is named.
  }

  for (const link of links) {
    if (result.images.length >= maxImages) {
      result.skipped.push({ link, reason: `The issue has more than ${maxImages} images; only the first ${maxImages} were read.` });
      continue;
    }
    const id = UUID.exec(link)?.[0]?.toLowerCase();
    try {
      const data = await fetchImage((id && signed.get(id)) || link, fetcher, maxBytes);
      const type = sniffImage(data);
      if (!type) {
        result.skipped.push({ link, reason: "It is not a PNG, JPEG, GIF or WebP image." });
        continue;
      }
      result.images.push({ link, type, data });
    } catch (error) {
      result.skipped.push({ link, reason: `It could not be read: ${error instanceof Error ? error.message : String(error)}.` });
    }
  }
  return result;
}
