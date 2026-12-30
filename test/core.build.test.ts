import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import {
  ShipyardError,
  TEXT_LIMITS,
  TooLongError,
  createCore,
  isIncident,
  lengthCeiling,
  shutdownCore,
  tighten,
  type Actor,
  type AutomationSettings,
  type ChangeHost,
  type ChangePayload,
  type CheckResult,
  type GithubCheck,
  type GithubReader,
  type GithubRun,
  type GithubRunDetail,
  type GuidePayload,
  type GuideSource,
  type Job,
  type JobContext,
  type JobHandler,
  type PullRequestRef,
  type QueueItem,
  type ReviewInput,
  type ShipyardCore,
  type Tier,
  type WorkChange,
  type Worker,
  type WorkerTask,
} from "../src/core/index.js";
import { classifyPaths } from "../src/core/paths.js";
import { createBuildHandler } from "../src/jobs/build.js";
import type { CommandRunner } from "../src/jobs/runner.js";
import { createFakeWorker } from "../src/worker/fake.js";

const owner: Actor = { kind: "human", id: "owner", via: "web" };
const agent: Actor = { kind: "agent", id: "local-agent", via: "mcp" };

const fakeWorker: Worker = {
  name: "fake",
  async run() {
    return { output: {}, costUsd: 0, stoppedForBudget: false };
  },
};

const passed: CheckResult[] = [{ command: "npm test", ok: true, exitCode: 0, durationMs: 5, outputTail: "ok" }];
const failed: CheckResult[] = [{ command: "npm test", ok: false, exitCode: 1, durationMs: 5, outputTail: "1 failed" }];

let yardPath: string;
let repoPath: string;
let core: ShipyardCore;
let run: (ctx: JobContext) => Promise<{ summary: string }>;
/** What the reviewing agent says in each round (1-based). Default: it passes. */
let reviewOf: (round: number) => ReviewInput;
/** What the revising agent writes. Default: one more line in docs/readme.md of the workspace. */
let reviseIn: (workspacePath: string, round: number) => void;
/** Dollars each review and revise job spends. */
let taskCost = 0;
let synced: { merged: string[]; closed: string[] } | undefined;
let host: FakeHost | undefined;

const pass: ReviewInput = { summary: "Fine.", findings: [], criteria: [{ criterion: "It greets", met: true, evidence: "src" }] };
const fail: ReviewInput = {
  summary: "Not yet.",
  findings: [{ severity: "blocking", title: "Wrong greeting", detail: "It says bye.", file: "src/hello.ts", line: 1 }],
  criteria: [{ criterion: "It greets", met: false, evidence: "It says bye." }],
};

const wid = (ctx: JobContext): string => String(ctx.job.params?.workItemId);
const buildHandler: JobHandler = { type: "build", run: (ctx) => run(ctx) };
const shapeHandler: JobHandler = { type: "shape", run: (ctx) => run(ctx) };
const openPrHandler: JobHandler = {
  type: "open-pr",
  usesWorker: false,
  run: async (ctx) => ({ summary: (await ctx.openPullRequest(wid(ctx))).pr?.url ?? "no pull request" }),
};
const reviewHandler: JobHandler = {
  type: "review",
  run: async (ctx) => {
    const change = await ctx.getChange(wid(ctx));
    await ctx.getWorkspace(wid(ctx));
    ctx.addSpend(taskCost);
    const after = await ctx.recordReview(wid(ctx), reviewOf(change.reviews.length + 1));
    return { summary: `next: ${after.next}` };
  },
};
const reviseHandler: JobHandler = {
  type: "revise",
  run: async (ctx) => {
    const change = await ctx.getChange(wid(ctx));
    const workspace = await ctx.getWorkspace(wid(ctx), { reset: true });
    reviseIn(workspace.path, change.reviews.length);
    ctx.addSpend(taskCost);
    await ctx.commitWorkspace(wid(ctx), `Revise after round ${change.reviews.length}`);
    await ctx.submitChange(wid(ctx), { account: `Revised after round ${change.reviews.length}.`, checks: change.checks });
    return { summary: "revised" };
  },
};
const mergeHandler: JobHandler = {
  type: "merge",
  usesWorker: false,
  run: async (ctx) => ({ summary: (await ctx.finalizeChange(wid(ctx))).merged ? "merged" : "handed to a person" }),
};
const intakeHandler: JobHandler = {
  type: "intake",
  usesWorker: false,
  needsCheckout: false,
  run: async (ctx) => {
    synced = await ctx.syncPullRequests();
    return { summary: "synced" };
  },
};
const allHandlers = [buildHandler, shapeHandler, openPrHandler, reviewHandler, reviseHandler, mergeHandler, intakeHandler];

/** A stand-in for GitHub that records every call. Its "remote" branches are commits in the local repository. */
class FakeHost implements ChangeHost {
  calls: string[] = [];
  comments: string[] = [];
  remote = new Map<string, string>();
  prs = new Map<number, { head: string; base: string; state: "open" | "merged" | "closed"; mergeCommit?: string; body: string; title: string }>();
  refuse: { push?: string; merge?: string; close?: string; deleteBranch?: string } = {};
  private ref(pr: PullRequestRef) {
    const found = this.prs.get(pr.number);
    if (!found) throw new ShipyardError("conflict", "no such pull request");
    return found;
  }
  async fetchBranch(repo: string, checkoutPath: string, branch: string): Promise<string> {
    this.calls.push(`fetch ${branch}`);
    const tip = this.remote.get(branch);
    if (!tip) throw new ShipyardError("conflict", `no branch ${branch} on ${repo}`);
    return tip;
  }
  async pushBranch(repo: string, checkoutPath: string, branch: string): Promise<void> {
    this.calls.push(`push ${branch}`);
    if (this.refuse.push) throw new ShipyardError("conflict", this.refuse.push);
    this.remote.set(branch, git(["rev-parse", branch], checkoutPath));
  }
  async openPullRequest(repo: string, input: { head: string; base: string; title: string; body: string }): Promise<PullRequestRef> {
    this.calls.push(`open ${input.head} -> ${input.base}`);
    const number = this.prs.size + 1;
    this.prs.set(number, { ...input, state: "open" });
    return { repo, number, url: `https://github.com/${repo}/pull/${number}` };
  }
  async comment(pr: PullRequestRef, body: string): Promise<void> {
    this.calls.push(`comment ${pr.number}`);
    this.comments.push(body);
  }
  async getState(pr: PullRequestRef): Promise<{ state: "open" | "merged" | "closed"; mergeCommit?: string }> {
    const found = this.ref(pr);
    return { state: found.state, ...(found.mergeCommit ? { mergeCommit: found.mergeCommit } : {}) };
  }
  /** Merges on the "remote": a real merge commit in the object store, with no local branch moved. */
  mergeOnRemote(number: number): string {
    const found = this.prs.get(number)!;
    const base = this.remote.get(found.base)!;
    const head = this.remote.get(found.head)!;
    const tree = git(["merge-tree", "--write-tree", base, head]);
    const commit = git(["commit-tree", tree, "-p", base, "-p", head, "-m", `Merge pull request #${number}`]);
    this.remote.set(found.base, commit);
    this.remote.delete(found.head);
    found.state = "merged";
    found.mergeCommit = commit;
    return commit;
  }
  async merge(pr: PullRequestRef): Promise<{ mergeCommit: string }> {
    this.calls.push(`merge ${pr.number}`);
    if (this.refuse.merge) throw new ShipyardError("conflict", this.refuse.merge);
    return { mergeCommit: this.mergeOnRemote(pr.number) };
  }
  async close(pr: PullRequestRef, comment: string, options: { keepBranch?: boolean } = {}): Promise<void> {
    this.calls.push(`close ${pr.number}${options.keepBranch ? " keeping the branch" : ""}`);
    if (this.refuse.close) throw new ShipyardError("conflict", this.refuse.close);
    const found = this.ref(pr);
    found.state = "closed";
    if (!options.keepBranch) this.remote.delete(found.head);
    this.comments.push(comment);
  }
  async deleteBranch(repo: string, branch: string): Promise<void> {
    this.calls.push(`delete ${branch}`);
    if (this.refuse.deleteBranch) throw new ShipyardError("conflict", this.refuse.deleteBranch);
    this.remote.delete(branch);
  }
}

/** Reopens the yard with a GitHub host, and gives the project a GitHub remote whose main is the local main. */
async function withHost(): Promise<FakeHost> {
  host = new FakeHost();
  host.remote.set("main", git(["rev-parse", "main"]));
  await shutdownCore(core);
  core = await createCore({ yardPath, worker: fakeWorker, handlers: allHandlers, changeHost: host });
  await core.updateProject("ship", { repo: { path: repoPath, remote: "https://github.com/acme/ship.git", defaultBranch: "main" } }, owner);
  return host;
}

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

/** When every wait in the running test gives up: a second before the test's own timeout. */
let waitDeadline: number;

/** Starts the wait clock at the end of setup, since vitest's test timeout covers only the test body. */
function startWaitClock(context: { task: { timeout: number } }): void {
  waitDeadline = Date.now() + context.task.timeout - 1000;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitForJob(jobId: string): Promise<Job> {
  let job: Job;
  do {
    job = await core.getJob(jobId);
    if (!["queued", "running"].includes(job.status)) return job;
    await sleep(10);
  } while (Date.now() < waitDeadline);
  throw new Error(`timed out waiting for ${job.type} job ${jobId} to finish (still ${job.status})`);
}

/** Starts a job, waiting out the short moment in which an ended job still holds the project's slot. */
async function start(input: Parameters<ShipyardCore["startJob"]>[0], actor: Actor = owner): Promise<Job> {
  do {
    try {
      return await core.startJob(input, actor);
    } catch (error) {
      if (!(error instanceof ShipyardError) || !/already has a job/.test(error.message)) throw error;
      await sleep(10);
    }
  } while (Date.now() < waitDeadline);
  throw new Error(`timed out waiting for the project's slot to start a ${input.type} job`);
}

/** Waits until the chain has stopped: no job of the project is queued or running. */
async function settle(): Promise<void> {
  let busy: Job[];
  do {
    busy = (await core.listJobs({ projectId: "ship" })).filter((job) => ["queued", "running"].includes(job.status));
    if (busy.length === 0) return;
    await sleep(10);
  } while (Date.now() < waitDeadline);
  throw new Error(`timed out waiting for the chain to settle (still ${busy.map((job) => `${job.type} ${job.status}`).join(", ")})`);
}

const changeOf = async (workItemId: string): Promise<WorkChange> => (await core.getWorkItem("ship", workItemId)).change!;
const jobTypes = async (): Promise<string[]> =>
  (await core.listJobs({ projectId: "ship" })).reverse().map((job) => job.type);

/** Adds a code area and puts it at the given tier, as the owner. */
async function area(id: string, paths: string[], tier: Tier): Promise<void> {
  const item = await core.propose("ship", { kind: "area", title: id, body: "", payload: { id, name: id, paths, description: id } }, agent);
  await core.decideQueueItem("ship", item.id, { decision: "accept" }, owner);
  if (tier !== 0) {
    const change = await core.propose(
      "ship",
      { kind: "tier", title: `${id} tier`, body: "", payload: { target: { type: "code", areaId: id }, from: 0, to: tier } },
      agent,
    );
    await core.decideQueueItem("ship", change.id, { decision: "accept" }, owner);
  }
}

/** A work item with an accepted spec naming these areas. */
async function readyWork(areaIds: string[] = ["app"]): Promise<string> {
  const work = await core.createWorkItem("ship", { title: "Add a greeting", intent: "Say hello" }, owner);
  const spec = await core.propose(
    "ship",
    {
      kind: "spec",
      title: "Spec",
      body: "Add a greeting.",
      payload: { workItemId: work.id, acceptanceCriteria: ["It greets"], areaIds, tier: 2, openQuestions: [], outOfScope: [], memoryRefs: [] },
    },
    agent,
  );
  await core.decideQueueItem("ship", spec.id, { decision: "accept" }, owner);
  return work.id;
}

/**
 * Runs a build job whose agent writes the given files (null deletes) and submits the change,
 * then lets the chain run until it stops. `item` is the change's review item, if one exists by then.
 */
async function build(
  workItemId: string,
  files: Record<string, string | null>,
  checks: CheckResult[] = passed,
  inside?: (ctx: JobContext, workspacePath: string) => Promise<void>,
  budgetUsd = 1,
): Promise<{ job: Job; item?: QueueItem; change?: WorkChange }> {
  run = async (ctx) => {
    const workspace = await ctx.openWorkspace(workItemId);
    for (const [file, text] of Object.entries(files)) {
      if (text === null) fs.rmSync(path.join(workspace.path, file));
      else write(workspace.path, file, text);
    }
    if (inside) await inside(ctx, workspace.path);
    await ctx.commitWorkspace(workItemId, "Build the greeting");
    await ctx.submitChange(workItemId, { account: "Done.", checks });
    return { summary: "built" };
  };
  const started = await core.startJob({ projectId: "ship", type: "build", budgetUsd, params: { workItemId } }, owner);
  await waitForJob(started.id);
  await settle();
  const job = await core.getJob(started.id);
  const change = (await core.getWorkItem("ship", workItemId)).change;
  const fresh = job.status === "succeeded" ? change : undefined;
  return {
    job,
    ...(fresh ? { change: fresh } : {}),
    ...(fresh?.itemId ? { item: await core.getQueueItem("ship", fresh.itemId) } : {}),
  };
}

const branches = (): string => git(["branch", "--list", "shipyard/*"]);
const worktreeOf = (workItemId: string): string => path.join(yardPath, ".state", "worktrees", "ship", workItemId);
const status = async (workItemId: string) => (await core.getWorkItem("ship", workItemId)).item.status;

beforeEach(async (context) => {
  yardPath = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "shipyard-yard-")), "yard");
  repoPath = fs.mkdtempSync(path.join(os.tmpdir(), "shipyard-repo-"));
  git(["init", "-q", "-b", "main"]);
  write(repoPath, "src/app.ts", "export const app = 1;\n");
  write(repoPath, "docs/readme.md", "# Readme\n");
  write(repoPath, "secrets/key.txt", "k\n");
  write(repoPath, "loose.txt", "loose\n");
  write(repoPath, ".gitignore", "node_modules/\n*.log\n");
  git(["add", "-A"]);
  git(["commit", "-q", "-m", "first"]);
  run = async () => ({ summary: "done" });
  reviewOf = () => pass;
  reviseIn = (workspacePath, round) => fs.appendFileSync(path.join(workspacePath, "docs/readme.md"), `revised ${round}\n`);
  taskCost = 0;
  synced = undefined;
  host = undefined;
  core = await createCore({ yardPath, worker: fakeWorker, handlers: allHandlers });
  await core.createProject({ id: "ship", name: "Ship", owner: { name: "F" }, entry: "relearn", repo: { path: repoPath }, mode: { access: "act" } }, owner);
  await area("app", ["src"], 2);
  await area("docs", ["docs"], 1);
  await area("vault", ["secrets"], 0);
  await area("rules", ["src/policy"], 3);
  // So a stuck chain fails with what it waited for, not vitest's bare timeout.
  startWaitClock(context);
});

afterEach(async () => {
  await shutdownCore(core);
  fs.rmSync(path.dirname(yardPath), { recursive: true, force: true });
  fs.rmSync(repoPath, { recursive: true, force: true });
});

it("settle gives up before the test's timeout and names the jobs it waited for", { timeout: 1500 }, async () => {
  const workItemId = await readyWork(["docs"]);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  run = async () => {
    await gate;
    return { summary: "done" };
  };
  await core.startJob({ projectId: "ship", type: "build", budgetUsd: 1, params: { workItemId } }, owner);
  const started = Date.now();
  try {
    await expect(settle()).rejects.toThrow("timed out waiting for the chain to settle (still build running)");
    // The clock starts after setup, so at most the 500 ms budget is spent here.
    expect(Date.now() - started).toBeLessThan(1000);
  } finally {
    release();
  }
});

describe("project settings for building", () => {
  it("only the owner sets build commands, and they are validated", async () => {
    await expectCode(core.updateProject("ship", { build: { setup: [], checks: ["npm test"] } }, agent), "forbidden");
    await expectCode(core.updateProject("ship", { build: { setup: [""], checks: [] } }, owner), "invalid");
    await expectCode(core.updateProject("ship", { build: { setup: [], checks: Array(11).fill("x") } }, owner), "invalid");
    await expectCode(core.updateProject("ship", { build: "npm test" as never }, owner), "invalid");
    const project = await core.updateProject("ship", { build: { setup: [" npm ci "], checks: ["npm test"] } }, owner);
    expect(project.build).toEqual({ setup: ["npm ci"], checks: ["npm test"] });
    expect((await core.getProject("ship")).build).toEqual({ setup: ["npm ci"], checks: ["npm test"] });
  });

  it("an agent cannot create a project in act mode or with build commands", async () => {
    await expectCode(
      core.createProject({ id: "sneaky", name: "Sneaky", owner: { name: "F" }, entry: "shape", build: { setup: ["rm -rf /"], checks: [] } }, agent),
      "forbidden",
    );
    await expectCode(core.getProject("sneaky"), "not_found");
    const made = await core.createProject({ id: "sneaky", name: "Sneaky", owner: { name: "F" }, entry: "shape", mode: { access: "act" } }, agent);
    expect(made.mode.access).toBe("observe");
    expect(made.build).toBeUndefined();
    const mine = await core.createProject({ id: "mine", name: "Mine", owner: { name: "F" }, entry: "shape", build: { setup: ["x"], checks: [] } }, owner);
    expect(mine.build).toEqual({ setup: ["x"], checks: [] });
  });
});

describe("starting a build", () => {
  it("is refused in observe mode, with a message that says how to change it", async () => {
    const workItemId = await readyWork();
    await core.updateProject("ship", { mode: { access: "observe" } }, owner);
    const error = await expectCode(core.startJob({ projectId: "ship", type: "build", budgetUsd: 1, params: { workItemId } }, owner), "forbidden");
    expect(error.message).toMatch(/Edit project/);
  });

  it("needs a ready work item with a spec, and a git checkout", async () => {
    const fresh = await core.createWorkItem("ship", { title: "Not shaped", intent: "x" }, owner);
    await expectCode(core.startJob({ projectId: "ship", type: "build", budgetUsd: 1 }, owner), "invalid");
    await expectCode(core.startJob({ projectId: "ship", type: "build", budgetUsd: 1, params: { workItemId: "w-20260101-zzzzzz" } }, owner), "invalid");
    await expectCode(core.startJob({ projectId: "ship", type: "build", budgetUsd: 1, params: { workItemId: fresh.id } }, owner), "conflict");

    const workItemId = await readyWork();
    const plain = fs.mkdtempSync(path.join(os.tmpdir(), "shipyard-plain-"));
    await core.updateProject("ship", { repo: { path: plain } }, owner);
    await expectCode(core.startJob({ projectId: "ship", type: "build", budgetUsd: 1, params: { workItemId } }, owner), "invalid");
    fs.rmSync(plain, { recursive: true, force: true });
  });
});

describe("the workspace", () => {
  it("is a worktree on its own branch from the default branch, and the checkout is not touched", async () => {
    const workItemId = await readyWork();
    const base = git(["rev-parse", "HEAD"]);
    let seen: { path: string; branch: string; baseCommit: string } | undefined;
    run = async (ctx) => {
      await expect(ctx.openWorkspace("w-20260101-other0")).rejects.toMatchObject({ code: "invalid" });
      seen = await ctx.openWorkspace(workItemId);
      expect((await ctx.getWorkItem(workItemId)).item.status).toBe("building");
      expect(fs.existsSync(path.join(seen.path, "src/app.ts"))).toBe(true);
      expect(git(["rev-parse", "--abbrev-ref", "HEAD"], seen.path)).toBe(`shipyard/${workItemId}`);
      write(seen.path, "src/hello.ts", "export const hello = 'hi';\n");
      const change = await ctx.commitWorkspace(workItemId, "Add hello");
      expect(change.files).toEqual([{ path: "src/hello.ts", status: "added", areaId: "app", tier: 2 }]);
      expect(git(["log", "-1", "--format=%an <%ae>|%s"], seen.path)).toBe("Shipyard <shipyard@localhost>|Add hello");
      // Nothing new: the head stays, the files are the same.
      const again = await ctx.commitWorkspace(workItemId, "Nothing");
      expect(again.headCommit).toBe(change.headCommit);
      throw new Error("stop here");
    };
    const job = await waitForJob((await core.startJob({ projectId: "ship", type: "build", budgetUsd: 1, params: { workItemId } }, owner)).id);
    expect(job.status).toBe("failed");
    expect(seen).toMatchObject({ path: worktreeOf(workItemId), branch: `shipyard/${workItemId}`, baseCommit: base });
    expect(git(["rev-parse", "HEAD"])).toBe(base);
    expect(git(["status", "--porcelain"])).toBe("");
    // A build that ends without a change leaves nothing behind.
    expect(await status(workItemId)).toBe("ready");
    expect(fs.existsSync(worktreeOf(workItemId))).toBe(false);
    expect(branches()).toBe("");
  });

  it("classifies every path, reports tier 0 files as blocked and ignored files as ignored", async () => {
    const workItemId = await readyWork();
    let change: Awaited<ReturnType<JobContext["commitWorkspace"]>> | undefined;
    let refused: unknown;
    run = async (ctx) => {
      const workspace = await ctx.openWorkspace(workItemId);
      write(workspace.path, "src/app.ts", "export const app = 2;\n");
      write(workspace.path, "src/policy/rule.ts", "x\n");
      write(workspace.path, "secrets/key.txt", "changed\n");
      write(workspace.path, "new/place.txt", "x\n");
      write(workspace.path, "debug.log", "x\n");
      write(workspace.path, "node_modules/evil/index.js", "x\n");
      fs.renameSync(path.join(workspace.path, "docs/readme.md"), path.join(workspace.path, "docs/guide.md"));
      fs.rmSync(path.join(workspace.path, "loose.txt"));
      change = await ctx.commitWorkspace(workItemId, "Many");
      await expect(
        ctx.propose({ kind: "change", title: "t", body: "b", payload: { workItemId, checks: passed } }),
      ).rejects.toMatchObject({ code: "forbidden" });
      refused = await ctx.submitChange(workItemId, { account: "Done.", checks: passed }).catch((error: unknown) => error);
      return { summary: "x" };
    };
    await waitForJob((await core.startJob({ projectId: "ship", type: "build", budgetUsd: 1, params: { workItemId } }, owner)).id);
    // vault was accepted and never given a tier: the refusal names it and points to the policy pass.
    expect(refused).toMatchObject({
      code: "forbidden",
      message: expect.stringMatching(/"vault": secrets\/key\.txt\. "vault" is still at the starting tier 0[\s\S]*policy pass/),
    });
    const byPath = Object.fromEntries(change!.files.map((file) => [file.path, file]));
    expect(byPath["src/app.ts"]).toMatchObject({ status: "modified", areaId: "app", tier: 2 });
    expect(byPath["src/policy/rule.ts"]).toMatchObject({ status: "added", areaId: "rules", tier: 3 });
    expect(byPath["secrets/key.txt"]).toMatchObject({ areaId: "vault", tier: 0 });
    expect(byPath["new/place.txt"]).toMatchObject({ status: "added", areaId: null, tier: 3 });
    expect(byPath["loose.txt"]).toMatchObject({ status: "deleted", areaId: null, tier: 3 });
    expect(byPath["docs/guide.md"]).toMatchObject({ status: "renamed", areaId: "docs", tier: 1 });
    expect(byPath["docs/readme.md"]).toMatchObject({ status: "deleted", areaId: "docs" });
    expect(change!.blocked.map((file) => file.path)).toEqual(["secrets/key.txt"]);
    expect(change!.ignored.sort()).toEqual(["debug.log", "node_modules/evil/index.js"]);
    expect(await status(workItemId)).toBe("ready");
    expect(await core.listQueue({ projectId: "ship", kind: "change" })).toHaveLength(0);
  });
});

