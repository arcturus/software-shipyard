import fs from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { NoAttachError, ShipyardError, type PullRequestRef } from "../src/core/types.js";
import {
  GIT_NETWORK_OPTIONS,
  assertBranch,
  assertRepo,
  commitListArgs,
  createGhChangeHost,
  createGhReader,
  failedLogArgs,
  issueCreateArgs,
  issueListArgs,
  labelCreateArgs,
  prListArgs,
  prViewDetailArgs,
  runListArgs,
  runViewArgs,
  type Exec,
  type ExecOptions,
} from "../src/host/github.js";

interface Call {
  file: string;
  args: string[];
  options: ExecOptions | undefined;
}

/** An executor that records every call and answers from `respond` (default: empty output). */
function recorder(respond: (call: Call, n: number) => string | Error = () => "") {
  const calls: Call[] = [];
  const exec: Exec = async (file, args, options) => {
    const call = { file, args, options };
    calls.push(call);
    const answer = respond(call, calls.length);
    if (answer instanceof Error) throw answer;
    return { stdout: answer, stderr: "" };
  };
  return { exec, calls };
}

const pr: PullRequestRef = { repo: "acme/demo", number: 7, url: "https://github.com/acme/demo/pull/7" };
const URL = "https://github.com/acme/demo.git";
const view = (state: string, oid?: string) => JSON.stringify({ number: 7, url: pr.url, state, mergeCommit: oid ? { oid } : null });
const VIEW_ARGS = ["pr", "view", "7", "--repo", "acme/demo", "--json", "number,url,state,mergeCommit"];
const SHA = "a".repeat(40);

const conflict = async (promise: Promise<unknown>, pattern: RegExp) => {
  const error = await promise.then(
    () => undefined,
    (caught: unknown) => caught,
  );
  expect(error).toBeInstanceOf(ShipyardError);
  expect((error as ShipyardError).code).toBe("conflict");
  expect((error as ShipyardError).message).toMatch(pattern);
};

describe("names", () => {
  it("accepts only owner/repo", () => {
    for (const good of ["acme/demo", "a-b/c.d_e", "A1/b"]) expect(() => assertRepo(good)).not.toThrow();
    for (const bad of ["acme", "acme/demo/x", "-acme/demo", "acme/-demo", "acme/de mo", "acme/demo;rm", "../demo", "acme/..", "https://github.com/acme/demo", "", "acme/demo\n"]) {
      expect(() => assertRepo(bad), bad).toThrow(ShipyardError);
    }
  });

  it("accepts only plain branch names", () => {
    for (const good of ["main", "shipyard/w-20261207-abc123", "release/1.2"]) expect(() => assertBranch(good)).not.toThrow();
    for (const bad of ["", "-main", "--upload-pack=x", "a b", "a..b", "a:b", "+main", "a~1", "a^", "/main", "main/", "a//b", "x.lock", "refs/heads/$(x)", "a\nb", "a*"]) {
      expect(() => assertBranch(bad), bad).toThrow(ShipyardError);
    }
  });
});

