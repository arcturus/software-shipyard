import { describe, expect, it } from "vitest";
import { acceptedOnRedLine } from "../src/core/cards.js";
import { classifyRun, groupPatterns, prFlaky, signatureOf, type ClassifyContext } from "../src/core/ci-watch.js";
import { bugWeight, isIncident, type CiWatch, type GithubRunDetail, type WatchedRun, type WorkItem } from "../src/core/types.js";
import { computeMetrics, type MetricsRecords } from "../src/server/metrics.js";

/** A failed log as `gh run view --log-failed` prints vitest's timeout, one test file:line per failing test. */
function timeoutLog(node: number, tests: string[]): string {
  return tests
    .flatMap((test) => {
      const file = test.replace(/:\d+$/, "");
      return [
        `check (Node ${node})\tRun the tests\t2026-12-29T20:00:01.0000000Z  FAIL  ${file} > a git-heavy test`,
        `check (Node ${node})\tRun the tests\t2026-12-29T20:00:01.0000000Z TestTimeoutError: Test timed out in 5000ms.`,
        `check (Node ${node})\tRun the tests\t2026-12-29T20:00:01.0000000Z If this is a long-running test, pass a timeout value as the last argument or configure it globally with "testTimeout".`,
        `check (Node ${node})\tRun the tests\t2026-12-29T20:00:01.0000000Z  ❯ ${test}:3`,
      ];
    })
    .join("\n");
}

/** A finished run of the CI workflow's Node 22 and 26 matrix; `failed` names the Node versions whose job failed. */
function run(id: string, commit: string, at: string, failed: number[], log: string, branch = "main"): GithubRunDetail {
  const url = `https://github.com/arcturus/software-shipyard/actions/runs/${id}`;
  return {
    id,
    workflow: "CI",
    title: "CI",
    branch,
    event: branch === "main" ? "push" : "pull_request",
    status: "completed",
    conclusion: failed.length ? "failure" : "success",
    commit,
    createdAt: at,
    url,
    jobs: [22, 26].map((node) => ({
      name: `check (Node ${node})`,
      status: "completed",
      conclusion: failed.includes(node) ? "failure" : "success",
      startedAt: at,
      completedAt: at,
      url: `${url}/job/${node}`,
      steps: [],
    })),
    ...(failed.length ? { failedLog: log } : {}),
  };
}

/** The recorded red runs of 2026-12-29 and 2026-12-30: each a TestTimeoutError at 5000 ms on one Node version, the other passing. */
const RECORDED: GithubRunDetail[] = [
  run("52509143912", "42ddc5600000000000000000000000000000000a", "2026-12-29T15:10:00Z", [26], timeoutLog(26, ["test/core.build.test.ts:1319", "test/core.learn.test.ts:324"])),
  run("52601809467", "37240f9000000000000000000000000000000000", "2026-12-29T20:00:00Z", [22], timeoutLog(22, ["test/core.concurrency.test.ts:442"])),
  run("52617394455", "6ed32bd000000000000000000000000000000000", "2026-12-29T21:27:00Z", [22], timeoutLog(22, ["test/core.concurrency.test.ts:530"])),
  run("52620035419", "f00f00f000000000000000000000000000000000", "2026-12-29T21:40:00Z", [26], timeoutLog(26, ["test/core.concurrency.test.ts:530"]), "shipyard/w-pr-270"),
  run("52621722180", "cc3f8a9000000000000000000000000000000000", "2026-12-29T21:58:00Z", [26], timeoutLog(26, ["test/core.concurrency.test.ts:530"])),
  run("52654249456", "5e3a1d7000000000000000000000000000000000", "2026-12-30T09:12:00Z", [26], timeoutLog(26, ["test/core.concurrency.test.ts:419"])),
];

function watched(detail: GithubRunDetail, result: ReturnType<typeof classifyRun>): WatchedRun {
  return {
    id: detail.id,
    url: detail.url,
    workflow: detail.workflow,
    commit: detail.commit,
    at: detail.createdAt,
    conclusion: detail.conclusion,
    failedJobs: detail.jobs.filter((job) => job.conclusion === "failure").map((job) => job.name),
    ...(result.signature ? { signature: result.signature } : {}),
    class: result.class,
    evidence: result.evidence,
  };
}

