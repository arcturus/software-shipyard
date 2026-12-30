/**
 * Several jobs at a time per project: slots, one job per work item, merges one at a time, and the
 * shipyard's update before a merge (clean, conflicting, or with failing checks).
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  ShipyardError,
  createCore,
  shutdownCore,
  type Actor,
  type CheckResult,
  type Job,
  type JobContext,
  type JobHandler,
  type ReviewInput,
  type ShipyardCore,
  type Tier,
  type WorkChange,
  type Worker,
} from "../src/core/index.js";

const owner: Actor = { kind: "human", id: "owner", via: "web" };
const agent: Actor = { kind: "agent", id: "local-agent", via: "mcp" };

const fakeWorker: Worker = {
  name: "fake",
  async run() {
    return { output: {}, costUsd: 0, stoppedForBudget: false };
  },
};

const passed: CheckResult[] = [{ command: "npm test", ok: true, exitCode: 0, durationMs: 5, outputTail: "ok" }];
const failing: CheckResult[] = [{ command: "npm test", ok: false, exitCode: 1, durationMs: 5, outputTail: "1 test failed: greets twice" }];
const pass: ReviewInput = { summary: "Fine.", findings: [], criteria: [{ criterion: "It greets", met: true, evidence: "src" }] };
const fail: ReviewInput = {
  summary: "Not yet.",
  findings: [{ severity: "blocking", title: "Wrong", detail: "No." }],
  criteria: [{ criterion: "It greets", met: false, evidence: "No." }],
};

let yardPath: string;
let repoPath: string;
let core: ShipyardCore;
/** What each build writes, by work item. */
let buildFiles: Record<string, Record<string, string>>;
/** Awaited by each build once its workspace is open. */
let buildGate: () => Promise<void>;
let reviewOf: (workItemId: string, round: number) => ReviewInput;
let reviewGate: () => Promise<void>;
let reviewCost: number;
let reviseIn: (workspacePath: string, change: WorkChange) => void;
let beforeMerge: (workItemId: string) => Promise<void>;
/** The setup and checks the merge job runs after an update. */
let checkOf: (workspacePath: string) => Promise<CheckResult[]>;
/** The commit each run of the update's checks saw. */
let checkedOn: string[];
let mapGate: () => Promise<void>;
let shapeGate: () => Promise<void>;

const wid = (ctx: JobContext): string => String(ctx.job.params?.workItemId);
const handlers: JobHandler[] = [
  {
    type: "build",
    run: async (ctx) => {
      const id = wid(ctx);
      const workspace = await ctx.openWorkspace(id);
      await buildGate();
      for (const [file, text] of Object.entries(buildFiles[id] ?? {})) write(workspace.path, file, text);
      await ctx.commitWorkspace(id, "Build");
      await ctx.submitChange(id, { account: "Done.", checks: passed });
      return { summary: "built" };
    },
  },
  {
    type: "review",
    run: async (ctx) => {
      const id = wid(ctx);
      const change = await ctx.getChange(id);
      await ctx.getWorkspace(id);
      ctx.addSpend(reviewCost);
      await reviewGate();
      const after = await ctx.recordReview(id, reviewOf(id, change.reviews.length + 1));
      return { summary: `next: ${after.next}` };
    },
  },
  {
    type: "revise",
    run: async (ctx) => {
      const id = wid(ctx);
      const change = await ctx.getChange(id);
      const workspace = await ctx.getWorkspace(id, { reset: true });
      reviseIn(workspace.path, change);
      await ctx.commitWorkspace(id, "Revise");
      await ctx.submitChange(id, { account: "Revised.", checks: passed });
      return { summary: "revised" };
    },
  },
  {
    type: "merge",
    usesWorker: false,
    run: async (ctx) => {
      const id = wid(ctx);
      await beforeMerge(id);
      const result = await ctx.finalizeChange(id, {
        check: async (workspace) => {
          checkedOn.push(git(["rev-parse", "HEAD"], workspace.path));
          return checkOf(workspace.path);
        },
      });
      return { summary: result.merged ? "merged" : `not merged; next: ${result.change.next}` };
    },
  },
  {
    type: "relearn-map",
    run: async () => {
      await mapGate();
      return { summary: "mapped" };
    },
  },
  {
    type: "shape",
    run: async () => {
      await shapeGate();
      return { summary: "shaped" };
    },
  },
];

