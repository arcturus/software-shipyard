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
  type QueueItem,
  type ShipyardCore,
  type WorkerTask,
} from "../src/core/index.js";
import { learnHandler } from "../src/jobs/learn.js";
import { shapeHandler } from "../src/jobs/shape.js";
import { createFakeWorker } from "../src/worker/fake.js";

const owner: Actor = { kind: "human", id: "owner", via: "web" };
const agent: Actor = { kind: "agent", id: "local-agent", via: "mcp" };
const passed: CheckResult[] = [{ command: "npm test", ok: true, exitCode: 0, durationMs: 5, outputTail: "ok" }];
const ANSWER = "Always greet people formally, in every part of the product.";

let yardPath: string;
let repoPath: string;
let core: ShipyardCore;
/** Every task the worker was given, in order. */
let tasks: WorkerTask[];
/** What the worker answers to a learn task; undefined gives the fake worker's canned output. */
let learnOutput: unknown;

const wid = (ctx: JobContext): string => String(ctx.job.params?.workItemId);
let buildFiles: Record<string, string> = {};
const buildHandler: JobHandler = {
  type: "build",
  run: async (ctx) => {
    const workspace = await ctx.openWorkspace(wid(ctx));
    for (const [file, text] of Object.entries(buildFiles)) write(workspace.path, file, text);
    await ctx.commitWorkspace(wid(ctx), "Build");
    await ctx.submitChange(wid(ctx), { account: "Done.", checks: passed });
    return { summary: "built" };
  },
};
const openPrHandler: JobHandler = {
  type: "open-pr",
  usesWorker: false,
  run: async (ctx) => ({ summary: (await ctx.openPullRequest(wid(ctx))).pr?.url ?? "no pull request" }),
};
const reviewHandler: JobHandler = {
  type: "review",
  run: async (ctx) => {
    await ctx.recordReview(wid(ctx), { summary: "Fine.", findings: [], criteria: [{ criterion: "It greets", met: true, evidence: "src" }] });
    return { summary: "reviewed" };
  },
};
const mergeHandler: JobHandler = {
  type: "merge",
  usesWorker: false,
  run: async (ctx) => ({ summary: (await ctx.finalizeChange(wid(ctx))).merged ? "merged" : "handed to a person" }),
};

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

async function expectCode(promise: Promise<unknown>, code: string): Promise<ShipyardError> {
  const error = await promise.then(
    () => undefined,
    (caught: unknown) => caught,
  );
  expect(error).toBeInstanceOf(ShipyardError);
  expect((error as ShipyardError).code).toBe(code);
  return error as ShipyardError;
}

