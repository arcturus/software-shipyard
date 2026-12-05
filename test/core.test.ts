import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  BudgetStop,
  ShipyardError,
  createCore,
  tighten,
  type Actor,
  type Job,
  type JobContext,
  type JobHandler,
  type ShipyardCore,
  type Worker,
} from "../src/core/index.js";

const owner: Actor = { kind: "human", id: "owner", via: "web" };
const agent: Actor = { kind: "agent", id: "local-agent", via: "mcp" };
const system: Actor = { kind: "system", id: "relearn-map", via: "job" };

const fakeWorker: Worker = {
  name: "fake",
  async run() {
    return { output: {}, costUsd: 0, stoppedForBudget: false };
  },
};

let yardPath: string;
let repoPath: string;
let run: (ctx: JobContext) => Promise<{ summary: string }>;
let core: ShipyardCore;

const handler: JobHandler = { type: "relearn-map", run: (ctx) => run(ctx) };

function open(): Promise<ShipyardCore> {
  return createCore({ yardPath, worker: fakeWorker, handlers: [handler] });
}

function commitCount(): number {
  try {
    return Number(execFileSync("git", ["rev-list", "--count", "HEAD"], { cwd: yardPath, stdio: ["ignore", "pipe", "ignore"] }).toString().trim());
  } catch {
    return 0;
  }
}

function lastCommit(): string {
  return execFileSync("git", ["log", "-1", "--format=%an|%s"], { cwd: yardPath }).toString().trim();
}

function activityCount(): number {
  const file = path.join(yardPath, "activity.jsonl");
  return fs.existsSync(file) ? fs.readFileSync(file, "utf8").trim().split("\n").filter(Boolean).length : 0;
}

async function expectCode(promise: Promise<unknown>, code: string): Promise<void> {
  const error = await promise.then(
    () => undefined,
    (caught: unknown) => caught,
  );
  expect(error).toBeInstanceOf(ShipyardError);
  expect((error as ShipyardError).code).toBe(code);
}

async function makeProject(id = "mike"): Promise<void> {
  await core.createProject({ id, name: "Mike", owner: { name: "Francisco" }, entry: "relearn", repo: { path: repoPath } }, owner);
}

async function waitForJob(jobId: string): Promise<Job> {
  for (let i = 0; i < 400; i++) {
    const job = await core.getJob(jobId);
    if (!["queued", "running"].includes(job.status)) return job;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("job did not finish");
}

beforeEach(async () => {
  yardPath = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "shipyard-yard-")), "yard");
  repoPath = fs.mkdtempSync(path.join(os.tmpdir(), "shipyard-repo-"));
  run = async () => ({ summary: "done" });
  core = await open();
});

afterEach(() => {
  fs.rmSync(path.dirname(yardPath), { recursive: true, force: true });
  fs.rmSync(repoPath, { recursive: true, force: true });
});

describe("yard", () => {
  it("creates the folder, the .gitignore and the git repository", () => {
    expect(fs.existsSync(path.join(yardPath, ".git"))).toBe(true);
    expect(fs.readFileSync(path.join(yardPath, ".gitignore"), "utf8")).toContain(".state/");
  });
});

describe("projects", () => {
  it("creates a project with defaults and a starting policy", async () => {
    const project = await core.createProject({ id: "mike", name: "Mike", owner: { name: "Francisco" }, entry: "relearn" }, owner);
    expect(project.mode).toEqual({ storage: "overlay", access: "observe" });
    expect(project.createdBy).toEqual(owner);
    expect(fs.existsSync(path.join(yardPath, "projects/mike/project.yaml"))).toBe(true);

    const policy = await core.getPolicy("mike");
    expect(policy.codeAreas).toEqual([]);
    expect(policy.knowledgeAreas.find((area) => area.kind === "decision")).toMatchObject({ tierInEffect: 3, cap: 2 });
    expect(policy.knowledgeAreas.find((area) => area.kind === "system-map")).toMatchObject({ tierInEffect: 2, cap: 1 });

    expect(await core.listProjects()).toHaveLength(1);
    expect((await core.getProject("mike")).name).toBe("Mike");
  });

  it("refuses duplicate and invalid ids, and missing owners", async () => {
    await makeProject();
    await expectCode(core.createProject({ id: "mike", name: "Again", owner: { name: "F" }, entry: "shape" }, owner), "conflict");
    for (const id of ["Mike", "a", "-bad", "has space", "../etc"]) {
      await expectCode(core.createProject({ id, name: "X", owner: { name: "F" }, entry: "shape" }, owner), "invalid");
    }
    await expectCode(core.createProject({ id: "other", name: "X", owner: { name: " " }, entry: "shape" }, owner), "invalid");
    await expectCode(core.getProject("nope"), "not_found");
  });
});