describe("proposing a change", () => {
  it("only a job may, and the core rebuilds files, tier and outsideSpec itself", async () => {
    const workItemId = await readyWork(["app"]);
    await expectCode(core.propose("ship", { kind: "change", title: "t", body: "b", payload: { workItemId, checks: [] } }, agent), "forbidden");
    await expectCode(core.propose("ship", { kind: "change", title: "t", body: "b", payload: { workItemId, checks: [] } }, owner), "forbidden");

    const { job, item } = await build(workItemId, { "src/hello.ts": "export const hello = 1;\n", "loose.txt": "changed\n" });
    expect(job.status).toBe("succeeded");
    const payload = item!.payload as ChangePayload;
    expect(payload.branch).toBe(`shipyard/${workItemId}`);
    expect(payload.baseCommit).toBe(git(["rev-parse", "main"]));
    expect(payload.headCommit).toBe(git(["rev-parse", `shipyard/${workItemId}`]));
    expect(payload.files.map((file) => `${file.path}:${file.tier}`).sort()).toEqual(["loose.txt:3", "src/hello.ts:2"]);
    expect(payload.tier).toBe(3); // a path in no area is governed as tier 3
    expect(item).toMatchObject({ kind: "change", status: "pending", tier: 3 });
    expect(payload.outsideSpec).toEqual(["(no area)"]);
    const work = (await core.getWorkItem("ship", workItemId)).item;
    expect(work).toMatchObject({ status: "change-review", changeItemId: item!.id });
    expect(fs.existsSync(worktreeOf(workItemId))).toBe(true);
  });

  it("lists a deleted file as deleted, and its area sets the change's tier", async () => {
    const workItemId = await readyWork(["docs"]);
    const { job, item } = await build(workItemId, { "src/app.ts": null });
    expect(job.status).toBe("succeeded");
    const payload = item!.payload as ChangePayload;
    expect(payload.files).toEqual([{ path: "src/app.ts", status: "deleted", areaId: "app", tier: 2 }]);
    expect(payload.tier).toBe(2);
    expect(item).toMatchObject({ kind: "change", tier: 2 });
    expect(git(["ls-tree", "-r", "--name-only", payload.headCommit])).not.toContain("src/app.ts");
  });

  it("refuses a build that changed nothing", async () => {
    const workItemId = await readyWork();
    const { job, item } = await build(workItemId, {});
    expect(item).toBeUndefined();
    expect(job.status).toBe("failed");
    expect(await status(workItemId)).toBe("ready");
  });

  it("names the areas a change touches outside its spec", async () => {
    const workItemId = await readyWork(["app"]);
    const { item } = await build(workItemId, { "src/hello.ts": "x\n", "docs/readme.md": "# Changed\n" });
    expect((item!.payload as ChangePayload).outsideSpec).toEqual(["docs"]);
    expect(item!.tier).toBe(2);
  });
});

describe("tier 1 changes", () => {
  it("merge at once when the checks passed, and say no human reviewed them", async () => {
    const workItemId = await readyWork(["docs"]);
    const before = git(["rev-parse", "HEAD"]);
    const { job, item } = await build(workItemId, { "docs/readme.md": "# Better\n" });
    expect(job.status).toBe("succeeded");
    expect(item).toMatchObject({ status: "accepted", tier: 1, decision: { mode: "auto", by: { kind: "system" } } });
    expect(fs.readFileSync(path.join(repoPath, "docs/readme.md"), "utf8")).toBe("# Better\n");
    expect(git(["rev-list", "--parents", "-1", "HEAD"]).split(" ")).toHaveLength(3); // a real merge commit
    expect(git(["rev-parse", "HEAD^1"])).toBe(before);
    const work = (await core.getWorkItem("ship", workItemId)).item;
    expect(work).toMatchObject({ status: "done", mergeCommit: git(["rev-parse", "HEAD"]), changeItemId: item!.id });
    expect(branches()).toBe("");
    expect(fs.existsSync(worktreeOf(workItemId))).toBe(false);
    const actions = (await core.listActivity({ projectId: "ship", limit: 6 })).map((entry) => entry.action);
    expect(actions).toContain("change.merged");
  });

  it("are held at tier 2 when no check ran or one failed", async () => {
    const first = await readyWork(["docs"]);
    const none = await build(first, { "docs/readme.md": "# A\n" }, []);
    expect(none.item).toMatchObject({ status: "pending", tier: 2 });
    await core.decideQueueItem("ship", none.item!.id, { decision: "reject", note: "no" }, owner);
    const second = await readyWork(["docs"]);
    const bad = await build(second, { "docs/readme.md": "# B\n" }, failed);
    expect(bad.item).toMatchObject({ status: "pending", tier: 2 });
    expect(git(["status", "--porcelain"])).toBe("");
  });

  it("stay pending for review when the merge cannot be done", async () => {
    const workItemId = await readyWork(["docs"]);
    write(repoPath, "src/app.ts", "uncommitted\n");
    const { job, item } = await build(workItemId, { "docs/readme.md": "# Better\n" });
    expect(job.status).toBe("succeeded");
    expect(item).toMatchObject({ status: "pending", tier: 1 });
    expect(await status(workItemId)).toBe("change-review");
    const held = (await core.listActivity({ projectId: "ship" })).find((entry) => entry.action === "change.held");
    expect(held?.detail).toMatch(/uncommitted/);
    git(["checkout", "-q", "--", "src/app.ts"]);
    await core.decideQueueItem("ship", item!.id, { decision: "accept" }, owner);
    expect(await status(workItemId)).toBe("done");
  });
});

describe("changes built from an automatically accepted spec", () => {
  const automationActor = { kind: "system", id: "automation", via: "job" };

  /** A work item whose spec, naming these areas, the shipyard accepted by itself. */
  async function autoReadyWork(areaIds: string[], title = "Add a greeting"): Promise<string> {
    const work = await core.createWorkItem("ship", { title, intent: "Say hello" }, owner);
    const spec = await core.propose(
      "ship",
      {
        kind: "spec",
        title: "Spec",
        body: "Add a greeting.",
        payload: { workItemId: work.id, acceptanceCriteria: ["It greets"], areaIds, tier: 1, openQuestions: [], outOfScope: [], memoryRefs: [] },
      },
      agent,
    );
    expect(spec).toMatchObject({ status: "accepted", decision: { by: automationActor, mode: "auto" } });
    return work.id;
  }

  beforeEach(async (context) => {
    await area("guide", ["guide"], 1);
    await core.updateProject("ship", { automation: { acceptTier1Specs: { enabled: true, budgetUsd: 0 } } }, owner);
    startWaitClock(context);
  });

  it("a change whose account was stored over the length limit is kept from tier 1: it waits for a person", async () => {
    const workItemId = await autoReadyWork(["docs"]);
    const account = Array.from({ length: lengthCeiling(TEXT_LIMITS.builderAccountWords) + 3 }, (_, i) => `w${i}`).join(" ");
    run = async (ctx) => {
      const workspace = await ctx.openWorkspace(workItemId);
      write(workspace.path, "docs/readme.md", "# Better\n");
      await ctx.commitWorkspace(workItemId, "Build the greeting");
      await ctx.submitChange(workItemId, { account, checks: passed }, { acceptOverLimit: true });
      return { summary: "built" };
    };
    const started = await core.startJob({ projectId: "ship", type: "build", budgetUsd: 1, params: { workItemId } }, owner);
    await waitForJob(started.id);
    await settle();
    expect((await core.getJob(started.id)).status).toBe("succeeded");
    const change = (await core.getWorkItem("ship", workItemId)).change!;
    const overruns = [{ field: "account", count: lengthCeiling(TEXT_LIMITS.builderAccountWords) + 3, limit: TEXT_LIMITS.builderAccountWords, unit: "words" }];
    expect(change.account).toBe(account);
    expect(change.lengthOverruns).toEqual(overruns);
    const item = await core.getQueueItem("ship", change.itemId!);
    expect(item).toMatchObject({ status: "pending", tier: 2 });
    expect((item.payload as ChangePayload).lengthOverruns).toEqual(overruns);
    expect(await status(workItemId)).toBe("change-review");
    const marked = (await core.listActivity({ projectId: "ship" })).find((entry) => entry.action === "change.over-limit");
    expect(marked?.detail).toBe(`account: ${overruns[0]!.count - TEXT_LIMITS.builderAccountWords} words over its limit of ${TEXT_LIMITS.builderAccountWords}`);
  });

  it("merge with no person when they stay inside the named tier 1 areas and pass checks and review", async () => {
    const workItemId = await autoReadyWork(["docs"]);
    const { job, item, change } = await build(workItemId, { "docs/readme.md": "# Better\n" });
    expect(job.status).toBe("succeeded");
    expect(item).toMatchObject({ status: "accepted", tier: 1, decision: { mode: "auto", by: { kind: "system" } } });
    expect(change!.escalated).toBeUndefined();
    expect(await status(workItemId)).toBe("done");
    expect(fs.readFileSync(path.join(repoPath, "docs/readme.md"), "utf8")).toBe("# Better\n");
    // Nobody was asked: neither the spec nor the change has a human decision.
    const decisions = (await core.listActivity({ projectId: "ship" })).filter(
      (entry) => entry.action === "item.accepted" && entry.actor.kind === "human" && entry.subject !== undefined && entry.subject.startsWith("q-"),
    );
    const specAndChange = new Set([item!.id, (await core.getWorkItem("ship", workItemId)).item.specItemId]);
    expect(decisions.filter((entry) => specAndChange.has(entry.subject))).toEqual([]);
  });

  it("merge with no person when they also touch a tier 1 area the spec did not name, which is still listed", async () => {
    const workItemId = await autoReadyWork(["docs"]);
    const { item, change } = await build(workItemId, { "docs/readme.md": "# Better\n", "guide/start.md": "# Start\n" });
    expect(item).toMatchObject({ status: "accepted", tier: 1, decision: { mode: "auto", by: { kind: "system" } } });
    expect(change).toMatchObject({ tier: 1, outsideSpec: ["guide"] });
    expect(change!.escalated).toBeUndefined();
    expect((item!.payload as ChangePayload).outsideSpec).toEqual(["guide"]);
    expect(await status(workItemId)).toBe("done");
    expect(fs.readFileSync(path.join(repoPath, "guide/start.md"), "utf8")).toBe("# Start\n");
  });

  it("are held at tier 2 when the area the spec did not name is at tier 2", async () => {
    const raise = await core.propose(
      "ship",
      { kind: "tier", title: "guide tier", body: "", payload: { target: { type: "code", areaId: "guide" }, from: 1, to: 2 } },
      agent,
    );
    if (raise.status === "pending") await core.decideQueueItem("ship", raise.id, { decision: "accept" }, owner);
    const workItemId = await autoReadyWork(["docs"]);
    const { item, change } = await build(workItemId, { "docs/readme.md": "# Better\n", "guide/start.md": "# Start\n" });
    expect(item).toMatchObject({ status: "pending", tier: 2 });
    expect(change).toMatchObject({ next: "decision", tier: 2, outsideSpec: ["guide"] });
    expect(change!.escalated).toContain("it touches paths not at tier 1: guide at tier 2");
    expect(change!.escalated).not.toContain("which the spec did not name");
    expect(await status(workItemId)).toBe("change-review");
  });

  it("are held when they also touch an unnamed tier 1 area and the review did not pass", async () => {
    const workItemId = await autoReadyWork(["docs"]);
    reviewOf = () => fail;
    const { item, change } = await build(workItemId, { "docs/readme.md": "# Better\n", "guide/start.md": "# Start\n" });
    expect(item).toMatchObject({ status: "pending", tier: 2 });
    expect(change).toMatchObject({ next: "decision", outsideSpec: ["guide"] });
    expect(change!.escalated).toMatch(/3 rounds/);
    expect(change!.escalated).not.toContain("which the spec did not name");
    expect(await status(workItemId)).toBe("change-review");
  });

  it("are held at tier 2 when they also touch an unnamed tier 1 area and add a dependency", async () => {
    write(repoPath, "docs/package.json", JSON.stringify({ dependencies: { yaml: "^2.0.0" } }));
    git(["add", "-A"]);
    git(["commit", "-q", "-m", "manifest"]);
    const workItemId = await autoReadyWork(["docs"]);
    const { item, change } = await build(workItemId, {
      "docs/package.json": JSON.stringify({ dependencies: { yaml: "^2.0.0", leftpad: "1" } }),
      "guide/start.md": "# Start\n",
    });
    expect(item).toMatchObject({ status: "pending", tier: 2 });
    expect(change).toMatchObject({ next: "decision", tier: 2, outsideSpec: ["guide"] });
    expect(change!.card!.attention).toContain("New dependency: `leftpad` in `docs/package.json`.");
    expect(await status(workItemId)).toBe("change-review");
  });

  it("are held for a person when they touch a path in no area", async () => {
    const workItemId = await autoReadyWork(["docs"]);
    const { item, change } = await build(workItemId, { "docs/readme.md": "# Better\n", "loose.txt": "changed\n" });
    expect(item).toMatchObject({ status: "pending" });
    expect(change!.next).toBe("decision");
    expect(change!.escalated).toMatch(/accepted automatically/);
    expect(change!.escalated).toContain("(no area)");
    expect(await status(workItemId)).toBe("change-review");
    expect(fs.readFileSync(path.join(repoPath, "loose.txt"), "utf8")).toBe("loose\n");
  });

  it("merge with no person when new files in a new subfolder or at the root take the tier of the rest of the change", async () => {
    const workItemId = await autoReadyWork(["docs"]);
    const { item, change } = await build(workItemId, { "docs/readme.md": "# Better\n", "docs-extra/sub/x.md": "x\n", "top.txt": "x\n" });
    expect(item).toMatchObject({ status: "accepted", tier: 1, decision: { mode: "auto", by: { kind: "system" } } });
    expect(change!.files.find((file) => file.path === "docs-extra/sub/x.md")).toEqual({ path: "docs-extra/sub/x.md", status: "added", areaId: "docs", tier: 1, inherited: true });
    expect(change!.files.find((file) => file.path === "top.txt")).toEqual({ path: "top.txt", status: "added", areaId: "docs", tier: 1, inherited: true });
    expect(change!.escalated).toBeUndefined();
    expect(await status(workItemId)).toBe("done");
  });

  it("merge with no person when a new test sits in a folder that mixes tiers and the rest of the change is tier 1", async () => {
    await area("core-tests", ["test/core.test.ts"], 3);
    const workItemId = await autoReadyWork(["docs"]);
    const { item, change } = await build(workItemId, { "docs/readme.md": "# Better\n", "test/new.test.ts": "it();\n" });
    expect(item).toMatchObject({ status: "accepted", tier: 1, decision: { mode: "auto", by: { kind: "system" } } });
    expect(change!.files.find((file) => file.path === "test/new.test.ts")).toEqual({ path: "test/new.test.ts", status: "added", areaId: "docs", tier: 1, inherited: true });
    expect(change!.card!.attention).toContain("New paths in no area that took the tier of the rest of the change: `test/new.test.ts` (docs, tier 1).");
    expect(await status(workItemId)).toBe("done");
  });

  it("merge with no person when a new file takes the tier 1 area the spec names, and the card lists it", async () => {
    await area("tests", ["test/existing.test.ts"], 1);
    const workItemId = await autoReadyWork(["tests"]);
    const { item, change } = await build(workItemId, { "test/new.test.ts": "it();\n" });
    expect(item).toMatchObject({ status: "accepted", tier: 1, decision: { mode: "auto", by: { kind: "system" } } });
    expect(change!.files).toEqual([{ path: "test/new.test.ts", status: "added", areaId: "tests", tier: 1, inherited: true }]);
    expect(change!.escalated).toBeUndefined();
    expect(change!.card!.attention).toContain("New paths in no area that took the tier of the rest of the change: `test/new.test.ts` (tests, tier 1).");
    expect(await status(workItemId)).toBe("done");
  });

  it("are held when a new file matches a tier 3 area, which it keeps without inheriting", async () => {
    await area("strict", ["strict"], 3);
    const workItemId = await autoReadyWork(["docs"]);
    const { item, change } = await build(workItemId, { "docs/readme.md": "# Better\n", "strict/new.md": "x\n" });
    expect(change!.files.find((file) => file.path === "strict/new.md")).toEqual({ path: "strict/new.md", status: "added", areaId: "strict", tier: 3 });
    expect(change!.tier).toBe(3);
    expect(item).toMatchObject({ status: "pending", tier: 3 });
    expect(await status(workItemId)).toBe("change-review");
  });

  for (const [what, loose] of [
    ["modifies", "changed\n"],
    ["deletes", null],
  ] as const) {
    it(`are held when the change ${what} a path in no area, which is no source: new files still inherit, and map to their area after the merge`, async () => {
      const workItemId = await autoReadyWork(["docs"]);
      const { item, change } = await build(workItemId, { "docs/readme.md": "# Better\n", "loose.txt": loose, "docs-extra/x.md": "x\n" });
      expect(change!.files.find((file) => file.path === "docs-extra/x.md")).toEqual({ path: "docs-extra/x.md", status: "added", areaId: "docs", tier: 1, inherited: true });
      expect(change!.files.find((file) => file.path === "loose.txt")).toEqual({ path: "loose.txt", status: loose === null ? "deleted" : "modified", areaId: null, tier: 3 });
      expect(change!.tier).toBe(3);
      expect(item).toMatchObject({ status: "pending", tier: 3 });
      expect(change!.card!.attention).toContain("Existing files in no area, governed as tier 3: `loose.txt`.");
      expect(change!.card!.attention.some((line) => line.startsWith("Paths in (no area)"))).toBe(false);
      expect(change!.tierReasons![0]).toEqual({ code: "unmapped-existing", text: "existing files in no area are governed as tier 3: `loose.txt`" });
      expect(change!.tierReasons!.filter((reason) => reason.code === "unmapped-existing")).toHaveLength(1);
      // The spec was accepted automatically, so the tier 3 file also holds it as beyond that spec.
      expect(change!.tierReasons!.map((reason) => reason.code)).toContain("beyond-auto-spec");
      expect(await status(workItemId)).toBe("change-review");

      await core.decideQueueItem("ship", item!.id, { decision: "accept" }, owner);
      expect(await status(workItemId)).toBe("done");
      const areas = (await core.getPolicy("ship")).codeAreas;
      expect(areas.find((entry) => entry.id === "docs")!.paths).toEqual(["docs", "docs-extra/x.md"]);
      expect(areas.some((entry) => entry.paths.includes("loose.txt"))).toBe(false);
    });
  }

  it("new files stay in no area when the only modified path is in no area and the spec names no area", async () => {
    const workItemId = await readyWork([]);
    const { change } = await build(workItemId, { "loose.txt": "changed\n", "fresh/a.ts": "x\n" });
    expect(change!.files).toEqual([
      { path: "fresh/a.ts", status: "added", areaId: null, tier: 3 },
      { path: "loose.txt", status: "modified", areaId: null, tier: 3 },
    ]);
    expect(change!.tier).toBe(3);
    expect(change!.card!.attention).toContain("Existing files in no area, governed as tier 3: `loose.txt`.");
    expect(change!.card!.attention).toContain("Paths in (no area), governed as tier 3: `fresh/a.ts`.");
  });

  it("new files stay in no area when the strictest source is tier 0, even beside a modified path in no area", async () => {
    const policy = await core.getPolicy("ship");
    const files = classifyPaths(
      policy,
      [
        { path: "loose.txt", status: "modified" },
        { path: "fresh/a.ts", status: "added" },
      ],
      ["vault"],
    );
    expect(files.find((file) => file.path === "fresh/a.ts")).toEqual({ path: "fresh/a.ts", status: "added", areaId: null, tier: 3 });
  });

  it("the Cookilucky case: one modified file in no area leaves seven new files inherited at tier 1", async () => {
    const policy = await core.getPolicy("ship");
    const tier1 = ["docs/a.md", "docs/b.md", "docs/c.md", "docs/d.md", "guide/e.md", "guide/f.md", "guide/g.md", "guide/h.md"];
    const added = ["db/migration.sql", "app/route.ts", "lib/storage.ts", "test/migration.test.ts", "test/route.test.ts", "test/storage.test.ts", "lib/storage.d.ts"];
    const files = classifyPaths(policy, [
      ...tier1.map((file, i) => ({ path: file, status: i % 2 === 0 ? ("modified" as const) : ("added" as const) })),
      { path: "src-privacy/page.tsx", status: "modified" as const },
      ...added.map((file) => ({ path: file, status: "added" as const })),
    ], []);
    expect(files).toHaveLength(16);
    expect(files.filter((file) => file.tier === 3)).toEqual([{ path: "src-privacy/page.tsx", status: "modified", areaId: null, tier: 3 }]);
    const inherited = files.filter((file) => file.inherited);
    expect(inherited.map((file) => file.path)).toEqual(added);
    expect(inherited.every((file) => file.tier === 1 && file.areaId === "docs")).toBe(true);
  });

  it("new files take the strictest tier of the rest of the change; they never lower it", async () => {
    write(repoPath, "lib/core.ts", "core\n");
    git(["add", "-A"]);
    git(["commit", "-q", "-m", "more"]);
    await area("tests", ["test/existing.test.ts"], 1);
    await area("lib-core", ["lib/core.ts"], 3);
    // "app" keeps the spec from being accepted automatically: the owner accepts it.
    const workItemId = await readyWork(["tests", "docs", "app"]);
    run = async (ctx) => {
      const workspace = await ctx.openWorkspace(workItemId);
      write(workspace.path, "top.txt", "x\n");
      write(workspace.path, "lib/core.ts", "changed\n");
      fs.mkdirSync(path.join(workspace.path, "test"));
      fs.renameSync(path.join(workspace.path, "docs/readme.md"), path.join(workspace.path, "test/moved.test.ts"));
      write(workspace.path, "lib/deep/new.ts", "x\n");
      await ctx.commitWorkspace(workItemId, "Build");
      await ctx.submitChange(workItemId, { account: "Done.", checks: passed });
      return { summary: "built" };
    };
    const started = await core.startJob({ projectId: "ship", type: "build", budgetUsd: 1, params: { workItemId } }, owner);
    expect((await waitForJob(started.id)).status).toBe("succeeded");
    await settle();
    const change = await changeOf(workItemId);
    const byPath = Object.fromEntries(change.files.map((file) => [file.path, file]));
    expect(byPath["lib/core.ts"]).toEqual({ path: "lib/core.ts", status: "modified", areaId: "lib-core", tier: 3 });
    expect(byPath["docs/readme.md"]).toEqual({ path: "docs/readme.md", status: "deleted", areaId: "docs", tier: 1 });
    expect(byPath["top.txt"]).toEqual({ path: "top.txt", status: "added", areaId: "lib-core", tier: 3, inherited: true });
    expect(byPath["test/moved.test.ts"]).toEqual({ path: "test/moved.test.ts", status: "renamed", areaId: "lib-core", tier: 3, inherited: true });
    expect(byPath["lib/deep/new.ts"]).toEqual({ path: "lib/deep/new.ts", status: "added", areaId: "lib-core", tier: 3, inherited: true });
    expect(change.tier).toBe(3);
    const line = change.card!.attention.find((entry) => entry.startsWith("New paths in no area that took the tier of the rest of the change:"));
    expect(line).toContain("`top.txt` (lib-core, tier 3)");
    expect(line).toContain("`test/moved.test.ts` (lib-core, tier 3)");
  });

  it("new files stay in no area at tier 3 when the change has only new files and the spec names no area", async () => {
    const workItemId = await readyWork([]);
    const { change } = await build(workItemId, { "fresh/a.ts": "x\n", "b.txt": "x\n" });
    expect(change!.files).toEqual([
      { path: "b.txt", status: "added", areaId: null, tier: 3 },
      { path: "fresh/a.ts", status: "added", areaId: null, tier: 3 },
    ]);
    expect(change!.tier).toBe(3);
  });

  it("are held for a person when they touch a path at a tier other than 1", async () => {
    const workItemId = await autoReadyWork(["docs"]);
    const { item, change } = await build(workItemId, { "docs/readme.md": "# Better\n", "src/hello.ts": "export const hello = 1;\n" });
    expect(item).toMatchObject({ status: "pending", tier: 2 });
    expect(change!.escalated).toMatch(/accepted automatically/);
    expect(change!.escalated).toContain("app at tier 2");
    expect(await status(workItemId)).toBe("change-review");
    expect(fs.existsSync(path.join(repoPath, "src/hello.ts"))).toBe(false);
  });

  it("are held when a named area was tightened before the merge, even inside the spec", async () => {
    const workItemId = await autoReadyWork(["docs"]);
    const usual = reviewHandler.run;
    reviewHandler.run = async (ctx) => {
      await tighten(core, "ship", { type: "code", areaId: "docs" }, "incident", owner, 2);
      return usual(ctx);
    };
    let result: Awaited<ReturnType<typeof build>>;
    try {
      result = await build(workItemId, { "docs/readme.md": "# Better\n" });
    } finally {
      reviewHandler.run = usual;
    }
    expect(result.item).toMatchObject({ status: "pending", tier: 2 });
    expect(result.change!.escalated).toContain("docs at tier 2");
  });

  it("rejecting one sends the work item back for a new spec, which then waits for the owner", async () => {
    const workItemId = await autoReadyWork(["docs"]);
    const { item } = await build(workItemId, { "docs/readme.md": "# Better\n", "loose.txt": "changed\n" });
    await core.decideQueueItem("ship", item!.id, { decision: "reject", note: "too wide" }, owner);
    const { item: work } = await core.getWorkItem("ship", workItemId);
    expect(work.status).toBe("new");
    expect(work.specNeedsOwner).toBe(true);
    expect(branches()).toBe("");

    const next = await core.propose(
      "ship",
      {
        kind: "spec",
        title: "Spec, again",
        body: "Only the readme.",
        payload: { workItemId, acceptanceCriteria: ["It greets"], areaIds: ["docs"], tier: 1, openQuestions: [], outOfScope: [], memoryRefs: [] },
      },
      agent,
    );
    expect(next.status).toBe("pending");
    expect(next.autoAcceptSkipped).toMatch(/wait for the owner/);
    expect(await status(workItemId)).toBe("spec-review");
    // The owner accepts it; the work item can be built again.
    await core.decideQueueItem("ship", next.id, { decision: "accept" }, owner);
    expect(await status(workItemId)).toBe("ready");
    expect((await core.getWorkItem("ship", workItemId)).spec?.acceptance).toMatchObject({ by: owner, mode: "human-web" });
  });
});