describe("gh change host", () => {
  it("fetches a branch by URL with the gh login, and returns its tip", async () => {
    const { exec, calls } = recorder((call) => (call.args.includes("rev-parse") ? `${SHA}\n` : ""));
    const tip = await createGhChangeHost({ exec }).fetchBranch("acme/demo", "/work/checkout", "main");
    expect(tip).toBe(SHA);
    expect(calls.map((call) => [call.file, call.args])).toEqual([
      ["git", ["-C", "/work/checkout", ...GIT_NETWORK_OPTIONS, "fetch", "--no-tags", "--quiet", URL, "refs/heads/main"]],
      ["git", ["-C", "/work/checkout", "rev-parse", "--verify", "FETCH_HEAD^{commit}"]],
    ]);
    expect(GIT_NETWORK_OPTIONS).toEqual(["-c", "credential.helper=", "-c", "credential.helper=!gh auth git-credential", "-c", "core.hooksPath=/dev/null"]);
  });

  it("pushes only the shipyard's own branches, replacing the remote one", async () => {
    const { exec, calls } = recorder();
    const host = createGhChangeHost({ exec });
    await host.pushBranch("acme/demo", "/work/checkout", "shipyard/w-1");
    expect(calls).toHaveLength(1);
    expect(calls[0]!.file).toBe("git");
    expect(calls[0]!.args).toEqual([
      "-C",
      "/work/checkout",
      ...GIT_NETWORK_OPTIONS,
      "push",
      "--force",
      "--quiet",
      URL,
      "refs/heads/shipyard/w-1:refs/heads/shipyard/w-1",
    ]);
    await expect(host.pushBranch("acme/demo", "/work/checkout", "main")).rejects.toThrow(/only pushes its own branches/);
    expect(calls).toHaveLength(1);
  });

  it("opens a pull request with the body on standard input, outside any checkout", async () => {
    const { exec, calls } = recorder(() => "https://github.com/acme/demo/pull/12\n");
    const body = "Body with `backticks`, $(danger) and\n--flags\n";
    const opened = await createGhChangeHost({ exec }).openPullRequest("acme/demo", {
      head: "shipyard/w-1",
      base: "main",
      title: "--title looks like a flag\nand has a second line",
      body,
    });
    expect(opened).toEqual({ repo: "acme/demo", number: 12, url: "https://github.com/acme/demo/pull/12" });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.file).toBe("gh");
    expect(calls[0]!.args).toEqual([
      "pr",
      "create",
      "--repo",
      "acme/demo",
      "--head",
      "shipyard/w-1",
      "--base",
      "main",
      "--title=--title looks like a flag and has a second line",
      "--body-file",
      "-",
    ]);
    expect(calls[0]!.options).toEqual({ cwd: tmpdir(), input: body });
    expect(calls[0]!.args.join(" ")).not.toContain("backticks");
  });

  it("uses the open pull request that already exists for the branch", async () => {
    const { exec, calls } = recorder((call) =>
      call.args[1] === "create" ? new Error("a pull request for branch \"shipyard/w-1\" into branch \"main\" already exists") : view("OPEN"),
    );
    const opened = await createGhChangeHost({ exec }).openPullRequest("acme/demo", { head: "shipyard/w-1", base: "main", title: "T", body: "B" });
    expect(opened).toEqual(pr);
    expect(calls[1]!.args).toEqual(["pr", "view", "shipyard/w-1", "--repo", "acme/demo", "--json", "number,url,state,mergeCommit"]);

    const failing = recorder((call) => (call.args[1] === "create" ? new Error("No commits between main and shipyard/w-1") : new Error("no pull requests found")));
    await conflict(
      createGhChangeHost({ exec: failing.exec }).openPullRequest("acme/demo", { head: "shipyard/w-1", base: "main", title: "T", body: "B" }),
      /could not open a pull request for shipyard\/w-1 on acme\/demo\. No commits between/,
    );
  });

  it("comments through standard input", async () => {
    const { exec, calls } = recorder();
    await createGhChangeHost({ exec }).comment(pr, "Review round 1: `passed`");
    expect(calls).toEqual([
      { file: "gh", args: ["pr", "comment", "7", "--repo", "acme/demo", "--body-file", "-"], options: { cwd: tmpdir(), input: "Review round 1: `passed`" } },
    ]);
  });

  it("uploads pictures with one --attach each, the body on standard input, from a temporary folder it removes", async () => {
    const stored = fs.mkdtempSync(path.join(tmpdir(), "shipyard-stored-"));
    fs.writeFileSync(path.join(stored, "01.png"), "one");
    fs.writeFileSync(path.join(stored, "02.png"), "two");
    let seen: string[] = [];
    const { exec, calls } = recorder((call) => {
      seen = fs.readdirSync(call.options!.cwd!).sort();
      return "";
    });
    const body = "Proof of work\n\n![The page says hello.](./01.png)";
    await createGhChangeHost({ exec }).commentWithImages!(pr, body, [
      { path: path.join(stored, "01.png"), alt: "The page says hello." },
      { path: path.join(stored, "02.png"), alt: "The same,\nwide." },
    ]);
    fs.rmSync(stored, { recursive: true, force: true });
    expect(calls).toHaveLength(1);
    const call = calls[0]!;
    expect(call.file).toBe("gh");
    expect(call.args).toEqual([
      ...["pr", "comment", "7", "--repo", "acme/demo", "--body-file", "-"],
      ...["--attach", "./01.png#The page says hello.", "--attach", "./02.png#The same, wide."],
    ]);
    expect(call.options!.input).toBe(body);
    const cwd = call.options!.cwd!;
    expect(path.dirname(cwd)).toBe(tmpdir());
    expect(path.basename(cwd)).toMatch(/^shipyard-attach-/);
    expect(seen).toEqual(["01.png", "02.png"]);
    expect(fs.existsSync(cwd)).toBe(false);
  });

  it("turns a gh without --attach into NoAttachError, and another failure into a conflict", async () => {
    const stored = fs.mkdtempSync(path.join(tmpdir(), "shipyard-stored-"));
    fs.writeFileSync(path.join(stored, "01.png"), "one");
    const images = [{ path: path.join(stored, "01.png"), alt: "A" }];
    const old = recorder(() => new Error("unknown flag: --attach\n\nUsage: gh pr comment"));
    await expect(createGhChangeHost({ exec: old.exec }).commentWithImages!(pr, "B", images)).rejects.toBeInstanceOf(NoAttachError);
    const failing = recorder(() => new Error("upload failed: HTTP 500"));
    await conflict(createGhChangeHost({ exec: failing.exec }).commentWithImages!(pr, "B", images), /upload failed: HTTP 500/);
    fs.rmSync(stored, { recursive: true, force: true });
    for (const call of [...old.calls, ...failing.calls]) expect(fs.existsSync(call.options!.cwd!)).toBe(false);
  });

  it("comments on an issue through standard input, and refuses a bad issue number", async () => {
    const { exec, calls } = recorder();
    const host = createGhChangeHost({ exec });
    await host.commentOnIssue!("acme/demo", 12, "**Proof of work:** 1 screenshot");
    expect(calls).toEqual([
      { file: "gh", args: ["issue", "comment", "12", "--repo", "acme/demo", "--body-file", "-"], options: { cwd: tmpdir(), input: "**Proof of work:** 1 screenshot" } },
    ]);
    await expect(host.commentOnIssue!("acme/demo", 0, "B")).rejects.toBeInstanceOf(ShipyardError);
    await expect(host.commentOnIssue!("acme/demo/x", 3, "B")).rejects.toBeInstanceOf(ShipyardError);
    expect(calls).toHaveLength(1);
  });

  it("opens an issue with its body through standard input, and returns its number and address", async () => {
    const { exec, calls } = recorder(() => "https://github.com/acme/demo/issues/42\n");
    const host = createGhChangeHost({ exec });
    expect(await host.createIssue!("acme/demo", { title: "Add a list\nof things", body: "Why it matters." })).toEqual({ number: 42, url: "https://github.com/acme/demo/issues/42" });
    expect(calls).toEqual([
      { file: "gh", args: ["issue", "create", "--repo", "acme/demo", "--title=Add a list of things", "--body-file", "-"], options: { cwd: tmpdir(), input: "Why it matters." } },
    ]);
    await expect(host.createIssue!("acme/demo/x", { title: "T", body: "" })).rejects.toBeInstanceOf(ShipyardError);
    await expect(host.createIssue!("acme/demo", { title: " ", body: "" })).rejects.toBeInstanceOf(ShipyardError);
    expect(calls).toHaveLength(1);
    const failing = recorder(() => new Error("HTTP 403"));
    await expect(createGhChangeHost({ exec: failing.exec }).createIssue!("acme/demo", { title: "T", body: "" })).rejects.toThrow(/open an issue on acme\/demo/);
  });

  it("builds one --label per label for gh issue create, and label create without --force", () => {
    expect(issueCreateArgs("acme/demo", "T", ["human-needed"])).toContain("--label=human-needed");
    expect(issueCreateArgs("acme/demo", "T")).toEqual(["issue", "create", "--repo", "acme/demo", "--title=T", "--body-file", "-"]);
    expect(labelCreateArgs("acme/demo", "human-needed")).toEqual(["label", "create", "human-needed", "--repo", "acme/demo"]);
    expect(() => labelCreateArgs("acme/demo/x", "a")).toThrow(ShipyardError);
    expect(() => labelCreateArgs("acme/demo", "--force")).toThrow(ShipyardError);
  });

  it("creates each label first, goes on when it already exists, and opens the issue in one labelled call", async () => {
    const { exec, calls } = recorder((call) =>
      call.args[0] === "label" ? (call.args[2] === "human-needed" ? new Error('label with name "human-needed" already exists; use `--force` to update its color and description') : "") : "https://github.com/acme/demo/issues/42\n",
    );
    const host = createGhChangeHost({ exec });
    expect(await host.createIssue!("acme/demo", { title: "Plan", body: "B", labels: ["human-needed", "planning"] })).toEqual({ number: 42, url: "https://github.com/acme/demo/issues/42" });
    expect(calls).toEqual([
      { file: "gh", args: ["label", "create", "human-needed", "--repo", "acme/demo"], options: { cwd: tmpdir() } },
      { file: "gh", args: ["label", "create", "planning", "--repo", "acme/demo"], options: { cwd: tmpdir() } },
      { file: "gh", args: ["issue", "create", "--repo", "acme/demo", "--title=Plan", "--label=human-needed", "--label=planning", "--body-file", "-"], options: { cwd: tmpdir(), input: "B" } },
    ]);
    expect(calls.filter((call) => call.args[0] === "issue" && call.args[1] === "create")).toHaveLength(1);
    // Labels are only ever added: never forced, removed, edited or deleted.
    for (const call of calls) {
      const joined = call.args.join(" ");
      expect(call.args).not.toContain("--force");
      expect(call.args).not.toContain("--remove-label");
      expect(joined).not.toMatch(/^issue edit|^label delete/);
    }
  });

  it("refuses the issue when creating a label fails for another reason", async () => {
    const { exec, calls } = recorder((call) => (call.args[0] === "label" ? new Error("HTTP 403: Resource not accessible") : "https://github.com/acme/demo/issues/42\n"));
    await conflict(createGhChangeHost({ exec }).createIssue!("acme/demo", { title: "T", body: "", labels: ["x"] }), /open an issue on acme\/demo.*HTTP 403/);
    expect(calls.some((call) => call.args[0] === "issue")).toBe(false);
  });

  it("closes an issue after posting its comment through standard input, and refuses a bad issue number", async () => {
    const { exec, calls } = recorder();
    const host = createGhChangeHost({ exec });
    await host.closeIssue!("acme/demo", 12, "The incident review was accepted.");
    expect(calls).toEqual([
      { file: "gh", args: ["issue", "comment", "12", "--repo", "acme/demo", "--body-file", "-"], options: { cwd: tmpdir(), input: "The incident review was accepted." } },
      { file: "gh", args: ["issue", "close", "12", "--repo", "acme/demo"], options: { cwd: tmpdir() } },
    ]);
    await expect(host.closeIssue!("acme/demo", 0, "B")).rejects.toBeInstanceOf(ShipyardError);
    expect(calls).toHaveLength(2);
    const failing = recorder(() => new Error("HTTP 404"));
    await expect(createGhChangeHost({ exec: failing.exec }).closeIssue!("acme/demo", 3, "B")).rejects.toThrow(/close issue #3 of acme\/demo/);
  });

  it("reads whether a number is a pull request, with the issue's labels and state", async () => {
    const answers = [
      JSON.stringify({ state: "open", labels: [{ name: "human-needed" }], pull_request: { url: "x" } }),
      JSON.stringify({ state: "closed", labels: [] }),
    ];
    const { exec, calls } = recorder((_call, n) => answers[n - 1]!);
    const host = createGhChangeHost({ exec });
    expect(await host.issueKind!("acme/demo", 7)).toEqual({ pullRequest: true, labels: ["human-needed"], state: "open" });
    expect(await host.issueKind!("acme/demo", 8)).toEqual({ pullRequest: false, labels: [], state: "closed" });
    expect(calls[0]).toEqual({ file: "gh", args: ["api", "-X", "GET", "repos/acme/demo/issues/7"], options: { cwd: tmpdir() } });
    await conflict(createGhChangeHost({ exec: recorder(() => "not json").exec }).issueKind!("acme/demo", 7), /read issue #7 of acme\/demo/);
  });

  it("edits, labels, closes with a reason and reopens issues, never deleting or touching a pull request", async () => {
    const { exec, calls } = recorder((call) => (call.args[0] === "label" && call.args[2] === "old" ? new Error('label "old" already exists') : ""));
    const host = createGhChangeHost({ exec });
    await host.editIssue!("acme/demo", 12, { title: "New\ntitle", body: "New `body`" });
    await host.editIssue!("acme/demo", 12, { body: "Only body" });
    await host.labelIssue!("acme/demo", 12, { add: ["old", "planning"], remove: ["stale"] });
    await host.closeIssue!("acme/demo", 12, "Done.", "not planned");
    await host.closeIssue!("acme/demo", 12, " ", "completed");
    await host.reopenIssue!("acme/demo", 12, "Back.");
    await host.reopenIssue!("acme/demo", 12, "");
    const o = { cwd: tmpdir() };
    expect(calls).toEqual([
      { file: "gh", args: ["issue", "edit", "12", "--repo", "acme/demo", "--title=New title", "--body-file", "-"], options: { ...o, input: "New `body`" } },
      { file: "gh", args: ["issue", "edit", "12", "--repo", "acme/demo", "--body-file", "-"], options: { ...o, input: "Only body" } },
      { file: "gh", args: ["label", "create", "old", "--repo", "acme/demo"], options: o },
      { file: "gh", args: ["label", "create", "planning", "--repo", "acme/demo"], options: o },
      { file: "gh", args: ["issue", "edit", "12", "--repo", "acme/demo", "--add-label=old", "--add-label=planning", "--remove-label=stale"], options: o },
      { file: "gh", args: ["issue", "comment", "12", "--repo", "acme/demo", "--body-file", "-"], options: { ...o, input: "Done." } },
      { file: "gh", args: ["issue", "close", "12", "--repo", "acme/demo", "--reason=not planned"], options: o },
      { file: "gh", args: ["issue", "close", "12", "--repo", "acme/demo", "--reason=completed"], options: o },
      { file: "gh", args: ["issue", "reopen", "12", "--repo", "acme/demo"], options: o },
      { file: "gh", args: ["issue", "comment", "12", "--repo", "acme/demo", "--body-file", "-"], options: { ...o, input: "Back." } },
      { file: "gh", args: ["issue", "reopen", "12", "--repo", "acme/demo"], options: o },
    ]);
    await host.issueKind!("acme/demo", 12).catch(() => undefined);
    for (const call of calls) {
      expect(call.args.join(" ")).not.toMatch(/delete/i);
      expect(call.args[0]).not.toBe("pr");
      expect(call.args).not.toContain("DELETE");
    }
    await expect(host.closeIssue!("acme/demo", 12, "", "wontfix" as "completed")).rejects.toBeInstanceOf(ShipyardError);
    await expect(host.editIssue!("acme/demo", 0, { body: "B" })).rejects.toBeInstanceOf(ShipyardError);
    await expect(host.labelIssue!("acme/demo/x", 3, { add: ["a"], remove: [] })).rejects.toBeInstanceOf(ShipyardError);
    await expect(host.reopenIssue!("acme/demo", -1, "")).rejects.toBeInstanceOf(ShipyardError);
    const failing = recorder(() => new Error("HTTP 403"));
    await conflict(createGhChangeHost({ exec: failing.exec }).labelIssue!("acme/demo", 3, { add: ["a"], remove: [] }), /change the labels of issue #3 of acme\/demo.*HTTP 403/);
    expect(failing.calls.some((call) => call.args[1] === "edit")).toBe(false);
  });

  it("reads a pull request's state", async () => {
    const host = (answer: string) => createGhChangeHost({ exec: recorder(() => answer).exec });
    expect(await host(view("OPEN")).getState(pr)).toEqual({ state: "open" });
    expect(await host(view("CLOSED")).getState(pr)).toEqual({ state: "closed" });
    expect(await host(view("MERGED", SHA)).getState(pr)).toEqual({ state: "merged", mergeCommit: SHA });
    const { exec, calls } = recorder(() => view("OPEN"));
    await createGhChangeHost({ exec }).getState(pr);
    expect(calls[0]!.args).toEqual(VIEW_ARGS);
    await conflict(host("not json").getState(pr), /could not read pull request #7 of acme\/demo/);
  });

  it("merges with a merge commit, deletes the remote branch, and returns the merge commit", async () => {
    const { exec, calls } = recorder((call) => (call.args[1] === "view" ? view("MERGED", SHA) : ""));
    const merged = await createGhChangeHost({ exec }).merge(pr, { title: "Merge shipyard/w-1: Title", body: "Accepted by the owner." });
    expect(merged).toEqual({ mergeCommit: SHA });
    expect(calls[0]).toEqual({
      file: "gh",
      args: ["pr", "merge", "7", "--repo", "acme/demo", "--merge", "--delete-branch", "--subject=Merge shipyard/w-1: Title", "--body-file", "-"],
      options: { cwd: tmpdir(), input: "Accepted by the owner." },
    });
    expect(calls[1]!.args).toEqual(VIEW_ARGS);
  });

  it("treats a pull request that was already merged as merged", async () => {
    const { exec } = recorder((call) => (call.args[1] === "merge" ? new Error("Pull request #7 was already merged") : view("MERGED", SHA)));
    expect(await createGhChangeHost({ exec }).merge(pr, { title: "T", body: "B" })).toEqual({ mergeCommit: SHA });
  });

  it("reports a merge that GitHub refused, in GitHub's words", async () => {
    const refusedMerge = recorder((call) => (call.args[1] === "merge" ? new Error("Pull request #7 is not mergeable: the merge commit cannot be cleanly created.") : view("OPEN")));
    await conflict(createGhChangeHost({ exec: refusedMerge.exec }).merge(pr, { title: "T", body: "B" }), /could not merge pull request #7 of acme\/demo\. .*not mergeable/);
    // The command said nothing, but the pull request is not merged: still a failure.
    const silent = recorder((call) => (call.args[1] === "view" ? view("OPEN") : ""));
    await conflict(createGhChangeHost({ exec: silent.exec }).merge(pr, { title: "T", body: "B" }), /It is open and has no merge commit/);
  });

  it("closes with a comment and deletes the remote branch", async () => {
    const { exec, calls } = recorder((call) => (call.args[1] === "view" ? view("OPEN") : ""));
    await createGhChangeHost({ exec }).close(pr, "Rejected: too broad.");
    expect(calls.map((call) => call.args)).toEqual([
      VIEW_ARGS,
      ["pr", "comment", "7", "--repo", "acme/demo", "--body-file", "-"],
      ["pr", "close", "7", "--repo", "acme/demo", "--delete-branch"],
    ]);
    expect(calls[1]!.options?.input).toBe("Rejected: too broad.");

    // Already closed: the comment is still left, nothing is closed twice. Already merged: refused.
    const closed = recorder((call) => (call.args[1] === "view" ? view("CLOSED") : ""));
    await createGhChangeHost({ exec: closed.exec }).close(pr, "");
    expect(closed.calls.map((call) => call.args[1])).toEqual(["view"]);
    const merged = recorder(() => view("MERGED", SHA));
    await conflict(createGhChangeHost({ exec: merged.exec }).close(pr, "No."), /could not close pull request #7.*already merged/);
  });

  it("closes without deleting the remote branch when asked to keep it", async () => {
    const { exec, calls } = recorder((call) => (call.args[1] === "view" ? view("OPEN") : ""));
    await createGhChangeHost({ exec }).close(pr, "Rejected, branch kept.", { keepBranch: true });
    expect(calls.at(-1)!.args).toEqual(["pr", "close", "7", "--repo", "acme/demo"]);
  });

  it("deletes only the shipyard's own branches on GitHub, and reports a refusal", async () => {
    const { exec, calls } = recorder();
    const host = createGhChangeHost({ exec });
    await host.deleteBranch("acme/demo", "shipyard/w-1");
    expect(calls).toEqual([{ file: "gh", args: ["api", "-X", "DELETE", "repos/acme/demo/git/refs/heads/shipyard/w-1"], options: { cwd: tmpdir() } }]);
    await expect(host.deleteBranch("acme/demo", "main")).rejects.toThrow(/only deletes its own branches/);
    await expect(host.deleteBranch("acme/demo", "shipyard/../main")).rejects.toThrow(ShipyardError);
    expect(calls).toHaveLength(1);
    const failing = createGhChangeHost({ exec: recorder(() => new Error("HTTP 422: Reference does not exist")).exec });
    await conflict(failing.deleteBranch("acme/demo", "shipyard/w-1"), /could not delete the branch shipyard\/w-1 of acme\/demo\. HTTP 422/);
  });

  describe("reading a pull request's checks", () => {
    const CHECKS_ARGS = ["pr", "view", "7", "--repo", "acme/demo", "--json", "headRefOid,statusCheckRollup"];
    const RUN = "https://github.com/acme/demo/actions/runs/123/job/456";
    const run = (name: string, status: string, conclusion: string | null, url = RUN) => ({
      __typename: "CheckRun",
      name,
      workflowName: "ci",
      status,
      conclusion,
      detailsUrl: url,
    });
    const status = (context: string, state: string) => ({ __typename: "StatusContext", context, state, targetUrl: `https://ci.example/${context}` });
    const rollup = (entries: unknown[] | null) => JSON.stringify({ headRefOid: SHA, statusCheckRollup: entries });
    const host = (entries: unknown[] | null, workflow = ".github/workflows/ci.yml") => {
      const rec = recorder((call) => (call.args[0] === "api" ? JSON.stringify({ path: workflow }) : rollup(entries)));
      return { host: createGhChangeHost({ exec: rec.exec }), calls: rec.calls };
    };

    it("all passed", async () => {
      const { host: h, calls } = host([run("test", "COMPLETED", "SUCCESS"), status("deploy/preview", "SUCCESS")]);
      expect(await h.getChecks!(pr)).toEqual({
        headCommit: SHA,
        checks: [
          { name: "ci / test", state: "passed", url: RUN },
          { name: "deploy/preview", state: "passed", url: "https://ci.example/deploy/preview" },
        ],
      });
      expect(calls).toEqual([{ file: "gh", args: CHECKS_ARGS, options: { cwd: tmpdir() } }]);
    });

    it("one failed, with the workflow file of its run", async () => {
      const { host: h, calls } = host([run("test", "COMPLETED", "FAILURE"), run("lint", "COMPLETED", "SUCCESS", "https://github.com/acme/demo/actions/runs/124/job/1")]);
      const { checks } = await h.getChecks!(pr);
      expect(checks).toEqual([
        { name: "ci / test", state: "failed", url: RUN, workflowPath: ".github/workflows/ci.yml" },
        { name: "ci / lint", state: "passed", url: "https://github.com/acme/demo/actions/runs/124/job/1" },
      ]);
      expect(calls[1]!.args).toEqual(["api", "-X", "GET", "repos/acme/demo/actions/runs/123"]);
      expect(calls).toHaveLength(2);
    });

    it("some running: queued, in progress and pending statuses", async () => {
      const { host: h } = host([run("test", "IN_PROGRESS", null), run("build", "QUEUED", ""), status("ext", "PENDING"), run("lint", "COMPLETED", "SUCCESS")]);
      expect((await h.getChecks!(pr)).checks.map((check) => check.state)).toEqual(["running", "running", "running", "passed"]);
    });

    it("none reported", async () => {
      expect(await host(null).host.getChecks!(pr)).toEqual({ headCommit: SHA, checks: [] });
      expect(await host([]).host.getChecks!(pr)).toEqual({ headCommit: SHA, checks: [] });
    });

    it("skipped and neutral count as passed", async () => {
      const { host: h } = host([run("a", "COMPLETED", "SKIPPED"), run("b", "COMPLETED", "NEUTRAL")]);
      expect((await h.getChecks!(pr)).checks.map((check) => check.state)).toEqual(["passed", "passed"]);
    });

    it("cancelled and timed out count as failed, as does a failing status", async () => {
      const { host: h } = host([run("a", "COMPLETED", "CANCELLED"), run("b", "COMPLETED", "TIMED_OUT"), status("ext", "ERROR")]);
      expect((await h.getChecks!(pr)).checks.map((check) => check.state)).toEqual(["failed", "failed", "failed"]);
    });

    it("ignores a workflow path that is not a plain file path, and a check run of another repository", async () => {
      const odd = host([run("test", "COMPLETED", "FAILURE")], "../../etc/passwd");
      expect((await odd.host.getChecks!(pr)).checks[0]!.workflowPath).toBeUndefined();
      const other = host([run("test", "COMPLETED", "FAILURE", "https://github.com/evil/repo/actions/runs/1/job/2")]);
      expect((await other.host.getChecks!(pr)).checks[0]!.workflowPath).toBeUndefined();
      expect(other.calls).toHaveLength(1);
    });

    it("reads the failed log of an Actions check, cut to its last 4000 characters", async () => {
      const { exec, calls } = recorder(() => `${"x".repeat(5000)}END`);
      const h = createGhChangeHost({ exec });
      const log = await h.failedLog!(pr, { name: "ci / test", state: "failed", url: RUN });
      expect(log).toHaveLength(4000);
      expect(log!.endsWith("END")).toBe(true);
      expect(calls[0]!.args).toEqual(["run", "view", "123", "--repo", "acme/demo", "--log-failed"]);
      expect(await h.failedLog!(pr, { name: "ext", state: "failed", url: "https://ci.example/ext" })).toBeUndefined();
      expect(calls).toHaveLength(1);
    });

    it("refuses a bad pull request and reports what gh said", async () => {
      const { host: h, calls } = host([]);
      await expect(h.getChecks!({ ...pr, number: 0 })).rejects.toThrow(ShipyardError);
      expect(calls).toEqual([]);
      const failing = createGhChangeHost({ exec: recorder(() => new Error("HTTP 502")).exec });
      await conflict(failing.getChecks!(pr), /could not read the checks of pull request #7 of acme\/demo\. HTTP 502/);
    });
  });

  it("refuses bad names before running anything", async () => {
    const { exec, calls } = recorder();
    const host = createGhChangeHost({ exec });
    const invalid = async (promise: Promise<unknown>) => {
      const error = await promise.then(
        () => undefined,
        (caught: unknown) => caught,
      );
      expect(error).toBeInstanceOf(ShipyardError);
      expect((error as ShipyardError).code).toBe("invalid");
    };
    await invalid(host.fetchBranch("acme/demo --upload-pack=x", "/c", "main"));
    await invalid(host.fetchBranch("acme/demo", "/c", "--upload-pack=x"));
    await invalid(host.pushBranch("acme", "/c", "shipyard/w-1"));
    await invalid(host.pushBranch("acme/demo", "/c", "shipyard/../main"));
    await invalid(host.openPullRequest("acme/demo", { head: "shipyard/w 1", base: "main", title: "T", body: "B" }));
    await invalid(host.openPullRequest("acme/demo", { head: "shipyard/w-1", base: "-main", title: "T", body: "B" }));
    await invalid(host.openPullRequest("acme/demo", { head: "shipyard/w-1", base: "main", title: " \n ", body: "B" }));
    await invalid(host.comment({ ...pr, repo: "acme/demo/x" }, "B"));
    await invalid(host.getState({ ...pr, number: 0 }));
    await invalid(host.merge({ ...pr, number: 1.5 }, { title: "T", body: "B" }));
    await invalid(host.close({ ...pr, repo: "x" }, "B"));
    expect(calls).toEqual([]);
  });

  it("turns a failing git or gh into a conflict a person can read", async () => {
    const failing = createGhChangeHost({ exec: recorder(() => new Error("remote: Permission to acme/demo.git denied")).exec });
    await conflict(failing.fetchBranch("acme/demo", "/c", "main"), /could not fetch main from acme\/demo\. remote: Permission/);
    await conflict(failing.pushBranch("acme/demo", "/c", "shipyard/w-1"), /could not push shipyard\/w-1 to acme\/demo/);
    await conflict(failing.comment(pr, "B"), /could not comment on pull request #7/);
    const odd = createGhChangeHost({ exec: recorder(() => "not a commit").exec });
    await conflict(odd.fetchBranch("acme/demo", "/c", "main"), /Unexpected answer from git/);
  });
});

describe("a signed-out gh", () => {
  it("gives an error that names gh auth login and still holds the tool's own words", async () => {
    const raw = "To get started with GitHub CLI, please run:  gh auth login\nAlternatively, populate the GH_TOKEN environment variable.";
    const { exec } = recorder(() => new Error(raw));
    const error = await createGhChangeHost({ exec }).comment(pr, "B").catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ShipyardError);
    const text = (error as Error).message;
    expect(text).toMatch(/^GitHub: could not comment on pull request #7 of acme\/demo\. gh is not signed in to GitHub: run `gh auth login`/);
    expect(text).toContain(raw);
    // Another failure is left as it was.
    const other = await createGhChangeHost({ exec: recorder(() => new Error("HTTP 502")).exec }).comment(pr, "B").catch((e: unknown) => e);
    expect((other as Error).message).toBe("GitHub: could not comment on pull request #7 of acme/demo. HTTP 502");
  });
});

describe("reading for the chat", () => {
  const WRITES = ["create", "edit", "merge", "close", "comment", "delete", "--force"];
  const builders: [string, string[]][] = [
    ["prListArgs", prListArgs("acme/demo", { state: "all", limit: 21 })],
    ["prViewDetailArgs", prViewDetailArgs("acme/demo", 7)],
    ["runListArgs", runListArgs("acme/demo", { branch: "main", status: "failure", limit: 21 })],
    ["runViewArgs", runViewArgs("acme/demo", "42")],
    ["issueListArgs", issueListArgs("acme/demo", { state: "closed", limit: 21 })],
    ["commitListArgs", commitListArgs("acme/demo", { limit: 21 })],
    ["failedLogArgs", failedLogArgs("acme/demo", "42")],
  ];

  it.each(builders)("%s is read-only: no write subcommand or flag, and api only with -X GET", (_name, args) => {
    // Subcommands are the leading words; flags start with -. A --json field list such as "comments" is neither.
    const subcommands = args.slice(0, args[0] === "api" ? 1 : 2);
    const flags = args.filter((arg) => arg.startsWith("-")).map((arg) => arg.replace(/=.*$/, ""));
    for (const word of [...subcommands, ...flags]) expect(WRITES).not.toContain(word.replace(/^--?/, ""));
    expect(flags).not.toContain("--force");
    expect(["pr list", "pr view", "run list", "run view", "issue list", "api"]).toContain(args[0] === "api" ? "api" : `${args[0]} ${args[1]}`);
    if (args[0] === "api") {
      expect(args.slice(1, 3)).toEqual(["-X", "GET"]);
      expect(args.filter((arg) => arg === "-X" || arg.startsWith("--method"))).toHaveLength(1);
    }
  });

  it("checks what reaches the command line", () => {
    expect(() => prListArgs("acme/demo; rm", { state: "open", limit: 5 })).toThrow(ShipyardError);
    expect(() => runListArgs("acme/demo", { branch: "--force", limit: 5 })).toThrow(ShipyardError);
    expect(() => runListArgs("acme/demo", { status: "deleted" as never, limit: 5 })).toThrow(ShipyardError);
    expect(() => issueListArgs("acme/demo", { state: "open", limit: 0 })).toThrow(ShipyardError);
    expect(() => runViewArgs("acme/demo", "42 --log")).toThrow(ShipyardError);
  });

  it("summarises a pull request's checks", async () => {
    const { exec, calls } = recorder(() =>
      JSON.stringify([
        {
          number: 7,
          title: "T",
          author: { login: "ada" },
          headRefName: "feature",
          baseRefName: "main",
          isDraft: false,
          state: "OPEN",
          reviewDecision: "REVIEW_REQUIRED",
          statusCheckRollup: [
            { __typename: "CheckRun", name: "test", status: "COMPLETED", conclusion: "FAILURE" },
            { __typename: "CheckRun", name: "lint", status: "COMPLETED", conclusion: "SUCCESS" },
            { __typename: "StatusContext", context: "deploy", state: "PENDING" },
          ],
          createdAt: "2026-12-01T00:00:00Z",
          updatedAt: "2026-12-02T00:00:00Z",
          url: pr.url,
        },
      ]),
    );
    const [found] = await createGhReader({ exec }).listPullRequests("acme/demo", { state: "open", limit: 21 });
    expect(found).toMatchObject({ number: 7, author: "ada", branch: "feature", draft: false, reviewDecision: "REVIEW_REQUIRED", checks: { passed: 1, failed: 1, running: 1 } });
    expect(calls[0]!.args).toEqual(prListArgs("acme/demo", { state: "open", limit: 21 }));
  });

  it("reads a failed run's whole failed log, and no log for a passed run", async () => {
    const runJson = (conclusion: string) =>
      JSON.stringify({
        databaseId: 42,
        workflowName: "CI",
        displayTitle: "Fix",
        headBranch: "main",
        event: "push",
        status: "completed",
        conclusion,
        headSha: SHA,
        createdAt: "2026-12-01T00:00:00Z",
        startedAt: "2026-12-01T00:00:00Z",
        updatedAt: "2026-12-01T00:01:30Z",
        url: "https://github.com/acme/demo/actions/runs/42",
        jobs: [{ name: "test", status: "completed", conclusion, steps: [{ number: 1, name: "npm test", status: "completed", conclusion }] }],
      });
    const log = "z".repeat(9000);
    const failed = recorder((call) => (call.args[0] === "run" && call.args.includes("--log-failed") ? log : runJson("failure")));
    const run = await createGhReader({ exec: failed.exec }).getRun("acme/demo", "42");
    expect(run).toMatchObject({ id: "42", conclusion: "failure", durationSeconds: 90, commit: SHA, jobs: [{ name: "test", steps: [{ name: "npm test" }] }] });
    expect(run.failedLog).toBe(log);
    expect(failed.calls.map((call) => call.args)).toEqual([runViewArgs("acme/demo", "42"), failedLogArgs("acme/demo", "42")]);

    const passed = recorder(() => runJson("success"));
    expect((await createGhReader({ exec: passed.exec }).getRun("acme/demo", "42")).failedLog).toBeUndefined();
    expect(passed.calls).toHaveLength(1);
  });

  it("lists commits through gh api with -X GET", async () => {
    const { exec, calls } = recorder(() =>
      JSON.stringify([{ sha: SHA, html_url: "https://github.com/acme/demo/commit/a", author: null, commit: { message: "First line\n\nMore", author: { name: "Ada", date: "2026-12-01T00:00:00Z" } } }]),
    );
    expect(await createGhReader({ exec }).listCommits("acme/demo", { limit: 3 })).toEqual([
      { sha: SHA, message: "First line", author: "Ada", date: "2026-12-01T00:00:00Z", url: "https://github.com/acme/demo/commit/a" },
    ]);
    expect(calls[0]!.args).toEqual(["api", "-X", "GET", "repos/acme/demo/commits", "-f", "per_page=3"]);
  });
});