describe("proposing", () => {
  beforeEach(() => makeProject());

  it("sets the tier from the kind", async () => {
    const tiers: Record<string, number> = {};
    tiers["system-map"] = (await core.propose("mike", { kind: "system-map", title: "Backend", body: "b" }, system)).tier;
    tiers.decision = (await core.propose("mike", { kind: "decision", title: "Use SSE", body: "b" }, system)).tier;
    tiers.incident = (await core.propose("mike", { kind: "incident", title: "Outage", body: "b" }, system)).tier;
    tiers.drift = (await core.propose("mike", { kind: "drift", title: "README says GPT-4", body: "b" }, system)).tier;
    tiers.budget = (await core.propose("mike", { kind: "budget", title: "Budget", body: "b" }, system)).tier;
    tiers.area = (
      await core.propose("mike", { kind: "area", title: "Billing", body: "b", payload: { id: "billing", name: "Billing", paths: ["backend/src/Billing"], description: "Stripe" } }, system)
    ).tier;
    expect(tiers).toEqual({ "system-map": 2, decision: 3, incident: 3, drift: 2, budget: 2, area: 3 });
  });

  it("stores a pending item with anchor, proposer and body, newest first in the queue", async () => {
    const first = await core.propose("mike", { kind: "system-map", title: "First", body: "Body one\n\n" , evidence: ["README.md"], anchor: { commit: "abc123" } }, system);
    const second = await core.propose("mike", { kind: "hotspot", title: "Second", body: "Body two" }, agent);
    expect(first.status).toBe("pending");
    expect(first.anchor.commit).toBe("abc123");
    expect(first.anchor.date).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(first.id).toMatch(/^q-\d{8}-[a-z0-9]{6}$/);

    const read = await core.getQueueItem("mike", first.id);
    expect(read).toEqual(first);
    expect(read.body).toBe("Body one");

    const all = await core.listQueue();
    expect(all.map((item) => item.id).sort()).toEqual([first.id, second.id].sort());
    expect(await core.listQueue({ projectId: "mike", kind: "hotspot" })).toHaveLength(1);
    expect(await core.listQueue({ status: "accepted" })).toHaveLength(0);
  });

  it("refuses bad input", async () => {
    await expectCode(core.propose("mike", { kind: "nonsense" as never, title: "x", body: "b" }, system), "invalid");
    await expectCode(core.propose("mike", { kind: "decision", title: " ", body: "b" }, system), "invalid");
    await expectCode(core.propose("mike", { kind: "area", title: "No payload", body: "b" }, system), "invalid");
    await expectCode(core.propose("nope", { kind: "decision", title: "x", body: "b" }, system), "not_found");
    await expectCode(core.getQueueItem("mike", "q-00000000-zzzzzz"), "not_found");
  });
});