function git(args: string[], cwd = repoPath): string {
  return execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@localhost", "-c", "commit.gpgsign=false", ...args], {
    cwd,
    stdio: ["ignore", "pipe", "pipe"],
  })
    .toString()
    .trim();
}

function write(root: string, file: string, text: string): void {
  fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
  fs.writeFileSync(path.join(root, file), text);
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** When every waitFor in the running test gives up: a second before the test's own timeout. */
let waitDeadline: number;

/** Starts waitFor's clock at the end of setup, since vitest's test timeout covers only the test body. */
function startWaitClock(context: { task: { timeout: number } }): void {
  waitDeadline = Date.now() + context.task.timeout - 1000;
}

async function waitFor<T>(what: string, probe: () => Promise<T | undefined | false>): Promise<T> {
  do {
    const value = await probe();
    if (value) return value;
    await sleep(10);
  } while (Date.now() < waitDeadline);
  throw new Error(`timed out waiting for ${what}`);
}

async function refusal(promise: Promise<unknown>): Promise<ShipyardError> {
  const error = await promise.then(
    () => undefined,
    (caught: unknown) => caught,
  );
  expect(error).toBeInstanceOf(ShipyardError);
  expect((error as ShipyardError).code).toBe("conflict");
  return error as ShipyardError;
}

const status = async (workItemId: string) => (await core.getWorkItem("ship", workItemId)).item.status;
const changeOf = async (workItemId: string): Promise<WorkChange> => (await core.getWorkItem("ship", workItemId)).change!;
const jobsOf = async (workItemId: string): Promise<Job[]> =>
  (await core.listJobs({ projectId: "ship" })).filter((job) => job.params?.workItemId === workItemId).reverse();
const running = async (): Promise<Job[]> =>
  (await core.listJobs({ projectId: "ship" })).filter((job) => job.status === "queued" || job.status === "running");
const worktreeOf = (workItemId: string): string => path.join(yardPath, ".state", "worktrees", "ship", workItemId);

/** Waits until the work item's chain has stopped: done, waiting for a person, or held. */
async function stopped(workItemId: string): Promise<WorkChange> {
  return waitFor(`the chain of ${workItemId}`, async () => {
    const jobs = await jobsOf(workItemId);
    if (jobs.some((job) => job.status === "queued" || job.status === "running")) return undefined;
    const change = (await core.getWorkItem("ship", workItemId)).change;
    if (!change) return undefined;
    return change.next === null || change.next === "decision" || change.held !== undefined ? change : undefined;
  });
}

async function area(id: string, paths: string[], tier: Tier): Promise<void> {
  const item = await core.propose("ship", { kind: "area", title: id, body: "", payload: { id, name: id, paths, description: id } }, agent);
  await core.decideQueueItem("ship", item.id, { decision: "accept" }, owner);
  const change = await core.propose(
    "ship",
    { kind: "tier", title: `${id} tier`, body: "", payload: { target: { type: "code", areaId: id }, from: 0, to: tier } },
    agent,
  );
  await core.decideQueueItem("ship", change.id, { decision: "accept" }, owner);
}

async function readyWork(title: string, files: Record<string, string>, areaIds = ["docs"]): Promise<string> {
  const work = await core.createWorkItem("ship", { title, intent: "x" }, owner);
  const spec = await core.propose(
    "ship",
    {
      kind: "spec",
      title: `Spec: ${title}`,
      body: "b",
      payload: { workItemId: work.id, acceptanceCriteria: ["It greets"], areaIds, tier: 1, openQuestions: [], outOfScope: [], memoryRefs: [] },
    },
    agent,
  );
  await core.decideQueueItem("ship", spec.id, { decision: "accept" }, owner);
  buildFiles[work.id] = files;
  return work.id;
}

const startBuild = (workItemId: string) =>
  core.startJob({ projectId: "ship", type: "build", budgetUsd: 5, params: { workItemId } }, owner);

/** Builds both work items at the same time: each waits in its open workspace until both are open. */
async function buildTogether(first: string, second: string): Promise<void> {
  let open!: () => void;
  const bothOpen = new Promise<void>((resolve) => (open = resolve));
  buildGate = () => bothOpen;
  await startBuild(first);
  await startBuild(second);
  await waitFor("both builds to open their workspaces", async () => (await status(first)) === "building" && (await status(second)) === "building");
  open();
}

beforeEach(async (context) => {
  yardPath = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "shipyard-yard-")), "yard");
  repoPath = fs.mkdtempSync(path.join(os.tmpdir(), "shipyard-repo-"));
  git(["init", "-q", "-b", "main"]);
  write(repoPath, "src/app.ts", "export const app = 1;\n");
  write(repoPath, "docs/readme.md", "# Readme\n");
  git(["add", "-A"]);
  git(["commit", "-q", "-m", "first"]);
  buildFiles = {};
  buildGate = async () => undefined;
  reviewOf = () => pass;
  reviewGate = async () => undefined;
  reviewCost = 0;
  reviseIn = (workspacePath) => fs.appendFileSync(path.join(workspacePath, "docs/revised.md"), "revised\n");
  beforeMerge = async () => undefined;
  checkOf = async () => passed;
  checkedOn = [];
  mapGate = async () => undefined;
  shapeGate = async () => undefined;
  core = await createCore({ yardPath, worker: fakeWorker, handlers });
  await core.createProject({ id: "ship", name: "Ship", owner: { name: "F" }, entry: "relearn", repo: { path: repoPath }, mode: { access: "act" } }, owner);
  await area("docs", ["docs"], 1);
  await area("app", ["src"], 2);
  // So a hang fails with what it waited for, not vitest's bare timeout.
  startWaitClock(context);
});