async function waitForJob(jobId: string): Promise<Job> {
  for (let i = 0; i < 1000; i++) {
    const job = await core.getJob(jobId);
    if (!["queued", "running"].includes(job.status)) return job;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("job did not finish");
}

/** Waits until no job of the project is queued or running. */
async function settle(): Promise<void> {
  for (let i = 0; i < 1000; i++) {
    const jobs = await core.listJobs({ projectId: "ship" });
    if (!jobs.some((job) => ["queued", "running"].includes(job.status))) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("the jobs did not settle");
}

/** Starts a job, waiting out the short moment in which an ended job still holds the project's slot. */
async function start(input: Parameters<ShipyardCore["startJob"]>[0], actor: Actor = owner): Promise<Job> {
  for (let i = 0; ; i++) {
    try {
      return await core.startJob(input, actor);
    } catch (error) {
      if (i > 200 || !(error instanceof ShipyardError) || !/already has a job/.test(error.message)) throw error;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }
}

const learnJobs = async (): Promise<Job[]> => (await core.listJobs({ projectId: "ship" })).filter((job) => job.type === "learn");

/**
 * The learn jobs once any waiting automatic start had its chance: a merge job that just ended may
 * still hold the slot, and then the learn job starts from the waiting list a moment later.
 */
async function learnJobsAfterMerge(): Promise<Job[]> {
  for (let i = 0; i < 50; i++) {
    const jobs = await learnJobs();
    if (jobs.length > 0) return jobs;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  return learnJobs();
}

/**
 * A work item with an accepted spec. Each entry of `questions` is an open question; a string
 * answer answers it, `null` discards it, `undefined` leaves it open.
 */
async function readyWork(questions: Record<string, string | null | undefined> = {}, title = "Add a greeting"): Promise<string> {
  const work = await core.createWorkItem("ship", { title, intent: "Say hello" }, owner);
  const spec = await core.propose(
    "ship",
    {
      kind: "spec",
      title: "Spec",
      body: "Add a greeting.",
      payload: {
        workItemId: work.id,
        acceptanceCriteria: ["It greets"],
        areaIds: ["app"],
        tier: 2,
        openQuestions: Object.keys(questions),
        outOfScope: [],
        memoryRefs: [],
      },
    },
    agent,
  );
  for (const [index, answer] of Object.values(questions).entries()) {
    if (answer === undefined) continue;
    await core.settleSpecQuestion(
      "ship",
      spec.id,
      index,
      answer === null ? { state: "discarded", reason: "Not needed." } : { state: "answered", answer },
      owner,
    );
  }
  await core.decideQueueItem("ship", spec.id, { decision: "accept" }, owner);
  return work.id;
}

/** Builds the work item and lets the chain run until the change waits for a person. Returns that item. */
async function build(workItemId: string, files: Record<string, string> = { "src/hello.ts": "export const hello = 1;\n" }): Promise<QueueItem> {
  buildFiles = files;
  const started = await start({ projectId: "ship", type: "build", budgetUsd: 1, params: { workItemId } });
  await waitForJob(started.id);
  await settle();
  const change = (await core.getWorkItem("ship", workItemId)).change;
  expect(change?.itemId).toBeDefined();
  const item = await core.getQueueItem("ship", change!.itemId!);
  expect(item).toMatchObject({ kind: "change", status: "pending" });
  return item;
}

/** Builds the work item and has the owner accept (merge) its change. */
async function merge(workItemId: string, files?: Record<string, string>): Promise<void> {
  const item = await build(workItemId, files);
  await core.decideQueueItem("ship", item.id, { decision: "accept" }, owner);
  expect((await core.getWorkItem("ship", workItemId)).item.status).toBe("done");
}

const learnOn = () => core.updateProject("ship", { automation: { learnAfterMerge: { enabled: true, budgetUsd: 1 } } }, owner);

beforeEach(async () => {
  yardPath = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "shipyard-yard-")), "yard");
  repoPath = fs.mkdtempSync(path.join(os.tmpdir(), "shipyard-repo-"));
  git(["init", "-q", "-b", "main"]);
  write(repoPath, "src/app.ts", "export const app = 1;\n");
  git(["add", "-A"]);
  git(["commit", "-q", "-m", "first"]);
  tasks = [];
  learnOutput = undefined;
  const worker = createFakeWorker((task) => {
    tasks.push(task);
    const properties = (task.outputSchema.properties ?? {}) as Record<string, unknown>;
    return "proposals" in properties && learnOutput !== undefined ? { output: learnOutput } : {};
  });
  core = await createCore({
    yardPath,
    worker,
    handlers: [buildHandler, openPrHandler, reviewHandler, mergeHandler, shapeHandler, learnHandler],
  });
  await core.createProject(
    { id: "ship", name: "Ship", owner: { name: "F" }, entry: "relearn", repo: { path: repoPath }, mode: { access: "act" } },
    owner,
  );
  const area = await core.propose("ship", { kind: "area", title: "app", body: "", payload: { id: "app", name: "App", paths: ["src"], description: "The app." } }, agent);
  await core.decideQueueItem("ship", area.id, { decision: "accept" }, owner);
  const tier = await core.propose(
    "ship",
    { kind: "tier", title: "app tier", body: "", payload: { target: { type: "code", areaId: "app" }, from: 0, to: 2 } },
    agent,
  );
  await core.decideQueueItem("ship", tier.id, { decision: "accept" }, owner);
});

afterEach(async () => {
  await shutdownCore(core);
  fs.rmSync(path.dirname(yardPath), { recursive: true, force: true });
  fs.rmSync(repoPath, { recursive: true, force: true });
});

describe("the learn-after-merge switch", () => {
  it("needs a budget, and only the owner can change it", async () => {
    await expectCode(core.updateProject("ship", { automation: { learnAfterMerge: { enabled: true, budgetUsd: 2 } } }, agent), "forbidden");
    await expectCode(core.updateProject("ship", { automation: { learnAfterMerge: { enabled: true, budgetUsd: 0 } } }, owner), "invalid");
    expect((await core.getProject("ship")).automation?.learnAfterMerge).toBeUndefined();
    const updated = await learnOn();
    expect(updated.automation?.learnAfterMerge).toEqual({ enabled: true, budgetUsd: 1 });
  });

  it("with the switch on, a merge whose spec had an answered question starts a learn job by automation", async () => {
    await learnOn();
    const workItemId = await readyWork({ "Should the greeting be formal?": ANSWER, "Which colour?": undefined });
    await merge(workItemId);

    const [job] = await learnJobsAfterMerge();
    expect(job).toBeDefined();
    expect(job!.startedBy).toEqual({ kind: "system", id: "automation", via: "job" });
    expect(job!.params).toEqual({ workItemId });
    expect(job!.budgetUsd).toBe(1);
    const done = await waitForJob(job!.id);
    expect(done.status).toBe("succeeded");
    expect(done.itemIds).toHaveLength(1);

    // The learn task was given the owner's answer and the files of the merged change.
    const learnTask = tasks.find((task) => "proposals" in ((task.outputSchema.properties ?? {}) as object))!;
    expect(learnTask.access).toBe("read-only");
    expect(learnTask.instructions).toContain(`**The owner's answer:** ${ANSWER}`);
    expect(learnTask.instructions).toContain("`src/hello.ts` (added)");

    // The proposal is a pending decision at the tier the policy gives decisions, and nothing is in memory yet.
    const item = await core.getQueueItem("ship", done.itemIds[0]!);
    const policy = await core.getPolicy("ship");
    const decisionTier = policy.knowledgeAreas.find((area) => area.kind === "decision")!.tierInEffect;
    expect(item).toMatchObject({ kind: "decision", status: "pending", tier: decisionTier, jobId: job!.id });
    expect(item.evidence.join("\n")).toContain(`"${ANSWER}"`);
    expect(item.evidence.join("\n")).toContain(workItemId);
    expect(item.payload).toMatchObject({ workItemId, quote: ANSWER });
    expect(item.anchor.commit).toBe((await core.getWorkItem("ship", workItemId)).item.mergeCommit);
    expect(await core.listMemory("ship")).toEqual([]);

    // Accepted, it becomes a decision; a later shape job on another work item is given it.
    await core.decideQueueItem("ship", item.id, { decision: "accept" }, owner);
    const [entry] = await core.listMemory("ship", { kind: "decision" });
    expect(entry).toMatchObject({ kind: "decision", title: item.title, source: { itemId: item.id, jobId: job!.id } });

    const other = await core.createWorkItem("ship", { title: "Add a farewell", intent: "Say goodbye" }, owner);
    const shape = await start({ projectId: "ship", type: "shape", budgetUsd: 1, params: { workItemId: other.id } });
    expect((await waitForJob(shape.id)).status).toBe("succeeded");
    const shapeTask = tasks.filter((task) => "acceptanceCriteria" in ((task.outputSchema.properties ?? {}) as object)).at(-1)!;
    expect(shapeTask.instructions).toContain(`decision \`${entry!.id}\`: ${entry!.title}`);
    expect(shapeTask.instructions).toContain(`The owner answered: ${ANSWER}`);
  });

  it("with the switch off or absent, a merge starts no learn job", async () => {
    const first = await readyWork({ "Should the greeting be formal?": ANSWER });
    await merge(first);
    await core.updateProject("ship", { automation: { learnAfterMerge: { enabled: false, budgetUsd: 1 } } }, owner);
    const second = await readyWork({ "Should the greeting be formal?": ANSWER }, "Add another greeting");
    // The second build writes a different file: the first one is already on main, so writing it again would change nothing.
    await merge(second, { "src/goodbye.ts": "export const goodbye = 1;\n" });
    expect(await learnJobsAfterMerge()).toEqual([]);
    await settle();
    expect(await learnJobs()).toEqual([]);
  });

  it("a discarded question is enough to learn from", async () => {
    await learnOn();
    const workItemId = await readyWork({ "Should the greeting be formal?": null });
    await merge(workItemId);
    const [job] = await learnJobsAfterMerge();
    expect(job).toBeDefined();
    expect((await waitForJob(job!.id)).status).toBe("succeeded");
  });

  it("the owner's note on a rejected change is enough to learn from", async () => {
    await learnOn();
    const workItemId = await readyWork();
    const rejected = await build(workItemId);
    await core.decideQueueItem("ship", rejected.id, { decision: "reject", note: "Greetings live in src/greetings, never in src/hello.ts." }, owner);
    await merge(workItemId);
    const [job] = await learnJobsAfterMerge();
    expect(job).toBeDefined();
    await waitForJob(job!.id);
    const learnTask = tasks.find((task) => "proposals" in ((task.outputSchema.properties ?? {}) as object))!;
    expect(learnTask.instructions).toContain("Greetings live in src/greetings, never in src/hello.ts.");
  });
});

describe("a work item with nothing to learn from", () => {
  it("starts no learn job on merge, and starting one by hand is a conflict", async () => {
    await learnOn();
    const workItemId = await readyWork({ "Which colour?": undefined });
    await merge(workItemId);
    expect(await learnJobsAfterMerge()).toEqual([]);
    await settle();
    expect(await learnJobs()).toEqual([]);
    expect((await core.listActivity({ projectId: "ship" })).some((entry) => entry.action === "automation.skipped")).toBe(true);
    const error = await expectCode(
      core.startJob({ projectId: "ship", type: "learn", budgetUsd: 1, params: { workItemId } }, owner),
      "conflict",
    );
    expect(error.message).toMatch(/nothing the owner said/);
  });

  it("a work item that is not merged cannot be learned from", async () => {
    const workItemId = await readyWork({ "Should the greeting be formal?": ANSWER });
    await expectCode(core.startJob({ projectId: "ship", type: "learn", budgetUsd: 1, params: { workItemId } }, owner), "conflict");
    await expectCode(core.startJob({ projectId: "ship", type: "learn", budgetUsd: 1, params: {} }, owner), "invalid");
  });
});

describe("a learn job started by hand", () => {
  it("succeeds with no proposal when nothing is worth keeping", async () => {
    const workItemId = await readyWork({ "Should the greeting be formal?": ANSWER });
    await merge(workItemId);
    learnOutput = { proposals: [] };
    const job = await start({ projectId: "ship", type: "learn", budgetUsd: 1, params: { workItemId } });
    expect(job.startedBy).toEqual(owner);
    const done = await waitForJob(job.id);
    expect(done.status).toBe("succeeded");
    expect(done.itemIds).toEqual([]);
    expect(done.summary).toMatch(/Nothing was worth keeping/);
    expect(await core.listQueue({ projectId: "ship", status: "pending" })).toEqual([]);
  });

  it("drops a proposal whose quote is not the owner's, and one that repeats a memory title", async () => {
    const workItemId = await readyWork({ "Should the greeting be formal?": ANSWER });
    await merge(workItemId);
    learnOutput = {
      proposals: [
        { kind: "decision", title: "Invented", body: "Something.", sourceQuote: "Words nobody said.", whyRecurs: "It will." },
        { kind: "system-map", title: "Greetings", body: "Formal.", sourceQuote: "greet people formally", whyRecurs: "Every page greets." },
        { kind: "system-map", title: "greetings ", body: "Twice.", sourceQuote: "greet people formally", whyRecurs: "Again." },
      ],
    };
    const job = await start({ projectId: "ship", type: "learn", budgetUsd: 1, params: { workItemId } });
    const done = await waitForJob(job.id);
    expect(done.status).toBe("succeeded");
    expect(done.itemIds).toHaveLength(1);
    expect(await core.getQueueItem("ship", done.itemIds[0]!)).toMatchObject({ kind: "system-map", title: "Greetings", status: "pending" });
    expect(done.summary).toMatch(/2 proposals were left out/);
  });
});