describe("deciding", () => {
  beforeEach(() => makeProject());

  it("follows the permission matrix", async () => {
    const tier2 = await core.propose("mike", { kind: "system-map", title: "Backend", body: "b" }, system);
    const tier3 = await core.propose("mike", { kind: "decision", title: "Use SSE", body: "b" }, system);
    const policyItem = await core.propose("mike", { kind: "area", title: "Billing", body: "b", payload: { id: "billing", name: "Billing", paths: ["backend"], description: "" } }, system);

    expect((await core.canDecide("mike", tier2.id, owner)).allowed).toBe(true);
    expect((await core.canDecide("mike", tier2.id, agent)).allowed).toBe(true);
    expect((await core.canDecide("mike", tier2.id, system)).allowed).toBe(false);

    expect((await core.canDecide("mike", tier3.id, owner)).allowed).toBe(true);
    expect((await core.canDecide("mike", tier3.id, agent)).allowed).toBe(false);
    expect((await core.canDecide("mike", tier3.id, system)).allowed).toBe(false);

    expect((await core.canDecide("mike", policyItem.id, owner)).allowed).toBe(true);
    expect((await core.canDecide("mike", policyItem.id, agent)).allowed).toBe(false);
    expect((await core.canDecide("mike", policyItem.id, agent)).reason).toMatch(/web app/);

    await expectCode(core.decideQueueItem("mike", tier3.id, { decision: "accept" }, agent), "forbidden");
    await expectCode(core.decideQueueItem("mike", policyItem.id, { decision: "reject" }, agent), "forbidden");
    await expectCode(core.decideQueueItem("mike", tier2.id, { decision: "accept" }, system), "forbidden");
    expect((await core.getQueueItem("mike", tier3.id)).status).toBe("pending");
  });

  it("accepting a memory kind writes a readable memory file with its acceptance mode", async () => {
    const item = await core.propose(
      "mike",
      { kind: "system-map", title: "Backend API", body: "The backend is an Express API.", areaId: "backend", evidence: ["backend/src/index.ts"], anchor: { commit: "abc123" } },
      system,
    );
    const accepted = await core.decideQueueItem("mike", item.id, { decision: "accept", note: "ok" }, agent);
    expect(accepted.status).toBe("accepted");
    expect(accepted.decision).toMatchObject({ by: agent, mode: "agent-on-instruction", edited: false, note: "ok" });

    const file = path.join(yardPath, "projects/mike/memory/system-map/backend-api.md");
    const text = fs.readFileSync(file, "utf8");
    expect(text.startsWith("---\ntitle: Backend API\n")).toBe(true);
    expect(text).toContain("mode: agent-on-instruction");
    expect(text.endsWith("The backend is an Express API.\n")).toBe(true);

    const entry = await core.getMemoryEntry("mike", "system-map", "backend-api");
    expect(entry).toMatchObject({
      id: "backend-api",
      kind: "system-map",
      areaId: "backend",
      body: "The backend is an Express API.",
      anchor: { commit: "abc123" },
      evidence: ["backend/src/index.ts"],
      acceptance: { mode: "agent-on-instruction", edited: false },
      source: { itemId: item.id, proposedBy: system },
    });
    expect(await core.listMemory("mike", { kind: "system-map" })).toHaveLength(1);
    expect(await core.listMemory("mike", { areaId: "other" })).toHaveLength(0);
    expect(await core.searchMemory("mike", "EXPRESS api")).toHaveLength(1);
    expect(await core.searchMemory("mike", "stripe")).toHaveLength(0);
    await expectCode(core.getMemoryEntry("mike", "system-map", "missing"), "not_found");

    await expectCode(core.decideQueueItem("mike", item.id, { decision: "reject" }, owner), "conflict");
  });

  it("records owner edits and avoids id clashes", async () => {
    const a = await core.propose("mike", { kind: "decision", title: "Use SSE", body: "first" }, system);
    const b = await core.propose("mike", { kind: "decision", title: "Use SSE", body: "second" }, system);
    await core.decideQueueItem("mike", a.id, { decision: "accept" }, owner);
    const edited = await core.decideQueueItem("mike", b.id, { decision: "accept", editedBody: "second, corrected" }, owner);
    expect(edited.decision).toMatchObject({ mode: "human-web", edited: true });
    const entry = await core.getMemoryEntry("mike", "decision", "use-sse-2");
    expect(entry.body).toBe("second, corrected");
    expect(entry.acceptance).toMatchObject({ mode: "human-web", edited: true, by: owner });
  });

  it("rejecting writes no memory", async () => {
    const item = await core.propose("mike", { kind: "hotspot", title: "Flaky", body: "b" }, system);
    const rejected = await core.decideQueueItem("mike", item.id, { decision: "reject", note: "not true" }, owner);
    expect(rejected.status).toBe("rejected");
    expect(await core.listMemory("mike")).toHaveLength(0);
    expect(await core.listQueue({ status: "rejected" })).toHaveLength(1);
  });

  it("accepting an area updates the policy, and again replaces it but keeps its tier", async () => {
    const item = await core.propose("mike", { kind: "area", title: "Billing", body: "b", payload: { id: "billing", name: "Billing", paths: ["backend/src/Billing"], description: "Stripe" } }, system);
    await core.decideQueueItem("mike", item.id, { decision: "accept" }, owner);
    let policy = await core.getPolicy("mike");
    expect(policy.codeAreas).toEqual([{ id: "billing", name: "Billing", paths: ["backend/src/Billing"], description: "Stripe", tierInEffect: 0 }]);

    const tierItem = await core.propose("mike", { kind: "tier", title: "Billing to 3", body: "b", payload: { target: { type: "code", areaId: "billing" }, from: 0, to: 3 } }, system);
    await core.decideQueueItem("mike", tierItem.id, { decision: "accept" }, owner);

    const again = await core.propose("mike", { kind: "area", title: "Billing", body: "b", payload: { id: "billing", name: "Billing and credits", paths: ["backend/src/Billing", "backend/src/Credits"], description: "Stripe and credits" } }, system);
    await core.decideQueueItem("mike", again.id, { decision: "accept" }, owner);
    policy = await core.getPolicy("mike");
    expect(policy.codeAreas).toHaveLength(1);
    expect(policy.codeAreas[0]).toMatchObject({ name: "Billing and credits", paths: ["backend/src/Billing", "backend/src/Credits"], tierInEffect: 3 });
  });
});

