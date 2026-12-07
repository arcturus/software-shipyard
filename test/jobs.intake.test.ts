import { describe, expect, it } from "vitest";
import { ShipyardError, type Signal } from "../src/core/types.js";
import {
  assertRepoName,
  createGhIssueSource,
  isRepoName,
  issueListArgs,
  parseIssues,
  type Issue,
  type IssueSource,
} from "../src/jobs/github.js";
import { handlers } from "../src/jobs/index.js";
import { createIntakeHandler } from "../src/jobs/intake.js";
import { createFakeWorker } from "../src/worker/fake.js";
import { stubContext, workItem } from "./jobs.stub.js";

function issue(number: number, extra: Partial<Issue> = {}): Issue {
  return {
    number,
    title: `Issue ${number}`,
    body: `Body of ${number}`,
    url: `https://github.com/acme/app/issues/${number}`,
    labels: [],
    ...extra,
  };
}

function source(byRepo: Record<string, Issue[]>): IssueSource & { calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    async listOpenIssues(repo) {
      calls.push(repo);
      return byRepo[repo] ?? [];
    },
  };
}

const github = (ref: string, extra: Partial<Signal> = {}): Signal => ({ kind: "github", ref, ...extra });

describe("intake handler", () => {
  it("is registered, uses no worker and needs no checkout", () => {
    const registered = handlers.find((handler) => handler.type === "intake");
    expect(registered?.usesWorker).toBe(false);
    expect(registered?.needsCheckout).toBe(false);
  });

  it("creates a work item for each open issue, oldest first, and never calls the worker", async () => {
    let workerCalls = 0;
    const worker = createFakeWorker(() => {
      workerCalls++;
      return {};
    });
    const issues = source({
      "acme/app": [issue(7, { labels: ["bug"], author: "sam" }), issue(3, { body: "" })],
    });
    const { ctx, workItems, job } = stubContext(worker, { type: "intake", project: { signals: [github("acme/app")] } });

    const { summary } = await createIntakeHandler({ issues }).run(ctx);

    expect(issues.calls).toEqual(["acme/app"]);
    expect(workerCalls).toBe(0);
    expect(job.spentUsd).toBe(0);
    expect(workItems.map((item) => item.source)).toEqual([
      { type: "github-issue", repo: "acme/app", number: 3, url: "https://github.com/acme/app/issues/3", labels: [] },
      {
        type: "github-issue",
        repo: "acme/app",
        number: 7,
        url: "https://github.com/acme/app/issues/7",
        labels: ["bug"],
        author: "sam",
      },
    ]);
    expect(workItems[0]?.title).toBe("Issue 3");
    expect(workItems[0]?.intent).toBe("(The issue has no description.)");
    expect(workItems[1]?.intent).toBe("Body of 7");
    expect(workItems.every((item) => item.status === "new")).toBe(true);
    expect(summary).toContain("2 work items created");
    expect(summary).toContain("0 issues left for people");
  });

  it("leaves issues with an excluded label for people, whatever the case of the label", async () => {
    const issues = source({
      "acme/app": [issue(1, { labels: ["Human-Needed"] }), issue(2, { labels: ["bug"] }), issue(3, { labels: ["HUMAN-NEEDED", "bug"] })],
    });
    const { ctx, workItems, logs } = stubContext(createFakeWorker(), {
      type: "intake",
      project: { signals: [github("acme/app")] },
    });

    const { summary } = await createIntakeHandler({ issues }).run(ctx);

    expect(workItems.map((item) => (item.source.type === "github-issue" ? item.source.number : 0))).toEqual([2]);
    expect(summary).toContain("1 work item created");
    expect(summary).toContain("2 issues left for people");
    expect(logs.some((line) => line.includes("#1") && line.includes("Human-Needed"))).toBe(true);
  });

  it("uses the signal's own excluded labels, and an empty list excludes nothing", async () => {
    const byRepo = {
      "acme/app": [issue(1, { labels: ["human-needed"] }), issue(2, { labels: ["Wontfix"] })],
      "acme/site": [issue(1, { labels: ["human-needed"] })],
    };
    const { ctx, workItems } = stubContext(createFakeWorker(), {
      type: "intake",
      project: { signals: [github("acme/app", { excludeLabels: ["wontfix"] }), github("acme/site", { excludeLabels: [] })] },
    });

    await createIntakeHandler({ issues: source(byRepo) }).run(ctx);

    expect(
      workItems.map((item) => (item.source.type === "github-issue" ? `${item.source.repo}#${item.source.number}` : "")),
    ).toEqual(["acme/app#1", "acme/site#1"]);
  });

  it("skips issues that already have a work item, including dropped ones and ones created meanwhile", async () => {
    const existing = [
      workItem("w-a", {
        status: "dropped",
        source: { type: "github-issue", repo: "Acme/App", number: 1, url: "u", labels: [] },
      }),
      workItem("w-b", { source: { type: "manual" } }),
    ];
    const issues = source({ "acme/app": [issue(1), issue(2), issue(3)] });
    const { ctx, workItems } = stubContext(createFakeWorker(), {
      type: "intake",
      project: { signals: [github("acme/app")] },
      workItems: existing,
      conflictOn: [3],
    });

    const { summary } = await createIntakeHandler({ issues }).run(ctx);

    expect(workItems).toHaveLength(3);
    expect(workItems[2]?.source).toMatchObject({ number: 2 });
    expect(summary).toContain("1 work item created");
    expect(summary).toContain("2 already known");

    // A second run creates nothing.
    const again = await createIntakeHandler({ issues: source({ "acme/app": [issue(1), issue(2)] }) }).run(ctx);
    expect(workItems).toHaveLength(3);
    expect(again.summary).toContain("0 work items created");
  });

  it("ends with an explanation, not an error, when the project has no GitHub signal", async () => {
    const issues = source({});
    const { ctx, workItems } = stubContext(createFakeWorker(), {
      type: "intake",
      project: { signals: [{ kind: "jira", ref: "DEMO" }] },
    });

    const { summary } = await createIntakeHandler({ issues }).run(ctx);

    expect(summary).toMatch(/no GitHub signal/);
    expect(issues.calls).toEqual([]);
    expect(workItems).toEqual([]);
  });

  it("asks the core about pull requests merged or closed on GitHub, and reports them", async () => {
    const quiet = stubContext(createFakeWorker(), { type: "intake", project: { signals: [github("acme/app")] } });
    const first = await createIntakeHandler({ issues: source({}) }).run(quiet.ctx);
    expect(quiet.calls).toEqual(["syncPullRequests"]);
    expect(first.summary).not.toMatch(/Pull requests/);

    const found = stubContext(createFakeWorker(), {
      type: "intake",
      project: { signals: [github("acme/app")] },
      synced: { merged: ["w-1", "w-2"], closed: ["w-3"] },
    });
    const second = await createIntakeHandler({ issues: source({ "acme/app": [issue(1)] }) }).run(found.ctx);
    expect(second.summary).toContain("1 work item created");
    expect(second.summary).toContain("Pull requests: 2 merged on GitHub and 1 closed there without merging were recorded.");
    expect(found.logs.join("\n")).toMatch(/pull request of w-3 was closed/);

    // Also without a GitHub signal: pull requests come from the repository, not from the signals.
    const noSignal = stubContext(createFakeWorker(), { type: "intake", synced: { merged: ["w-9"], closed: [] } });
    const third = await createIntakeHandler({ issues: source({}) }).run(noSignal.ctx);
    expect(third.summary).toMatch(/no GitHub signal.*1 merged on GitHub/s);
  });

  it("still reads the issues when the pull requests cannot be checked", async () => {
    const stub = stubContext(createFakeWorker(), {
      type: "intake",
      project: { signals: [github("acme/app")] },
      synced: new ShipyardError("conflict", "GitHub: could not read pull request #7."),
    });
    const { summary } = await createIntakeHandler({ issues: source({ "acme/app": [issue(1)] }) }).run(stub.ctx);
    expect(stub.workItems).toHaveLength(1);
    expect(summary).toContain("pull requests could not be checked");
    expect(stub.logs.join("\n")).toContain("could not read pull request #7");
  });

  it("refuses a signal that is not a repository name, and fails when GitHub cannot be read", async () => {
    const bad = stubContext(createFakeWorker(), { type: "intake", project: { signals: [github("not a repo; rm -rf")] } });
    await expect(createIntakeHandler({ issues: source({}) }).run(bad.ctx)).rejects.toMatchObject({ code: "invalid" });

    const failing: IssueSource = {
      async listOpenIssues() {
        throw new Error("Could not read the open issues of acme/app: HTTP 404");
      },
    };
    const good = stubContext(createFakeWorker(), { type: "intake", project: { signals: [github("acme/app")] } });
    await expect(createIntakeHandler({ issues: failing }).run(good.ctx)).rejects.toThrow(/HTTP 404/);
    expect(good.workItems).toEqual([]);
  });
});

