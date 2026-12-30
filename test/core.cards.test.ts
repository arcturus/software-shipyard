import { describe, expect, it } from "vitest";
import { proofIssueComment, pullRequestBody } from "../src/core/cards.js";
import type { Actor, WorkChange, WorkItem, WorkSpec } from "../src/core/index.js";

const owner: Actor = { kind: "human", id: "owner", via: "web" };

describe("the pull request description", () => {
  const work: WorkItem = {
    id: "w-1",
    projectId: "demo",
    title: "Restyle",
    intent: "x",
    source: { type: "manual" },
    status: "in-review",
    createdAt: "2026-12-05T00:00:00.000Z",
    createdBy: owner,
    updatedAt: "2026-12-05T00:00:00.000Z",
  };
  const change: WorkChange = {
    workItemId: "w-1",
    branch: "shipyard/w-1",
    baseCommit: "base",
    headCommit: "head",
    files: [{ path: "docs/a.md", status: "modified", areaId: "docs", tier: 1 }],
    tier: 1,
    checks: [],
    outsideSpec: [],
    reviews: [],
    account: "Done.",
    next: "review",
    budgetUsd: 1,
    spentUsd: 0,
    updatedAt: "2026-12-05T00:00:00.000Z",
  };
  const spec = (extra: Partial<WorkSpec> = {}): WorkSpec => ({
    workItemId: "w-1",
    acceptanceCriteria: ["It is blue"],
    areaIds: ["docs"],
    tier: 1,
    openQuestions: [],
    outOfScope: [],
    memoryRefs: [],
    body: "b",
    anchor: { date: "2026-12-05" },
    acceptance: { by: owner, at: "2026-12-05T00:00:00.000Z", edited: false },
    source: { itemId: "q-1" },
    ...extra,
  });

  it("lists the assumptions the change was built on, and a replaced one with the owner's answer", () => {
    const body = pullRequestBody(
      work,
      spec({
        assumptions: [
          { question: "Which colour?", assumption: "The accent colour.", reason: "Easiest to undo." },
          { question: "How wide?", assumption: "Only the queue page.", reason: "Narrowest." },
        ],
        assumptionRecords: [
          { question: "Which colour?", assumption: "The accent colour.", reason: "Easiest to undo.", state: "kept" },
          { question: "How wide?", assumption: "Only the queue page.", reason: "Narrowest.", state: "replaced", answer: "Every page." },
        ],
      }),
      change,
      "acme/demo",
    );
    expect(body).toContain("## Assumptions");
    expect(body).toContain("- Which colour? Assumed: The accent colour. (Easiest to undo.)");
    expect(body).toContain("- How wide? Replaced by the owner's answer: Every page.");
    expect(body.indexOf("## Assumptions")).toBeLessThan(body.indexOf("## Files, by area"));
  });

  it("closes the issue the CI watch opened for an improvement, but not for an incident", () => {
    const issue = { repo: "acme/demo", number: 12, url: "https://github.com/acme/demo/issues/12" };
    const flaky: WorkItem = { ...work, source: { type: "ci-watch", kind: "flaky", runs: [], pattern: "p", issue } };
    const broken: WorkItem = { ...work, source: { type: "ci-watch", kind: "broken", runs: [], issue } };
    expect(pullRequestBody(flaky, spec(), change, "acme/demo")).toContain("Closes #12");
    expect(pullRequestBody(broken, spec(), change, "acme/demo")).not.toContain("Closes #12");
  });

  it("has no Assumptions section when the spec has none", () => {
    expect(pullRequestBody(work, spec(), change, "acme/demo")).not.toContain("## Assumptions");
  });

  it("carries the card and a link to the item, not the builder's account", () => {
    const carded: WorkChange = {
      ...change,
      account: "BUILDER-ACCOUNT-TEXT",
      card: {
        headline: "Restyled the docs page; checks passed.",
        attention: ["Check failed: `npm test`."],
        notVerified: ["Dark mode."],
        facts: { files: 1, linesAdded: 3, linesRemoved: 1, tier: 1, checksPassed: 1, checksFailed: 0, checksSkipped: 0, outsideSpec: [], round: 0 },
      },
    };
    const body = pullRequestBody(work, spec(), carded, "acme/demo", "https://yard.example");
    expect(body).toContain("**Restyled the docs page; checks passed.**");
    expect(body).toContain("**Worth your attention**");
    expect(body).toContain("- Check failed: `npm test`.");
    expect(body).toContain("**Not verified**");
    expect(body).toContain("- Dark mode.");
    expect(body).toContain("1 file(s), +3 −1 lines");
    expect(body).toContain("(https://yard.example/projects/demo/work/w-1)");
    expect(body).not.toContain("The builder's account");
    expect(body).not.toContain("BUILDER-ACCOUNT-TEXT");
    // The card comes before the rest of the description.
    expect(body.indexOf("Restyled the docs page")).toBeLessThan(body.indexOf("## Acceptance criteria"));

    // Without a public address, the item is named by its path; a card with nothing unusual says so.
    const plain = pullRequestBody(work, spec(), { ...carded, card: { ...carded.card!, attention: [] } }, "acme/demo");
    expect(plain).toContain("`/projects/demo/work/w-1`");
    expect(plain).toContain("Nothing unusual.");
    expect(plain).not.toContain("BUILDER-ACCOUNT-TEXT");
  });

  it("adds the latest account's prText after the card, and is unchanged without it", () => {
    const entry = { round: 0, account: "Done.", at: "2026-12-05T00:00:00.000Z", jobId: "job-1" };
    const carded: WorkChange = { ...change, card: { headline: "Built it.", attention: [], notVerified: [] }, accounts: [entry] };
    const before = pullRequestBody(work, spec(), carded, "acme/demo");
    expect(before).not.toContain("From the building agent");
    expect(pullRequestBody(work, spec(), { ...carded, accounts: undefined }, "acme/demo")).toBe(before);
    const body = pullRequestBody(work, spec(), { ...carded, accounts: [{ ...entry, prText: "Measured: **3** slow tests." }] }, "acme/demo");
    expect(body).toContain("## From the building agent\n\nMeasured: **3** slow tests.");
    expect(body.indexOf("**Not verified**")).toBeLessThan(body.indexOf("## From the building agent"));
    expect(body.indexOf("## From the building agent")).toBeLessThan(body.indexOf("## Acceptance criteria"));
    expect(body.replace("\n\n## From the building agent\n\nMeasured: **3** slow tests.", "")).toBe(before);
  });

  it("counts the screenshots of the latest job and links to the work item, with no image in it", () => {
    const shot = { criterion: 1, caption: "The page is blue.", url: "http://127.0.0.1:4173/", viewport: "1280x800", type: "image/png" as const };
    const proved: WorkChange = {
      ...change,
      proofs: [
        { jobId: "job-build", commit: "old", at: "2026-12-05T00:00:00.000Z", shots: [{ ...shot, file: "01.png" }] },
        { jobId: "job-revise", commit: "head", at: "2026-12-05T01:00:00.000Z", shots: [{ ...shot, file: "01.png" }, { ...shot, file: "02.png" }] },
      ],
    };
    const body = pullRequestBody(work, spec(), proved, "acme/demo", "https://yard.example");
    const line = body.split("\n").find((entry) => entry.startsWith("**Proof of work:**"))!;
    expect(line).toContain("2 screenshots by the building agent");
    expect(body).toContain("(https://yard.example/projects/demo/work/w-1)");
    expect(body.split("(https://yard.example/projects/demo/work/w-1)").length).toBe(2);
    expect(body).not.toMatch(/!\[|\.png|\/proof\/|image\/|data:/);
    // The agent was asked and took none: the count says 0. Never asked, or a change from before proof: no line.
    const none = { jobId: "job-build", commit: "head", at: "2026-12-05T00:00:00.000Z", shots: [] };
    expect(pullRequestBody(work, spec(), { ...change, proofs: [{ ...none, note: "No page changed.", noteBy: "agent" }] }, "acme/demo")).toContain("**Proof of work:** 0 screenshots");
    expect(pullRequestBody(work, spec(), { ...change, proofs: [{ ...none, note: "The sandbox is off.", noteBy: "shipyard" }] }, "acme/demo")).not.toContain("Proof of work");
    expect(pullRequestBody(work, spec(), change, "acme/demo")).not.toContain("Proof of work");
  });

  it("lists the latest screenshots for the source issue as text, with the link, and nothing without an issue or a screenshot", () => {
    const shot = { criterion: 2, caption: "The page\nis blue.", url: "http://127.0.0.1:4173/", viewport: "1280x800", type: "image/png" as const, file: "01.png" };
    const set = { jobId: "job-revise", commit: "0123456789abcdef", at: "2026-12-05T01:00:00.000Z", shots: [shot] };
    const fromIssue: WorkItem = { ...work, source: { type: "github-issue", repo: "acme/demo", number: 4, url: "https://github.com/acme/demo/issues/4", labels: [] } };
    const comment = proofIssueComment(fromIssue, set, "https://yard.example")!;
    expect(comment).toContain("**Proof of work:** 1 screenshot by the building agent, at commit `0123456789ab`.");
    expect(comment).toContain("- Criterion 2: The page is blue. (http://127.0.0.1:4173/, 1280x800)");
    expect(comment).toContain("(https://yard.example/projects/demo/work/w-1)");
    expect(comment).not.toMatch(/!\[|\.png|\/proof\/|image\/|data:/);
    expect(proofIssueComment(work, set)).toBeUndefined();
    expect(proofIssueComment(fromIssue, { ...set, shots: [] })).toBeUndefined();
    expect(proofIssueComment(fromIssue, undefined)).toBeUndefined();
  });
});