afterEach(async () => {
  await shutdownCore(core);
  fs.rmSync(path.dirname(yardPath), { recursive: true, force: true });
  fs.rmSync(repoPath, { recursive: true, force: true });
});

it("waitFor gives up before the test's timeout and names what it waited for", { timeout: 1500 }, async () => {
  const started = Date.now();
  await expect(waitFor("something that never happens", async () => false)).rejects.toThrow("timed out waiting for something that never happens");
  // The clock starts after setup, so the whole 500 ms budget is spent here, and no more.
  expect(Date.now() - started).toBeGreaterThanOrEqual(450);
  expect(Date.now() - started).toBeLessThan(1000);
});

describe("jobs at a time", () => {
  it("unset, a second manual start on a busy project is refused as today", async () => {
    const first = await readyWork("First", { "docs/a.md": "a\n" });
    const second = await readyWork("Second", { "docs/b.md": "b\n" });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    buildGate = () => gate;
    await startBuild(first);
    const error = await refusal(startBuild(second));
    expect(error.message).toMatch(/^Project ship already has a job that is running \(job-/);
    release();
    await stopped(first);
  });

  it("at 2, two builds run at once in separate worktrees, and a third start says 2 jobs are running", async () => {
    await core.updateProject("ship", { concurrency: 2 }, owner);
    const first = await readyWork("First", { "docs/a.md": "a\n" });
    const second = await readyWork("Second", { "docs/b.md": "b\n" });
    const third = await readyWork("Third", { "docs/c.md": "c\n" });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    buildGate = () => gate;
    await startBuild(first);
    await startBuild(second);
    await waitFor("both builds to be under way", async () => (await status(first)) === "building" && (await status(second)) === "building");
    expect(fs.existsSync(worktreeOf(first))).toBe(true);
    expect(fs.existsSync(worktreeOf(second))).toBe(true);
    expect(worktreeOf(first)).not.toBe(worktreeOf(second));
    expect((await running()).filter((job) => job.type === "build")).toHaveLength(2);

    const error = await refusal(startBuild(third));
    expect(error.message).toMatch(/already has 2 jobs running/);
    expect(await status(third)).toBe("ready");
    release();
    await stopped(first);
    await stopped(second);
  });

  it("never runs two jobs for the same work item, whatever the setting", async () => {
    const workItemId = await readyWork("Only one", { "docs/a.md": "a\n" });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    reviewGate = () => gate;
    await startBuild(workItemId);
    const review = await waitFor("the review to run", async () =>
      (await running()).find((job) => job.type === "review" && job.status === "running"),
    );
    // The review is the change's next task while it runs, so only the one-job-per-work-item rule stops a second.
    const again = () => core.startJob({ projectId: "ship", type: "review", budgetUsd: 1, params: { workItemId } }, owner);
    for (const concurrency of [1, 2, 4]) {
      await core.updateProject("ship", { concurrency }, owner);
      const error = await refusal(again());
      if (concurrency > 1) expect(error.message).toBe(`Work item ${workItemId} already has a review job that is running (${review.id}).`);
    }
    expect((await jobsOf(workItemId)).filter((job) => job.type === "review")).toHaveLength(1);
    expect((await changeOf(workItemId)).budgetUsd).toBe(5); // the refused start added no budget
    release();
    await stopped(workItemId);
    expect(await status(workItemId)).toBe("done");
  });

  it("automatic starts take the free slots, oldest first, and wait only when the project is full", async () => {
    await core.updateProject("ship", { concurrency: 2, automation: { shapeOnArrival: { enabled: true, budgetUsd: 1 } } }, owner);
    let releaseMap!: () => void;
    const mapHeld = new Promise<void>((resolve) => (releaseMap = resolve));
    mapGate = () => mapHeld;
    let releaseShapes!: () => void;
    const shapesHeld = new Promise<void>((resolve) => (releaseShapes = resolve));
    shapeGate = () => shapesHeld;
    const map = await core.startJob({ projectId: "ship", type: "relearn-map", budgetUsd: 1 }, owner);
    const first = await core.createWorkItem("ship", { title: "First", intent: "x" }, owner);
    const second = await core.createWorkItem("ship", { title: "Second", intent: "x" }, owner);
    expect((await jobsOf(first.id)).map((job) => job.type)).toEqual(["shape"]);
    expect(await jobsOf(second.id)).toEqual([]);
    expect((await core.getWorkItem("ship", second.id)).autoStart).toMatchObject({ type: "shape" });

    releaseMap();
    await waitFor("the waiting shape to start", async () => (await jobsOf(second.id)).length === 1);
    expect((await core.getJob(map.id)).status).toBe("succeeded");
    expect((await running()).filter((job) => job.type === "shape")).toHaveLength(2);
    releaseShapes();
    await waitFor("both shapes to finish", async () => (await running()).length === 0);
  });
});

// Two full build → review → merge chains each: 120–180 git subprocesses, mostly yard commits; 0.6–0.9 s locally, past 5 s on CI.
describe("merges with several changes in flight", { timeout: 15_000 }, () => {
  beforeEach(async (context) => {
    await core.updateProject("ship", { concurrency: 2 }, owner);
    startWaitClock(context);
  });

  it("two changes touching different files both merge; the second is brought up to date and checked again first", async () => {
    const first = await readyWork("First", { "docs/readme.md": "# Readme\nfirst\n" });
    const second = await readyWork("Second", { "docs/guide.md": "# Guide\n" });
    await buildTogether(first, second);
    const one = await stopped(first);
    const two = await stopped(second);
    expect(await status(first)).toBe("done");
    expect(await status(second)).toBe("done");
    expect(fs.readFileSync(path.join(repoPath, "docs/readme.md"), "utf8")).toBe("# Readme\nfirst\n");
    expect(fs.readFileSync(path.join(repoPath, "docs/guide.md"), "utf8")).toBe("# Guide\n");

    const updated = [one, two].filter((change) => change.update !== undefined);
    expect(updated).toHaveLength(1);
    const later = updated[0]!;
    const update = later.update!;
    // The record shows the shipyard's update commit, and the checks that ran on it.
    expect(update.commit).toBe(later.headCommit);
    expect(update.checks).toEqual(passed);
    expect(update.checkedAt).toBeTruthy();
    expect(checkedOn).toEqual([update.commit]);
    expect(later.reviews).toHaveLength(1);
    expect(later.reviews[0]!.headCommit).toBe(update.reviewedCommit);
    expect(git(["log", "-1", "--format=%an|%P|%s", update.commit])).toBe(
      `Shipyard|${update.reviewedCommit} ${update.targetCommit}|Update ${later.branch} with main`,
    );
    expect(later.baseCommit).toBe(update.targetCommit);
    expect(later.files.map((file) => file.path)).toEqual([later === one ? "docs/readme.md" : "docs/guide.md"]);
    // No person was needed for either: both merged automatically.
    for (const change of [one, two]) {
      expect(await core.getQueueItem("ship", change.itemId!)).toMatchObject({ status: "accepted", decision: { mode: "auto" } });
    }
    expect((await core.listActivity({ projectId: "ship" })).some((entry) => entry.action === "change.updated")).toBe(true);
  });

  it("two changes editing the same lines: the second goes back to revise with the conflict, and merges after a new review", async () => {
    const first = await readyWork("First", { "docs/readme.md": "# Readme\nfrom first\n" });
    const second = await readyWork("Second", { "docs/readme.md": "# Readme\nfrom second\n" });
    const seen: { sentBack?: WorkChange["sentBack"]; markers: boolean }[] = [];
    reviseIn = (workspacePath, change) => {
      const text = fs.readFileSync(path.join(workspacePath, "docs/readme.md"), "utf8");
      seen.push({ sentBack: change.sentBack, markers: text.includes("<<<<<<<") && text.includes(">>>>>>>") });
      write(workspacePath, "docs/readme.md", "# Readme\nfrom first\nfrom second\n");
    };
    await buildTogether(first, second);
    const one = await stopped(first);
    const two = await stopped(second);
    expect(await status(first)).toBe("done");
    expect(await status(second)).toBe("done");

    const later = (one.sendBacks?.length ?? 0) > 0 ? one : two;
    const laterId = later.workItemId;
    expect(later.sendBacks).toHaveLength(1);
    expect(later.sendBacks![0]).toMatchObject({ reason: "conflict", target: "main", files: ["docs/readme.md"] });
    expect(later.sentBack).toBeUndefined();
    // The revision was given the conflicting files, with git's markers left in place to resolve.
    expect(seen).toHaveLength(1);
    expect(seen[0]!.sentBack).toMatchObject({ reason: "conflict", files: ["docs/readme.md"] });
    expect(seen[0]!.markers).toBe(true);
    // Then a new review, which passed and covers exactly what merged.
    expect((await jobsOf(laterId)).map((job) => job.type)).toEqual(["build", "review", "merge", "revise", "review", "merge"]);
    expect(later.reviews.map((round) => round.passed)).toEqual([true, true]);
    expect(later.reviews[1]!.headCommit).toBe(later.headCommit);
    expect(later.update).toBeUndefined();
    expect(fs.readFileSync(path.join(repoPath, "docs/readme.md"), "utf8")).toBe("# Readme\nfrom first\nfrom second\n");
    const sent = (await core.listActivity({ projectId: "ship" })).find((entry) => entry.action === "change.sent-back");
    expect(sent).toMatchObject({ subject: laterId });
    expect(sent?.detail).toContain("docs/readme.md");
  });

  it("a change whose checks fail after the update goes back to revise with the failing output", async () => {
    const first = await readyWork("First", { "docs/readme.md": "# Readme\nfirst\n" });
    const second = await readyWork("Second", { "docs/guide.md": "# Guide\n" });
    checkOf = async () => (checkedOn.length === 1 ? failing : passed);
    const seen: WorkChange["sentBack"][] = [];
    reviseIn = (workspacePath, change) => {
      seen.push(change.sentBack);
      write(workspacePath, "docs/guide.md", "# Guide\nfixed\n");
    };
    await buildTogether(first, second);
    const one = await stopped(first);
    const two = await stopped(second);
    const later = (one.sendBacks?.length ?? 0) > 0 ? one : two;
    expect(later.sendBacks).toHaveLength(1);
    expect(later.sendBacks![0]).toMatchObject({ reason: "checks", target: "main", files: [] });
    expect(later.sendBacks![0]!.checks).toEqual(failing);
    expect(seen).toHaveLength(1);
    expect(seen[0]!.checks[0]!.outputTail).toContain("1 test failed");
    expect((await jobsOf(later.workItemId)).map((job) => job.type)).toEqual(["build", "review", "merge", "revise", "review", "merge"]);
    expect(await status(later.workItemId)).toBe("done");
    expect(fs.readFileSync(path.join(repoPath, "docs/guide.md"), "utf8")).toBe("# Guide\nfixed\n");
  });

  it("a conflict past the round limit goes to a person with the reason, and the owner decides", async () => {
    const first = await readyWork("First", { "docs/readme.md": "# Readme\nfrom first\n" });
    const second = await readyWork("Second", { "docs/readme.md": "# Readme\nfrom second\n" });
    // The second needs three review rounds; it merges only after the first has.
    reviewOf = (workItemId, round) => (workItemId === second && round < 3 ? fail : pass);
    reviseIn = (workspacePath) => fs.appendFileSync(path.join(workspacePath, "docs/notes.md"), "more\n");
    beforeMerge = async (workItemId) => {
      if (workItemId === second) await waitFor("the first to merge", async () => (await status(first)) === "done");
    };
    await buildTogether(first, second);
    await stopped(first);
    const change = await stopped(second);
    expect(change.reviews).toHaveLength(3);
    expect(change.sendBacks ?? []).toEqual([]);
    expect(change.next).toBe("decision");
    expect(change.escalated).toMatch(/conflicts/);
    expect(change.escalated).toContain("docs/readme.md");
    expect(change.escalated).toMatch(/3 of 3 rounds/);
    const item = await core.getQueueItem("ship", change.itemId!);
    expect(item).toMatchObject({ status: "pending", tier: 2 });
    expect(await status(second)).toBe("change-review");
    expect(fs.readFileSync(path.join(repoPath, "docs/readme.md"), "utf8")).toBe("# Readme\nfrom first\n");
    expect(git(["status", "--porcelain"], worktreeOf(second))).toBe("");
    await core.decideQueueItem("ship", item.id, { decision: "reject", note: "conflicts" }, owner);
    expect(await status(second)).toBe("ready");
  });

  it("the update's exception never lets an unreviewed commit merge", async () => {
    // A commit after the update commit: the merge refuses the moved branch.
    const first = await readyWork("First", { "docs/readme.md": "# Readme\nfirst\n" });
    const second = await readyWork("Second", { "docs/guide.md": "# Guide\n" });
    checkOf = async (workspacePath) => {
      write(workspacePath, "docs/sneaky.md", "unreviewed\n");
      git(["add", "-A"], workspacePath);
      git(["commit", "-q", "-m", "sneaky"], workspacePath);
      return passed;
    };
    await buildTogether(first, second);
    const one = await stopped(first);
    const two = await stopped(second);
    const later = one.update ? one : two;
    expect(later.next).toBe("decision");
    expect(later.held).toMatch(/changed after this change was proposed/);
    expect(await status(later.workItemId)).toBe("change-review");
    expect(fs.existsSync(path.join(repoPath, "docs/sneaky.md"))).toBe(false);
  });

  it("an update commit that is not exactly the clean merge is not covered by the review", async () => {
    const first = await readyWork("First", { "docs/readme.md": "# Readme\nfirst\n" });
    const second = await readyWork("Second", { "docs/guide.md": "# Guide\n" });
    checkOf = async (workspacePath) => {
      // Something rewrites the update commit with an extra file and the record with it.
      const before = git(["rev-parse", "HEAD"], workspacePath);
      write(workspacePath, "docs/sneaky.md", "unreviewed\n");
      git(["add", "-A"], workspacePath);
      git(["commit", "-q", "--amend", "--no-edit"], workspacePath);
      const after = git(["rev-parse", "HEAD"], workspacePath);
      const id = path.basename(workspacePath);
      const file = path.join(yardPath, "projects", "ship", "work", id, "change.yaml");
      fs.writeFileSync(file, fs.readFileSync(file, "utf8").split(before).join(after));
      return passed;
    };
    await buildTogether(first, second);
    const one = await stopped(first);
    const two = await stopped(second);
    const later = one.update ? one : two;
    expect(later.update!.commit).toBe(later.headCommit);
    expect(later.next).toBe("decision");
    const item = await core.getQueueItem("ship", later.itemId!);
    expect(item).toMatchObject({ status: "pending", tier: 2 });
    expect(fs.existsSync(path.join(repoPath, "docs/sneaky.md"))).toBe(false);
  });

  it("without checks to run, an updated change is not merged automatically", async () => {
    const first = await readyWork("First", { "docs/readme.md": "# Readme\nfirst\n" });
    const second = await readyWork("Second", { "docs/guide.md": "# Guide\n" });
    checkOf = async () => [];
    await buildTogether(first, second);
    const one = await stopped(first);
    const two = await stopped(second);
    const later = one.update ? one : two;
    expect(later.update!.checks).toEqual([]);
    expect(later.next).toBe("decision");
    expect(await core.getQueueItem("ship", later.itemId!)).toMatchObject({ status: "pending", tier: 2 });
  });
});

describe("a restart with several jobs running", () => {
  it("leaves every interrupted work item held and resumable by starting its next task", async () => {
    await core.updateProject("ship", { concurrency: 2 }, owner);
    const first = await readyWork("First", { "docs/readme.md": "# Readme\nfirst\n" });
    const second = await readyWork("Second", { "docs/guide.md": "# Guide\n" });
    reviewCost = 0.2;
    let revive!: () => void;
    const dead = new Promise<void>((resolve) => (revive = resolve));
    reviewGate = () => dead; // the process "dies" during both reviews
    await buildTogether(first, second);
    await waitFor("both reviews to run", async () => {
      const reviews = (await running()).filter((job) => job.type === "review" && job.spentUsd > 0);
      return reviews.length === 2;
    });

    const dying = core;
    core = await createCore({ yardPath, worker: fakeWorker, handlers });
    try {
      for (const workItemId of [first, second]) {
        const change = await changeOf(workItemId);
        expect(change.next).toBe("review");
        expect(change.held).toMatch(/interrupted by a restart/);
        expect(change.spentUsd).toBeCloseTo(0.2);
        expect(await status(workItemId)).toBe("in-review");
      }
      expect(await running()).toEqual([]);

      reviewGate = async () => undefined;
      reviewCost = 0;
      for (const workItemId of [first, second]) {
        await core.startJob({ projectId: "ship", type: "review", budgetUsd: 1, params: { workItemId } }, owner);
      }
      await stopped(first);
      await stopped(second);
      expect(await status(first)).toBe("done");
      expect(await status(second)).toBe("done");
    } finally {
      // The "dead" core's reviews are still held: let them end, so its shutdown can settle.
      revive();
      await shutdownCore(dying);
    }
  });
});