const context = (earlierRed: WatchedRun[], commit: string): ClassifyContext => ({
  sameCommit: [],
  earlierRed,
  firstRedAfterMerge: earlierRed.length === 0,
  merged: { workItemId: "w-20261229-merged", commit },
});

describe("signatureOf", () => {
  it("reads the error type and limit, and keeps each failing test's file:line as evidence", () => {
    expect(signatureOf(RECORDED[0]!.failedLog)).toEqual({
      key: "TestTimeoutError@5000ms",
      errorType: "TestTimeoutError",
      limitMs: 5000,
      tests: ["test/core.build.test.ts:1319", "test/core.learn.test.ts:324"],
    });
  });

  it("reads older vitest's plain Error timeout as the same cause", () => {
    expect(signatureOf("Error: Test timed out in 5000ms.\n ❯ test/a.test.ts:4:3")?.key).toBe("TestTimeoutError@5000ms");
  });

  it("groups any other error by its type and first test file", () => {
    expect(signatureOf("AssertionError: expected 1 to be 2\n ❯ test/core.cards.test.ts:12:5")).toMatchObject({
      key: "AssertionError in test/core.cards.test.ts",
      tests: ["test/core.cards.test.ts:12"],
    });
    expect(signatureOf(undefined)).toBeUndefined();
    expect(signatureOf("npm ci failed")).toBeUndefined();
  });
});