describe("tiers", () => {
  beforeEach(() => makeProject());

  it("loosens only through an accepted tier item, which only the owner can accept", async () => {
    const item = await core.propose("mike", { kind: "tier", title: "System map to tier 1", body: "Accepted unchanged 20 times.", payload: { target: { type: "knowledge", kind: "system-map" }, from: 2, to: 1 } }, system);
    expect(item.tier).toBe(3);
    expect((await core.getPolicy("mike")).knowledgeAreas.find((area) => area.kind === "system-map")?.tierInEffect).toBe(2);
    await expectCode(core.decideQueueItem("mike", item.id, { decision: "accept" }, agent), "forbidden");
    await expectCode(tighten(core, "mike", { type: "knowledge", kind: "system-map" }, "try to loosen", system, 1), "invalid");
    expect((await core.getPolicy("mike")).knowledgeAreas.find((area) => area.kind === "system-map")?.tierInEffect).toBe(2);

    await core.decideQueueItem("mike", item.id, { decision: "accept" }, owner);
    expect((await core.getPolicy("mike")).knowledgeAreas.find((area) => area.kind === "system-map")?.tierInEffect).toBe(1);
  });

  it("never moves a knowledge tier past its cap", async () => {
    await expectCode(
      core.propose("mike", { kind: "tier", title: "Decisions to tier 1", body: "b", payload: { target: { type: "knowledge", kind: "decision" }, from: 3, to: 1 } }, system),
      "invalid",
    );
    const ok = await core.propose("mike", { kind: "tier", title: "Decisions to tier 2", body: "b", payload: { target: { type: "knowledge", kind: "decision" }, from: 3, to: 2 } }, system);
    // Editing the payload at accept time cannot get past the cap either, and the item stays pending.
    await expectCode(
      core.decideQueueItem("mike", ok.id, { decision: "accept", editedPayload: { target: { type: "knowledge", kind: "decision" }, from: 3, to: 1 } }, owner),
      "invalid",
    );
    expect((await core.getQueueItem("mike", ok.id)).status).toBe("pending");
    expect((await core.getPolicy("mike")).knowledgeAreas.find((area) => area.kind === "decision")?.tierInEffect).toBe(3);

    await core.decideQueueItem("mike", ok.id, { decision: "accept" }, owner);
    expect((await core.getPolicy("mike")).knowledgeAreas.find((area) => area.kind === "decision")?.tierInEffect).toBe(2);
  });

  it("tier 1 items are accepted automatically and marked auto; tighten applies at once", async () => {
    const loosen = await core.propose("mike", { kind: "tier", title: "System map to tier 1", body: "b", payload: { target: { type: "knowledge", kind: "system-map" }, from: 2, to: 1 } }, system);
    await core.decideQueueItem("mike", loosen.id, { decision: "accept" }, owner);

    const auto = await core.propose("mike", { kind: "system-map", title: "Gateway", body: "Janus is the gateway." }, system);
    expect(auto).toMatchObject({ status: "accepted", tier: 1, decision: { mode: "auto", by: { kind: "system" } } });
    const entry = await core.getMemoryEntry("mike", "system-map", "gateway");
    expect(entry.acceptance.mode).toBe("auto");
    expect(fs.readFileSync(path.join(yardPath, "projects/mike/memory/system-map/gateway.md"), "utf8")).toContain("mode: auto");

    const before = activityCount();
    const policy = await tighten(core, "mike", { type: "knowledge", kind: "system-map" }, "An auto-accepted entry was wrong.", system);
    expect(policy.knowledgeAreas.find((area) => area.kind === "system-map")?.tierInEffect).toBe(2);
    expect((await core.getPolicy("mike")).knowledgeAreas.find((area) => area.kind === "system-map")?.tierInEffect).toBe(2);
    expect(activityCount()).toBe(before + 1);
    expect((await core.listActivity({ limit: 1 }))[0]).toMatchObject({ action: "policy.tightened", subject: "knowledge:system-map" });

    const next = await core.propose("mike", { kind: "system-map", title: "Marketer", body: "b" }, system);
    expect(next.status).toBe("pending");
  });

  it("a pending item is governed by the stricter of its tier and the current one", async () => {
    const item = await core.propose("mike", { kind: "system-map", title: "Backend", body: "b" }, system);
    await tighten(core, "mike", { type: "knowledge", kind: "system-map" }, "tighten while pending", system);
    expect((await core.canDecide("mike", item.id, agent)).allowed).toBe(false);
    expect((await core.canDecide("mike", item.id, owner)).allowed).toBe(true);
  });
});