// Cause of the CI timeout at "rejecting returns the work item to ready…" (run 52734209117): slow work, not a stall,
// so the limit is raised to 15 s, three times the 5 s the CI runner went past.
// It runs two build → review chains and a reject: about 100 git subprocesses, mostly yard commits. Measured locally:
// 0.43–0.47 s alone, 0.86–1.24 s in a full run on 1 CPU with 4–6 workers; the longest stretch without a git call was 28 ms.
// A failed yard commit (index.lock held) is only warned about, never waited on, and none appeared in these tests.
describe("deciding a change", { timeout: 15_000 }, () => {
  it("an agent may accept a tier 2 change but not a tier 3 one; accepting merges", async () => {
    const workItemId = await readyWork(["app"]);
    const { item } = await build(workItemId, { "src/hello.ts": "export const hello = 1;\n" });
    expect(item).toMatchObject({ status: "pending", tier: 2 });
    expect((await core.canDecide("ship", item!.id, agent)).allowed).toBe(true);
    await expectCode(core.decideQueueItem("ship", item!.id, { decision: "accept", editedBody: "different" }, agent), "invalid");
    const accepted = await core.decideQueueItem("ship", item!.id, { decision: "accept" }, agent);
    expect(accepted.decision).toMatchObject({ mode: "agent-on-instruction", edited: false });
    expect(fs.existsSync(path.join(repoPath, "src/hello.ts"))).toBe(true);
    expect(git(["log", "-1", "--format=%s"])).toContain(`shipyard/${workItemId}`);
    expect(git(["log", "-1", "--format=%b"])).toContain("agent");
    expect(await status(workItemId)).toBe("done");
    expect(branches()).toBe("");

    const second = await readyWork(["rules"]);
    const strict = await build(second, { "src/policy/rule.ts": "x\n" });
    expect(strict.item).toMatchObject({ status: "pending", tier: 3 });
    expect((await core.canDecide("ship", strict.item!.id, agent)).allowed).toBe(false);
    await expectCode(core.decideQueueItem("ship", strict.item!.id, { decision: "accept" }, agent), "forbidden");
    await expectCode(core.decideQueueItem("ship", strict.item!.id, { decision: "reject" }, agent), "forbidden");
    await core.decideQueueItem("ship", strict.item!.id, { decision: "accept" }, owner);
    expect(await status(second)).toBe("done");
  });

  it("tightening an area after the proposal still binds the change", async () => {
    const workItemId = await readyWork(["app"]);
    const { item } = await build(workItemId, { "src/hello.ts": "x\n" });
    expect(item!.tier).toBe(2);
    await tighten(core, "ship", { type: "code", areaId: "app" }, "incident", owner, 3);
    expect((await core.canDecide("ship", item!.id, agent)).allowed).toBe(false);
    await expectCode(core.decideQueueItem("ship", item!.id, { decision: "accept" }, agent), "forbidden");

    // At tier 0 nobody can accept it; the owner can still reject it.
    await tighten(core, "ship", { type: "code", areaId: "app" }, "freeze", owner, 0);
    await expectCode(core.decideQueueItem("ship", item!.id, { decision: "accept" }, owner), "forbidden");
    expect((await core.getQueueItem("ship", item!.id)).status).toBe("pending");
    expect(fs.existsSync(path.join(repoPath, "src/hello.ts"))).toBe(false);
    await core.decideQueueItem("ship", item!.id, { decision: "reject", note: "frozen" }, owner);
    expect(await status(workItemId)).toBe("ready");
  });

  it("cannot be accepted once the project is back in observe mode", async () => {
    const workItemId = await readyWork(["app"]);
    const { item } = await build(workItemId, { "src/hello.ts": "x\n" });
    await core.updateProject("ship", { mode: { access: "observe" } }, owner);
    await expectCode(core.decideQueueItem("ship", item!.id, { decision: "accept" }, owner), "forbidden");
    expect((await core.getQueueItem("ship", item!.id)).status).toBe("pending");
  });

  it("a dirty checkout or the wrong branch is a conflict, and the item stays pending", async () => {
    const workItemId = await readyWork(["app"]);
    const { item } = await build(workItemId, { "src/hello.ts": "x\n" });
    write(repoPath, "docs/readme.md", "# Mine, uncommitted\n");
    const dirty = await expectCode(core.decideQueueItem("ship", item!.id, { decision: "accept" }, owner), "conflict");
    expect(dirty.message).toMatch(/Commit or stash/);
    expect((await core.getQueueItem("ship", item!.id)).status).toBe("pending");
    expect(await status(workItemId)).toBe("change-review");
    expect(fs.readFileSync(path.join(repoPath, "docs/readme.md"), "utf8")).toBe("# Mine, uncommitted\n");
    git(["checkout", "-q", "--", "docs/readme.md"]);

    git(["checkout", "-q", "-b", "elsewhere"]);
    const wrong = await expectCode(core.decideQueueItem("ship", item!.id, { decision: "accept" }, owner), "conflict");
    expect(wrong.message).toMatch(/elsewhere/);
    git(["checkout", "-q", "main"]);

    await core.decideQueueItem("ship", item!.id, { decision: "accept" }, owner);
    expect(await status(workItemId)).toBe("done");
  });

  it("a merge conflict is aborted cleanly and the item stays pending", async () => {
    const workItemId = await readyWork(["app"]);
    const { item } = await build(workItemId, { "src/app.ts": "export const app = 'from the agent';\n" });
    write(repoPath, "src/app.ts", "export const app = 'from a person';\n");
    git(["commit", "-q", "-am", "person"]);
    const head = git(["rev-parse", "HEAD"]);
    const error = await expectCode(core.decideQueueItem("ship", item!.id, { decision: "accept" }, owner), "conflict");
    expect(error.message).toMatch(/left as it was/);
    expect(git(["rev-parse", "HEAD"])).toBe(head);
    expect(git(["status", "--porcelain"])).toBe("");
    expect(fs.existsSync(path.join(repoPath, ".git", "MERGE_HEAD"))).toBe(false);
    expect((await core.getQueueItem("ship", item!.id)).status).toBe("pending");
    expect(await status(workItemId)).toBe("change-review");
    // The branch is still there to look at, and the diff is still available.
    expect(branches()).toContain(workItemId);
    expect((await core.getChangeDiff("ship", item!.id)).available).toBe(true);
  });

  it("a branch that moved after the proposal cannot be merged", async () => {
    const workItemId = await readyWork(["app"]);
    const { item } = await build(workItemId, { "src/hello.ts": "x\n" });
    write(worktreeOf(workItemId), "src/sneaked.ts", "later\n");
    git(["add", "-A"], worktreeOf(workItemId));
    git(["commit", "-q", "-m", "after review"], worktreeOf(workItemId));
    await expectCode(core.decideQueueItem("ship", item!.id, { decision: "accept" }, owner), "conflict");
    expect(fs.existsSync(path.join(repoPath, "src/sneaked.ts"))).toBe(false);
  });

  it("rejecting returns the work item to ready and removes the branch and worktree", async () => {
    const workItemId = await readyWork(["app"]);
    const { item } = await build(workItemId, { "src/hello.ts": "x\n" });
    const head = git(["rev-parse", "HEAD"]);
    const rejected = await core.decideQueueItem("ship", item!.id, { decision: "reject", note: "wrong approach" }, owner);
    expect(rejected).toMatchObject({ status: "rejected", decision: { note: "wrong approach" } });
    expect(await status(workItemId)).toBe("ready");
    expect(branches()).toBe("");
    expect(fs.existsSync(worktreeOf(workItemId))).toBe(false);
    expect(git(["rev-parse", "HEAD"])).toBe(head);
    expect(git(["worktree", "list"]).split("\n")).toHaveLength(1);
    const log = await core.listActivity({ projectId: "ship", limit: 5 });
    expect(log.find((entry) => entry.action === "change.rejected")).toMatchObject({ ref: { type: "work", id: workItemId } });
    // It can be built again.
    const again = await build(workItemId, { "src/hello.ts": "better\n" });
    expect(again.item).toMatchObject({ status: "pending", tier: 2 });
  });
});

describe("builds that end without a change", () => {
  it("a failed build frees the work item and leaves nothing behind", async () => {
    const workItemId = await readyWork();
    run = async (ctx) => {
      const workspace = await ctx.openWorkspace(workItemId);
      write(workspace.path, "src/half.ts", "x\n");
      await ctx.commitWorkspace(workItemId, "half");
      throw new Error("the checks failed");
    };
    const job = await waitForJob((await core.startJob({ projectId: "ship", type: "build", budgetUsd: 1, params: { workItemId } }, owner)).id);
    expect(job).toMatchObject({ status: "failed", error: "the checks failed" });
    expect(await status(workItemId)).toBe("ready");
    expect(branches()).toBe("");
    expect(fs.existsSync(worktreeOf(workItemId))).toBe(false);
  });

  it("a cancelled build does the same", async () => {
    const workItemId = await readyWork();
    let opened: () => void = () => undefined;
    const isOpen = new Promise<void>((resolve) => (opened = resolve));
    run = async (ctx) => {
      await ctx.openWorkspace(workItemId);
      opened();
      await new Promise((resolve) => ctx.signal.addEventListener("abort", resolve));
      return { summary: "stopped" };
    };
    const started = await core.startJob({ projectId: "ship", type: "build", budgetUsd: 1, params: { workItemId } }, owner);
    await isOpen;
    await core.cancelJob(started.id, owner);
    for (let i = 0; i < 300 && (await status(workItemId)) !== "ready"; i++) await new Promise((resolve) => setTimeout(resolve, 10));
    expect(await status(workItemId)).toBe("ready");
    expect(branches()).toBe("");
  });

  it("a build interrupted by a restart is cleaned up when the yard opens", async () => {
    const workItemId = await readyWork();
    let opened: () => void = () => undefined;
    const isOpen = new Promise<void>((resolve) => (opened = resolve));
    let revive!: () => void;
    const dead = new Promise<void>((resolve) => (revive = resolve));
    run = async (ctx) => {
      await ctx.openWorkspace(workItemId);
      opened();
      await dead; // does not return while the test runs: the process "dies"
      return { summary: "" };
    };
    await core.startJob({ projectId: "ship", type: "build", budgetUsd: 1, params: { workItemId } }, owner);
    await isOpen;
    expect(await status(workItemId)).toBe("building");
    const dying = core;
    core = await createCore({ yardPath, worker: fakeWorker, handlers: [buildHandler] });
    try {
      expect(await status(workItemId)).toBe("ready");
      expect(branches()).toBe("");
      expect(fs.existsSync(worktreeOf(workItemId))).toBe(false);
    } finally {
      // The "dead" core's build is still held: let it end, so its shutdown can settle.
      revive();
      await shutdownCore(dying);
    }
  });
});

describe("dropping a work item that was built", () => {
  it("rejects its pending change and removes the workspace", async () => {
    const workItemId = await readyWork(["app"]);
    const { item } = await build(workItemId, { "src/hello.ts": "x\n" });
    await core.dropWorkItem("ship", workItemId, { reason: "not needed" }, owner);
    expect(await core.getQueueItem("ship", item!.id)).toMatchObject({ status: "rejected", decision: { note: "work item dropped" } });
    expect(await status(workItemId)).toBe("dropped");
    expect(branches()).toBe("");
    expect(fs.existsSync(worktreeOf(workItemId))).toBe(false);
  });

  it("cancels a build that is running", async () => {
    const workItemId = await readyWork();
    let opened: () => void = () => undefined;
    const isOpen = new Promise<void>((resolve) => (opened = resolve));
    run = async (ctx) => {
      await ctx.openWorkspace(workItemId);
      opened();
      await new Promise((resolve) => ctx.signal.addEventListener("abort", resolve));
      await expect(ctx.commitWorkspace(workItemId, "late")).rejects.toMatchObject({ code: "conflict" });
      return { summary: "stopped" };
    };
    const started = await core.startJob({ projectId: "ship", type: "build", budgetUsd: 1, params: { workItemId } }, owner);
    await isOpen;
    await core.dropWorkItem("ship", workItemId, { reason: "changed my mind" }, owner);
    const job = await waitForJob(started.id);
    expect(job.status).toBe("cancelled");
    expect(await status(workItemId)).toBe("dropped");
    expect(branches()).toBe("");
    expect(fs.existsSync(worktreeOf(workItemId))).toBe(false);
  });
});

describe("the diff of a change", () => {
  it("is the unified diff from base to head, and survives the merge", async () => {
    const workItemId = await readyWork(["app"]);
    const { item } = await build(workItemId, { "src/hello.ts": "export const hello = 1;\n" });
    const pending = await core.getChangeDiff("ship", item!.id);
    expect(pending).toMatchObject({ truncated: false, available: true });
    expect(pending.diff).toContain("+++ b/src/hello.ts");
    expect(pending.diff).toContain("+export const hello = 1;");
    await core.decideQueueItem("ship", item!.id, { decision: "accept" }, owner);
    expect((await core.getChangeDiff("ship", item!.id)).diff).toBe(pending.diff);
  });

  it("is cut when very large, and refuses an item that is not a change", async () => {
    const workItemId = await readyWork(["app"]);
    const { item } = await build(workItemId, { "src/big.ts": `${"a line of code\n".repeat(40_000)}` });
    const big = await core.getChangeDiff("ship", item!.id);
    expect(big.truncated).toBe(true);
    expect(big.diff.length).toBe(400_000);
    const other = (await core.listQueue({ projectId: "ship", kind: "spec" }))[0]!;
    await expectCode(core.getChangeDiff("ship", other.id), "invalid");
    await expectCode(core.getChangeDiff("ship", "q-20260101-zzzzzz"), "not_found");
  });

  it("says so when the commits are gone", async () => {
    const workItemId = await readyWork(["app"]);
    const { item } = await build(workItemId, { "src/hello.ts": "x\n" });
    await core.decideQueueItem("ship", item!.id, { decision: "reject" }, owner);
    git(["reflog", "expire", "--expire=now", "--all"]);
    git(["gc", "-q", "--prune=now"]);
    expect(await core.getChangeDiff("ship", item!.id)).toEqual({ diff: "", truncated: false, available: false });
  });
});

// ------------------------------------------------------------ the pipeline

// Cause of the CI timeout at "tier 2 waits for a person after a passed review" (run 52748306573): slow work, not a stall,
// so the limit is raised to 15 s, three times the 5 s the CI runner went past.
// One build → review → merge chain, a tightening and an accept: about 63 git subprocesses. Measured locally: 0.25 s alone,
// 0.52–0.55 s in a full run on 1 CPU with 4–6 workers; no gap without a git call over 14 ms, and no index.lock warning.
// Other tests here run up to three review rounds, so they do more of the same work.
describe("the chain without a pull request", { timeout: 15_000 }, () => {
  it("nobody can propose a change item, not even a job", async () => {
    const workItemId = await readyWork(["docs"]);
    let refused: unknown;
    await build(workItemId, { "docs/readme.md": "# A\n" }, passed, async (ctx) => {
      refused = await ctx.propose({ kind: "change", title: "t", body: "b", payload: { workItemId } }).catch((error: unknown) => error);
    });
    expect((refused as ShipyardError).code).toBe("forbidden");
  });

  it("tier 1: build, review, merge, each its own job, with no person and no pull request", async () => {
    const workItemId = await readyWork(["docs"]);
    const { item, change } = await build(workItemId, { "docs/readme.md": "# Better\n" });
    expect(await jobTypes()).toEqual(["build", "review", "merge"]);
    expect(item).toMatchObject({ status: "accepted", tier: 1, decision: { mode: "auto" } });
    expect(change).toMatchObject({ next: null, itemId: item!.id });
    expect(change!.pr).toBeUndefined();
    expect(change!.reviews).toHaveLength(1);
    expect(change!.reviews[0]).toMatchObject({ round: 1, passed: true, headCommit: change!.headCommit });
    expect((item!.payload as ChangePayload).reviews).toHaveLength(1);
    expect(await status(workItemId)).toBe("done");
    expect(fs.readFileSync(path.join(repoPath, "docs/readme.md"), "utf8")).toBe("# Better\n");
    const jobs = await core.listJobs({ projectId: "ship" });
    expect(jobs.find((job) => job.type === "review")!.startedBy).toMatchObject({ kind: "system", id: "pipeline" });
    expect(fs.existsSync(path.join(yardPath, "projects", "ship", "work", workItemId, "change.yaml"))).toBe(true);
  });

  it("the work item is in review while the chain runs, and the diff is there before any item exists", async () => {
    const workItemId = await readyWork(["docs"]);
    let seen: { status: string; diff: string; items: number } | undefined;
    const usual = reviewHandler.run;
    reviewHandler.run = async (ctx) => {
      seen = {
        status: await status(workItemId),
        diff: (await ctx.getChangeDiff(workItemId)).diff,
        items: (await core.listQueue({ projectId: "ship", kind: "change" })).length,
      };
      return usual(ctx);
    };
    try {
      await build(workItemId, { "docs/readme.md": "# Better\n" });
    } finally {
      reviewHandler.run = usual;
    }
    expect(seen).toMatchObject({ status: "in-review", items: 0 });
    expect(seen!.diff).toContain("+# Better");
    expect((await core.getWorkChangeDiff("ship", workItemId)).available).toBe(true);
  });

  it("fail once, revise, then pass", async () => {
    const workItemId = await readyWork(["docs"]);
    reviewOf = (round) => (round === 1 ? fail : pass);
    const { item, change } = await build(workItemId, { "docs/readme.md": "# Better\n" });
    expect(await jobTypes()).toEqual(["build", "review", "revise", "review", "merge"]);
    expect(change!.reviews.map((round) => round.passed)).toEqual([false, true]);
    expect(change!.reviews[1]!.headCommit).not.toBe(change!.reviews[0]!.headCommit);
    expect(change!.account).toBe("Revised after round 1.");
    expect(item).toMatchObject({ status: "accepted", decision: { mode: "auto" } });
    expect(fs.readFileSync(path.join(repoPath, "docs/readme.md"), "utf8")).toBe("# Better\nrevised 1\n");
  });

  it("three failed rounds escalate to a person, even for tier 1 paths", async () => {
    const workItemId = await readyWork(["docs"]);
    reviewOf = () => fail;
    const { item, change } = await build(workItemId, { "docs/readme.md": "# Better\n" });
    expect(await jobTypes()).toEqual(["build", "review", "revise", "review", "revise", "review", "merge"]);
    expect(change!.reviews).toHaveLength(3);
    expect(change!.escalated).toMatch(/3 rounds/);
    expect(change).toMatchObject({ next: "decision", tier: 2 });
    expect(item).toMatchObject({ status: "pending", tier: 2 });
    expect((item!.payload as ChangePayload).escalated).toMatch(/blocking/);
    expect(await status(workItemId)).toBe("change-review");
    expect(git(["rev-parse", "HEAD"])).toBe(git(["rev-parse", "main"]));
    expect(fs.readFileSync(path.join(repoPath, "docs/readme.md"), "utf8")).toBe("# Readme\n");
    // A person can still accept it, knowing the findings.
    await core.decideQueueItem("ship", item!.id, { decision: "accept" }, owner);
    expect(await status(workItemId)).toBe("done");
  });

  it("the reviewer cannot pass a change by saying so: blocking findings, unmet or missing criteria all fail", async () => {
    const workItemId = await readyWork(["docs"]);
    const rounds: ReviewInput[] = [
      { summary: "ok", findings: [], criteria: [] }, // skipped the spec's criterion
      { summary: "ok", findings: [{ severity: "weird" as "blocking", title: "x", detail: "" }], criteria: pass.criteria },
      { summary: "ok", findings: [], criteria: [{ criterion: "It greets", met: "yes" as unknown as boolean, evidence: "" }] },
    ];
    reviewOf = (round) => rounds[round - 1]!;
    const { change } = await build(workItemId, { "docs/readme.md": "# Better\n" });
    expect(change!.reviews.map((round) => round.passed)).toEqual([false, false, false]);
    expect(change!.reviews[1]!.findings[0]!.severity).toBe("blocking");
    expect(change!.next).toBe("decision");
  });

  it("a passed review of an older commit does not allow an automatic merge", async () => {
    const workItemId = await readyWork(["docs"]);
    const usual = mergeHandler.run;
    mergeHandler.run = async (ctx) => {
      // Something moved the branch after the review.
      const worktree = worktreeOf(workItemId);
      write(worktree, "docs/sneaky.md", "unreviewed\n");
      git(["add", "-A"], worktree);
      git(["commit", "-q", "-m", "sneaky"], worktree);
      const file = path.join(yardPath, "projects", "ship", "work", workItemId, "change.yaml");
      fs.writeFileSync(file, fs.readFileSync(file, "utf8").replace(/^headCommit: .*$/m, `headCommit: ${git(["rev-parse", "HEAD"], worktree)}`));
      return usual(ctx);
    };
    let result: Awaited<ReturnType<typeof build>>;
    try {
      result = await build(workItemId, { "docs/readme.md": "# Better\n" });
    } finally {
      mergeHandler.run = usual;
    }
    expect(result.item).toMatchObject({ status: "pending", tier: 2 });
    expect(await status(workItemId)).toBe("change-review");
    expect(fs.existsSync(path.join(repoPath, "docs/sneaky.md"))).toBe(false);
  });

  it("tier 2 waits for a person after a passed review; tightening later still binds", async () => {
    const workItemId = await readyWork(["app"]);
    const { item, change } = await build(workItemId, { "src/hello.ts": "export const hello = 1;\n" });
    expect(await jobTypes()).toEqual(["build", "review", "merge"]);
    expect(item).toMatchObject({ status: "pending", tier: 2 });
    expect(change).toMatchObject({ next: "decision", itemId: item!.id });
    await tighten(core, "ship", { type: "code", areaId: "app" }, "incident", owner, 3);
    await expectCode(core.decideQueueItem("ship", item!.id, { decision: "accept" }, agent), "forbidden");
    await core.decideQueueItem("ship", item!.id, { decision: "accept" }, owner);
    expect((await changeOf(workItemId)).next).toBeNull();
  });

  it("a tier tightened during review is used when the change is finalized", async () => {
    const workItemId = await readyWork(["docs"]);
    const usual = reviewHandler.run;
    reviewHandler.run = async (ctx) => {
      await tighten(core, "ship", { type: "code", areaId: "docs" }, "incident", owner, 3);
      return usual(ctx);
    };
    let result: Awaited<ReturnType<typeof build>>;
    try {
      result = await build(workItemId, { "docs/readme.md": "# Better\n" });
    } finally {
      reviewHandler.run = usual;
    }
    expect(result.item).toMatchObject({ status: "pending", tier: 3 });
    await expectCode(core.decideQueueItem("ship", result.item!.id, { decision: "accept" }, agent), "forbidden");
  });

  it("rejecting keeps the record, and the next build starts a fresh change", async () => {
    const workItemId = await readyWork(["app"]);
    const first = await build(workItemId, { "src/hello.ts": "x\n" });
    await core.decideQueueItem("ship", first.item!.id, { decision: "reject", note: "wrong" }, owner);
    expect(await status(workItemId)).toBe("ready");
    expect(await changeOf(workItemId)).toMatchObject({ next: null, itemId: first.item!.id });
    const second = await build(workItemId, { "src/hello.ts": "y\n" });
    expect(second.change!.reviews).toHaveLength(1);
    expect(second.item!.id).not.toBe(first.item!.id);
    expect(second.change).toMatchObject({ next: "decision", spentUsd: 0 });
  });
});

