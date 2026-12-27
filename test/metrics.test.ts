import { describe, expect, it } from "vitest";
import type { Activity, Job, QueueItem, WorkChange, WorkItem, WorkSpec } from "../src/core/types.js";
import { computeMetrics, type MetricsRecords, type WorkRecord } from "../src/server/metrics.js";

const NOW = new Date("2026-12-25T12:00:00.000Z");
const H = 60 * 60 * 1000;
const DAY = 24 * H;
const OWNER = { kind: "human", id: "owner", via: "web" } as const;
const SYSTEM = { kind: "system", id: "core", via: "job" } as const;

type Mode = NonNullable<QueueItem["decision"]>["mode"] | undefined;

function work(id: string, status: WorkItem["status"], createdAt: string, extra: Partial<WorkItem> = {}): WorkItem {
  return { id, projectId: "p", title: `Title ${id}`, intent: "", source: { type: "manual" }, status, createdAt, createdBy: OWNER, updatedAt: createdAt, ...extra };
}

function queue(id: string, kind: QueueItem["kind"], payload: Record<string, unknown>, createdAt: string, decidedAt?: string, mode?: Mode): QueueItem {
  const item = {
    id,
    projectId: "p",
    kind,
    title: id,
    body: "",
    anchor: {},
    evidence: [],
    payload,
    status: decidedAt ? "accepted" : "pending",
    tier: 1,
    proposedBy: SYSTEM,
    createdAt,
  } as unknown as QueueItem;
  if (decidedAt) item.decision = { by: mode === "auto" ? SYSTEM : OWNER, at: decidedAt, edited: false, ...(mode ? { mode } : {}) } as QueueItem["decision"];
  return item;
}

function job(id: string, workItemId: string | undefined, spentUsd: number): Job {
  return {
    id,
    projectId: "p",
    type: "build",
    status: "succeeded",
    budgetUsd: 10,
    spentUsd,
    ...(workItemId ? { params: { workItemId } } : {}),
    worker: "fake",
    startedBy: OWNER,
    createdAt: "2026-12-01T00:00:00.000Z",
    itemIds: [],
    log: [],
  };
}

function change(extra: Partial<WorkChange> = {}): WorkChange {
  return { reviews: [{ passed: true }], sendBacks: [], ...extra } as unknown as WorkChange;
}

function spec(mode: Mode, extra: Partial<WorkSpec> = {}): WorkSpec {
  return { openQuestions: [], tier: 1, acceptance: { by: OWNER, at: "", edited: false, ...(mode ? { mode } : {}) }, ...extra } as unknown as WorkSpec;
}

function dropped(id: string, at: string): Activity {
  return { at, actor: OWNER, projectId: "p", action: "work.dropped", subject: id, ref: { type: "work", id } };
}

/** The four work items of the main example. */
function example(): MetricsRecords {
  const records: WorkRecord[] = [
    // A: merged untouched. Spec and change accepted automatically. 6 h to merge, $2, 1 round.
    { item: work("A", "done", "2026-12-01T00:00:00.000Z", { changeItemId: "cA" }), spec: spec("auto"), change: change() },
    // B: merged after the owner decided its spec (2 h pending) and change (14 h pending). 24 h, $4, 1 round.
    {
      item: work("B", "done", "2026-12-02T00:00:00.000Z", { changeItemId: "cB" }),
      spec: spec("human-web", { openQuestions: ["Which?"] }),
      change: change({ tierReasons: [{ code: "checks", text: "a" }, { code: "dependency", text: "b" }, { code: "checks", text: "c" }] }),
    },
    // C: merged after two send-backs and a failed review (4 rounds). Budget decided on instruction (1 h);
    // the change waited 24 h and was merged automatically. Escalated with no escalated code. 48 h, $4.
    {
      item: work("C", "done", "2026-12-05T00:00:00.000Z", { changeItemId: "cC" }),
      spec: spec("auto"),
      change: change({
        reviews: [{ passed: false }, { passed: true }] as WorkChange["reviews"],
        sendBacks: [{ reason: "conflict" }, { reason: "checks" }] as WorkChange["sendBacks"],
        tierReasons: [{ code: "checks", text: "a" }],
        escalated: "ran out of rounds",
      }),
    },
    // D: dropped on 10 Dec. $0.25 spent.
    { item: work("D", "dropped", "2026-12-08T00:00:00.000Z") },
  ];
  return {
    work: records,
    queue: [
      queue("sA", "spec", { workItemId: "A" }, "2026-12-01T01:00:00.000Z", "2026-12-01T01:00:00.000Z", "auto"),
      queue("cA", "change", { workItemId: "A" }, "2026-12-01T05:00:00.000Z", "2026-12-01T06:00:00.000Z", "auto"),
      queue("sB", "spec", { workItemId: "B" }, "2026-12-02T02:00:00.000Z", "2026-12-02T04:00:00.000Z", "human-web"),
      queue("cB", "change", { workItemId: "B" }, "2026-12-02T10:00:00.000Z", "2026-12-03T00:00:00.000Z", "human-web"),
      queue("sC", "spec", { workItemId: "C" }, "2026-12-05T01:00:00.000Z", "2026-12-05T01:00:00.000Z", "auto"),
      queue("bC", "budget", { jobId: "jC1" }, "2026-12-05T02:00:00.000Z", "2026-12-05T03:00:00.000Z", "agent-on-instruction"),
      queue("cC", "change", { workItemId: "C" }, "2026-12-06T00:00:00.000Z", "2026-12-07T00:00:00.000Z", "auto"),
    ],
    jobs: [
      job("jA1", "A", 0.5),
      job("jA2", "A", 1.5),
      job("jB1", "B", 1),
      job("jB2", "B", 3),
      job("jC1", "C", 2),
      job("jC2", "C", 1),
      job("jC3", "C", 1),
      job("jD1", "D", 0.25),
      job("other", undefined, 99),
    ],
    activity: [dropped("D", "2026-12-10T00:00:00.000Z")],
  };
}