describe("records", () => {
  it("every mutation makes a git commit and an activity line", async () => {
    const steps: (() => Promise<unknown>)[] = [];
    let itemId = "";
    let areaId = "";
    steps.push(() => makeProject());
    steps.push(async () => {
      itemId = (await core.propose("mike", { kind: "system-map", title: "Backend", body: "b" }, system)).id;
    });
    steps.push(() => core.decideQueueItem("mike", itemId, { decision: "accept" }, owner));
    steps.push(async () => {
      areaId = (await core.propose("mike", { kind: "area", title: "Billing", body: "b", payload: { id: "billing", name: "Billing", paths: ["b"], description: "" } }, system)).id;
    });
    steps.push(() => core.decideQueueItem("mike", areaId, { decision: "reject" }, owner));
    steps.push(() => tighten(core, "mike", { type: "knowledge", kind: "hotspot" }, "test", system));

    for (const step of steps) {
      const commits = commitCount();
      const lines = activityCount();
      await step();
      expect(commitCount()).toBe(commits + 1);
      expect(activityCount()).toBeGreaterThan(lines);
    }
    expect(lastCommit()).toBe("shipyard|policy.tightened mike/knowledge:hotspot by system:relearn-map via job");
    expect(execFileSync("git", ["status", "--porcelain"], { cwd: yardPath }).toString().trim()).toBe("");

    const activity = await core.listActivity({ projectId: "mike" });
    expect(activity[0]?.action).toBe("policy.tightened");
    expect(activity.at(-1)).toMatchObject({ action: "project.created", actor: owner });
    expect(await core.listActivity({ projectId: "mike", limit: 2 })).toHaveLength(2);
  });
});