describe("classifyRun and groupPatterns", () => {
  it("classifies the six recorded runs likely flaky and groups them into exactly one pattern", () => {
    const runs: WatchedRun[] = [];
    for (const detail of RECORDED) {
      const result = classifyRun(detail, context(runs.slice(), detail.commit));
      expect(result.class, detail.id).toBe("flaky");
      expect(result.evidence, detail.id).toContain("the error is a timeout: TestTimeoutError at 5000 ms");
      expect(result.evidence.some((line) => line.startsWith("only 1 of 2 jobs failed")), detail.id).toBe(true);
      runs.push(watched(detail, result));
    }
    const patterns = groupPatterns(runs);
    expect(patterns).toHaveLength(1);
    expect(patterns[0]!.key).toBe("TestTimeoutError@5000ms");
    expect(patterns[0]!.runs.map((entry) => entry.id)).toEqual(RECORDED.map((detail) => detail.id));
  });

  it("names a run passing on the same commit, and failing tests that differ from the last red run", () => {
    const first = RECORDED[1]!;
    const earlier = watched(first, classifyRun(first, context([], first.commit)));
    const detail = run("7", "abc1234000000000000000000000000000000000", "2026-12-30T10:00:00Z", [22, 26], timeoutLog(22, ["test/core.test.ts:10"]));
    const passed = { ...run("8", detail.commit, detail.createdAt, [], ""), jobs: undefined };
    const result = classifyRun(detail, { ...context([earlier], detail.commit), sameCommit: [passed] });
    expect(result.class).toBe("flaky");
    expect(result.evidence).toContain(`the same commit passed in another run: ${passed.url}`);
    expect(result.evidence).toContain(`the failing tests differ from the last red run (${first.url}): test/core.concurrency.test.ts:442`);
  });

  it("classifies every matrix job failing the same test after a merge as likely broken, naming the change", () => {
    const log = ["check (Node 22)", "check (Node 26)"].map((job) => `${job}\tRun\t AssertionError: expected 'bye' to be 'hello'\n ❯ test/greet.test.ts:3:5`).join("\n");
    const detail = run("9", "deadbeef00000000000000000000000000000000", "2026-12-30T10:00:00Z", [22, 26], log);
    const result = classifyRun(detail, context([], detail.commit));
    expect(result.class).toBe("broken");
    expect(result.evidence).toEqual([
      "the first red run after merging work item w-20261229-merged as deadbeef0000",
      "every job failed: check (Node 22), check (Node 26)",
      "failing: test/greet.test.ts:3",
    ]);
  });

  it("classifies every matrix job timing out in the same test after a merge as likely broken, naming the change", () => {
    const log = [timeoutLog(22, ["test/core.hang.test.ts:40"]), timeoutLog(26, ["test/core.hang.test.ts:40"])].join("\n");
    const detail = run("12", "feedface00000000000000000000000000000000", "2026-12-30T10:00:00Z", [22, 26], log);
    const result = classifyRun(detail, context([], detail.commit));
    expect(result.class).toBe("broken");
    expect(result.evidence).toEqual([
      "the first red run after merging work item w-20261229-merged as feedface0000",
      "every job failed: check (Node 22), check (Node 26)",
      "the error is a timeout: TestTimeoutError at 5000 ms",
      "failing: test/core.hang.test.ts:40",
    ]);
  });

  it("calls a timeout on every job unknown when the jobs time out in different tests", () => {
    const log = [timeoutLog(22, ["test/core.hang.test.ts:40"]), timeoutLog(26, ["test/core.other.test.ts:7"])].join("\n");
    const detail = run("13", "feedface00000000000000000000000000000000", "2026-12-30T10:00:00Z", [22, 26], log);
    const result = classifyRun(detail, context([], detail.commit));
    expect(result.class).toBe("unknown");
    expect(result.evidence).toContain("the error is a timeout: TestTimeoutError at 5000 ms");
  });

  it("does not call a run flaky for a timeout alone: unknown when it is not the first red run after a merge", () => {
    const log = [timeoutLog(22, ["test/core.hang.test.ts:40"]), timeoutLog(26, ["test/core.hang.test.ts:40"])].join("\n");
    const detail = run("14", "feedface00000000000000000000000000000000", "2026-12-30T10:00:00Z", [22, 26], log);
    const result = classifyRun(detail, { ...context([], detail.commit), firstRedAfterMerge: false });
    expect(result.class).toBe("unknown");
    expect(result.evidence).toContain("the error is a timeout: TestTimeoutError at 5000 ms");
  });

  it("calls a timeout unknown when the log lines name no job to attribute it to", () => {
    const log = "TestTimeoutError: Test timed out in 5000ms.\n ❯ test/core.hang.test.ts:40:3";
    const detail = run("15", "feedface00000000000000000000000000000000", "2026-12-30T10:00:00Z", [22, 26], log);
    expect(classifyRun(detail, context([], detail.commit)).class).toBe("unknown");
  });

  it("leaves cancelled jobs out: a cancelled matrix is not 'every job failed'", () => {
    const detail = run("11", "deadbeef00000000000000000000000000000000", "2026-12-30T10:00:00Z", [], "");
    const cancelled = { ...detail, conclusion: "cancelled", jobs: detail.jobs.map((job) => ({ ...job, conclusion: "cancelled" })) };
    const result = classifyRun(cancelled, context([], detail.commit));
    expect(result.class).toBe("unknown");
    expect(result.evidence).toEqual(["no evidence of flakiness, and no failed job to show a consistent failure"]);
  });

  it("calls a consistent failure unknown when the default branch was not green before the merge", () => {
    const log = "AssertionError: x\n ❯ test/greet.test.ts:3:5";
    const detail = run("10", "deadbeef00000000000000000000000000000000", "2026-12-30T10:00:00Z", [22, 26], log);
    expect(classifyRun(detail, { ...context([], detail.commit), firstRedAfterMerge: false }).class).toBe("unknown");
  });
});

