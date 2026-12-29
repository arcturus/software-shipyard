import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Yard } from "../src/core/store.js";
import type { Activity, Actor, Job } from "../src/core/types.js";
import { pruneIntake } from "../src/server/prune-intake.js";

const scheduler: Actor = { kind: "system", id: "scheduler", via: "job" };
const owner: Actor = { kind: "human", id: "owner", via: "web" };
const nothing = "Checked acme/demo: 0 work items created, 0 issues left for people because of a label, 4 already known.";

let root: string;
let yard: Yard;

/** Writes one intake job file and its two activity lines, as the shipyard did before this change. */
function run(id: string, patch: Partial<Job> & { quiet?: true } = {}): void {
  const { quiet, ...fields } = patch;
  const job = {
    id,
    projectId: "demo",
    type: "intake",
    status: "succeeded",
    budgetUsd: 0,
    spentUsd: 0,
    worker: "fake",
    startedBy: scheduler,
    createdAt: "2026-12-01T10:00:00.000Z",
    finishedAt: "2026-12-01T10:00:01.000Z",
    itemIds: [],
    log: [],
    summary: nothing,
    ...fields,
  } as Job;
  yard.writeJson(job, ".state", "jobs", `${id}.json`);
  const ref = { type: "job" as const, id };
  yard.appendLine(JSON.stringify({ at: job.createdAt, actor: job.startedBy, projectId: "demo", action: "job.started", subject: id, ref }), "activity.jsonl");
  const end: Activity & { quiet?: true } = {
    at: job.finishedAt!,
    actor: { kind: "system", id: "intake", via: "job", jobId: id },
    projectId: "demo",
    action: `job.${job.status}`,
    subject: id,
    ref,
    detail: job.summary ?? job.error,
    ...(quiet ? { quiet } : {}),
  };
  yard.appendLine(JSON.stringify(end), "activity.jsonl");
}

const commits = (): number => Number(execFileSync("git", ["rev-list", "--count", "HEAD"], { cwd: root }).toString().trim());
const jobFiles = (): string[] => fs.readdirSync(path.join(root, ".state", "jobs")).sort();
const activity = (): string => fs.readFileSync(path.join(root, "activity.jsonl"), "utf8");

beforeEach(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "shipyard-prune-"));
  yard = new Yard(root);
  await yard.ensure();
  yard.appendLine(JSON.stringify({ at: "2026-11-30T00:00:00.000Z", actor: owner, projectId: "demo", action: "project.created", subject: "demo" }), "activity.jsonl");

  run("job-empty"); // found nothing, recognised from its summary
  run("job-flagged", { summary: "Checked acme/demo: something older.", quiet: true }); // flagged by the old filter
  run("job-items", { itemIds: ["w-1"] });
  run("job-failed", { status: "failed", summary: undefined, error: "GitHub could not be read" });
  run("job-pr", { summary: `${nothing} Pull requests: 1 merged on GitHub and 0 closed there without merging were recorded.` });
  run("job-note", { summary: `${nothing} Could not read acme/other: not found.` });
  run("job-owner", { startedBy: owner });
  run("job-first"); // empty, but a work item names it as its first read
  yard.writeDoc(
    {
      title: "Open at the first read",
      status: "new",
      id: "w-first",
      projectId: "demo",
      createdBy: { kind: "system", id: "intake", via: "job", jobId: "job-first" },
      createdAt: "2026-11-30T12:00:00.000Z",
    },
    "x",
    "projects", "demo", "work", "w-first", "item.md",
  );
  await yard.commit("baseline");
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

describe("yard:prune-intake", () => {
  it("a dry run reports what it would remove, and changes no file and makes no commit", async () => {
    const before = { files: jobFiles(), lines: activity(), commits: commits() };
    const result = await pruneIntake(yard, { apply: false });
    expect(result).toEqual({ jobIds: ["job-empty", "job-flagged"], empty: ["job-empty", "job-flagged"], repeated: [], lines: 4, applied: false });
    expect({ files: jobFiles(), lines: activity(), commits: commits() }).toEqual(before);
  });

  it("an apply run removes the empty scheduled runs' files and both their lines, in exactly one commit", async () => {
    const before = commits();
    const result = await pruneIntake(yard, { apply: true });
    expect(result).toEqual({ jobIds: ["job-empty", "job-flagged"], empty: ["job-empty", "job-flagged"], repeated: [], lines: 4, applied: true });
    expect(commits()).toBe(before + 1);
    expect(execFileSync("git", ["log", "-1", "--format=%s"], { cwd: root }).toString().trim()).toBe(
      "yard.prune-intake: removed 2 scheduled intake runs that found nothing (4 activity lines)",
    );
    expect(execFileSync("git", ["status", "--porcelain"], { cwd: root }).toString().trim()).toBe("");

    // Never removed: a run with items, a failure, a pull request or note summary, one a person started, the first read.
    const left = ["job-failed", "job-first", "job-items", "job-note", "job-owner", "job-pr"];
    expect(jobFiles()).toEqual(left.map((id) => `${id}.json`));
    const lines = activity().trim().split("\n").map((line) => JSON.parse(line) as Activity);
    expect(lines).toHaveLength(1 + left.length * 2);
    expect(lines.some((line) => line.ref?.id === "job-empty" || line.ref?.id === "job-flagged")).toBe(false);
    expect(lines[0]?.action).toBe("project.created");

    // A second run finds nothing more and commits nothing.
    expect(await pruneIntake(yard, { apply: true })).toEqual({ jobIds: [], empty: [], repeated: [], lines: 0, applied: false });
    expect(commits()).toBe(before + 1);
  });

  it("removes a long series of scheduled runs that left the same count for people, keeping the first, a changed count and a run with an item", async () => {
    const left = (n: number, known = 4) => `Checked acme/demo: 0 work items created, ${n} issue${n === 1 ? "" : "s"} left for people because of a label, ${known} already known.`;
    const at = (minute: number) => new Date(Date.UTC(2026, 11, 2, 10, minute)).toISOString();
    const series: string[] = [];
    for (let m = 0; m < 20; m++) {
      const id = `job-left-${String(m).padStart(2, "0")}`;
      series.push(id);
      if (m === 10) run(id, { createdAt: at(m), itemIds: ["w-2"], summary: "Checked acme/demo: 1 work item created, 1 issue left for people because of a label, 4 already known." });
      else if (m === 15) run(id, { createdAt: at(m), summary: left(2) }); // the count changed
      else run(id, { createdAt: at(m), summary: left(m > 15 ? 2 : 1) });
    }
    // Another project's run in between is not the run before.
    run("job-other", { projectId: "other", createdAt: at(5), summary: left(3) });
    // A failed run gives no count, so the run after it is kept.
    run("job-left-failed", { createdAt: at(30), status: "failed", summary: undefined, error: "GitHub could not be read" });
    run("job-left-after-failure", { createdAt: at(31), summary: left(2) });

    const result = await pruneIntake(yard, { apply: false });
    const keptInSeries = ["job-left-00", "job-left-10", "job-left-15"];
    const repeated = series.filter((id) => !keptInSeries.includes(id));
    expect(result.empty).toEqual(["job-empty", "job-flagged"]);
    expect(result.repeated).toEqual(repeated);
    expect(result.jobIds).toEqual(["job-empty", "job-flagged", ...repeated].sort());

    await pruneIntake(yard, { apply: true });
    for (const id of [...keptInSeries, "job-other", "job-left-failed", "job-left-after-failure"]) expect(jobFiles()).toContain(`${id}.json`);
    for (const id of repeated) expect(jobFiles()).not.toContain(`${id}.json`);
  });
});