describe("jobs", () => {
  beforeEach(() => makeProject());

  it("runs a job, recording spend, log and items", async () => {
    run = async (ctx) => {
      ctx.log("exploring");
      ctx.addSpend(0.4);
      expect(ctx.remainingBudgetUsd()).toBeCloseTo(1.6);
      expect(ctx.project.id).toBe("mike");
      expect(ctx.worker.name).toBe("fake");
      await ctx.propose({ kind: "system-map", title: "Backend", body: "b" });
      await ctx.propose({ kind: "area", title: "Billing", body: "b", payload: { id: "billing", name: "Billing", paths: ["b"], description: "" } });
      return { summary: "Proposed 2 items." };
    };
    const started = await core.startJob({ projectId: "mike", type: "relearn-map", budgetUsd: 2 }, owner);
    expect(started.status).toBe("queued");
    expect(started.id).toMatch(/^job-\d{8}-[a-z0-9]{6}$/);

    const job = await waitForJob(started.id);
    expect(job).toMatchObject({ status: "succeeded", spentUsd: 0.4, summary: "Proposed 2 items.", worker: "fake", startedBy: owner });
    expect(job.itemIds).toHaveLength(2);
    expect(job.log.map((entry) => entry.message)).toEqual(["exploring"]);
    expect(job.startedAt && job.finishedAt).toBeTruthy();

    const items = await core.listQueue({ projectId: "mike" });
    expect(items).toHaveLength(2);
    expect(items.every((item) => item.jobId === job.id && item.proposedBy.kind === "system")).toBe(true);

    expect(await core.listJobs({ projectId: "mike" })).toHaveLength(1);
    expect(JSON.parse(fs.readFileSync(path.join(yardPath, ".state/jobs", `${job.id}.json`), "utf8")).status).toBe("succeeded");
    const actions = (await core.listActivity()).map((entry) => entry.action);
    expect(actions).toContain("job.started");
    expect(actions).toContain("job.succeeded");
    // Job state is not committed.
    expect(execFileSync("git", ["ls-files", ".state"], { cwd: yardPath }).toString().trim()).toBe("");
  });

  it("BudgetStop ends as stopped-budget with a budget item", async () => {
    run = async (ctx) => {
      ctx.addSpend(1);
      throw new BudgetStop();
    };
    const job = await waitForJob((await core.startJob({ projectId: "mike", type: "relearn-map", budgetUsd: 1 }, owner)).id);
    expect(job.status).toBe("stopped-budget");
    const items = await core.listQueue({ projectId: "mike", kind: "budget" });
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ status: "pending", tier: 2, jobId: job.id });
    expect(job.itemIds).toEqual([items[0]?.id]);
  });

  it("a throwing handler ends as failed", async () => {
    run = async () => {
      throw new Error("worker exploded");
    };
    const job = await waitForJob((await core.startJob({ projectId: "mike", type: "relearn-map", budgetUsd: 1 }, owner)).id);
    expect(job).toMatchObject({ status: "failed", error: "worker exploded" });
  });

  it("allows one running job per project, and cancelling stops it", async () => {
    let release: () => void = () => undefined;
    let aborted = false;
    run = (ctx) =>
      new Promise((resolve) => {
        ctx.signal.addEventListener("abort", () => {
          aborted = true;
        });
        release = () => resolve({ summary: "late" });
      });
    const first = await core.startJob({ projectId: "mike", type: "relearn-map", budgetUsd: 1 }, owner);
    await expectCode(core.startJob({ projectId: "mike", type: "relearn-map", budgetUsd: 1 }, owner), "conflict");
    for (let i = 0; i < 100 && (await core.getJob(first.id)).status !== "running"; i++) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }

    const cancelled = await core.cancelJob(first.id, owner);
    expect(cancelled.status).toBe("cancelled");
    expect(aborted).toBe(true);
    release();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect((await core.getJob(first.id)).status).toBe("cancelled");
    await expectCode(core.cancelJob(first.id, owner), "conflict");

    run = async () => ({ summary: "done" });
    const second = await core.startJob({ projectId: "mike", type: "relearn-map", budgetUsd: 1 }, owner);
    expect((await waitForJob(second.id)).status).toBe("succeeded");
  });

  it("validates the project, the budget and the checkout", async () => {
    await expectCode(core.startJob({ projectId: "nope", type: "relearn-map", budgetUsd: 1 }, owner), "not_found");
    await expectCode(core.startJob({ projectId: "mike", type: "relearn-map", budgetUsd: 0 }, owner), "invalid");
    await expectCode(core.startJob({ projectId: "mike", type: "unknown" as never, budgetUsd: 1 }, owner), "invalid");
    await core.createProject({ id: "no-repo", name: "No repo", owner: { name: "F" }, entry: "shape" }, owner);
    await expectCode(core.startJob({ projectId: "no-repo", type: "relearn-map", budgetUsd: 1 }, owner), "invalid");
    await expectCode(core.getJob("job-00000000-zzzzzz"), "not_found");
  });

  it("marks jobs interrupted by a restart as failed", async () => {
    const stale: Job = {
      id: "job-20261205-abc123",
      projectId: "mike",
      type: "relearn-map",
      status: "running",
      budgetUsd: 1,
      spentUsd: 0.2,
      worker: "fake",
      startedBy: owner,
      createdAt: new Date().toISOString(),
      itemIds: [],
      log: [],
    };
    fs.writeFileSync(path.join(yardPath, ".state/jobs", `${stale.id}.json`), JSON.stringify(stale));
    fs.writeFileSync(path.join(yardPath, ".state/jobs", "job-20261205-queued.json"), JSON.stringify({ ...stale, id: "job-20261205-queued", status: "queued" }));

    core = await open();
    expect(await core.getJob(stale.id)).toMatchObject({ status: "failed", error: "interrupted by restart" });
    expect(await core.getJob("job-20261205-queued")).toMatchObject({ status: "failed", error: "interrupted by restart" });
    // The project is free again.
    const next = await core.startJob({ projectId: "mike", type: "relearn-map", budgetUsd: 1 }, owner);
    expect((await waitForJob(next.id)).status).toBe("succeeded");
  });
});