describe("prFlaky: which flaky evidence counts for a pull request's run", () => {
  const prContext = (commit: string, sameCommit: ClassifyContext["sameCommit"] = [], earlierRed: WatchedRun[] = []): ClassifyContext => ({
    sameCommit,
    earlierRed,
    firstRedAfterMerge: false,
    merged: { workItemId: "w-pr", commit },
  });

  it("counts a run where only some matrix jobs failed", () => {
    const detail = run("52660713262", "abc1234000000000000000000000000000000000", "2026-12-30T10:00:00Z", [26], timeoutLog(26, ["test/core.concurrency.test.ts:442"]), "shipyard/w-262");
    expect(prFlaky(classifyRun(detail, prContext(detail.commit)))).toBe(true);
  });

  it("counts a run whose head commit passed in another run of the workflow", () => {
    const log = [timeoutLog(22, ["test/core.hang.test.ts:40"]), timeoutLog(26, ["test/core.hang.test.ts:40"])].join("\n");
    const detail = run("1", "abc1234000000000000000000000000000000000", "2026-12-30T10:00:00Z", [22, 26], log, "shipyard/w-262");
    const passed = run("2", detail.commit, detail.createdAt, [], "", "shipyard/w-262");
    expect(prFlaky(classifyRun(detail, prContext(detail.commit, [passed])))).toBe(true);
  });

  it("does not count a run flaky only because its failing tests differ from an earlier red run", () => {
    const first = RECORDED[1]!;
    const earlier = watched(first, classifyRun(first, context([], first.commit)));
    const detail = run("3", "abc1234000000000000000000000000000000000", "2026-12-30T10:00:00Z", [22, 26], timeoutLog(22, ["test/core.test.ts:10"]), "shipyard/w-262");
    const result = classifyRun(detail, prContext(detail.commit, [], [earlier]));
    expect(result.class).toBe("flaky");
    expect(prFlaky(result)).toBe(false);
  });

  it("does not count a timeout alone", () => {
    const log = [timeoutLog(22, ["test/core.hang.test.ts:40"]), timeoutLog(26, ["test/core.hang.test.ts:40"])].join("\n");
    const detail = run("4", "abc1234000000000000000000000000000000000", "2026-12-30T10:00:00Z", [22, 26], log, "shipyard/w-262");
    const result = classifyRun(detail, prContext(detail.commit));
    expect(result.evidence).toContain("the error is a timeout: TestTimeoutError at 5000 ms");
    expect(prFlaky(result)).toBe(false);
  });
});

describe("work items made by the watch", () => {
  const item = (source: WorkItem["source"]): WorkItem => ({
    id: "w-1",
    projectId: "ship",
    title: "t",
    intent: "",
    source,
    status: "done",
    createdAt: "2026-12-29T00:00:00Z",
    createdBy: { kind: "system", id: "ci-watch", via: "job" },
    updatedAt: "2026-12-29T00:00:00Z",
  });

  it("counts a broken default branch as an incident and gives an improvement item no bug weight", () => {
    const broken = item({ type: "ci-watch", kind: "broken", runs: ["u"] });
    const flaky = item({ type: "ci-watch", kind: "flaky", runs: ["u"], pattern: "TestTimeoutError@5000ms" });
    expect([isIncident(broken), bugWeight(broken)]).toEqual([true, 2]);
    expect([isIncident(flaky), bugWeight(flaky)]).toEqual([false, 0]);
  });

  it("leaves every area's computed bug count unchanged by flaky runs and improvement items", () => {
    const flakyRuns = RECORDED.map((detail) => watched(detail, classifyRun(detail, context([], detail.commit))));
    const ciWatches: CiWatch[] = flakyRuns.map((entry, i) => ({ projectId: "ship", workItemId: `w-${i}`, commit: entry.commit, mergedAt: entry.at, runs: [entry], finishedAt: entry.at }));
    const improvement = { ...item({ type: "ci-watch", kind: "flaky", runs: flakyRuns.map((entry) => entry.url), pattern: "TestTimeoutError@5000ms" }), changeItemId: "q-1" };
    const change = { files: [{ path: "test/core.concurrency.test.ts", status: "modified", areaId: "core-policy", tier: 3 }] } as unknown as NonNullable<MetricsRecords["work"][number]["change"]>;
    const decided = { id: "q-1", kind: "change", decision: { at: "2026-12-29T23:00:00Z", mode: "human-web" }, payload: { workItemId: "w-1" } } as unknown as MetricsRecords["queue"][number];
    const now = new Date("2026-12-30T00:00:00Z");
    const without = computeMetrics({ work: [], queue: [], jobs: [], activity: [] }, 30, now);
    const withFlaky = computeMetrics({ work: [{ item: improvement, change }], queue: [decided], jobs: [], activity: [], ciWatches }, 30, now);
    expect(without.bugsByArea).toEqual([]);
    expect(withFlaky.bugsByArea).toEqual([]);
  });
});

