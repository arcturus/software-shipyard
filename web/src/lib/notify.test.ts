import { describe, expect, it } from "vitest";
import type { Activity, QueueItem } from "../../../src/core/types";
import { activityNotes, queueNotes, unseen } from "./notify";

const SYSTEM = { kind: "system", id: "shape", via: "job" } as const;
const OWNER = { kind: "human", id: "owner", via: "web" } as const;

function item(id: string, kind: QueueItem["kind"]): QueueItem {
  return {
    id,
    projectId: "paperboat",
    kind,
    title: `Item ${id}`,
    body: "",
    anchor: { commit: "abc", date: "2026-12-01T00:00:00.000Z" },
    evidence: [],
    status: "pending",
    tier: 3,
    proposedBy: SYSTEM,
    createdAt: "2026-12-01T00:00:00.000Z",
  };
}

describe("queueNotes", () => {
  it("notifies for spec, change and budget items only, linking to the item", () => {
    const kinds: QueueItem["kind"][] = ["spec", "change", "budget", "system-map", "decision", "area", "tier", "drift", "guide"];
    const notes = queueNotes(kinds.map((kind, i) => item(`q-${i}`, kind)));
    expect(notes.map((n) => n.url)).toEqual(["/queue/paperboat/q-0", "/queue/paperboat/q-1", "/queue/paperboat/q-2"]);
    expect(notes[0]!.key).toBe("queue:paperboat/q-0");
  });
});

describe("activityNotes", () => {
  const entry = (action: string, extra: Partial<Activity> = {}): Activity => ({
    at: "2026-12-06T08:41:30.000Z",
    actor: SYSTEM,
    projectId: "beacon",
    action,
    subject: "x-1",
    ...extra,
  });

  it("links failed and budget-stopped jobs to the job", () => {
    const notes = activityNotes([
      entry("job.failed", { ref: { type: "job", id: "job-1" } }),
      entry("job.stopped-budget", { ref: { type: "job", id: "job-2" } }),
      entry("job.succeeded", { ref: { type: "job", id: "job-3" } }),
      entry("item.proposed"),
    ]);
    expect(notes.map((n) => n.url)).toEqual(["/jobs/job-1", "/jobs/job-2"]);
  });

  it("links a policy pass started by automation after a map pass, and no other start", () => {
    const automation = { kind: "system", id: "automation", via: "job" } as const;
    const detail = "relearn-policy, budget $5, started on the owner's choice when starting the map pass job-m";
    const notes = activityNotes([
      entry("job.started", { actor: automation, detail, ref: { type: "job", id: "job-p" } }),
      entry("job.started", { actor: OWNER, detail: "relearn-policy, budget $2", ref: { type: "job", id: "job-o" } }),
      entry("job.started", { actor: automation, detail: "build, budget $2", ref: { type: "job", id: "job-b" } }),
    ]);
    expect(notes).toEqual([expect.objectContaining({ title: "The policy pass started by itself", url: "/jobs/job-p" })]);
  });

  it("notifies work status changes by agents and the system, with from and to, but not the owner's", () => {
    const notes = activityNotes([
      entry("work.status", { detail: "shaping -> spec-review", ref: { type: "work", id: "w-1" } }),
      entry("work.status", { actor: { kind: "agent", id: "a", via: "mcp" }, detail: "new -> shaping", ref: { type: "work", id: "w-2" } }),
      entry("work.status", { actor: OWNER, detail: "spec-review -> ready", ref: { type: "work", id: "w-3" } }),
    ]);
    expect(notes.map((n) => n.url)).toEqual(["/projects/beacon/work/w-1", "/projects/beacon/work/w-2"]);
    expect(notes[0]!.body).toContain("shaping -> spec-review");
  });
});

describe("unseen", () => {
  const notes = queueNotes([item("q-1", "spec"), item("q-2", "change")]);

  it("shows nothing on the first run and records what exists", () => {
    const first = unseen(notes, null);
    expect(first.show).toEqual([]);
    expect(first.seen).toEqual(["queue:paperboat/q-1", "queue:paperboat/q-2"]);
  });

  it("shows each new note once", () => {
    const first = unseen(notes.slice(0, 1), []);
    expect(first.show.map((n) => n.key)).toEqual(["queue:paperboat/q-1"]);
    const second = unseen(notes, first.seen);
    expect(second.show.map((n) => n.key)).toEqual(["queue:paperboat/q-2"]);
    expect(unseen(notes, second.seen).show).toEqual([]);
  });

  it("keeps at most 500 keys, the newest last", () => {
    const old = Array.from({ length: 500 }, (_, i) => `old-${i}`);
    const { seen } = unseen(notes, old);
    expect(seen).toHaveLength(500);
    expect(seen.slice(-2)).toEqual(["queue:paperboat/q-1", "queue:paperboat/q-2"]);
  });
});