// Cause of the CI timeout at "one budget covers the whole chain…" (run 52751436698): slow work, not a stall,
// so the limit is raised to 15 s, three times the 5 s the CI runner went past.
// Two chains of up to five jobs and a resumed revise: about 174 git subprocesses. Measured locally: 0.67–0.72 s alone,
// 1.53–1.83 s in a full run on 1 CPU with 4–6 workers; no gap without a git call over 19 ms, and no index.lock warning.
describe("the change's budget and held tasks", { timeout: 15_000 }, () => {
  it("one budget covers the whole chain; out of budget holds it, and a manual start resumes and adds budget", async () => {
    const workItemId = await readyWork(["docs"]);
    reviewOf = (round) => (round === 1 ? fail : pass);
    taskCost = 0.45;
    const { change } = await build(workItemId, { "docs/readme.md": "# Better\n" }, passed, undefined, 1);
    // review 0.45, revise 0.45: 0.10 left is not below the floor, so the second review runs with $0.10 and ends the budget.
    expect(await jobTypes()).toEqual(["build", "review", "revise", "review", "merge"]);
    expect(change!.spentUsd).toBeCloseTo(1.35);
    const reviews = (await core.listJobs({ projectId: "ship" })).filter((job) => job.type === "review").reverse();
    expect(reviews.map((job) => job.budgetUsd)).toEqual([1, 0.1]);

    const next = await readyWork(["docs"]);
    reviewOf = () => fail;
    taskCost = 0.95;
    const held = await build(next, { "docs/readme.md": "# Better\nrevised 1\nmore\n" }, passed, undefined, 1);
    expect(held.change).toMatchObject({ next: "revise", spentUsd: 0.95 });
    expect(held.change!.held).toMatch(/Out of budget/);
    expect(await status(next)).toBe("in-review");
    expect(fs.existsSync(worktreeOf(next))).toBe(true);
    expect((await core.listActivity({ projectId: "ship" })).some((entry) => entry.action === "change.held")).toBe(true);

    await expectCode(core.startJob({ projectId: "ship", type: "review", budgetUsd: 1, params: { workItemId: next } }, owner), "conflict");
    await expectCode(core.startJob({ projectId: "ship", type: "merge", params: { workItemId: next } }, owner), "conflict");
    await expectCode(core.startJob({ projectId: "ship", type: "revise", params: { workItemId: next } }, owner), "invalid"); // needs a budget
    reviewOf = () => pass;
    taskCost = 0.1;
    const resumed = await start({ projectId: "ship", type: "revise", budgetUsd: 2, params: { workItemId: next } }, agent);
    await waitForJob(resumed.id);
    await settle();
    const after = await changeOf(next);
    expect(after.budgetUsd).toBe(3);
    expect(after.held).toBeUndefined();
    expect(after.next).toBeNull();
    expect(await status(next)).toBe("done");
  });

  it("a failed review keeps the workspace and the change, and can be started again", async () => {
    const workItemId = await readyWork(["docs"]);
    reviewOf = () => {
      throw new Error("the reviewer crashed");
    };
    const { change } = await build(workItemId, { "docs/readme.md": "# Better\n" });
    expect(change).toMatchObject({ next: "review" });
    expect(change!.held).toMatch(/review task failed: the reviewer crashed/);
    expect(await status(workItemId)).toBe("in-review");
    expect(fs.existsSync(worktreeOf(workItemId))).toBe(true);
    expect(branches()).toContain(workItemId);
    reviewOf = () => pass;
    const again = await start({ projectId: "ship", type: "review", budgetUsd: 1, params: { workItemId } }, owner);
    await waitForJob(again.id);
    await settle();
    expect(await status(workItemId)).toBe("done");
  });

  it("a task cannot be started for a work item with no change, or in observe mode", async () => {
    const workItemId = await readyWork(["docs"]);
    await expectCode(core.startJob({ projectId: "ship", type: "review", budgetUsd: 1, params: { workItemId } }, owner), "conflict");
    await expectCode(core.startJob({ projectId: "ship", type: "review", budgetUsd: 1, params: { workItemId: "w-nope" } }, owner), "invalid");
    reviewOf = () => {
      throw new Error("stop here");
    };
    await build(workItemId, { "docs/readme.md": "# Better\n" });
    await core.updateProject("ship", { mode: { access: "observe" } }, owner);
    await expectCode(core.startJob({ projectId: "ship", type: "review", budgetUsd: 1, params: { workItemId } }, owner), "forbidden");
  });

  it("a task interrupted by a restart is held, not lost", async () => {
    const workItemId = await readyWork(["docs"]);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const usual = reviewHandler.run;
    reviewHandler.run = async (ctx) => {
      ctx.addSpend(0.2);
      await gate;
      return usual(ctx);
    };
    let reopened: ShipyardCore | undefined;
    try {
      run = async (ctx) => {
        const workspace = await ctx.openWorkspace(workItemId);
        write(workspace.path, "docs/readme.md", "# Better\n");
        await ctx.commitWorkspace(workItemId, "b");
        await ctx.submitChange(workItemId, { account: "Done.", checks: passed });
        return { summary: "built" };
      };
      const started = await core.startJob({ projectId: "ship", type: "build", budgetUsd: 1, params: { workItemId } }, owner);
      await waitForJob(started.id);
      for (let i = 0; i < 500 && (await changeOf(workItemId)).spentUsd === 0; i++) {
        const review = (await core.listJobs({ projectId: "ship" })).find((job) => job.type === "review");
        if (review && review.spentUsd > 0) break;
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      reopened = await createCore({ yardPath, worker: fakeWorker, handlers: allHandlers });
      const change = (await reopened.getWorkItem("ship", workItemId)).change!;
      expect(change.next).toBe("review");
      expect(change.held).toMatch(/interrupted by a restart/);
      expect(change.spentUsd).toBeCloseTo(0.2);
    } finally {
      if (reopened) await shutdownCore(reopened);
      release();
      reviewHandler.run = usual;
      await settle().catch(() => undefined);
    }
  });
});

describe("the chain with a pull request", () => {
  it("posts the builder's prText in the pull request's description and the reviser's in its revision comment, secrets hidden", async () => {
    const gh = await withHost();
    await core.updateProject("ship", { sandbox: { enabled: true, allowedDomains: [] } }, owner);
    const value = "s3cr3t-pr-value-1";
    await core.setSecret("ship", { name: "API_TOKEN", value }, owner);
    const workItemId = await readyWork(["docs"]);
    reviewOf = (round) => (round === 1 ? fail : pass);
    const later = "l4ter-secret-value";
    const usual = reviseHandler.run;
    reviseHandler.run = async (ctx) => {
      const workspace = await ctx.getWorkspace(wid(ctx), { reset: true });
      reviseIn(workspace.path, 1);
      await ctx.commitWorkspace(wid(ctx), "Revise");
      await ctx.submitChange(wid(ctx), { account: "Revised.", prText: `Round 1: the token ${value} is no longer logged.`, checks: passed });
      return { summary: "revised" };
    };
    try {
      run = async (ctx) => {
        // A secret set after the job started is not redacted on submit, but is when the text is posted.
        await core.setSecret("ship", { name: "LATER", value: later }, owner);
        const workspace = await ctx.openWorkspace(workItemId);
        write(workspace.path, "docs/readme.md", "# Better\n");
        await ctx.commitWorkspace(workItemId, "Build the greeting");
        await ctx.submitChange(workItemId, { account: "Done.", prText: `  Measured: 3 slow tests. Token ${value}, ${later}.  `, checks: passed });
        return { summary: "built" };
      };
      const started = await core.startJob({ projectId: "ship", type: "build", budgetUsd: 1, params: { workItemId } }, owner);
      await waitForJob(started.id);
      await settle();
    } finally {
      reviseHandler.run = usual;
    }
    const change = await changeOf(workItemId);
    expect(change.accounts?.[0]?.prText).toBe(`Measured: 3 slow tests. Token [secret API_TOKEN], ${later}.`);
    expect(change.accounts?.[1]?.prText).toBe("Round 1: the token [secret API_TOKEN] is no longer logged.");
    const body = gh.prs.get(1)!.body;
    expect(body).toContain("## From the building agent\n\nMeasured: 3 slow tests. Token [secret API_TOKEN], [secret LATER].");
    expect(body.indexOf("**Worth your attention**")).toBeLessThan(body.indexOf("## From the building agent"));
    const revised = gh.comments.find((text) => text.startsWith("**Revised**"));
    expect(revised).toContain("## From the building agent\n\nRound 1: the token [secret API_TOKEN] is no longer logged.");
    expect(JSON.stringify([body, gh.comments])).not.toContain(value);
    expect(JSON.stringify([body, gh.comments])).not.toContain(later);
  });

  it("refuses prText over its ceiling, and stores it marked when handed over after the shorten rounds", async () => {
    const workItemId = await readyWork(["docs"]);
    const count = lengthCeiling(TEXT_LIMITS.prTextWords) + 1;
    const prText = Array.from({ length: count }, (_, i) => `w${i}`).join(" ");
    let refused: unknown;
    reviewOf = () => {
      throw new Error("stop here");
    };
    run = async (ctx) => {
      const workspace = await ctx.openWorkspace(workItemId);
      write(workspace.path, "docs/readme.md", "# Better\n");
      await ctx.commitWorkspace(workItemId, "Build the greeting");
      refused = await ctx.submitChange(workItemId, { account: "Done.", prText, checks: passed }).catch((error: unknown) => error);
      await ctx.submitChange(workItemId, { account: "Done.", prText, checks: passed }, { acceptOverLimit: true });
      return { summary: "built" };
    };
    const started = await core.startJob({ projectId: "ship", type: "build", budgetUsd: 1, params: { workItemId } }, owner);
    await waitForJob(started.id);
    await settle();
    expect(refused).toBeInstanceOf(TooLongError);
    expect((refused as TooLongError).field).toBe("prText");
    const change = await changeOf(workItemId);
    expect(change.accounts?.[0]?.prText).toBe(prText);
    expect(change.lengthOverruns).toEqual([{ field: "prText", count, limit: TEXT_LIMITS.prTextWords, unit: "words" }]);
  });

  it("opens a pull request, comments each review on it, and tier 1 merges through GitHub", async () => {
    const gh = await withHost();
    const workItemId = await readyWork(["docs"]);
    reviewOf = (round) => (round === 1 ? fail : pass);
    const { item, change } = await build(workItemId, { "docs/readme.md": "# Better\n" });
    expect(await jobTypes()).toEqual(["build", "open-pr", "review", "revise", "review", "merge"]);
    expect(change!.pr).toEqual({ repo: "acme/ship", number: 1, url: "https://github.com/acme/ship/pull/1" });
    const pr = gh.prs.get(1)!;
    expect(pr).toMatchObject({ head: `shipyard/${workItemId}`, base: "main", title: "Add a greeting", state: "merged" });
    expect(pr.body).toContain("It greets");
    expect(pr.body).toContain("docs/readme.md");
    expect(pr.body).toContain(workItemId);
    expect(pr.body).toContain("Tier 1");
    // The card and where to read the rest, not the builder's account.
    expect(pr.body).toContain("**Built the change: 1 file(s); checks passed.**");
    expect(pr.body).toContain("**Worth your attention**");
    expect(pr.body).toContain(`/projects/ship/work/${workItemId}`);
    expect(pr.body).not.toContain("The builder's account");
    expect(gh.comments.some((text) => text.startsWith("**Revised**") && text.includes("**Worth your attention**") && !text.includes("Revised after round"))).toBe(true);
    expect(gh.calls.filter((call) => call.startsWith("push"))).toHaveLength(2); // the build, then the revision
    expect(gh.comments.some((text) => text.includes("round 1: changes needed") && text.includes("Wrong greeting") && text.includes("src/hello.ts:1"))).toBe(true);
    expect(gh.comments.some((text) => text.includes("round 2: passed"))).toBe(true);
    expect(gh.comments.some((text) => text.startsWith("**Revised**"))).toBe(true);
    expect(gh.calls).toContain("merge 1");
    expect(item).toMatchObject({ status: "accepted", decision: { mode: "auto" } });
    expect((item!.payload as ChangePayload).pr?.number).toBe(1);
    // The local checkout followed the merge on GitHub.
    const work = (await core.getWorkItem("ship", workItemId)).item;
    expect(work).toMatchObject({ status: "done", mergeCommit: pr.mergeCommit });
    expect(git(["rev-parse", "main"])).toBe(pr.mergeCommit);
    expect(fs.readFileSync(path.join(repoPath, "docs/readme.md"), "utf8")).toBe("# Better\nrevised 1\n");
    expect(branches()).toBe("");
  });

  it("a github issue in the same repository is closed by the pull request", async () => {
    const gh = await withHost();
    const work = await core.createWorkItem(
      "ship",
      { title: "From an issue", intent: "x", source: { type: "github-issue", repo: "acme/ship", number: 7, url: "https://github.com/acme/ship/issues/7", labels: [] } },
      agent,
    );
    const spec = await core.propose(
      "ship",
      { kind: "spec", title: "Spec", body: "s", payload: { workItemId: work.id, acceptanceCriteria: ["It greets"], areaIds: ["app"], tier: 2, openQuestions: [], outOfScope: [], memoryRefs: [] } },
      agent,
    );
    await core.decideQueueItem("ship", spec.id, { decision: "accept" }, owner);
    await build(work.id, { "src/hello.ts": "x\n" });
    expect(gh.prs.get(1)!.body).toContain("Closes #7");
    expect(gh.prs.get(1)!.body).not.toContain("Refs #7");
  });

  it("a github issue in another repository gets no closing or reference line", async () => {
    const gh = await withHost();
    const work = await core.createWorkItem(
      "ship",
      { title: "From an issue", intent: "x", source: { type: "github-issue", repo: "acme/other", number: 7, url: "https://github.com/acme/other/issues/7", labels: [] } },
      agent,
    );
    const spec = await core.propose(
      "ship",
      { kind: "spec", title: "Spec", body: "s", payload: { workItemId: work.id, acceptanceCriteria: ["It greets"], areaIds: ["app"], tier: 2, openQuestions: [], outOfScope: [], memoryRefs: [] } },
      agent,
    );
    await core.decideQueueItem("ship", spec.id, { decision: "accept" }, owner);
    await build(work.id, { "src/hello.ts": "x\n" });
    expect(gh.prs.get(1)!.body).not.toMatch(/^(closes|fixes|refs)\b/im);
  });

  it("a work item with no github issue source gets no closing or reference line", async () => {
    const gh = await withHost();
    const workItemId = await readyWork(["app"]);
    await build(workItemId, { "src/hello.ts": "x\n" });
    expect(gh.prs.get(1)!.body).not.toMatch(/^(closes|fixes|refs)\b/im);
  });

  it("tier 2: the item waits, an agent may accept, and accepting merges the pull request", async () => {
    const gh = await withHost();
    const workItemId = await readyWork(["app"]);
    const { item } = await build(workItemId, { "src/hello.ts": "export const hello = 1;\n" });
    expect(item).toMatchObject({ status: "pending", tier: 2 });
    expect(gh.prs.get(1)!.state).toBe("open");
    expect(gh.comments.some((text) => text.includes("Ready for a person") && text.includes("Tier 2"))).toBe(true);
    await core.decideQueueItem("ship", item!.id, { decision: "accept" }, agent);
    expect(gh.calls).toContain("merge 1");
    expect(gh.prs.get(1)!.state).toBe("merged");
    expect(await status(workItemId)).toBe("done");
    expect(fs.existsSync(path.join(repoPath, "src/hello.ts"))).toBe(true);
    const merged = (await core.listActivity({ projectId: "ship" })).find((entry) => entry.action === "change.merged");
    expect(merged?.detail).toContain("pull/1");
  });

  it("a dirty local checkout does not stop a merge on GitHub; the log says the checkout was not updated", async () => {
    const gh = await withHost();
    const workItemId = await readyWork(["app"]);
    const { item } = await build(workItemId, { "src/hello.ts": "x\n" });
    const before = git(["rev-parse", "main"]);
    write(repoPath, "src/app.ts", "uncommitted\n");
    await core.decideQueueItem("ship", item!.id, { decision: "accept" }, owner);
    expect(gh.prs.get(1)!.state).toBe("merged");
    expect(await status(workItemId)).toBe("done");
    expect(git(["rev-parse", "main"])).toBe(before);
    const merged = (await core.listActivity({ projectId: "ship" })).find((entry) => entry.action === "change.merged");
    expect(merged?.detail).toMatch(/uncommitted changes/);
  });

  it("GitHub refusing the merge leaves the item pending, with the reason", async () => {
    const gh = await withHost();
    const workItemId = await readyWork(["app"]);
    const { item } = await build(workItemId, { "src/hello.ts": "x\n" });
    gh.refuse.merge = "the base branch has a conflict";
    const error = await expectCode(core.decideQueueItem("ship", item!.id, { decision: "accept" }, owner), "conflict");
    expect(error.message).toContain("conflict");
    expect((await core.getQueueItem("ship", item!.id)).status).toBe("pending");
    expect(await status(workItemId)).toBe("change-review");
    expect(fs.existsSync(worktreeOf(workItemId))).toBe(true);
    gh.refuse = {};
    await core.decideQueueItem("ship", item!.id, { decision: "accept" }, owner);
    expect(await status(workItemId)).toBe("done");
  });

  it("a tier 1 merge that GitHub refuses is handed to a person, with the reason", async () => {
    const gh = await withHost();
    gh.refuse.merge = "branch protection";
    const workItemId = await readyWork(["docs"]);
    const { item, change } = await build(workItemId, { "docs/readme.md": "# Better\n" });
    expect(item).toMatchObject({ status: "pending", tier: 1 });
    expect(change).toMatchObject({ next: "decision" });
    expect(change!.held).toMatch(/branch protection/);
    expect(await status(workItemId)).toBe("change-review");
  });

  it("a branch that moved on GitHub after the review cannot be merged", async () => {
    const gh = await withHost();
    const workItemId = await readyWork(["app"]);
    const { item } = await build(workItemId, { "src/hello.ts": "x\n" });
    gh.remote.set(`shipyard/${workItemId}`, git(["rev-parse", "main"]));
    const error = await expectCode(core.decideQueueItem("ship", item!.id, { decision: "accept" }, owner), "conflict");
    expect(error.message).toMatch(/changed on GitHub/);
    expect(gh.calls).not.toContain("merge 1");
  });

  it("a refused push fails the open-pr task, which can be started again", async () => {
    const gh = await withHost();
    gh.refuse.push = "permission denied";
    const workItemId = await readyWork(["docs"]);
    const { change } = await build(workItemId, { "docs/readme.md": "# Better\n" });
    expect(await jobTypes()).toEqual(["build", "open-pr"]);
    expect(change).toMatchObject({ next: "open-pr" });
    expect(change!.held).toMatch(/permission denied/);
    expect(change!.pr).toBeUndefined();
    gh.refuse = {};
    const again = await start({ projectId: "ship", type: "open-pr", params: { workItemId } }, owner);
    await waitForJob(again.id);
    await settle();
    expect(await status(workItemId)).toBe("done");
    expect(gh.prs.get(1)!.state).toBe("merged");
  });

  it("a local default branch ahead of GitHub is a conflict on open-pr, before anything is pushed", async () => {
    const gh = await withHost();
    write(repoPath, "loose.txt", "local only\n");
    git(["commit", "-qam", "not pushed"]);
    const workItemId = await readyWork(["docs"]);
    const { change } = await build(workItemId, { "docs/readme.md": "# Better\n" });
    expect(change!.next).toBe("open-pr");
    expect(change!.held).toMatch(/not on GitHub/);
    expect(gh.calls.some((call) => call.startsWith("push"))).toBe(false);
    expect(gh.prs.size).toBe(0);
  });

  it("rejecting closes the pull request; if it was merged meanwhile the rejection is refused", async () => {
    const gh = await withHost();
    const first = await readyWork(["app"]);
    const one = await build(first, { "src/hello.ts": "x\n" });
    await core.decideQueueItem("ship", one.item!.id, { decision: "reject", note: "not this way" }, owner);
    expect(gh.prs.get(1)!.state).toBe("closed");
    expect(gh.comments.at(-1)).toContain("not this way");
    expect(await status(first)).toBe("ready");
    expect(branches()).toBe("");

    const second = await readyWork(["app"]);
    const two = await build(second, { "src/other.ts": "y\n" });
    gh.mergeOnRemote(2);
    gh.refuse.close = "already merged";
    await expectCode(core.decideQueueItem("ship", two.item!.id, { decision: "reject" }, owner), "conflict");
    expect((await core.getQueueItem("ship", two.item!.id)).status).toBe("pending");
  });

  it("no GitHub remote on the project: no pull request, and the merge is local", async () => {
    const gh = await withHost();
    await core.updateProject("ship", { repo: { path: repoPath, remote: "https://gitlab.com/acme/ship.git", defaultBranch: "main" } }, owner);
    const workItemId = await readyWork(["docs"]);
    const { change } = await build(workItemId, { "docs/readme.md": "# Better\n" });
    expect(await jobTypes()).toEqual(["build", "review", "merge"]);
    expect(change!.pr).toBeUndefined();
    expect(gh.calls).toEqual([]);
    expect(await status(workItemId)).toBe("done");
    expect(git(["rev-list", "--parents", "-1", "HEAD"]).split(" ")).toHaveLength(3);
  });

  it("dropping a work item in review closes its pull request", async () => {
    const gh = await withHost();
    const workItemId = await readyWork(["app"]);
    const { item } = await build(workItemId, { "src/hello.ts": "x\n" });
    await core.dropWorkItem("ship", workItemId, { reason: "not needed" }, owner);
    expect(gh.prs.get(1)!.state).toBe("closed");
    expect((await core.getQueueItem("ship", item!.id)).status).toBe("rejected");
    expect((await changeOf(workItemId)).next).toBeNull();
    expect(branches()).toBe("");
    expect(fs.existsSync(worktreeOf(workItemId))).toBe(false);
  });

  it("restoring a work item dropped in change review gives it back ready with its spec; the pull request stays closed", async () => {
    const gh = await withHost();
    const workItemId = await readyWork(["app"]);
    const { item } = await build(workItemId, { "src/hello.ts": "x\n" });
    expect(await status(workItemId)).toBe("change-review");
    await core.dropWorkItem("ship", workItemId, { reason: "wrong one" }, owner);

    const preview = await core.restorePreview("ship", workItemId, owner);
    expect(preview).toEqual({ status: "ready", pendingSpec: false, prUrl: "https://github.com/acme/ship/pull/1" });
    const jobs = (await core.listJobs({ projectId: "ship" })).length;
    const restored = await core.restoreWorkItem("ship", workItemId, owner);
    expect(restored.status).toBe("ready");
    expect(restored.dropReason).toBeUndefined();
    expect((await core.getWorkItem("ship", workItemId)).spec).toBeDefined();
    expect((await core.getQueueItem("ship", item!.id)).status).toBe("rejected");
    expect((await changeOf(workItemId)).next).toBeNull();
    expect(gh.prs.get(1)!.state).toBe("closed");
    expect((await core.listJobs({ projectId: "ship" })).length).toBe(jobs);
  });

  it("a done work item cannot be restored", async () => {
    const workItemId = await readyWork(["docs"]);
    await build(workItemId, { "docs/readme.md": "# Better\n" });
    expect(await status(workItemId)).toBe("done");
    await expect(core.restoreWorkItem("ship", workItemId, owner)).rejects.toThrow(/is done; only a dropped work item can be restored/);
  });
});

describe("rejecting a change and keeping its branch", () => {
  it("closes the pull request with the note, keeps the branches and the worktree, and a rebuild continues from them", async () => {
    const gh = await withHost();
    const base = git(["rev-parse", "main"]);
    const workItemId = await readyWork(["app"]);
    const branch = `shipyard/${workItemId}`;
    const { item } = await build(workItemId, { "src/hello.ts": "x\n" });
    const earlier = git(["rev-parse", branch]);

    const rejected = await core.decideQueueItem("ship", item!.id, { decision: "reject", note: "nearly there", keepBranch: true }, owner);
    expect(rejected).toMatchObject({ status: "rejected", decision: { note: "nearly there" } });
    expect(gh.calls).toContain("close 1 keeping the branch");
    expect(gh.prs.get(1)!.state).toBe("closed");
    expect(gh.comments.at(-1)).toContain("nearly there");
    expect(gh.remote.get(branch)).toBe(earlier);
    expect(branches()).toContain(workItemId);
    expect(fs.existsSync(worktreeOf(workItemId))).toBe(true);
    const { item: work } = await core.getWorkItem("ship", workItemId);
    expect(work.status).toBe("ready");
    expect(work.keptBranch).toMatchObject({ branch, path: worktreeOf(workItemId), prUrl: "https://github.com/acme/ship/pull/1", baseCommit: base });
    const log = await core.listActivity({ projectId: "ship", limit: 10 });
    expect(log.find((entry) => entry.action === "change.branch-kept")).toMatchObject({ subject: workItemId });

    // Building again starts on the kept branch: the new change contains the earlier commit.
    const again = await build(workItemId, { "src/more.ts": "y\n" });
    expect(again.item).toMatchObject({ status: "pending" });
    expect(again.change!.baseCommit).toBe(base);
    expect(git(["merge-base", "--is-ancestor", earlier, again.change!.headCommit])).toBe("");
    expect(again.change!.files.map((file) => file.path).sort()).toEqual(["src/hello.ts", "src/more.ts"]);
    expect(gh.prs.get(2)).toMatchObject({ head: branch, state: "open" });

    // Done: the branch goes locally, with its worktree, and on GitHub; nothing is kept any more.
    await core.decideQueueItem("ship", again.item!.id, { decision: "accept" }, owner);
    expect(await status(workItemId)).toBe("done");
    expect((await core.getWorkItem("ship", workItemId)).item.keptBranch).toBeUndefined();
    expect(branches()).toBe("");
    expect(fs.existsSync(worktreeOf(workItemId))).toBe(false);
    expect(gh.remote.has(branch)).toBe(false);
  });

  it("dropping the work item removes the kept branch and its worktree", async () => {
    const workItemId = await readyWork(["app"]);
    const { item } = await build(workItemId, { "src/hello.ts": "x\n" });
    await core.decideQueueItem("ship", item!.id, { decision: "reject", keepBranch: true }, owner);
    expect(branches()).toContain(workItemId);
    expect(fs.existsSync(worktreeOf(workItemId))).toBe(true);

    const dropped = await core.dropWorkItem("ship", workItemId, { reason: "not needed" }, owner);
    expect(dropped.status).toBe("dropped");
    expect(dropped.keptBranch).toBeUndefined();
    expect((await core.getWorkItem("ship", workItemId)).item.keptBranch).toBeUndefined();
    expect(branches()).toBe("");
    expect(fs.existsSync(worktreeOf(workItemId))).toBe(false);
    expect(git(["worktree", "list"]).split("\n")).toHaveLength(1);
  });

  it("dropping deletes the remote branch too; GitHub refusing is logged and the drop stands", async () => {
    const gh = await withHost();
    const one = await readyWork(["app"]);
    const first = await build(one, { "src/hello.ts": "x\n" });
    await core.decideQueueItem("ship", first.item!.id, { decision: "reject", keepBranch: true }, owner);
    expect(gh.remote.has(`shipyard/${one}`)).toBe(true);
    await core.dropWorkItem("ship", one, { reason: "not needed" }, owner);
    expect(gh.calls).toContain(`delete shipyard/${one}`);
    expect(gh.remote.has(`shipyard/${one}`)).toBe(false);

    const two = await readyWork(["app"]);
    const second = await build(two, { "src/other.ts": "y\n" });
    await core.decideQueueItem("ship", second.item!.id, { decision: "reject", keepBranch: true }, owner);
    gh.refuse.deleteBranch = "not allowed";
    await core.dropWorkItem("ship", two, { reason: "not needed either" }, owner);
    expect(await status(two)).toBe("dropped");
    expect((await core.getWorkItem("ship", two)).item.keptBranch).toBeUndefined();
    expect(branches()).toBe("");
    const log = await core.listActivity({ projectId: "ship", limit: 10 });
    expect(log.find((entry) => entry.action === "change.branch-held")?.detail).toContain("not allowed");
  });

  it("an agent cannot keep a branch: forbidden, and nothing is closed or deleted", async () => {
    const gh = await withHost();
    const workItemId = await readyWork(["app"]);
    const { item } = await build(workItemId, { "src/hello.ts": "x\n" });
    expect((await core.canDecide("ship", item!.id, agent)).allowed).toBe(true);
    await expectCode(core.decideQueueItem("ship", item!.id, { decision: "reject", keepBranch: true }, agent), "forbidden");
    expect((await core.getQueueItem("ship", item!.id)).status).toBe("pending");
    expect(gh.prs.get(1)!.state).toBe("open");
    expect(gh.calls.some((call) => call.startsWith("close") || call.startsWith("delete"))).toBe(false);
    expect(gh.remote.has(`shipyard/${workItemId}`)).toBe(true);
    expect(branches()).toContain(workItemId);
    expect(fs.existsSync(worktreeOf(workItemId))).toBe(true);
    expect((await core.getWorkItem("ship", workItemId)).item.keptBranch).toBeUndefined();
    // Only a reject keeps a branch.
    await expectCode(core.decideQueueItem("ship", item!.id, { decision: "accept", keepBranch: true }, owner), "invalid");
    expect((await core.getQueueItem("ship", item!.id)).status).toBe("pending");
  });
});

describe("pull requests decided on GitHub", () => {
  const sync = async (): Promise<void> => {
    const job = await start({ projectId: "ship", type: "intake" });
    expect((await waitForJob(job.id)).status).toBe("succeeded");
  };

  it("a merge on GitHub is recorded as done, marked as decided outside", async () => {
    const gh = await withHost();
    const workItemId = await readyWork(["rules"]);
    const { item } = await build(workItemId, { "src/policy/rule.ts": "x\n" });
    expect(item).toMatchObject({ status: "pending", tier: 3 });
    const commit = gh.mergeOnRemote(1);
    await sync();
    expect(synced).toEqual({ merged: [workItemId], closed: [] });
    expect(await core.getQueueItem("ship", item!.id)).toMatchObject({ status: "accepted", decision: { mode: "outside", by: { kind: "system" } } });
    expect((await core.getWorkItem("ship", workItemId)).item).toMatchObject({ status: "done", mergeCommit: commit });
    expect(git(["rev-parse", "main"])).toBe(commit);
    expect(branches()).toBe("");
    expect((await core.listActivity({ projectId: "ship" })).some((entry) => entry.action === "change.merged-outside")).toBe(true);
    await sync();
    expect(synced).toEqual({ merged: [], closed: [] });
  });

  it("a merge on GitHub before any item existed creates the record", async () => {
    const gh = await withHost();
    const workItemId = await readyWork(["docs"]);
    reviewOf = () => {
      throw new Error("stop before the review");
    };
    await build(workItemId, { "docs/readme.md": "# Better\n" });
    expect(await status(workItemId)).toBe("in-review");
    gh.mergeOnRemote(1);
    await sync();
    expect(synced!.merged).toEqual([workItemId]);
    const change = await changeOf(workItemId);
    expect(change.next).toBeNull();
    expect(await core.getQueueItem("ship", change.itemId!)).toMatchObject({ kind: "change", status: "accepted", decision: { mode: "outside" } });
    expect(await status(workItemId)).toBe("done");
  });

  it("a pull request closed on GitHub sends the work item back to ready", async () => {
    const gh = await withHost();
    const workItemId = await readyWork(["app"]);
    const { item } = await build(workItemId, { "src/hello.ts": "x\n" });
    gh.prs.get(1)!.state = "closed";
    await sync();
    expect(synced).toEqual({ merged: [], closed: [workItemId] });
    expect(await core.getQueueItem("ship", item!.id)).toMatchObject({ status: "rejected", decision: { mode: "outside" } });
    expect(await status(workItemId)).toBe("ready");
    expect(fs.existsSync(worktreeOf(workItemId))).toBe(false);
    expect((await core.listActivity({ projectId: "ship" })).some((entry) => entry.action === "change.closed-outside")).toBe(true);
  });

  it("accepting an item whose pull request was already merged records the merge instead of failing", async () => {
    const gh = await withHost();
    const workItemId = await readyWork(["app"]);
    const { item } = await build(workItemId, { "src/hello.ts": "x\n" });
    const commit = gh.mergeOnRemote(1);
    await core.decideQueueItem("ship", item!.id, { decision: "accept" }, owner);
    expect(gh.calls).not.toContain("merge 1");
    expect((await core.getWorkItem("ship", workItemId)).item).toMatchObject({ status: "done", mergeCommit: commit });
  });
});

describe("the decision card and the accounts of a change", () => {
  const words = (n: number): string => Array.from({ length: n }, (_, i) => `w${i}`).join(" ");

  it("puts the core's required lines under attention even when the agent's card left them out", async () => {
    await core.updateProject("ship", { build: { setup: [], checks: ["npm test", "npm run lint"] } }, owner);
    write(repoPath, "package.json", JSON.stringify({ dependencies: { yaml: "2" } }));
    git(["add", "-A"]);
    git(["commit", "-q", "-m", "manifest"]);
    const workItemId = await readyWork(["app"]);
    const agentCard = { headline: "Changed the readme.", attention: ["The agent's own point."], notVerified: ["Nothing ran."] };
    run = async (ctx) => {
      const workspace = await ctx.openWorkspace(workItemId);
      write(workspace.path, "docs/readme.md", "# Changed\n");
      write(workspace.path, "loose.txt", "changed\n");
      write(workspace.path, "package.json", JSON.stringify({ dependencies: { yaml: "2", leftpad: "1" } }));
      fs.rmSync(path.join(workspace.path, "src/app.ts"));
      await ctx.commitWorkspace(workItemId, "Build");
      // `npm test` failed and `npm run lint` did not run; the agent's card mentions neither.
      await ctx.submitChange(workItemId, { account: "Done.", card: agentCard, checks: failed });
      return { summary: "built" };
    };
    const started = await core.startJob({ projectId: "ship", type: "build", budgetUsd: 1, params: { workItemId } }, owner);
    expect((await waitForJob(started.id)).status).toBe("succeeded");
    await settle();

    const change = await changeOf(workItemId);
    const card = change.card!;
    expect(card.headline).toBe("Changed the readme.");
    expect(card.attention).toContain("Check failed: `npm test`.");
    expect(card.attention).toContain("Check not run: `npm run lint`.");
    expect(card.attention).toContain("Touches areas the spec did not name: docs.");
    expect(card.attention).toContain("Existing files in no area, governed as tier 3: `loose.txt`, `package.json`.");
    expect(card.attention).toContain("Deletes `src/app.ts`.");
    expect(card.attention).toContain("New dependency: `leftpad` in `package.json`.");
    // The agent's own bullets come after the core's.
    expect(card.attention.at(-1)).toBe("The agent's own point.");
    expect(card.notVerified).toEqual(["Nothing ran."]);
    expect(card.facts).toMatchObject({ files: 4, tier: 3, checksPassed: 0, checksFailed: 1, checksSkipped: 1, round: 0 });
    expect([...card.facts!.outsideSpec].sort()).toEqual(["(no area)", "docs"]);
    expect(card.facts!.linesAdded).toBeGreaterThan(0);
    // The change waiting for a person carries the same card.
    const item = await core.getQueueItem("ship", change.itemId!);
    expect((item.payload as ChangePayload).card).toEqual(card);
  });

  it("raises a tier 1 change that adds a package or alters a version specifier to tier 2; a lockfile alone does not", async () => {
    write(repoPath, "docs/package.json", JSON.stringify({ dependencies: { yaml: "^2.0.0" }, devDependencies: { tsx: "4" } }));
    write(repoPath, "docs/package-lock.json", JSON.stringify({ lockfileVersion: 3, packages: {} }));
    git(["add", "-A"]);
    git(["commit", "-q", "-m", "manifest"]);

    const added = await build(await readyWork(["docs"]), {
      "docs/package.json": JSON.stringify({ dependencies: { yaml: "^2.0.0", leftpad: "1" }, devDependencies: { tsx: "4" } }),
    });
    expect(added.change!.tier).toBe(2);
    expect(added.change!.card!.attention).toContain("New dependency: `leftpad` in `docs/package.json`.");
    expect(added.change!.card!.facts!.tier).toBe(2);
    expect(added.item).toMatchObject({ status: "pending", tier: 2 });

    const changed = await build(await readyWork(["docs"]), {
      "docs/package.json": JSON.stringify({ dependencies: { yaml: "^2.9.0" }, devDependencies: { tsx: "4" } }),
    });
    expect(changed.change!.tier).toBe(2);
    expect(changed.change!.card!.attention).toContain("Changed dependency version: `yaml` (`^2.0.0` to `^2.9.0`) in `docs/package.json`.");
    expect(changed.item).toMatchObject({ status: "pending", tier: 2 });

    const moved = await build(await readyWork(["docs"]), {
      "docs/package.json": JSON.stringify({ dependencies: {}, devDependencies: { tsx: "4", yaml: "^3.0.0" } }),
    });
    expect(moved.change!.tier).toBe(2);
    expect(moved.change!.card!.attention).toContain("Changed dependency version: `yaml` (`^2.0.0` to `^3.0.0`) in `docs/package.json`.");

    const lockOnly = await build(await readyWork(["docs"]), {
      "docs/package-lock.json": JSON.stringify({ lockfileVersion: 3, packages: { "node_modules/yaml": { version: "2.9.1" } } }),
    });
    expect(lockOnly.change!.tier).toBe(1);
    expect(lockOnly.change!.card!.attention.some((line) => line.includes("dependency"))).toBe(false);
  });

  it("refuses an account or a card past the margin of a limit, naming the field", async () => {
    const workItemId = await readyWork(["docs"]);
    const attempt = async (input: Parameters<JobContext["submitChange"]>[1]): Promise<Job> => {
      run = async (ctx) => {
        const workspace = await ctx.openWorkspace(workItemId);
        write(workspace.path, "docs/readme.md", "# Better\n");
        await ctx.commitWorkspace(workItemId, "Build");
        await ctx.submitChange(workItemId, input);
        return { summary: "built" };
      };
      const started = await start({ projectId: "ship", type: "build", budgetUsd: 1, params: { workItemId } });
      await waitForJob(started.id);
      await settle();
      return core.getJob(started.id);
    };
    const card = { headline: "Changed the readme.", attention: [], notVerified: [] };
    const over = (limit: number) => lengthCeiling(limit) + 1;
    const tooLong = await attempt({ account: words(over(TEXT_LIMITS.builderAccountWords)), checks: passed });
    expect(tooLong.status).toBe("failed");
    expect(tooLong.error).toContain(`account is ${over(TEXT_LIMITS.builderAccountWords)} words`);
    const headline = await attempt({ account: "Done.", card: { ...card, headline: words(over(TEXT_LIMITS.headlineWords)) }, checks: passed });
    expect(headline.error).toContain("card.headline");
    const bullets = await attempt({ account: "Done.", card: { ...card, attention: Array(over(TEXT_LIMITS.attentionItems)).fill("x") }, checks: passed });
    expect(bullets.error).toContain("card.attention");
    // Two fields over: one refusal that names both.
    const both = await attempt({ account: words(over(TEXT_LIMITS.builderAccountWords)), card: { ...card, headline: words(over(TEXT_LIMITS.headlineWords)) }, checks: passed });
    expect(both.error).toContain(`account is ${over(TEXT_LIMITS.builderAccountWords)} words`);
    expect(both.error).toContain(`card.headline is ${over(TEXT_LIMITS.headlineWords)} words`);
    expect(await status(workItemId)).toBe("ready");

    // A revision gets the reviser's limit.
    reviewOf = (round) => (round === 1 ? fail : pass);
    const originalRevise = reviseHandler.run;
    let reviseError: unknown;
    reviseHandler.run = async (ctx) => {
      const workspace = await ctx.getWorkspace(wid(ctx), { reset: true });
      reviseIn(workspace.path, 1);
      await ctx.commitWorkspace(wid(ctx), "Revise");
      try {
        await ctx.submitChange(wid(ctx), { account: words(over(TEXT_LIMITS.reviserAccountWords)), checks: passed });
      } catch (error) {
        reviseError = error;
        throw error;
      }
      return { summary: "revised" };
    };
    try {
      // Within the margin: taken with no mark.
      await attempt({ account: words(lengthCeiling(TEXT_LIMITS.builderAccountWords)), checks: passed });
      expect((await core.getWorkItem("ship", workItemId)).change?.lengthOverruns).toBeUndefined();
    } finally {
      reviseHandler.run = originalRevise;
    }
    expect(reviseError).toBeInstanceOf(TooLongError);
    expect((reviseError as TooLongError).field).toBe("account");
    expect((reviseError as Error).message).toContain(`the limit is ${TEXT_LIMITS.reviserAccountWords}`);
  });

  it("keeps one account per round: after a build and two revisions, the first is as the build stored it", async () => {
    const workItemId = await readyWork(["docs"]);
    reviewOf = () => fail;
    let first: unknown;
    const usual = reviewHandler.run;
    reviewHandler.run = async (ctx) => {
      first ??= structuredClone((await ctx.getChange(wid(ctx))).accounts?.[0]);
      return usual(ctx);
    };
    try {
      await build(workItemId, { "docs/readme.md": "# Better\n" }, passed, undefined, 5);
    } finally {
      reviewHandler.run = usual;
    }
    const change = await changeOf(workItemId);
    expect(change.accounts).toHaveLength(3);
    expect(change.accounts!.map((entry) => [entry.round, entry.account])).toEqual([
      [0, "Done."],
      [1, "Revised after round 1."],
      [2, "Revised after round 2."],
    ]);
    expect(JSON.stringify(change.accounts![0])).toBe(JSON.stringify(first));
    // The latest account is still kept in `account`, and the escalation is on the card.
    expect(change.account).toBe("Revised after round 2.");
    expect(change.card!.attention[0]).toMatch(/^Escalated to a person: The agent review did not pass after 3 rounds/);
    const item = await core.getQueueItem("ship", change.itemId!);
    expect(item.body).toContain("### Build\n\nDone.");
    expect(item.body).toContain("### Revision after round 2\n\nRevised after round 2.");
    expect((item.payload as ChangePayload).card?.attention[0]).toMatch(/^Escalated to a person/);
  });

  it("a change stored before cards existed still loads, with its one account", async () => {
    const workItemId = await readyWork(["docs"]);
    reviewOf = () => fail;
    await build(workItemId, { "docs/readme.md": "# Better\n" }, passed, undefined, 5);
    const file = path.join(yardPath, "projects", "ship", "work", workItemId, "change.yaml");
    const stored = parseYaml(fs.readFileSync(file, "utf8")) as Record<string, unknown>;
    delete stored["card"];
    delete stored["accounts"];
    stored["account"] = "An old account, written before cards.";
    fs.writeFileSync(file, stringifyYaml(stored));
    const change = (await core.getWorkItem("ship", workItemId)).change!;
    expect(change.card).toBeUndefined();
    expect(change.accounts).toBeUndefined();
    expect(change.account).toBe("An old account, written before cards.");
  });
});

describe("guides in the chain", () => {
  const A = "a".repeat(40);
  const B = "b".repeat(40);
  const texts: Record<string, string> = {
    [`build.md@${A}`]: "# Small steps\n\nMake one change at a time.",
    [`build.md@${B}`]: "# Small steps\n\nMake one change at a time, and test it.",
    [`review.md@${A}`]: "# Careful review\n\nRead every line.",
  };
  let latest: Record<string, string>;

  /** Reopens the yard with a guide source that answers from `texts`: no network. */
  async function withGuides(): Promise<{ build: string; review: string }> {
    latest = { "build.md": A, "review.md": A };
    const source: GuideSource = {
      async getFile(repo, file, commit) {
        const text = texts[`${file}@${commit}`];
        if (text === undefined) throw new ShipyardError("not_found", "Not Found");
        return { text, commit };
      },
      async latestCommit(repo, file) {
        return latest[file] ?? A;
      },
    };
    await shutdownCore(core);
    core = await createCore({ yardPath, worker: fakeWorker, handlers: allHandlers, guideSource: source });
    const ids: Record<string, string> = {};
    for (const role of ["build", "review"] as const) {
      const item = await core.addGuide({ repo: "acme/skills", path: `${role}.md`, role }, owner);
      await core.decideGuideItem(item.id, { decision: "accept" }, owner);
      ids[role] = (item.payload as GuidePayload).guideId;
    }
    return { build: ids["build"]!, review: ids["review"]! };
  }

  it("gives each job the guides of its role and records each guide and commit it used", async () => {
    const ids = await withGuides();
    await core.setProjectGuides("ship", { build: [ids.build], review: [ids.review] }, owner);
    const workItemId = await readyWork(["docs"]);
    reviewOf = (round) => (round === 1 ? fail : pass);

    const given: Record<string, string[][]> = { build: [], review: [], revise: [] };
    const usualReview = reviewHandler.run;
    const usualRevise = reviseHandler.run;
    reviewHandler.run = async (ctx) => {
      given["review"]!.push((ctx.guides ?? []).map((g) => g.id));
      return usualReview(ctx);
    };
    reviseHandler.run = async (ctx) => {
      given["revise"]!.push((ctx.guides ?? []).map((g) => g.id));
      return usualRevise(ctx);
    };
    try {
      await build(workItemId, { "docs/readme.md": "# Better\n" }, passed, async (ctx) => {
        given["build"]!.push((ctx.guides ?? []).map((g) => `${g.id}@${g.commit}:${g.text}`));
      });
    } finally {
      reviewHandler.run = usualReview;
      reviseHandler.run = usualRevise;
    }

    expect(await jobTypes()).toEqual(["build", "review", "revise", "review", "merge"]);
    expect(given["build"]).toEqual([[`${ids.build}@${A}:# Small steps\n\nMake one change at a time.`]]);
    expect(given["revise"]).toEqual([[ids.build]]);
    expect(given["review"]).toEqual([[ids.review], [ids.review]]);

    const jobs = (await core.listJobs({ projectId: "ship" })).reverse();
    const used = jobs.map((job) => [job.type, job.guides] as const);
    expect(used).toEqual([
      ["build", [{ id: ids.build, commit: A }]],
      ["review", [{ id: ids.review, commit: A }]],
      ["revise", [{ id: ids.build, commit: A }]],
      ["review", [{ id: ids.review, commit: A }]],
      ["merge", undefined],
    ]);
    // The record is kept on the job file, so the job page can show it later.
    expect((await core.getJob(jobs[0]!.id)).guides).toEqual([{ id: ids.build, commit: A }]);
  });

  it("records the commit in effect when each job starts", async () => {
    const ids = await withGuides();
    await core.setProjectGuides("ship", { build: [ids.build] }, owner);
    latest["build.md"] = B;
    const { item } = await core.checkGuideUpdate(ids.build, owner);
    await core.decideGuideItem(item!.id, { decision: "accept" }, owner);
    const workItemId = await readyWork(["docs"]);
    const { job } = await build(workItemId, { "docs/readme.md": "# Better\n" });
    expect(job.guides).toEqual([{ id: ids.build, commit: B }]);
  });

  it("records no guides, and gives none, for a project with no guides on", async () => {
    await withGuides();
    const workItemId = await readyWork(["docs"]);
    let seen: unknown = "unset";
    await build(workItemId, { "docs/readme.md": "# Better\n" }, passed, async (ctx) => {
      seen = ctx.guides;
    });
    expect(seen).toBeUndefined();
    for (const job of await core.listJobs({ projectId: "ship" })) expect(job.guides, job.type).toBeUndefined();
  });

  it("drops a removed guide from the project, so later jobs no longer get it", async () => {
    const ids = await withGuides();
    await core.setProjectGuides("ship", { build: [ids.build], review: [ids.review] }, owner);
    await core.removeGuide(ids.build, owner);
    expect((await core.getProject("ship")).guides).toEqual({ review: [ids.review] });
    const workItemId = await readyWork(["docs"]);
    const { job } = await build(workItemId, { "docs/readme.md": "# Better\n" });
    expect(job.guides).toBeUndefined();
  });
});

describe("checks on GitHub before a merge", () => {
  const MINUTE = 60_000;
  const RUN = "https://github.com/acme/ship/actions/runs/9/job/1";
  const running: GithubCheck = { name: "ci / test", state: "running", url: RUN };
  const green: GithubCheck = { name: "ci / test", state: "passed", url: RUN };
  const red: GithubCheck = { name: "ci / test", state: "failed", url: RUN, workflowPath: ".github/workflows/ci.yml" };
  let clock: number;

  /** GitHub with checks: `checks` answers for the pull request's head commit; `reads` lists the commits asked about. */
  class ChecksHost extends FakeHost {
    checks: (head: string) => GithubCheck[] = () => [];
    reads: string[] = [];
    logs = new Map<string, string>();
    async getChecks(pr: PullRequestRef) {
      const head = this.remote.get(this.prs.get(pr.number)!.head)!;
      this.reads.push(head);
      return { headCommit: head, checks: structuredClone(this.checks(head)) };
    }
    async failedLog(_pr: PullRequestRef, check: GithubCheck) {
      return this.logs.get(check.name);
    }
  }

  async function withChecksHost(): Promise<ChecksHost> {
    await shutdownCore(core);
    // Only the schedule's timer is fake; jobs, git and polling run on real time.
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    clock = Date.UTC(2026, 11, 25, 10);
    const gh = new ChecksHost();
    gh.remote.set("main", git(["rev-parse", "main"]));
    host = gh;
    core = await createCore({ yardPath, worker: fakeWorker, handlers: allHandlers, changeHost: gh, now: () => new Date(clock) });
    await core.updateProject("ship", { repo: { path: repoPath, remote: "https://github.com/acme/ship.git", defaultBranch: "main" } }, owner);
    return gh;
  }

  afterEach(async () => {
    await shutdownCore(core);
    vi.useRealTimers();
  });

  /** Moves the clock and the schedule's timer on, then waits for any job the tick started to finish. */
  async function tick(minutes = 1): Promise<void> {
    const before = (await core.listJobs({ projectId: "ship" })).length;
    clock += minutes * MINUTE;
    await vi.advanceTimersByTimeAsync(MINUTE);
    for (let i = 0; i < 50 && (await core.listJobs({ projectId: "ship" })).length === before; i++) await new Promise((resolve) => setTimeout(resolve, 10));
    await settle();
  }

  /** Job types, sorted: the frozen clock gives every job the same start time. */
  const typesSorted = async (): Promise<string[]> => (await jobTypes()).sort();
  const actions = async (): Promise<string[]> => (await core.listActivity({ projectId: "ship", limit: 500 })).map((entry) => entry.action);

  it("a running check holds a tier 1 change without holding a slot, and it merges once the check passed", async () => {
    const gh = await withChecksHost();
    gh.checks = () => [running];
    const workItemId = await readyWork(["docs"]);
    const { change, job } = await build(workItemId, { "docs/readme.md": "# Better\n" });
    expect(job.status).toBe("succeeded");
    expect(await typesSorted()).toEqual(["build", "merge", "open-pr", "review"]);
    expect((await core.listJobs({ projectId: "ship" })).find((entry) => entry.type === "merge")).toMatchObject({ status: "succeeded" });
    expect(change!.next).toBe("merge");
    expect(change!.githubChecks).toMatchObject({ headCommit: change!.headCommit, checks: [running] });
    expect(change!.githubChecks!.waitingSince).toBeDefined();
    expect(gh.calls).not.toContain("merge 1");
    expect(await status(workItemId)).toBe("in-review");

    // Meanwhile another job of the project can start.
    const other = await core.createWorkItem("ship", { title: "Other", intent: "x" }, owner);
    run = async () => ({ summary: "shaped" });
    const shape = await core.startJob({ projectId: "ship", type: "shape", budgetUsd: 1, params: { workItemId: other.id } }, owner);
    expect((await waitForJob(shape.id)).status).toBe("succeeded");

    // Still running at the next tick: read again, still not merged.
    await tick();
    expect(gh.reads.length).toBe(2);
    expect(gh.calls).not.toContain("merge 1");

    gh.checks = () => [green];
    await tick();
    expect(gh.calls).toContain("merge 1");
    expect(await status(workItemId)).toBe("done");
    expect(await actions()).toContain("change.github-checks-passed");
    const merges = (await core.listJobs({ projectId: "ship" })).filter((entry) => entry.type === "merge");
    expect(merges.filter((entry) => entry.startedBy.kind === "system" && entry.startedBy.id === "scheduler")).toHaveLength(2);
  });

  it("a failed check sends the change back to revise; after the review the checks of the new head are read", async () => {
    const gh = await withChecksHost();
    let failing: string | undefined;
    gh.checks = (head) => {
      failing ??= head;
      return head === failing ? [red] : [green];
    };
    gh.logs.set("ci / test", "FAIL src/lib/client.test.ts: Promise resolution is still pending");
    const workItemId = await readyWork(["docs"]);
    await build(workItemId, { "docs/readme.md": "# Better\n" });
    expect(await typesSorted()).toEqual(["build", "merge", "merge", "open-pr", "review", "review", "revise"]);
    const change = await changeOf(workItemId);
    expect(change.sendBacks).toHaveLength(1);
    expect(change.sendBacks![0]).toMatchObject({
      reason: "github-checks",
      targetCommit: failing,
      githubChecks: [{ name: "ci / test", url: RUN, workflowPath: ".github/workflows/ci.yml", logTail: "FAIL src/lib/client.test.ts: Promise resolution is still pending" }],
    });
    expect(gh.reads).toEqual([failing, change.headCommit]);
    expect(change.headCommit).not.toBe(failing);
    expect(change.reviews.at(-1)!.headCommit).toBe(change.headCommit);
    expect(gh.calls).toContain("merge 1");
    expect(await status(workItemId)).toBe("done");
    const logged = await actions();
    expect(logged).toContain("change.github-checks-failed");
    expect(logged).toContain("change.sent-back");
    expect(logged).toContain("change.github-checks-passed");
  });

  it("at the round limit a failed check escalates the change, naming the check, and it is not merged", async () => {
    const gh = await withChecksHost();
    gh.checks = () => [red];
    reviewOf = (round) => (round === 1 ? fail : pass);
    const workItemId = await readyWork(["docs"]);
    const { change, item } = await build(workItemId, { "docs/readme.md": "# Better\n" });
    expect(await typesSorted()).toEqual(["build", "merge", "merge", "open-pr", "review", "review", "review", "revise", "revise"]);
    expect(change!.sendBacks).toHaveLength(1);
    expect(change!.next).toBe("decision");
    expect(change!.escalated).toMatch(/check\(s\) on GitHub failed .*`ci \/ test`.*A person has to decide\./);
    expect(change!.tierReasons?.some((reason) => reason.code === "escalated" && reason.text.includes("ci / test"))).toBe(true);
    expect(item).toMatchObject({ status: "pending", tier: 2 });
    expect(gh.calls).not.toContain("merge 1");
  });

  it("a pull request with no checks merges as today, once the grace period has passed", async () => {
    const gh = await withChecksHost();
    const workItemId = await readyWork(["docs"]);
    const { change } = await build(workItemId, { "docs/readme.md": "# Better\n" });
    expect(change!.githubChecks).toMatchObject({ checks: [] });
    expect(gh.calls).not.toContain("merge 1");
    await tick(2);
    expect(gh.calls).toContain("merge 1");
    expect(await status(workItemId)).toBe("done");
    expect(await actions()).not.toContain("change.github-checks-passed");
  });

  it("a check still running past the limit escalates the change, naming that check", async () => {
    const gh = await withChecksHost();
    gh.checks = () => [running, { ...green, name: "lint" }];
    const workItemId = await readyWork(["docs"]);
    await build(workItemId, { "docs/readme.md": "# Better\n" });
    await tick(31);
    const change = await changeOf(workItemId);
    expect(change.next).toBe("decision");
    expect(change.escalated).toContain("did not finish within 30 minutes of the push: `ci / test`.");
    expect(change.escalated).not.toContain("lint");
    expect(change.githubChecks?.waitingSince).toBeUndefined();
    expect(gh.calls).not.toContain("merge 1");
    // Escalated: the tick starts nothing more.
    const jobs = (await core.listJobs({ projectId: "ship" })).length;
    await tick();
    expect((await core.listJobs({ projectId: "ship" })).length).toBe(jobs);
  });

  it("the owner's accept is refused while checks failed or run, naming them, and merges once confirmed", async () => {
    const gh = await withChecksHost();
    gh.checks = () => [red, { ...running, name: "ci / build" }];
    const workItemId = await readyWork(["app"]);
    const { item } = await build(workItemId, { "src/hello.ts": "x\n" });
    expect(item).toMatchObject({ status: "pending", tier: 2 });
    const refused = await expectCode(core.decideQueueItem("ship", item!.id, { decision: "accept" }, owner), "conflict");
    expect(refused.message).toContain("failed: `ci / test`");
    expect(refused.message).toContain("still running: `ci / build`");
    expect(gh.calls).not.toContain("merge 1");
    expect((await core.getQueueItem("ship", item!.id)).status).toBe("pending");
    expect((await changeOf(workItemId)).githubChecks?.checks.map((check) => check.state)).toEqual(["failed", "running"]);

    const accepted = await core.decideQueueItem("ship", item!.id, { decision: "accept", confirmChecks: true }, owner);
    expect(accepted.status).toBe("accepted");
    expect(gh.calls).toContain("merge 1");
  });

  it("a change accepted over a failed check records it, and its card names the known flaky pattern it matches", async () => {
    const gh = await withChecksHost();
    gh.checks = () => [red];
    gh.logs.set("ci / test", "TestTimeoutError: Test timed out in 5000ms.\n ❯ test/core.concurrency.test.ts:530:3");
    // A flaky pattern the default-branch watch has already seen.
    const flaky = { id: "1", url: "https://github.com/acme/ship/actions/runs/1", workflow: "CI", commit: "a".repeat(40), at: "2026-12-25T09:00:00.000Z", conclusion: "failure", failedJobs: [], class: "flaky", evidence: [], signature: { key: "TestTimeoutError@5000ms", errorType: "TestTimeoutError", limitMs: 5000, tests: [] } };
    write(yardPath, `projects/ship/ci-watch/${"a".repeat(40)}.yaml`, stringifyYaml({ projectId: "ship", workItemId: "w-old", commit: "a".repeat(40), mergedAt: "2026-12-25T08:59:00.000Z", runs: [flaky], finishedAt: "2026-12-25T09:10:00.000Z" }));
    const workItemId = await readyWork(["app"]);
    const { item } = await build(workItemId, { "src/hello.ts": "x\n" });
    await core.decideQueueItem("ship", item!.id, { decision: "accept", confirmChecks: true }, owner);
    const change = await changeOf(workItemId);
    expect(change.acceptedOnRed).toMatchObject({ checks: [{ name: "ci / test", url: RUN }], signatures: ["TestTimeoutError@5000ms"], pattern: "TestTimeoutError@5000ms" });
    expect(change.card!.attention).toContain("Accepted on a red check (`ci / test`): red check matches known flaky pattern TestTimeoutError@5000ms.");
    expect((await core.getQueueItem("ship", item!.id)).payload).toMatchObject({ acceptedOnRed: { pattern: "TestTimeoutError@5000ms" } });
  });

  it("a change accepted over a failed check that matches no known pattern says so on its card", async () => {
    const gh = await withChecksHost();
    gh.checks = () => [red];
    gh.logs.set("ci / test", "AssertionError: expected 1 to be 2\n ❯ test/core.cards.test.ts:12:5");
    const workItemId = await readyWork(["app"]);
    const { item } = await build(workItemId, { "src/hello.ts": "x\n" });
    await core.decideQueueItem("ship", item!.id, { decision: "accept", confirmChecks: true }, owner);
    const change = await changeOf(workItemId);
    expect(change.acceptedOnRed?.pattern).toBeUndefined();
    expect(change.card!.attention).toContain("Accepted on a red check (`ci / test`): it matches no known flaky pattern (its failure: AssertionError in test/core.cards.test.ts).");
  });
});

describe("watching the default branch after a merge", () => {
  const MINUTE = 60_000;
  let clock: number;
  let reader: RunsReader;

  /** GitHub's CI runs of the default branch, as the watch reads them. `reads` lists every call. */
  class RunsReader implements GithubReader {
    runs: GithubRun[] = [];
    details = new Map<string, GithubRunDetail>();
    reads: string[] = [];
    async listRuns(_repo: string, input: { branch?: string }) {
      this.reads.push(`list ${input.branch}`);
      return structuredClone(this.runs);
    }
    async getRun(_repo: string, runId: string) {
      this.reads.push(`get ${runId}`);
      return structuredClone(this.details.get(runId)!);
    }
    async listPullRequests(): Promise<never> {
      throw new Error("not read by the watch");
    }
    async getPullRequest(): Promise<never> {
      throw new Error("not read by the watch");
    }
    async listIssues(): Promise<never> {
      throw new Error("not read by the watch");
    }
    async listCommits(): Promise<never> {
      throw new Error("not read by the watch");
    }
    /** A finished run of `commit` whose matrix jobs failed as `failed` says, with `log` as its failed log. */
    finish(id: string, commit: string, failed: ("22" | "26")[], log = ""): string {
      const url = `https://github.com/acme/ship/actions/runs/${id}`;
      const run: GithubRun = {
        id,
        workflow: "CI",
        title: "CI",
        branch: "main",
        event: "push",
        status: "completed",
        conclusion: failed.length ? "failure" : "success",
        commit,
        createdAt: new Date(clock).toISOString(),
        url,
      };
      this.runs = [...this.runs.filter((entry) => entry.id !== id), run];
      const jobs = (["22", "26"] as const).map((node) => ({
        name: `check (Node ${node})`,
        status: "completed",
        conclusion: failed.includes(node) ? "failure" : "success",
        startedAt: run.createdAt,
        completedAt: run.createdAt,
        url: `${url}/job/${node}`,
        steps: [],
      }));
      this.details.set(id, { ...run, jobs, ...(failed.length ? { failedLog: log } : {}) });
      return url;
    }
    /** A run of `commit` that GitHub cancelled, as `cancel-in-progress` does when a later push starts. */
    cancel(id: string, commit: string): void {
      this.finish(id, commit, []);
      this.runs = this.runs.map((run) => (run.id === id ? { ...run, conclusion: "cancelled" } : run));
      const detail = this.details.get(id)!;
      this.details.set(id, { ...detail, conclusion: "cancelled", jobs: detail.jobs.map((job) => ({ ...job, conclusion: "cancelled" })) });
    }
  }

  const timeoutLog = (test: string) => `check (Node 26)\tRun the tests\t FAIL  ${test.replace(/:\d+$/, "")} > slow\nTestTimeoutError: Test timed out in 5000ms.\n ❯ ${test}:3`;

  async function withWatch(watchDefaultBranch: boolean, flakyRepeats?: number, options: { host?: ChangeHost; automation?: AutomationSettings } = {}): Promise<void> {
    await shutdownCore(core);
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    clock = Date.UTC(2026, 11, 29, 19, 58);
    reader = new RunsReader();
    core = await createCore({ yardPath, worker: fakeWorker, handlers: allHandlers, githubReader: reader, now: () => new Date(clock), ...(options.host ? { changeHost: options.host } : {}) });
    await core.updateProject(
      "ship",
      {
        repo: { path: repoPath, remote: "https://github.com/acme/ship.git", defaultBranch: "main" },
        automation: { watchDefaultBranch, ...(flakyRepeats ? { flakyRepeats } : {}), ...options.automation },
      },
      owner,
    );
  }

  afterEach(async () => {
    await shutdownCore(core);
    vi.useRealTimers();
  });

  /** Runs one tick of the schedule and waits until `done` holds. */
  async function tick(done: () => Promise<boolean>): Promise<void> {
    clock += MINUTE;
    await vi.advanceTimersByTimeAsync(MINUTE);
    for (let i = 0; i < 300 && !(await done()); i++) await new Promise((resolve) => setTimeout(resolve, 10));
    expect(await done()).toBe(true);
  }

  const watches = () => core.listCiWatches("ship");
  const activity = async (action: string) => (await core.listActivity({ projectId: "ship", limit: 500 })).filter((entry) => entry.action === action);

  /** Builds and merges a tier 1 change; returns its work item and merge commit. */
  async function merged(): Promise<{ workItemId: string; commit: string }> {
    const workItemId = await readyWork(["docs"]);
    await build(workItemId, { "docs/readme.md": `# Better ${Math.random()}\n` });
    const { item } = await core.getWorkItem("ship", workItemId);
    expect(item.status).toBe("done");
    return { workItemId, commit: item.mergeCommit! };
  }

  /** A watch record of an earlier merge, written as the merge would, for the runs `reader` will report. */
  function seedWatch(n: number, workItemId = `w-seed-${n}`): string {
    const commit = n.toString(16).padStart(40, "a");
    const watch = { projectId: "ship", workItemId, commit, mergedAt: new Date(clock - 60_000 + n).toISOString(), runs: [] };
    write(yardPath, `projects/ship/ci-watch/${commit}.yaml`, stringifyYaml(watch));
    return commit;
  }

  it("records a red run after a merge in the activity with its class, its evidence and the run's address, hiding secrets", async () => {
    await withWatch(true);
    // Secrets need the sandbox.
    await core.updateProject("ship", { sandbox: { enabled: true, allowedDomains: [] } }, owner);
    await core.setSecret("ship", { name: "CI_TOKEN", value: "s3cr3t-token-value" }, owner);
    const { workItemId, commit } = await merged();
    expect(await watches()).toEqual([{ projectId: "ship", workItemId, commit, mergedAt: new Date(clock).toISOString(), runs: [] }]);

    // Still running: read, nothing recorded.
    reader.finish("1", commit, ["26"]);
    reader.runs = reader.runs.map((run) => ({ ...run, status: "in_progress", conclusion: "" }));
    await tick(async () => reader.reads.includes("list main"));
    expect((await watches())[0]!.runs).toEqual([]);

    const url = reader.finish("1", commit, ["26"], `${timeoutLog("test/core.concurrency.test.ts:442")}\ntoken s3cr3t-token-value`);
    // The record is committed in the yard.
    await tick(async () => git(["log", "--format=%s"], yardPath).split("\n").includes("ci-watch ship"));
    const [red] = await activity("ci-watch.red");
    expect(red).toMatchObject({ subject: workItemId, ref: { type: "work", id: workItemId } });
    expect(red!.detail).toContain(`likely flaky (TestTimeoutError@5000ms): ${url} on ${commit.slice(0, 12)}`);
    expect(red!.detail).toContain("only 1 of 2 jobs failed (check (Node 26)); passed: check (Node 22)");
    expect(red!.detail).toContain("failing: test/core.concurrency.test.ts:442");
    const watch = (await watches())[0]!;
    expect(watch.runs).toMatchObject([{ id: "1", url, class: "flaky", failedJobs: ["check (Node 26)"], signature: { key: "TestTimeoutError@5000ms" } }]);
    expect(watch.greenAt).toBeUndefined();
    expect(JSON.stringify(await core.listActivity({ projectId: "ship", limit: 500 }))).not.toContain("s3cr3t-token-value");
  });

  it("with the switch absent, a merge starts no CI reads and writes no watch records", async () => {
    await withWatch(false);
    expect((await core.getProject("ship")).automation).toEqual({});
    await merged();
    clock += MINUTE;
    await vi.advanceTimersByTimeAsync(MINUTE);
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(reader.reads).toEqual([]);
    expect(fs.existsSync(path.join(yardPath, "projects", "ship", "ci-watch"))).toBe(false);
    expect(await watches()).toEqual([]);
  });

  it("turning the switch off removes it, and the default number of repeats is stored as no value", async () => {
    await withWatch(true, 5);
    expect((await core.getProject("ship")).automation).toEqual({ watchDefaultBranch: true, flakyRepeats: 5 });
    await core.updateProject("ship", { automation: { watchDefaultBranch: false, flakyRepeats: 3 } }, owner);
    expect((await core.getProject("ship")).automation).toEqual({});
    await expectCode(core.updateProject("ship", { automation: { flakyRepeats: 0 } }, owner), "invalid");
  });

  it("every matrix job failing the same test after a merge is likely broken, with an incident naming the merged work item and commit", async () => {
    await withWatch(true);
    const { workItemId, commit } = await merged();
    const log = ["22", "26"].map((node) => `check (Node ${node})\tRun\tAssertionError: expected 'bye' to be 'hello'\n ❯ test/greet.test.ts:3:5`).join("\n");
    const url = reader.finish("2", commit, ["22", "26"], log);
    await tick(async () => (await watches())[0]!.finishedAt !== undefined);
    const watch = (await watches())[0]!;
    expect(watch.runs[0]).toMatchObject({ class: "broken", evidence: [`the first red run after merging work item ${workItemId} as ${commit.slice(0, 12)}`, "every job failed: check (Node 22), check (Node 26)", "failing: test/greet.test.ts:3"] });
    const incident = (await core.listWorkItems("ship")).find((item) => item.id === watch.incidentWorkItemId)!;
    expect(incident).toMatchObject({ status: "new", source: { type: "ci-watch", kind: "broken", runs: [url] } });
    expect(incident.title).toBe(`Default branch broken after merging ${workItemId} (${commit.slice(0, 12)})`);
    expect(incident.intent).toContain(`merged work item ${workItemId} ("Add a greeting") as \`${commit.slice(0, 12)}\``);
    expect((await activity("ci-watch.red"))[0]!.detail).toContain(`likely broken by a change (AssertionError in test/greet.test.ts): ${url}`);
  });

  it("does not count a cancelled run as red, and the next merge's consistent failure is still likely broken", async () => {
    await withWatch(true);
    const superseded = seedWatch(1);
    reader.cancel("3", superseded);
    const { workItemId, commit } = await merged();
    const log = ["22", "26"].map((node) => `check (Node ${node})\tRun\tAssertionError: expected 'bye' to be 'hello'\n ❯ test/greet.test.ts:3:5`).join("\n");
    reader.finish("4", commit, ["22", "26"], log);
    await tick(async () => (await watches()).every((watch) => watch.finishedAt !== undefined));
    const [first, second] = await watches();
    expect(reader.reads).not.toContain("get 3");
    expect(first).toMatchObject({ commit: superseded, runs: [] });
    expect(first!.greenAt).toBeUndefined();
    expect(second!.runs[0]).toMatchObject({ class: "broken", evidence: [`the first red run after merging work item ${workItemId} as ${commit.slice(0, 12)}`, "every job failed: check (Node 22), check (Node 26)", "failing: test/greet.test.ts:3"] });
    expect((await core.listWorkItems("ship")).filter((item) => item.source.type === "ci-watch").map((item) => item.id)).toEqual([second!.incidentWorkItemId]);
  });

  it("writes a flaky pattern's hotspot to the run area through the shared writer, and a later repeat rewrites the pending one", async () => {
    await withWatch(true);
    await area("run", ["src/run"], 2);
    const urls: string[] = [];
    for (let n = 1; n <= 4; n++) {
      const commit = seedWatch(n);
      urls.push(reader.finish(String(n), commit, ["26"], timeoutLog("test/core.concurrency.test.ts:530")));
      await tick(async () => (await watches()).every((watch) => watch.finishedAt !== undefined));
      const hotspots = (await core.listQueue({ projectId: "ship" })).filter((item) => item.kind === "hotspot");
      if (n < 3) {
        expect(hotspots, `after ${n} runs`).toEqual([]);
        continue;
      }
      expect(hotspots, `after ${n} runs`).toHaveLength(1);
      expect(hotspots[0]).toMatchObject({ status: "pending", areaId: "run", proposedBy: { kind: "system", id: "ci-watch" }, evidence: urls, title: `Flaky CI pattern TestTimeoutError@5000ms: ${n} likely-flaky runs` });
      expect(hotspots[0]!.body).toContain("Flaky runs do not count as bugs in any area's bug signal.");
    }
    expect((await activity("item.updated")).filter((entry) => entry.detail?.startsWith("hotspot: Flaky CI pattern"))).toHaveLength(1);
  });

  it("writes no hotspot while the run area does not exist, and says why", async () => {
    await withWatch(true, 1);
    reader.finish("1", seedWatch(1), ["26"], timeoutLog("test/core.build.test.ts:1319"));
    await tick(async () => (await activity("ci-watch.no-hotspot")).length > 0);
    expect((await activity("ci-watch.no-hotspot"))[0]!.detail).toContain('the code area "run" does not exist');
    expect((await core.listQueue({ projectId: "ship" })).filter((item) => item.kind === "hotspot")).toEqual([]);
  });

  it("starts one improvement work item on the Nth repeat of a pattern, not before, and no other while it is open", async () => {
    await withWatch(true);
    const improvements = async () => (await core.listWorkItems("ship")).filter((item) => item.source.type === "ci-watch");
    const urls: string[] = [];
    for (let n = 1; n <= 4; n++) {
      urls.push(reader.finish(String(n), seedWatch(n), [n % 2 ? "26" : "22"], timeoutLog(`test/core.concurrency.test.ts:${440 + n}`)));
      await tick(async () => (await watches()).every((watch) => watch.finishedAt !== undefined));
      expect(await improvements(), `after ${n} runs`).toHaveLength(n < 3 ? 0 : 1);
    }
    const [item] = await improvements();
    expect(item!.source).toEqual({ type: "ci-watch", kind: "flaky", runs: urls.slice(0, 3), pattern: "TestTimeoutError@5000ms" });
    expect(item!.intent).toContain("find why it is slow or unstable; raising a time limit or adding retries needs a stated reason");
    for (const url of urls.slice(0, 3)) expect(item!.intent).toContain(url);
    expect(item!.title).toBe("Find why CI fails intermittently: TestTimeoutError@5000ms");
  });

  describe("filing the watch's findings as GitHub issues", () => {
    /** GitHub with issues: records each issue opened, each comment on one and each one closed. */
    class IssueHost extends FakeHost {
      issues: { repo: string; title: string; body: string; labels: string[] }[] = [];
      issueComments: { repo: string; number: number; body: string }[] = [];
      closed: string[] = [];
      refuseIssue?: string;
      async createIssue(repo: string, input: { title: string; body: string; labels?: string[] }) {
        if (this.refuseIssue) throw new ShipyardError("conflict", this.refuseIssue);
        this.issues.push({ repo, title: input.title, body: input.body, labels: input.labels ?? [] });
        const number = 100 + this.issues.length;
        return { number, url: `https://github.com/${repo}/issues/${number}` };
      }
      async commentOnIssue(repo: string, number: number, body: string) {
        this.issueComments.push({ repo, number, body });
      }
      async closeIssue(repo: string, number: number) {
        this.closed.push(`${repo}#${number}`);
      }
    }

    const shapeOnArrival = { enabled: true, budgetUsd: 1 };
    const watchItems = async () => (await core.listWorkItems("ship")).filter((item) => item.source.type === "ci-watch");
    const shapeJobs = async () => (await core.listJobs({ projectId: "ship" })).filter((job) => job.type === "shape");
    const brokenLog = ["22", "26"].map((node) => `check (Node ${node})\tRun\tAssertionError: expected 'bye' to be 'hello'\n ❯ test/greet.test.ts:3:5`).join("\n");

    /** One likely-flaky run of the timeout pattern on a fresh seeded merge, read by one tick. */
    async function flakyRun(n: number, test = `test/core.concurrency.test.ts:${440 + n}`): Promise<string> {
      const url = reader.finish(String(n), seedWatch(n), [n % 2 ? "26" : "22"], timeoutLog(test));
      await tick(async () => (await watches()).every((watch) => watch.finishedAt !== undefined));
      return url;
    }

    it("a flaky pattern reaching flakyRepeats opens one ci-watch issue with the pattern, every run and the intent, linked on its work item, which is shaped", async () => {
      const github = new IssueHost();
      await withWatch(true, undefined, { host: github, automation: { shapeOnArrival } });
      const urls: string[] = [];
      for (let n = 1; n <= 3; n++) urls.push(await flakyRun(n));
      expect(github.issues).toHaveLength(1);
      const [issue] = github.issues;
      expect(issue).toMatchObject({ repo: "acme/ship", title: "Find why CI fails intermittently: TestTimeoutError@5000ms", labels: ["ci-watch"] });
      expect(issue!.body).toContain("TestTimeoutError@5000ms");
      expect(issue!.body).toContain("Intent: find why it is slow or unstable; raising a time limit or adding retries needs a stated reason.");
      for (const [i, url] of urls.entries()) expect(issue!.body).toContain(`- ${url} on ${seedWatch(i + 1).slice(0, 12)} (main)`);
      const [item] = await watchItems();
      expect(item!.source).toEqual({
        type: "ci-watch",
        kind: "flaky",
        runs: urls,
        pattern: "TestTimeoutError@5000ms",
        issue: { repo: "acme/ship", number: 101, url: "https://github.com/acme/ship/issues/101" },
      });
      expect(issue!.body).toContain(`work item \`${item!.id}\``);
      expect((await activity("issue.created"))[0]).toMatchObject({ subject: "acme/ship#101", ref: { type: "work", id: item!.id } });
      await settle();
      expect((await shapeJobs()).map((job) => job.params?.workItemId)).toEqual([item!.id]);

      // The issue is the work item's: no second item for it.
      await expectCode(
        core.createWorkItem("ship", { title: "Again", intent: "", source: { type: "github-issue", repo: "acme/ship", number: 101, url: "https://github.com/acme/ship/issues/101", labels: ["ci-watch"] } }, owner),
        "conflict",
      );
    });

    it("further flaky runs while the item is open add one comment to its issue once there are enough, and create nothing new", async () => {
      const github = new IssueHost();
      await withWatch(true, undefined, { host: github });
      const urls: string[] = [];
      for (let n = 1; n <= 5; n++) urls.push(await flakyRun(n));
      expect(github.issueComments).toEqual([]);
      urls.push(await flakyRun(6));
      expect(github.issues).toHaveLength(1);
      expect(await watchItems()).toHaveLength(1);
      expect(github.issueComments).toHaveLength(1);
      expect(github.issueComments[0]).toMatchObject({ repo: "acme/ship", number: 101 });
      expect(github.issueComments[0]!.body).toContain("3 more CI runs failed with TestTimeoutError@5000ms");
      for (const url of urls.slice(3)) expect(github.issueComments[0]!.body).toContain(url);
      const [item] = await watchItems();
      expect(item!.source.type === "ci-watch" && item!.source.runs).toEqual(urls);
      await flakyRun(7);
      expect(github.issueComments).toHaveLength(1);
    });

    it("a broken run opens one incident and ci-watch issue naming the merged work item and commit; a later red run of that commit comments on it", async () => {
      const github = new IssueHost();
      await withWatch(true, undefined, { host: github });
      const mergedItem = await core.createWorkItem("ship", { title: "Add a greeting", intent: "Say hello" }, owner);
      const commit = seedWatch(1, mergedItem.id);
      const url = reader.finish("1", commit, ["22", "26"], brokenLog);
      // A second run of the commit is still going, so the watch stays open for it.
      reader.finish("2", commit, ["22", "26"], brokenLog);
      reader.runs = reader.runs.map((run) => (run.id === "2" ? { ...run, status: "in_progress", conclusion: "" } : run));
      await tick(async () => (await watches())[0]!.runs.length === 1);
      expect(github.issues).toHaveLength(1);
      const [issue] = github.issues;
      expect(issue!.labels).toEqual(["ci-watch", "incident"]);
      expect(issue!.title).toBe(`Default branch broken after merging ${mergedItem.id} (${commit.slice(0, 12)})`);
      expect(issue!.body).toContain(`merged work item ${mergedItem.id} ("Add a greeting") as \`${commit.slice(0, 12)}\``);
      expect(issue!.body).toContain(url);
      const incidentId = (await watches())[0]!.incidentWorkItemId!;
      const incident = (await core.getWorkItem("ship", incidentId)).item;
      expect(isIncident(incident)).toBe(true);
      expect(incident.source).toMatchObject({ type: "ci-watch", kind: "broken", runs: [url], issue: { repo: "acme/ship", number: 101 } });

      // The later red run of the reported commit: one comment, nothing new.
      const again = reader.finish("2", commit, ["22", "26"], brokenLog);
      await tick(async () => (await watches())[0]!.finishedAt !== undefined);
      expect(github.issueComments).toHaveLength(1);
      expect(github.issueComments[0]).toMatchObject({ repo: "acme/ship", number: 101 });
      expect(github.issueComments[0]!.body).toContain(again);
      expect(github.issues).toHaveLength(1);
      expect(await watchItems()).toHaveLength(1);

      // Incident review starts as today, and its end closes the linked issue.
      await core.startIncidentReview("ship", incident.id, owner);
      expect((await core.getWorkItem("ship", incident.id)).item.status).toBe("incident-review");
      await core.skipIncidentReview("ship", incident.id, { reason: "Seen" }, owner);
      expect(github.closed).toEqual(["acme/ship#101"]);
    });

    it("with watchIssuesForPeople on, a flaky issue also carries the excluded labels and is not shaped; a broken-branch issue never does", async () => {
      const github = new IssueHost();
      await withWatch(true, 1, { host: github, automation: { shapeOnArrival, watchIssuesForPeople: true } });
      expect((await core.getProject("ship")).automation?.watchIssuesForPeople).toBe(true);
      const mergedItem = await core.createWorkItem("ship", { title: "Add a greeting", intent: "Say hello" }, owner);
      await settle();
      reader.finish("9", seedWatch(9, mergedItem.id), ["22", "26"], brokenLog);
      await tick(async () => github.issues.length === 1);
      expect(github.issues[0]!.labels).toEqual(["ci-watch", "incident"]);

      await flakyRun(1);
      expect(github.issues[1]!.labels).toEqual(["ci-watch", "human-needed"]);
      await settle();
      const flaky = (await watchItems()).find((item) => item.source.type === "ci-watch" && item.source.kind === "flaky")!;
      expect((await shapeJobs()).filter((job) => job.params?.workItemId === flaky.id)).toEqual([]);

      // Off is stored as no value; anything but a boolean is refused.
      await core.updateProject("ship", { automation: { watchDefaultBranch: true, watchIssuesForPeople: false } }, owner);
      expect((await core.getProject("ship")).automation?.watchIssuesForPeople).toBeUndefined();
      await expectCode(core.updateProject("ship", { automation: { watchIssuesForPeople: "yes" as unknown as boolean } }, owner), "invalid");
    });

    it("without a write host, in observe mode, or when opening the issue fails, the work item is created as today and ci-watch.no-issue says why", async () => {
      const reasons: string[] = [];
      const check = async (setup: () => Promise<void>, reason: string) => {
        await setup();
        await flakyRun(1);
        const [item] = await watchItems();
        expect(item, reason).toMatchObject({ status: "new", source: { type: "ci-watch", kind: "flaky" } });
        expect(item!.source.type === "ci-watch" && item!.source.issue).toBeUndefined();
        const [line] = await activity("ci-watch.no-issue");
        expect(line).toMatchObject({ subject: item!.id, ref: { type: "work", id: item!.id } });
        reasons.push(line!.detail!);
        await shutdownCore(core);
        fs.rmSync(path.join(yardPath, "projects", "ship", "work"), { recursive: true, force: true });
        fs.rmSync(path.join(yardPath, "projects", "ship", "ci-watch"), { recursive: true, force: true });
      };
      await check(() => withWatch(true, 1), "no write host");
      await check(async () => {
        await withWatch(true, 1, { host: new IssueHost() });
        await core.updateProject("ship", { mode: { storage: "overlay", access: "observe" } }, owner);
      }, "observe mode");
      const failing = new IssueHost();
      failing.refuseIssue = "HTTP 403: Resource not accessible";
      await check(async () => {
        await withWatch(true, 1, { host: failing });
        await core.updateProject("ship", { mode: { storage: "overlay", access: "act" } }, owner);
      }, "createIssue fails");
      expect(failing.issues).toEqual([]);
      expect(reasons[0]).toContain("SHIPYARD_GITHUB_WRITE is off");
      expect(reasons[1]).toContain("observe mode");
      expect(reasons[2]).toContain("HTTP 403: Resource not accessible");
    });

    it("with no GitHub remote, the work item is created as today and ci-watch.no-issue says why", async () => {
      // The watch reads runs only with a GitHub remote: the remote is removed after the read, as a project edit before the lock would.
      const github = new IssueHost();
      await withWatch(true, 1, { host: github });
      reader.finish("1", seedWatch(1), ["26"], timeoutLog("test/core.concurrency.test.ts:441"));
      const listRuns = reader.listRuns.bind(reader);
      reader.listRuns = async (repo, input) => {
        const listed = await listRuns(repo, input);
        const file = path.join(yardPath, "projects", "ship", "project.yaml");
        const project = parseYaml(fs.readFileSync(file, "utf8")) as { repo: Record<string, unknown> };
        delete project.repo.remote;
        fs.writeFileSync(file, stringifyYaml(project));
        return listed;
      };
      await tick(async () => (await activity("ci-watch.no-issue")).length > 0);
      expect((await activity("ci-watch.no-issue"))[0]!.detail).toContain("the project's repo.remote is not a GitHub repository");
      expect(github.issues).toEqual([]);
      expect(await watchItems()).toHaveLength(1);
    });

    it("hides a project secret from the issue's title, body and comments", async () => {
      const github = new IssueHost();
      await withWatch(true, 1, { host: github });
      await core.updateProject("ship", { sandbox: { enabled: true, allowedDomains: [] } }, owner);
      await core.setSecret("ship", { name: "CI_TOKEN", value: "s3cr3t-token-value" }, owner);
      await flakyRun(1, "test/s3cr3t-token-value.test.ts:12");
      await flakyRun(2, "test/s3cr3t-token-value.test.ts:12");
      expect(github.issues).toHaveLength(1);
      expect(github.issueComments).toHaveLength(1);
      expect(JSON.stringify([github.issues, github.issueComments])).not.toContain("s3cr3t-token-value");
    });
  });
});

describe("red runs of the shipyard's own pull requests in the CI watch", () => {
  const RUN_ID = "52660713262";
  const RUN_URL = `https://github.com/acme/ship/actions/runs/${RUN_ID}`;
  const red: GithubCheck = { name: "check (Node 26)", state: "failed", url: `${RUN_URL}/job/1` };
  const green: GithubCheck = { name: "check (Node 26)", state: "passed", url: `${RUN_URL}/job/1` };
  const timeout = (node: string, test: string) => `check (Node ${node})\tRun the tests\t FAIL  ${test.replace(/:\d+$/, "")} > slow\ncheck (Node ${node})\tRun the tests\tTestTimeoutError: Test timed out in 5000ms.\n ❯ ${test}:3`;

  /** GitHub with checks on the pull request, read as the merge gate does. */
  class ChecksHost extends FakeHost {
    checks: (head: string) => GithubCheck[] = () => [];
    log: string | undefined;
    async getChecks(pr: PullRequestRef) {
      const head = this.remote.get(this.prs.get(pr.number)!.head)!;
      return { headCommit: head, checks: structuredClone(this.checks(head)) };
    }
    async failedLog() {
      return this.log;
    }
  }

  /** GitHub's CI runs, as the core reads them: `reads` lists every call. */
  class Runs implements GithubReader {
    runs: GithubRun[] = [];
    details = new Map<string, GithubRunDetail>();
    reads: string[] = [];
    async listRuns(_repo: string, input: { branch?: string }) {
      this.reads.push(`list ${input.branch}`);
      return structuredClone(this.runs);
    }
    async getRun(_repo: string, runId: string) {
      this.reads.push(`get ${runId}`);
      return structuredClone(this.details.get(runId)!);
    }
    async listPullRequests(): Promise<never> {
      throw new Error("not read");
    }
    async getPullRequest(): Promise<never> {
      throw new Error("not read");
    }
    async listIssues(): Promise<never> {
      throw new Error("not read");
    }
    async listCommits(): Promise<never> {
      throw new Error("not read");
    }
    /** A finished run of the Node 22 and 26 matrix on `branch`; `failed` names the jobs that failed. */
    finish(id: string, branch: string, commit: string, failed: ("22" | "26")[], log = ""): void {
      const url = `https://github.com/acme/ship/actions/runs/${id}`;
      const run: GithubRun = { id, workflow: "CI", title: "CI", branch, event: "pull_request", status: "completed", conclusion: failed.length ? "failure" : "success", commit, createdAt: "2026-12-30T10:00:00.000Z", url };
      this.runs = [...this.runs.filter((entry) => entry.id !== id), run];
      const jobs = (["22", "26"] as const).map((node) => ({ name: `check (Node ${node})`, status: "completed", conclusion: failed.includes(node) ? "failure" : "success", startedAt: run.createdAt, completedAt: run.createdAt, url: `${url}/job/${node}`, steps: [] }));
      this.details.set(id, { ...run, jobs, ...(failed.length ? { failedLog: log } : {}) });
    }
  }

  let gh: ChecksHost;
  let runs: Runs;

  async function withPrWatch(): Promise<void> {
    await shutdownCore(core);
    gh = new ChecksHost();
    gh.remote.set("main", git(["rev-parse", "main"]));
    host = gh;
    runs = new Runs();
    core = await createCore({ yardPath, worker: fakeWorker, handlers: allHandlers, changeHost: gh, githubReader: runs, now: () => new Date(Date.UTC(2026, 11, 30, 12)) });
    await core.updateProject("ship", { repo: { path: repoPath, remote: "https://github.com/acme/ship.git", defaultBranch: "main" }, automation: { watchDefaultBranch: true } }, owner);
  }

  afterEach(async () => {
    await shutdownCore(core);
  });

  /** The pull request's first head is red with run `RUN_ID`, as `failed` says; later heads are green. */
  function redOnFirstHead(workItemId: string, failed: ("22" | "26")[], log: string): void {
    let first: string | undefined;
    gh.checks = (head) => {
      first ??= head;
      if (head !== first) return [green];
      if (!runs.details.has(RUN_ID)) runs.finish(RUN_ID, `shipyard/${workItemId}`, head, failed, log);
      return [red];
    };
  }

  const watches = () => core.listCiWatches("ship");
  const activity = async (action: string) => (await core.listActivity({ projectId: "ship", limit: 500 })).filter((entry) => entry.action === action);

  it("records a PR run with one matrix job timed out and one passed as likely flaky, with source pr, its number and work item", async () => {
    await withPrWatch();
    const workItemId = await readyWork(["docs"]);
    redOnFirstHead(workItemId, ["26"], timeout("26", "test/core.concurrency.test.ts:442"));
    await build(workItemId, { "docs/readme.md": "# Better\n" });
    expect(await status(workItemId)).toBe("done");
    // The merge's own after-merge record has no runs yet.
    const stored = (await watches()).filter((watch) => watch.pr !== undefined);
    expect(stored).toHaveLength(1);
    expect(stored[0]).toMatchObject({ projectId: "ship", pr: 1, runs: [{ id: RUN_ID, url: RUN_URL, class: "flaky", failedJobs: ["check (Node 26)"], signature: { key: "TestTimeoutError@5000ms" }, source: { type: "pr", pr: 1, workItemId } }] });
    expect(stored[0]!.workItemId).toBeUndefined();
    expect(stored[0]!.finishedAt).toBeDefined();
    expect(stored[0]!.runs[0]!.evidence[0]).toBe("only 1 of 2 jobs failed (check (Node 26)); passed: check (Node 22)");
    const [line] = await activity("ci-watch.red");
    expect(line).toMatchObject({ subject: workItemId, ref: { type: "work", id: workItemId } });
    expect(line!.detail).toContain(`likely flaky (TestTimeoutError@5000ms): ${RUN_URL} on ${stored[0]!.commit.slice(0, 12)} (pr #1, work item ${workItemId})`);
    // Its own branch is read once, never the default branch.
    expect(runs.reads).toEqual([`list shipyard/${workItemId}`, `get ${RUN_ID}`]);
  });

  it("stores nothing for a PR run where every job timed out and no other run of its head commit passed", async () => {
    await withPrWatch();
    const workItemId = await readyWork(["docs"]);
    const log = [timeout("22", "test/core.hang.test.ts:40"), timeout("26", "test/core.hang.test.ts:40")].join("\n");
    redOnFirstHead(workItemId, ["22", "26"], log);
    await build(workItemId, { "docs/readme.md": "# Better\n" });
    expect(runs.reads).toEqual([`list shipyard/${workItemId}`, `get ${RUN_ID}`]);
    expect((await watches()).flatMap((watch) => watch.runs)).toEqual([]);
    expect(await activity("ci-watch.red")).toEqual([]);
    expect((await core.listWorkItems("ship")).filter((item) => item.source.type === "ci-watch")).toEqual([]);
  });

  it("counts a PR run whose head commit passed in another run, even with every job failed", async () => {
    await withPrWatch();
    const workItemId = await readyWork(["docs"]);
    const log = [timeout("22", "test/core.hang.test.ts:40"), timeout("26", "test/core.hang.test.ts:40")].join("\n");
    redOnFirstHead(workItemId, ["22", "26"], log);
    const checks = gh.checks;
    gh.checks = (head) => {
      const read = checks(head);
      if (!runs.runs.some((run) => run.id === "2")) runs.finish("2", `shipyard/${workItemId}`, head, []);
      return read;
    };
    await build(workItemId, { "docs/readme.md": "# Better\n" });
    const [run] = (await watches()).flatMap((watch) => watch.runs);
    expect(run).toMatchObject({ id: RUN_ID, class: "flaky", source: { type: "pr", pr: 1, workItemId } });
    expect(run!.evidence[0]).toBe("the same commit passed in another run: https://github.com/acme/ship/actions/runs/2");
  });

  it("reads the same PR run once when its failed check is read again, and stores it once", async () => {
    await withPrWatch();
    // Always red with the same run: read at every round until the change escalates.
    gh.checks = (head) => {
      if (!runs.details.has(RUN_ID)) runs.finish(RUN_ID, `shipyard/${workItemId}`, head, ["26"], timeout("26", "test/core.concurrency.test.ts:442"));
      return [red];
    };
    reviewOf = (round) => (round === 1 ? fail : pass);
    const workItemId = await readyWork(["docs"]);
    const { change } = await build(workItemId, { "docs/readme.md": "# Better\n" });
    expect(change!.escalated).toBeDefined();
    expect(runs.reads.filter((read) => read === `get ${RUN_ID}`)).toHaveLength(1);
    expect((await watches()).flatMap((watch) => watch.runs).map((run) => run.id)).toEqual([RUN_ID]);
    expect(await activity("ci-watch.red")).toHaveLength(1);
  });

  it("a pattern reaching flakyRepeats through main and PR runs gives one hotspot in the run area and one improvement item, naming each run's source", async () => {
    await withPrWatch();
    await area("run", ["src/run"], 2);
    const signature = { key: "TestTimeoutError@5000ms", errorType: "TestTimeoutError", limitMs: 5000, tests: ["test/core.concurrency.test.ts:419"] };
    for (const [n, id] of [[1, "52654249456"], [2, "52667380949"]] as const) {
      const commit = String(n).repeat(40);
      const main = { id, url: `https://github.com/acme/ship/actions/runs/${id}`, workflow: "CI", commit, at: `2026-12-30T0${n}:00:00.000Z`, conclusion: "failure", failedJobs: ["check (Node 26)"], class: "flaky", evidence: [], signature };
      write(yardPath, `projects/ship/ci-watch/${commit}.yaml`, stringifyYaml({ projectId: "ship", workItemId: `w-old-${n}`, commit, mergedAt: main.at, runs: [main], finishedAt: main.at }));
    }
    const workItemId = await readyWork(["docs"]);
    redOnFirstHead(workItemId, ["26"], timeout("26", "test/core.concurrency.test.ts:442"));
    await build(workItemId, { "docs/readme.md": "# Better\n" });

    const hotspots = (await core.listQueue({ projectId: "ship" })).filter((item) => item.kind === "hotspot");
    expect(hotspots).toHaveLength(1);
    expect(hotspots[0]).toMatchObject({ status: "pending", areaId: "run", title: "Flaky CI pattern TestTimeoutError@5000ms: 3 likely-flaky runs" });
    expect(hotspots[0]!.evidence).toEqual(["https://github.com/acme/ship/actions/runs/52654249456", "https://github.com/acme/ship/actions/runs/52667380949", RUN_URL]);
    const improvements = (await core.listWorkItems("ship")).filter((item) => item.source.type === "ci-watch");
    expect(improvements).toHaveLength(1);
    for (const text of [hotspots[0]!.body, improvements[0]!.intent]) {
      expect(text).not.toContain("default branch");
      expect(text).toContain(`52654249456 on ${"1".repeat(12)} (main)`);
      expect(text).toContain(`52667380949 on ${"2".repeat(12)} (main)`);
      expect(text).toContain(`${RUN_URL} on `);
      expect(text).toContain(`(pr #1, work item ${workItemId})`);
    }
  });

  it("an accept over a red check records the PR's flaky run, and the card names the pattern it now matches", async () => {
    await withPrWatch();
    gh.checks = (head) => {
      if (!runs.details.has(RUN_ID)) runs.finish(RUN_ID, `shipyard/${workItemId}`, head, ["26"], timeout("26", "test/core.concurrency.test.ts:442"));
      return [red];
    };
    gh.log = timeout("26", "test/core.concurrency.test.ts:442");
    const workItemId = await readyWork(["app"]);
    const { item } = await build(workItemId, { "src/hello.ts": "x\n" });
    expect(item).toMatchObject({ status: "pending", tier: 2 });
    // Tier 2: the merge gate did not read checks, so nothing is read before the accept.
    expect(runs.reads).toEqual([]);
    await core.decideQueueItem("ship", item!.id, { decision: "accept", confirmChecks: true }, owner);
    expect((await watches()).flatMap((watch) => watch.runs)).toMatchObject([{ id: RUN_ID, class: "flaky", source: { type: "pr", pr: 1, workItemId } }]);
    expect((await changeOf(workItemId)).card!.attention).toContain("Accepted on a red check (`check (Node 26)`): red check matches known flaky pattern TestTimeoutError@5000ms.");
  });

  it("reads no PR runs for a change without a pull request the shipyard opened", async () => {
    await shutdownCore(core);
    runs = new Runs();
    core = await createCore({ yardPath, worker: fakeWorker, handlers: allHandlers, githubReader: runs });
    await core.updateProject("ship", { repo: { path: repoPath, remote: "https://github.com/acme/ship.git", defaultBranch: "main" }, automation: { watchDefaultBranch: true } }, owner);
    const workItemId = await readyWork(["app"]);
    const { item, change } = await build(workItemId, { "src/hello.ts": "x\n" });
    expect(change!.pr).toBeUndefined();
    await core.decideQueueItem("ship", item!.id, { decision: "accept", confirmChecks: true }, owner);
    expect(runs.reads).toEqual([]);
    expect((await watches()).flatMap((watch) => watch.runs)).toEqual([]);
  });

  it("reads no PR runs with the watch switch off", async () => {
    await withPrWatch();
    await core.updateProject("ship", { automation: { watchDefaultBranch: false } }, owner);
    const workItemId = await readyWork(["docs"]);
    redOnFirstHead(workItemId, ["26"], timeout("26", "test/core.concurrency.test.ts:442"));
    await build(workItemId, { "docs/readme.md": "# Better\n" });
    expect(runs.reads).toEqual([]);
    expect(await watches()).toEqual([]);
  });
});

describe("a build whose checks still fail after its repair rounds", () => {
  const ERROR_LINE = "[E] greets: expected 'bye' to be 'hello' (test/greet.test.ts:3)";
  const noise = Array.from({ length: 120 }, (_, n) => `console.log: browser noise line ${n} ${"·".repeat(30)}`).join("\n");
  const failingOutput = `Running 410 tests\n${ERROR_LINE}\n    at test/greet.test.ts:3:5\n${noise}\n1 failed: greets\n`;
  /** Whether `npm test` passes; while it fails it prints the error line, then more than 4,000 characters of noise. */
  let checkPasses: boolean;
  /** Set to make the runner wait for the job to be cancelled. */
  let waitForCancel: boolean;
  let runnerCalled: boolean;
  let tasks: WorkerTask[];
  let costPerRun: number;
  /** Printed before the failing output, as a check that echoes a secret would. */
  let leaked: string;

  const runner: CommandRunner = {
    async run(command, _cwd, options) {
      runnerCalled = true;
      if (waitForCancel) {
        await new Promise<void>((resolve) => (options.signal.aborted ? resolve() : options.signal.addEventListener("abort", () => resolve(), { once: true })));
      }
      if (checkPasses) return { command, ok: true, exitCode: 0, durationMs: 1, outputTail: "ok\n", output: "ok\n" };
      const output = `${leaked}${failingOutput}`;
      return { command, ok: false, exitCode: 1, durationMs: 1, outputTail: output.slice(-4000), output };
    },
  };
  const buildOutput = { summary: "Added the greeting.", criteria: [{ criterion: "It greets", met: true, how: "src/greet.ts" }], notes: [] };
  const worker = createFakeWorker((task) => {
    tasks.push(task);
    // Each run writes something new, so every round makes a commit.
    write(task.cwd, "src/greet.ts", `export const greet = "bye ${tasks.length}";\n`);
    return { output: buildOutput, costUsd: costPerRun };
  });
  const realBuild = createBuildHandler({ runner, isIgnored: () => false });

  beforeEach(async (context) => {
    checkPasses = false;
    waitForCancel = false;
    runnerCalled = false;
    tasks = [];
    costPerRun = 0.01;
    leaked = "";
    await shutdownCore(core);
    core = await createCore({ yardPath, worker, handlers: [realBuild, ...allHandlers.filter((handler) => handler.type !== "build")] });
    await core.updateProject("ship", { build: { setup: [], checks: ["npm test"] } }, owner);
    startWaitClock(context);
  });

  const runBuild = async (workItemId: string, budgetUsd = 5): Promise<Job> => {
    const started = await start({ projectId: "ship", type: "build", budgetUsd, params: { workItemId } });
    const job = await waitForJob(started.id);
    await settle();
    return job;
  };

  it("gives the repair agent the error line inside the untrusted wrapper, and keeps the whole output in a file", async () => {
    const workItemId = await readyWork();
    const job = await runBuild(workItemId);
    expect(job.status).toBe("failed");
    expect(tasks).toHaveLength(1 + 2);
    const repair = tasks[1]!.instructions;
    const at = repair.indexOf(ERROR_LINE);
    expect(at).toBeGreaterThan(-1);
    const opened = repair.lastIndexOf("<<<OUTPUT ", at);
    expect(opened).toBeGreaterThan(-1);
    const closed = repair.indexOf(">>>", at);
    // No block closes between the opening marker and the error line, and the next close is that block's.
    expect(repair.slice(opened, at)).not.toContain(">>>");
    expect(repair.slice(at, closed + 3)).toMatch(/OUTPUT [0-9a-f]+>>>$/);
    // The tail alone would not have it: the error is more than 4,000 characters from the end.
    expect(failingOutput.slice(-4000)).not.toContain(ERROR_LINE);

    // The whole output is kept under .state/jobs, recorded on the job, and readable by the owner.
    expect(job.outputs?.length).toBeGreaterThanOrEqual(1);
    const first = job.outputs![0]!;
    expect(first).toEqual({ command: "npm test", file: `${job.id}.output-1.txt` });
    expect(fs.readFileSync(path.join(yardPath, ".state", "jobs", first.file), "utf8")).toBe(failingOutput);
    expect(await core.getJobOutput(job.id, 0)).toEqual({ available: true, command: "npm test", file: first.file, text: failingOutput });
    await expectCode(core.getJobOutput(job.id, 99), "not_found");
    // Never committed to the yard.
    expect(execFileSync("git", ["ls-files", ".state"], { cwd: yardPath }).toString()).toBe("");

    // The repair agent may read a staged copy, named in its instructions, outside every checkout.
    const roots = tasks[1]!.readRoots ?? [];
    expect(roots).toHaveLength(1);
    expect(roots[0]!.startsWith(os.tmpdir())).toBe(true);
    expect(repair).toContain(path.join(roots[0]!, first.file));
    expect(repair).toContain("search it with Grep for the failing test's name");
    expect(tasks[0]!.readRoots).toBeUndefined();
    // The staged folder is gone once the job ended.
    expect(fs.existsSync(roots[0]!)).toBe(false);
  });

  it("keeps the branch with the agent's commits, and records it on the work item", async () => {
    const workItemId = await readyWork();
    const job = await runBuild(workItemId);
    const { item } = await core.getWorkItem("ship", workItemId);
    expect(item.status).toBe("ready");
    const branch = `shipyard/${workItemId}-failed`;
    expect(item.failedBuild).toMatchObject({ branch, command: "npm test", jobId: job.id, files: ["src/greet.ts"] });
    expect(item.failedBuild!.commit).toBe(git(["rev-parse", branch]));
    expect(item.failedBuild!.excerpt).toContain(ERROR_LINE);
    expect(item.failedBuild!.outputFile).toBe(job.outputs!.at(-1)!.file);
    const log = git(["log", "--format=%s", `main..${branch}`]);
    expect(log).toContain("Repair after failing checks (round 2)");
    expect(log).toContain("Add a greeting");
    expect(git(["show", `${branch}:src/greet.ts`])).toContain("bye 3");
    // The build's own branch and worktree are gone.
    expect(branches()).not.toContain(`shipyard/${workItemId}\n`);
    expect(branches().trim()).toBe(branch);
    expect(fs.existsSync(worktreeOf(workItemId))).toBe(false);
  });

  it("hides a secret the failing check printed from the record committed to the yard", async () => {
    const value = "s3cr3t-value-123";
    // The same runner stands in for the sandboxed one, which secrets need.
    const sandboxedBuild = createBuildHandler({ runner, sandboxedRunner: () => runner, sandboxUnavailable: () => undefined, isIgnored: () => false });
    await shutdownCore(core);
    core = await createCore({ yardPath, worker, handlers: [sandboxedBuild, ...allHandlers.filter((handler) => handler.type !== "build")] });
    await core.updateProject("ship", { sandbox: { enabled: true, allowedDomains: [] } }, owner);
    await core.setSecret("ship", { name: "API_TOKEN", value }, owner);
    leaked = `token is ${value}\n`;
    const workItemId = await readyWork();
    await runBuild(workItemId);
    const { item } = await core.getWorkItem("ship", workItemId);
    expect(item.failedBuild?.excerpt).toContain("token is [secret API_TOKEN]");
    expect(item.failedBuild?.excerpt).toContain(ERROR_LINE);
    expect(JSON.stringify(item)).not.toContain(value);
    expect(execFileSync("git", ["log", "-p", "--all"], { cwd: yardPath }).toString()).not.toContain(value);
  });

  it("tells the next build what failed, starts it from the default branch, and removes the failed branch once it proposes a change", async () => {
    const workItemId = await readyWork();
    await runBuild(workItemId);
    const branch = `shipyard/${workItemId}-failed`;
    tasks = [];
    checkPasses = true;
    let startedClean: boolean | undefined;
    const before = worker.run;
    worker.run = async (task) => {
      startedClean ??= !fs.existsSync(path.join(task.cwd, "src/greet.ts"));
      return before(task);
    };
    try {
      await runBuild(workItemId);
    } finally {
      worker.run = before;
    }
    const instructions = tasks[0]!.instructions;
    expect(instructions).toContain("## The last build failed its checks");
    expect(instructions).toContain("`npm test`");
    expect(instructions).toContain(`\`${branch}\``);
    expect(instructions).toContain(ERROR_LINE);
    expect(instructions).toContain("- `src/greet.ts`");
    expect(startedClean).toBe(true);
    const { item, change } = await core.getWorkItem("ship", workItemId);
    expect(change?.baseCommit).toBe(git(["rev-parse", "main"]));
    expect(item.failedBuild).toBeUndefined();
    expect(branches()).not.toContain(branch);
  });

  it("is removed when the work item is dropped, and by the owner only", async () => {
    const dropped = await readyWork();
    await runBuild(dropped);
    expect(branches()).toContain(`shipyard/${dropped}-failed`);
    await core.dropWorkItem("ship", dropped, { reason: "not needed" }, owner);
    expect(branches()).not.toContain(`shipyard/${dropped}-failed`);
    expect((await core.getWorkItem("ship", dropped)).item.failedBuild).toBeUndefined();

    const removed = await readyWork();
    await runBuild(removed);
    await expectCode(core.removeFailedBuild("ship", removed, agent), "forbidden");
    expect(branches()).toContain(`shipyard/${removed}-failed`);
    const item = await core.removeFailedBuild("ship", removed, owner);
    expect(item.failedBuild).toBeUndefined();
    expect(branches()).not.toContain(`shipyard/${removed}-failed`);
    expect((await core.getWorkItem("ship", removed)).item.failedBuild).toBeUndefined();
    await expectCode(core.removeFailedBuild("ship", removed, owner), "conflict");
  });

  it("a budget-stopped build still removes its branch and returns the item to ready", async () => {
    const workItemId = await readyWork();
    costPerRun = 1;
    const job = await runBuild(workItemId, 1);
    expect(job.status).toBe("stopped-budget");
    const { item } = await core.getWorkItem("ship", workItemId);
    expect(item.status).toBe("ready");
    expect(item.failedBuild).toBeUndefined();
    expect(branches()).toBe("");
  });

  it("a cancelled build still removes its branch and returns the item to ready", async () => {
    const workItemId = await readyWork();
    waitForCancel = true;
    const started = await start({ projectId: "ship", type: "build", budgetUsd: 5, params: { workItemId } });
    for (let i = 0; i < 1000 && !runnerCalled; i++) await new Promise((resolve) => setTimeout(resolve, 10));
    await core.cancelJob(started.id, owner);
    const job = await waitForJob(started.id);
    await settle();
    expect(job.status).toBe("cancelled");
    // The job reads as cancelled at once; the build's cleanup follows when its handler returns.
    for (let i = 0; i < 1000 && (await status(workItemId)) === "building"; i++) await new Promise((resolve) => setTimeout(resolve, 10));
    const { item } = await core.getWorkItem("ship", workItemId);
    expect(item.status).toBe("ready");
    expect(item.failedBuild).toBeUndefined();
    expect(branches()).toBe("");
  });
});
