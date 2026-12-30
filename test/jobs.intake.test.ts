import { describe, expect, it } from "vitest";
import { ShipyardError, type Signal } from "../src/core/types.js";
import {
  IMAGE_HOSTS,
  assertRepoName,
  attachmentLinks,
  createGhIssueSource,
  downloadIssueImages,
  isRepoName,
  issueListArgs,
  parseIssues,
  type Issue,
  type IssueSource,
} from "../src/jobs/github.js";
import { handlers } from "../src/jobs/index.js";
import { createIntakeHandler } from "../src/jobs/intake.js";
import { createFakeWorker } from "../src/worker/fake.js";
import { PNG, stubContext, workItem } from "./jobs.stub.js";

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

  it("still turns every issue into a work item with its author when the signal has trusted authors; the core decides what starts", async () => {
    const issues = source({ "acme/app": [issue(1, { author: "Alice" }), issue(2, { author: "mallory" }), issue(3)] });
    const { ctx, workItems } = stubContext(createFakeWorker(), {
      type: "intake",
      project: { signals: [github("acme/app", { trustedAuthors: ["alice"] })] },
    });

    await createIntakeHandler({ issues }).run(ctx);

    expect(workItems.map((item) => (item.source.type === "github-issue" ? [item.source.number, item.source.author] : []))).toEqual([
      [1, "Alice"],
      [2, "mallory"],
      [3, undefined],
    ]);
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

  it("returns the sorted keys it left for people, and counts them as found only when they differ from the last set", async () => {
    const issues = source({ "Acme/App": [issue(12, { labels: ["human-needed"] }), issue(3, { labels: ["human-needed"] })] });
    const runWith = async (last: string[] | undefined) => {
      const { ctx } = stubContext(createFakeWorker(), { type: "intake", project: { signals: [github("Acme/App")] } });
      if (last) ctx.lastLeftForLabel = last;
      return createIntakeHandler({ issues }).run(ctx);
    };

    const first = await runWith(undefined);
    expect(first.leftForLabel).toEqual(["acme/app#12", "acme/app#3"]);
    expect(first.foundNothing).toBeUndefined();
    expect(first.summary).toContain("2 issues left for people");

    const same = await runWith(["acme/app#12", "acme/app#3"]);
    expect(same).toMatchObject({ foundNothing: true, leftForLabel: ["acme/app#12", "acme/app#3"] });
    expect(same.summary).toContain("2 issues left for people");

    expect((await runWith(["acme/app#12"])).foundNothing).toBeUndefined();
    expect((await runWith(["acme/app#12", "acme/app#3", "acme/app#4"])).foundNothing).toBeUndefined();
  });

  it("finds nothing with no issue left and no last set, and finds the change when the last set empties", async () => {
    const issues = source({ "acme/app": [] });
    const { ctx } = stubContext(createFakeWorker(), { type: "intake", project: { signals: [github("acme/app")] } });
    expect(await createIntakeHandler({ issues }).run(ctx)).toMatchObject({ foundNothing: true, leftForLabel: [] });
    ctx.lastLeftForLabel = ["acme/app#3"];
    const emptied = await createIntakeHandler({ issues }).run(ctx);
    expect(emptied.foundNothing).toBeUndefined();
    expect(emptied.leftForLabel).toEqual([]);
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

  it("skips the issue the CI watch opened for its work item", async () => {
    const watched = workItem("w-watch", {
      source: { type: "ci-watch", kind: "flaky", runs: ["r"], pattern: "TestTimeoutError@5000ms", issue: { repo: "acme/app", number: 5, url: "https://github.com/acme/app/issues/5" } },
    });
    const { ctx, workItems } = stubContext(createFakeWorker(), { type: "intake", project: { signals: [github("acme/app")] }, workItems: [watched] });

    const { summary } = await createIntakeHandler({ issues: source({ "acme/app": [issue(5, { labels: ["ci-watch"] })] }) }).run(ctx);

    expect(workItems.map((item) => item.id)).toEqual(["w-watch"]);
    expect(summary).toContain("0 work items created");
    expect(summary).toContain("1 already known");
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
    const signedOut = createGhIssueSource({
      exec: async () => {
        throw new Error("You are not logged into any GitHub hosts. To log in, run: gh auth login");
      },
    });
    await expect(signedOut.listOpenIssues("acme/app")).rejects.toThrow(/acme\/app: gh is not signed in to GitHub: run `gh auth login`.*You are not logged into any GitHub hosts/);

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

describe("images attached to an issue", () => {
  const ID = "0f1e2d3c-4b5a-6978-8a9b-0c1d2e3f4a5b";
  const ATTACHED = `https://github.com/user-attachments/assets/${ID}`;
  const SIGNED = `https://private-user-images.githubusercontent.com/1/2-${ID}.png?jwt=abc&x=1`;

  /** A fetch that records every URL asked for and answers from `routes`; anything else is a test failure. */
  function fakeFetch(routes: Record<string, () => Response>) {
    const requested: string[] = [];
    const fetcher = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      requested.push(url);
      expect(init?.redirect).toBe("manual");
      const route = routes[url];
      if (!route) throw new Error(`unexpected request to ${url}`);
      return route();
    }) as typeof fetch;
    return { fetcher, requested };
  }
  const redirect = (location: string) => () => new Response(null, { status: 302, headers: { location } });
  const ok = (bytes: Uint8Array | string) => () => new Response(typeof bytes === "string" ? bytes : new Uint8Array(bytes), { status: 200 });
  const gh = (html: string) => async () => JSON.stringify({ body_html: html });

  it("finds only links on GitHub's attachment hosts", () => {
    expect(IMAGE_HOSTS).toEqual(["github.com", "private-user-images.githubusercontent.com", "user-images.githubusercontent.com"]);
    const body = [
      `![a](${ATTACHED})`,
      `<img src="${ATTACHED}">`,
      "![b](https://user-images.githubusercontent.com/1/b.png)",
      "![c](https://evil.example.com/c.png) https://github.com/acme/app/blob/main/c.png http://user-images.githubusercontent.com/1/d.png",
      "https://github.com/user-attachments/files/1/log.txt https://user-images.githubusercontent.com:8443/1/e.png",
    ].join("\n");
    expect(attachmentLinks(body)).toEqual([ATTACHED, "https://user-images.githubusercontent.com/1/b.png"]);
  });

  it("reads a private repository's image through its signed address, and requests no other host", async () => {
    const { fetcher, requested } = fakeFetch({ [SIGNED]: ok(PNG) });
    const ghCalls: string[][] = [];
    const body = `Like this: ![shot](${ATTACHED}) and not ![x](https://evil.example.com/x.png)`;
    const result = await downloadIssueImages("acme/private", 7, body, {
      gh: async (args) => (ghCalls.push(args), gh(`<p><a href="${SIGNED.replace("&", "&amp;")}"><img src="${SIGNED.replace("&", "&amp;")}"></a></p>`)()),
      fetch: fetcher,
    });
    expect(ghCalls).toEqual([["api", "repos/acme/private/issues/7", "-H", "Accept: application/vnd.github.full+json"]]);
    expect(requested).toEqual([SIGNED]);
    expect(result).toEqual({ images: [{ link: ATTACHED, type: "image/png", data: Buffer.from(PNG) }], skipped: [] });
  });

  it("follows a redirect only to an attachment host: one that leaves GitHub is never requested", async () => {
    const away = "https://user-images.githubusercontent.com/1/away.png";
    const inside = "https://user-images.githubusercontent.com/1/inside.png";
    const { fetcher, requested } = fakeFetch({
      [away]: redirect("https://evil.example.com/stolen.png"),
      [ATTACHED]: redirect(SIGNED),
      [SIGNED]: ok(PNG),
      [inside]: redirect("/1/relative.png"),
      "https://user-images.githubusercontent.com/1/relative.png": ok(PNG),
    });
    const result = await downloadIssueImages("acme/app", 1, `${away} ${ATTACHED} ${inside}`, { gh: gh(""), fetch: fetcher });
    expect(requested).toEqual([away, ATTACHED, SIGNED, inside, "https://user-images.githubusercontent.com/1/relative.png"]);
    expect(requested.some((url) => url.includes("evil.example.com"))).toBe(false);
    expect(result!.images.map((image) => image.link)).toEqual([ATTACHED, inside]);
    expect(result!.skipped).toEqual([{ link: away, reason: expect.stringContaining("evil.example.com, which is not a GitHub attachment host") }]);
  });

  it("skips and names a file that is not an allowed image, one over a size limit, and one that cannot be read", async () => {
    const link = (name: string) => `https://user-images.githubusercontent.com/1/${name}`;
    const gif = new TextEncoder().encode("GIF89a....");
    const webp = new Uint8Array([...new TextEncoder().encode("RIFF"), 0, 0, 0, 0, ...new TextEncoder().encode("WEBP")]);
    const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0]);
    const { fetcher } = fakeFetch({
      [link("fake.png")]: ok("<html>not an image</html>"),
      [link("big.png")]: ok(new Uint8Array([...PNG, ...new Uint8Array(100)])),
      [link("a.gif")]: ok(gif),
      [link("a.webp")]: ok(webp),
      [link("a.jpg")]: ok(jpeg),
      [link("gone.png")]: () => new Response("no", { status: 404 }),
    });
    const body = ["fake.png", "big.png", "a.gif", "a.webp", "a.jpg", "gone.png", "missing.png"].map(link).join("\n");
    const result = await downloadIssueImages("acme/app", 1, body, { gh: gh(""), fetch: fetcher, maxBytes: 50 });
    expect(result!.images.map((image) => image.type)).toEqual(["image/gif", "image/webp", "image/jpeg"]);
    expect(result!.skipped).toEqual([
      { link: link("fake.png"), reason: "It is not a PNG, JPEG, GIF or WebP image." },
      { link: link("big.png"), reason: "It could not be read: it is over the size limit of 50 bytes." },
      { link: link("gone.png"), reason: "It could not be read: GitHub answered 404." },
      { link: link("missing.png"), reason: expect.stringContaining("It could not be read: unexpected request") },
    ]);
    const limited = await downloadIssueImages("acme/app", 1, body, { gh: gh(""), fetch: fetcher, maxImages: 1 });
    expect(limited!.images).toHaveLength(1);
    expect(limited!.skipped.at(-1)!.reason).toContain("more than 1 images");
  });

  it("makes no call at all for an issue without attachment links", async () => {
    const { fetcher, requested } = fakeFetch({});
    let ghCalls = 0;
    const result = await downloadIssueImages("acme/app", 1, "Plain text https://example.com/a.png", { gh: async () => (ghCalls++, ""), fetch: fetcher });
    expect(result).toBeUndefined();
    expect(requested).toEqual([]);
    expect(ghCalls).toBe(0);
  });

  it("intake gives the images to the work item, and a failed download still creates it, naming the image", async () => {
    const body = `See ![shot](${ATTACHED})`;
    const images = { images: [{ link: ATTACHED, type: "image/png" as const, data: PNG }], skipped: [] };
    const issues: IssueSource = {
      listOpenIssues: async () => [issue(1, { body }), issue(2, { body }), issue(3)],
      readImages: async (_repo, read) => {
        if (read.number === 2) throw new Error("network down");
        return read.number === 1 ? images : undefined;
      },
    };
    const { ctx, created, logs } = stubContext(createFakeWorker(), { type: "intake", project: { signals: [github("acme/app")] } });
    await createIntakeHandler({ issues }).run(ctx);
    expect(created).toHaveLength(3);
    expect(created[0]!.images).toEqual(images);
    expect(created[1]!.images).toEqual({ images: [], skipped: [{ link: ATTACHED, reason: "It could not be read: network down." }] });
    expect(created[2]).not.toHaveProperty("images");
    expect(logs).toContain(`#2: did not store the image ${ATTACHED}. It could not be read: network down.`);
  });
});
