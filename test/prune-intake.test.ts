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
    expect(result).toEqual({ jobIds: ["job-empty", "job-flagged"], lines: 4, applied: false });
    expect({ files: jobFiles(), lines: activity(), commits: commits() }).toEqual(before);
  });

  it("an apply run removes the empty scheduled runs' files and both their lines, in exactly one commit", async () => {
    const before = commits();
    const result = await pruneIntake(yard, { apply: true });
    expect(result).toEqual({ jobIds: ["job-empty", "job-flagged"], lines: 4, applied: true });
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
    expect(await pruneIntake(yard, { apply: true })).toEqual({ jobIds: [], lines: 0, applied: false });
    expect(commits()).toBe(before + 1);
  });
});