describe("gh issue source", () => {
  it("builds one read-only call with the repository as a separate argument", () => {
    expect(issueListArgs("arcturus/software-shipyard")).toEqual([
      "issue",
      "list",
      "--repo",
      "arcturus/software-shipyard",
      "--state",
      "open",
      "--json",
      "number,title,body,url,labels,author",
      "--limit",
      "200",
    ]);
  });

  it("accepts only owner/repo names", () => {
    for (const ok of ["acme/app", "a/b", "Acme-Inc/my.repo_2"]) expect(isRepoName(ok)).toBe(true);
    for (const bad of [
      "",
      "acme",
      "acme/app/extra",
      "acme/ app",
      "acme/app; rm -rf /",
      "$(whoami)/x",
      "-R/x",
      "acme/-x",
      "../etc/passwd",
      "https://github.com/acme/app",
      "acme/app\n--web",
    ]) {
      expect(isRepoName(bad)).toBe(false);
      expect(() => assertRepoName(bad)).toThrow(ShipyardError);
      expect(() => issueListArgs(bad)).toThrow(ShipyardError);
    }
  });

  it("parses what gh returns, including an empty list and missing fields", () => {
    expect(parseIssues("[]")).toEqual([]);
    const json = JSON.stringify([
      {
        number: 12,
        title: "Crash on start",
        body: "It crashes.",
        url: "https://github.com/acme/app/issues/12",
        labels: [{ id: "L1", name: "bug", color: "d73a4a", description: "" }],
        author: { id: "U1", is_bot: false, login: "sam", name: "Sam" },
      },
      { number: 13, title: "No body", body: null, url: "https://github.com/acme/app/issues/13", labels: [], author: null },
    ]);
    expect(parseIssues(json)).toEqual([
      {
        number: 12,
        title: "Crash on start",
        body: "It crashes.",
        url: "https://github.com/acme/app/issues/12",
        labels: ["bug"],
        author: "sam",
      },
      { number: 13, title: "No body", body: "", url: "https://github.com/acme/app/issues/13", labels: [] },
    ]);
    expect(() => parseIssues("not json")).toThrow(/not JSON/);
    expect(() => parseIssues('{"message":"Not Found"}')).toThrow(/expected format/);
  });

  it("runs gh with those arguments and reports a failure with the repository name", async () => {
    const calls: { file: string; args: string[] }[] = [];
    const ok = createGhIssueSource({
      bin: "gh-test",
      exec: async (file, args) => {
        calls.push({ file, args });
        return "[]";
      },
    });
    expect(await ok.listOpenIssues("acme/app")).toEqual([]);
    expect(calls).toEqual([{ file: "gh-test", args: issueListArgs("acme/app") }]);

    const failing = createGhIssueSource({
      exec: async () => {
        throw new Error("HTTP 404: Not Found");
      },
    });
    await expect(failing.listOpenIssues("acme/app")).rejects.toThrow(/open issues of acme\/app.*HTTP 404/);

    // A bad name never reaches gh.
    let reached = false;
    const guarded = createGhIssueSource({
      exec: async () => {
        reached = true;
        return "[]";
      },
    });
    await expect(guarded.listOpenIssues("acme/app --web")).rejects.toThrow(ShipyardError);
    expect(reached).toBe(false);
  });
});
