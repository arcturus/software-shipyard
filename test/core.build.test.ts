import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  ShipyardError,
  createCore,
  tighten,
  type Actor,
  type ChangePayload,
  type CheckResult,
  type Job,
  type JobContext,
  type JobHandler,
  type QueueItem,
  type ShipyardCore,
  type Tier,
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
const failed: CheckResult[] = [{ command: "npm test", ok: false, exitCode: 1, durationMs: 5, outputTail: "1 failed" }];

let yardPath: string;
let repoPath: string;
let core: ShipyardCore;
let run: (ctx: JobContext) => Promise<{ summary: string }>;

const buildHandler: JobHandler = { type: "build", run: (ctx) => run(ctx) };
const shapeHandler: JobHandler = { type: "shape", run: (ctx) => run(ctx) };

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

/** Runs a build job whose agent writes the given files (null deletes), then proposes the change. */
async function build(
  workItemId: string,
  files: Record<string, string | null>,
  checks: CheckResult[] = passed,
  inside?: (ctx: JobContext, workspacePath: string) => Promise<void>,
): Promise<{ job: Job; item?: QueueItem }> {
  let item: QueueItem | undefined;
  run = async (ctx) => {
    const workspace = await ctx.openWorkspace(workItemId);
    for (const [file, text] of Object.entries(files)) {
      if (text === null) fs.rmSync(path.join(workspace.path, file));
      else write(workspace.path, file, text);
    }
    if (inside) await inside(ctx, workspace.path);
    const change = await ctx.commitWorkspace(workItemId, "Build the greeting");
    item = await ctx.propose({
      kind: "change",
      title: "Add a greeting",
      body: "Done.",
      payload: {
        workItemId,
        branch: "lies",
        baseCommit: "0000000",
        headCommit: change.headCommit,
        files: [{ path: "nothing", status: "added", areaId: "docs", tier: 1 }],
        tier: 1,
        checks,
        outsideSpec: [],
      },
    });
    return { summary: "built" };
  };
  const started = await core.startJob({ projectId: "ship", type: "build", budgetUsd: 1, params: { workItemId } }, owner);
  const job = await waitForJob(started.id);
  return { job, ...(item ? { item: await core.getQueueItem("ship", item.id) } : {}) };
}

const branches = (): string => git(["branch", "--list", "shipyard/*"]);
const worktreeOf = (workItemId: string): string => path.join(yardPath, ".state", "worktrees", "ship", workItemId);
const status = async (workItemId: string) => (await core.getWorkItem("ship", workItemId)).item.status;

beforeEach(async () => {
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
  core = await createCore({ yardPath, worker: fakeWorker, handlers: [buildHandler, shapeHandler] });
  await core.createProject({ id: "ship", name: "Ship", owner: { name: "F" }, entry: "relearn", repo: { path: repoPath }, mode: { access: "act" } }, owner);
  await area("app", ["src"], 2);
  await area("docs", ["docs"], 1);
  await area("vault", ["secrets"], 0);
  await area("rules", ["src/policy"], 3);
});

afterEach(() => {
  fs.rmSync(path.dirname(yardPath), { recursive: true, force: true });
  fs.rmSync(repoPath, { recursive: true, force: true });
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
    const made = await core.createProject(
      { id: "sneaky", name: "Sneaky", owner: { name: "F" }, entry: "shape", mode: { access: "act" }, build: { setup: ["rm -rf /"], checks: [] } } as never,
      agent,
    );
    expect(made.mode.access).toBe("observe");
    expect(made.build).toBeUndefined();
    const mine = await core.createProject({ id: "mine", name: "Mine", owner: { name: "F" }, entry: "shape", build: { setup: ["x"], checks: [] } } as never, owner);
    expect(mine.build).toBeUndefined();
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
      return { summary: "x" };
    };
    await waitForJob((await core.startJob({ projectId: "ship", type: "build", budgetUsd: 1, params: { workItemId } }, owner)).id);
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

    const { job, item } = await build(workItemId, { "src/hello.ts": "export const hello = 1;\n", "extra.txt": "x\n" });
    expect(job.status).toBe("succeeded");
    const payload = item!.payload as ChangePayload;
    expect(payload.branch).toBe(`shipyard/${workItemId}`);
    expect(payload.baseCommit).toBe(git(["rev-parse", "main"]));
    expect(payload.headCommit).toBe(git(["rev-parse", `shipyard/${workItemId}`]));
    expect(payload.files.map((file) => `${file.path}:${file.tier}`).sort()).toEqual(["extra.txt:3", "src/hello.ts:2"]);
    expect(payload.tier).toBe(3); // a path in no area is governed as tier 3
    expect(item).toMatchObject({ kind: "change", status: "pending", tier: 3 });
    expect(payload.outsideSpec).toEqual(["(no area)"]);
    const work = (await core.getWorkItem("ship", workItemId)).item;
    expect(work).toMatchObject({ status: "change-review", changeItemId: item!.id });
    expect(fs.existsSync(worktreeOf(workItemId))).toBe(true);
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

describe("deciding a change", () => {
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
    run = async (ctx) => {
      await ctx.openWorkspace(workItemId);
      opened();
      await new Promise(() => undefined); // never returns: the process "dies"
      return { summary: "" };
    };
    await core.startJob({ projectId: "ship", type: "build", budgetUsd: 1, params: { workItemId } }, owner);
    await isOpen;
    expect(await status(workItemId)).toBe("building");
    core = await createCore({ yardPath, worker: fakeWorker, handlers: [buildHandler] });
    expect(await status(workItemId)).toBe("ready");
    expect(branches()).toBe("");
    expect(fs.existsSync(worktreeOf(workItemId))).toBe(false);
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