describe("computeMetrics", () => {
  it("gives every headline number of the four-item example as worked out by hand", () => {
    const m = computeMetrics(example(), 30, NOW);
    expect(m.empty).toBe(false);
    expect(m.from).toBe("2026-11-25T12:00:00.000Z");
    expect(m.headline).toEqual({
      merged: 3,
      dropped: 1,
      // 6 h, 24 h, 48 h
      timeToMergeMs: { median: 24 * H, slowest: 48 * H, of: 3, total: 3 },
      // 0, 2 h + 14 h, 1 h (C's automatic merge after 24 h pending is not counted)
      waitingMs: { median: 1 * H, of: 3, total: 3 },
      // person decisions: A 0, B 2, C 1
      untouched: { count: 1, share: 1 / 3, of: 3, total: 3 },
      decisionsPerMerged: { average: 1, of: 3, total: 3 },
      // A 1, B 1, C 2 reviews + 2 send-backs
      rounds: { median: 1, oneOrNone: 2, two: 0, threeOrMore: 1, of: 3, total: 3 },
      // A 2, B 4, C 4
      costUsd: { median: 4, sumUsd: 10, of: 3, total: 3 },
      spentNotMergedUsd: { sumUsd: 0.25, of: 1, total: 1 },
    });
    expect(m.previous).toEqual(expect.objectContaining({ merged: 0, dropped: 0 }));
  });

  it("counts a work item that was dropped, restored and later merged as merged, not dropped", () => {
    const records = example();
    // D was dropped on 10 Dec, restored, and merged on 12 Dec; its work.dropped line stays in the log.
    records.work[3] = { item: work("D", "done", "2026-12-08T00:00:00.000Z", { changeItemId: "cD" }), spec: spec("human-web"), change: change() };
    records.queue.push(queue("cD", "change", { workItemId: "D" }, "2026-12-11T00:00:00.000Z", "2026-12-12T00:00:00.000Z", "human-web"));
    const m = computeMetrics(records, 30, NOW);
    expect(m.headline.merged).toBe(4);
    expect(m.headline.dropped).toBe(0);
  });

  it("lists send-backs, spec waits and calendar weeks of the example", () => {
    const m = computeMetrics(example(), 30, NOW);
    expect(m.sendBacks).toEqual({ reviewFindings: 1, conflict: 1, checks: 1, githubChecks: 0 });
    expect(m.specWaits).toEqual({ waited: 1, openQuestions: 1, aboveTier1: 0, of: 3, total: 3 });
    expect(m.weeks.map((w) => w.weekStart)).toEqual(["2026-12-21", "2026-12-14", "2026-12-07", "2026-11-30", "2026-11-23"]);
    expect(m.weeks[2]).toEqual({
      weekStart: "2026-12-07",
      merged: 1,
      untouched: { count: 0, of: 1, total: 1 },
      medianTimeToMergeMs: 48 * H,
      costUsd: { sumUsd: 4, of: 1, total: 1 },
    });
    expect(m.weeks[3]).toEqual({
      weekStart: "2026-11-30",
      merged: 2,
      untouched: { count: 1, of: 2, total: 2 },
      medianTimeToMergeMs: 15 * H,
      costUsd: { sumUsd: 6, of: 2, total: 2 },
    });
    expect(m.weeks[0]!.merged).toBe(0);
  });

  it("counts each change once per code, sorted by count, with uncoded escalations in one row", () => {
    const m = computeMetrics(example(), 30, NOW);
    expect(m.reasons.of).toBe(3);
    expect(m.reasons.total).toBe(3);
    expect(m.reasons.rows).toEqual([
      { code: "checks", count: 2, recent: [{ id: "C", title: "Title C" }, { id: "B", title: "Title B" }] },
      { code: "dependency", count: 1, recent: [{ id: "B", title: "Title B" }] },
      { code: "escalated-other", count: 1, recent: [{ id: "C", title: "Title C" }] },
    ]);
  });

  it("does not add an uncoded row for an escalation that carries the escalated code", () => {
    const records = example();
    records.work[2]!.change!.tierReasons = [{ code: "escalated", text: "ran out of rounds" }];
    const codes = computeMetrics(records, 30, NOW).reasons.rows.map((r) => r.code);
    expect(codes).toContain("escalated");
    expect(codes).not.toContain("escalated-other");
  });

  it("counts a change with no tierReasons field, and puts it in the uncoded row when escalated", () => {
    const records = example();
    // As the core stores a change above tier 1: no `tierReasons` field at all.
    delete records.work[2]!.change!.tierReasons;
    const m = computeMetrics(records, 30, NOW);
    expect(m.reasons.of).toBe(3);
    expect(m.reasons.total).toBe(3);
    expect(m.reasons.rows).toEqual([
      { code: "checks", count: 1, recent: [{ id: "B", title: "Title B" }] },
      { code: "dependency", count: 1, recent: [{ id: "B", title: "Title B" }] },
      { code: "escalated-other", count: 1, recent: [{ id: "C", title: "Title C" }] },
    ]);
  });

  it("counts waiting time only for pending time ended by a person's decision", () => {
    const records: MetricsRecords = {
      work: [{ item: work("W", "done", "2026-12-20T00:00:00.000Z", { changeItemId: "c" }), change: change() }],
      queue: [
        // 3 h pending, then accepted automatically: not counted.
        queue("s", "spec", { workItemId: "W" }, "2026-12-20T00:00:00.000Z", "2026-12-20T03:00:00.000Z", "auto"),
        // 5 h pending, then merged on GitHub by a person: counted.
        queue("c", "change", { workItemId: "W" }, "2026-12-20T04:00:00.000Z", "2026-12-20T09:00:00.000Z", "outside"),
      ],
      jobs: [job("j", "W", 1)],
      activity: [],
    };
    expect(computeMetrics(records, 7, NOW).headline.waitingMs).toEqual({ median: 5 * H, of: 1, total: 1 });
  });

  it("does not count an item with an automatic spec and an owner-accepted change as untouched", () => {
    const records: MetricsRecords = {
      work: [{ item: work("W", "done", "2026-12-20T00:00:00.000Z", { changeItemId: "c" }), spec: spec("auto"), change: change() }],
      queue: [
        queue("s", "spec", { workItemId: "W" }, "2026-12-20T00:00:00.000Z", "2026-12-20T00:00:00.000Z", "auto"),
        queue("c", "change", { workItemId: "W" }, "2026-12-20T04:00:00.000Z", "2026-12-20T06:00:00.000Z", "human-web"),
      ],
      jobs: [job("j", "W", 1)],
      activity: [],
    };
    const { untouched, decisionsPerMerged, waitingMs } = computeMetrics(records, 7, NOW).headline;
    expect(untouched).toEqual({ count: 0, share: 0, of: 1, total: 1 });
    expect(decisionsPerMerged.average).toBe(1);
    expect(waitingMs.median).toBe(2 * H);
  });

  it("leaves a record that lacks a field out of that number and lowers its of-N count", () => {
    const records = example();
    // B's spec decision has no mode; A has no jobs recorded.
    delete (records.queue.find((q) => q.id === "sB")!.decision as { mode?: string }).mode;
    records.jobs = records.jobs.filter((j) => !j.id.startsWith("jA"));
    const m = computeMetrics(records, 30, NOW);
    expect(m.headline.untouched).toEqual({ count: 1, share: 1 / 2, of: 2, total: 3 });
    expect(m.headline.waitingMs).toEqual({ median: 0.5 * H, of: 2, total: 3 });
    expect(m.headline.costUsd).toEqual({ median: 4, sumUsd: 8, of: 2, total: 3 });
    // Time to merge does not need those fields.
    expect(m.headline.timeToMergeMs.of).toBe(3);
  });

  it("counts a finished item with no recorded finish time as unplaced", () => {
    const records = example();
    records.activity = [];
    const m = computeMetrics(records, 30, NOW);
    expect(m.unplaced).toBe(1);
    expect(m.headline.dropped).toBe(0);
  });

  it("returns an empty state for a period with no finished work", () => {
    const m = computeMetrics(example(), 7, NOW);
    expect(m.empty).toBe(true);
    expect(m.weeks).toEqual([]);
    expect(m.headline.merged).toBe(0);
    expect(m.headline.timeToMergeMs.median).toBeNull();
  });

  it("gives previous-period values across the boundary for 7, 30 and 90 days, and none for all time", () => {
    // Merged 3, 7 (exactly on the 7-day boundary), 10, 40 and 100 days before now.
    const offsets = [3, 7, 10, 40, 100];
    const records: MetricsRecords = {
      work: offsets.map((d) => ({ item: work(`W${d}`, "done", new Date(NOW.getTime() - (d + 1) * DAY).toISOString(), { changeItemId: `c${d}` }), change: change() })),
      queue: offsets.map((d) =>
        queue(`c${d}`, "change", { workItemId: `W${d}` }, "2026-01-01T00:00:00.000Z", new Date(NOW.getTime() - d * DAY).toISOString(), "auto"),
      ),
      jobs: [],
      activity: [],
    };
    const merged = (days: 7 | 30 | 90 | "all") => {
      const m = computeMetrics(records, days, NOW);
      return [m.headline.merged, m.previous?.merged];
    };
    expect(merged(7)).toEqual([1, 2]);
    expect(merged(30)).toEqual([3, 1]);
    expect(merged(90)).toEqual([4, 1]);
    expect(merged("all")).toEqual([5, undefined]);
    expect(computeMetrics(records, "all", NOW).weeks).toHaveLength(13);
  });

  it("counts merged bugs per area in the period, an incident as two, with each area's tier now", () => {
    const issue = (labels: string[]) => ({ type: "github-issue", repo: "a/b", number: 1, url: "u", labels }) as const;
    const files = (...areaIds: (string | null)[]) => change({ files: areaIds.map((areaId, i) => ({ path: `f${i}`, status: "modified", areaId, tier: 1 })) });
    const merged = (id: string, labels: string[], daysAgo: number, c: WorkChange) => ({
      record: { item: work(id, "done", "2026-01-01T00:00:00.000Z", { changeItemId: `c${id}`, source: issue(labels) }), change: c },
      queue: queue(`c${id}`, "change", { workItemId: id }, "2026-01-01T00:00:00.000Z", new Date(NOW.getTime() - daysAgo * DAY).toISOString(), "auto"),
    });
    const all = [
      merged("B1", ["bug"], 1, files("web", "web", "api", null)),
      merged("I1", ["incident"], 2, files("web")),
      merged("F1", ["feature"], 2, files("web")),
      merged("B2", ["Bug"], 3, files("gone")),
      merged("OLD", ["bug"], 40, files("web")),
    ];
    const records: MetricsRecords = {
      work: [...all.map((m) => m.record), { item: work("D", "dropped", "2026-01-01T00:00:00.000Z", { source: issue(["bug"]) }), change: files("web") }],
      queue: all.map((m) => m.queue),
      jobs: [],
      activity: [dropped("D", new Date(NOW.getTime() - DAY).toISOString())],
      areas: [
        { id: "web", name: "Web app", paths: ["web"], description: "", tierInEffect: 1 },
        { id: "api", name: "API", paths: ["api"], description: "", tierInEffect: 2 },
      ],
    };
    expect(computeMetrics(records, 30, NOW).bugsByArea).toEqual([
      { areaId: "web", name: "Web app", count: 3, tier: 1 },
      { areaId: "api", name: "API", count: 1, tier: 2 },
      { areaId: "gone", name: "gone", count: 1, tier: null },
    ]);
    expect(computeMetrics(example(), 30, NOW).bugsByArea).toEqual([]);
  });

  it("dates a merged incident by its change decision, not by the end of its review, while in review and once done", () => {
    const mergedAt = "2026-12-20T12:00:00.000Z";
    const created = "2026-12-20T00:00:00.000Z";
    const record = (status: WorkItem["status"]) => ({
      item: work("I", status, created, { changeItemId: "cI", updatedAt: "2026-12-24T12:00:00.000Z" }),
      change: change(),
    });
    const records = (status: WorkItem["status"]): MetricsRecords => ({
      work: [record(status)],
      queue: [queue("cI", "change", { workItemId: "I" }, "2026-12-20T06:00:00.000Z", mergedAt)],
      jobs: [],
      activity: [],
    });
    for (const status of ["incident-review", "done"] as const) {
      const metrics = computeMetrics(records(status), 7, NOW);
      expect(metrics.headline.merged).toBe(1);
      expect(metrics.headline.timeToMergeMs.median).toBe(12 * H);
      expect(metrics.weeks.find((week) => week.merged === 1)?.weekStart).toBe("2026-12-14");
    }
  });
});
