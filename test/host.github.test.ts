import { tmpdir } from "node:os";
import { describe, expect, it } from "vitest";
import { ShipyardError, type PullRequestRef } from "../src/core/types.js";
import {
  GIT_NETWORK_OPTIONS,
  assertBranch,
  assertRepo,
  createGhChangeHost,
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