describe("the default branch in the flow metrics", () => {
  it("gives the share of watched merges followed by red, and the median time back to green", () => {
    const red = (id: string, at: string): WatchedRun => ({ id, url: `u${id}`, workflow: "CI", commit: "c", at, conclusion: "failure", failedJobs: [], class: "flaky", evidence: [] });
    const watches: CiWatch[] = [
      { projectId: "p", workItemId: "w1", commit: "a".repeat(40), mergedAt: "2026-12-29T10:00:00Z", runs: [red("1", "2026-12-29T10:01:00Z")], finishedAt: "x" },
      { projectId: "p", workItemId: "w2", commit: "b".repeat(40), mergedAt: "2026-12-29T11:00:00Z", runs: [], finishedAt: "x", greenAt: "2026-12-29T11:31:00Z" },
      { projectId: "p", workItemId: "w3", commit: "c".repeat(40), mergedAt: "2026-12-29T12:00:00Z", runs: [red("3", "2026-12-29T12:01:00Z")], finishedAt: "x" },
      { projectId: "p", workItemId: "w4", commit: "d".repeat(40), mergedAt: "2026-12-29T13:00:00Z", runs: [], finishedAt: "x", greenAt: "2026-12-29T12:31:00Z" },
    ];
    const metrics = computeMetrics({ work: [], queue: [], jobs: [], activity: [], ciWatches: watches }, 30, new Date("2026-12-30T00:00:00Z"));
    expect(metrics.defaultBranch).toEqual({ watched: 4, red: 2, share: 0.5, timeBackToGreenMs: { median: (90 + 30) * 30_000, of: 2, total: 2 } });
  });

  it("measures back to green from the first green after the red run, never a negative time", () => {
    const red: WatchedRun = { id: "1", url: "u1", workflow: "CI", commit: "c", at: "2026-12-29T10:40:00Z", conclusion: "failure", failedJobs: [], class: "flaky", evidence: [] };
    const watches: CiWatch[] = [
      { projectId: "p", workItemId: "w1", commit: "a".repeat(40), mergedAt: "2026-12-29T10:00:00Z", runs: [red], finishedAt: "x" },
      { projectId: "p", workItemId: "w2", commit: "b".repeat(40), mergedAt: "2026-12-29T10:05:00Z", runs: [], finishedAt: "x", greenAt: "2026-12-29T10:20:00Z" },
      { projectId: "p", workItemId: "w3", commit: "c".repeat(40), mergedAt: "2026-12-29T11:00:00Z", runs: [], finishedAt: "x", greenAt: "2026-12-29T11:10:00Z" },
    ];
    const metrics = computeMetrics({ work: [], queue: [], jobs: [], activity: [], ciWatches: watches }, 30, new Date("2026-12-30T00:00:00Z"));
    expect(metrics.defaultBranch.timeBackToGreenMs).toEqual({ median: 30 * 60_000, of: 1, total: 1 });
  });

  it("counts only merges the shipyard made, not the scheduled watch's records of other commits", () => {
    const red: WatchedRun = { id: "1", url: "u1", workflow: "CI", commit: "e".repeat(40), at: "2026-12-29T10:40:00Z", conclusion: "failure", failedJobs: [], class: "flaky", evidence: [] };
    const watches: CiWatch[] = [
      { projectId: "p", workItemId: "w1", commit: "a".repeat(40), mergedAt: "2026-12-29T10:00:00Z", runs: [], finishedAt: "x", greenAt: "2026-12-29T10:20:00Z" },
      { projectId: "p", commit: "e".repeat(40), mergedAt: "2026-12-29T10:40:00Z", runs: [red], finishedAt: "x" },
    ];
    const metrics = computeMetrics({ work: [], queue: [], jobs: [], activity: [], ciWatches: watches }, 30, new Date("2026-12-30T00:00:00Z"));
    expect(metrics.defaultBranch).toMatchObject({ watched: 1, red: 0, share: 0 });
  });
});

describe("the card of a change accepted on a red check", () => {
  const checks = [{ name: "check (Node 26)", url: "https://github.com/x/y/actions/runs/52620035419" }];
  it("names the matching flaky pattern, or says it matches none", () => {
    expect(acceptedOnRedLine({ at: "t", checks, signatures: ["TestTimeoutError@5000ms"], pattern: "TestTimeoutError@5000ms" })).toBe(
      "Accepted on a red check (`check (Node 26)`): red check matches known flaky pattern TestTimeoutError@5000ms.",
    );
    expect(acceptedOnRedLine({ at: "t", checks, signatures: ["AssertionError in test/a.test.ts"] })).toBe(
      "Accepted on a red check (`check (Node 26)`): it matches no known flaky pattern (its failure: AssertionError in test/a.test.ts).",
    );
  });
});
