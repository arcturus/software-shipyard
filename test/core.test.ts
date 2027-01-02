import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import { z } from "zod";
import { runWorkerTask } from "../src/jobs/common.js";
import type { Issue, IssueSource } from "../src/jobs/github.js";
import { createIntakeHandler } from "../src/jobs/intake.js";
import { createGhIssueReader, issueViewArgs } from "../src/jobs/issue-reader.js";
import { runnerFor } from "../src/jobs/implement.js";
import { createAdoptHandler } from "../src/jobs/pipeline.js";
import { incidentReviewHandler } from "../src/jobs/incident.js";
import { recheckAreasHandler } from "../src/jobs/recheck-areas.js";
import { relearnMapHandler } from "../src/jobs/relearn-map.js";
import { reviewInstructions } from "../src/jobs/review.js";
import { FAKE_CHAT_REPLY, createFakeWorker } from "../src/worker/fake.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { buildMcpServer } from "../src/mcp/server.js";
import {
  BudgetStop,
  INCIDENT_LIMITATION,
  LENGTH_MARGIN,
  MAX_REVIEW_ROUNDS,
  SHORTEN_ROUNDS,
  ShipyardError,
  TEXT_LIMITS,
  TooLongError,
  WorkerError,
  createCore,
  lengthCeiling,
  nextScheduledTurn,
  scheduleOffset,
  shutdownCore,
  tighten,
  type Activity,
  type Actor,
  type ChatEvent,
  type ChatTurn,
  type IssueSnapshot,
  type ChangeHost,
  type ChangePayload,
  type GithubReader,
  type GithubRun,
  type GithubRunDetail,
  type CheckResult,
  type Job,
  type JobContext,
  type JobHandler,
  type Project,
  type PullRequestRef,
  type QueueItem,
  type ReviewInput,
  type ShipyardCore,
  type SkillRole,
  type SpecPayload,
  type StagedSkills,
  type WorkChange,
  type WorkItem,
  type WorkSource,
  type WorkSpec,
  type Worker,
  type WorkerResult,
  type WorkerTask,
} from "../src/core/index.js";
import type { Yard } from "../src/core/store.js";
import { createApp } from "../src/server/app.js";
import { computeMetrics, loadMetricsRecords } from "../src/server/metrics.js";
import { OWNER_TOKEN, TOKENS } from "./server.stub.js";
import { classifyPaths, tierZeroDetail, writeRefusal } from "../src/core/paths.js";
import { firstReadJobId, isNoCodePath, startingTierAreaIds, type Policy } from "../src/core/types.js";
import { skillRefs } from "../src/core/skills.js";
import { REFUSED_HOME_PLACES, SANDBOX_HOME_ROOT } from "../src/worker/sandbox.js";
import { STATUS_LABELS } from "../src/core/core.js";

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
let run: (ctx: JobContext) => Promise<{ summary: string; foundNothing?: true; leftForLabel?: string[] }>;
let core: ShipyardCore;

const handler: JobHandler = { type: "relearn-map", run: (ctx) => run(ctx) };
const shapeHandler: JobHandler = { type: "shape", run: (ctx) => run(ctx) };
const policyHandler: JobHandler = { type: "relearn-policy", run: (ctx) => run(ctx) };
const intakeHandler: JobHandler = { type: "intake", usesWorker: false, needsCheckout: false, run: (ctx) => run(ctx) };

function open(): Promise<ShipyardCore> {
  return createCore({ yardPath, worker: fakeWorker, handlers: [handler, shapeHandler, policyHandler, intakeHandler] });
}

function specPayload(workItemId: string, extra: Record<string, unknown> = {}) {
  return {
    workItemId,
    acceptanceCriteria: ["It works"],
    areaIds: ["billing"],
    tier: 3,
    openQuestions: ["Who pays?"],
    outOfScope: [],
    memoryRefs: [{ kind: "decision", id: "some-decision", why: "It sets the rule" }],
    ...extra,
  };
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

async function makeProject(id = "demo"): Promise<void> {
  await core.createProject({ id, name: "Demo", owner: { name: "Ada" }, entry: "relearn", repo: { path: repoPath } }, owner);
}

async function waitForJob(jobId: string): Promise<Job> {
  for (let i = 0; i < 400; i++) {
    const job = await core.getJob(jobId);
    if (!["queued", "running"].includes(job.status)) return job;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("job did not finish");
}

/** Waits until no job of the project holds its slot: a job frees it only after its status is saved and its chain continued. */
async function slotFree(core: ShipyardCore, projectId: string, limitMs = 15_000): Promise<void> {
  const active = (core as unknown as { active: Map<string, { job: Job }> }).active;
  const holders = () => [...active.values()].filter((running) => running.job.projectId === projectId).map((running) => running.job.id);
  const start = Date.now();
  while (holders().length > 0) {
    if (Date.now() - start > limitMs) throw new Error(`project ${projectId} still holds a job slot (${holders().join(", ")}) after ${limitMs} ms`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

beforeEach(async () => {
  yardPath = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "shipyard-yard-")), "yard");
  repoPath = fs.mkdtempSync(path.join(os.tmpdir(), "shipyard-repo-"));
  run = async () => ({ summary: "done" });
  core = await open();
});

afterEach(async () => {
  await shutdownCore(core);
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
    const project = await core.createProject({ id: "demo", name: "Demo", owner: { name: "Ada" }, entry: "relearn" }, owner);
    expect(project.mode).toEqual({ storage: "overlay", access: "observe" });
    expect(project.createdBy).toEqual(owner);
    expect(fs.existsSync(path.join(yardPath, "projects/demo/project.yaml"))).toBe(true);

    const policy = await core.getPolicy("demo");
    expect(policy.codeAreas).toEqual([]);
    expect(policy.knowledgeAreas.find((area) => area.kind === "decision")).toMatchObject({ tierInEffect: 3, cap: 2 });
    expect(policy.knowledgeAreas.find((area) => area.kind === "system-map")).toMatchObject({ tierInEffect: 2, cap: 1 });

    expect(await core.listProjects()).toHaveLength(1);
    expect((await core.getProject("demo")).name).toBe("Demo");
  });

  it("refuses duplicate and invalid ids, and missing owners", async () => {
    await makeProject();
    await expectCode(core.createProject({ id: "demo", name: "Again", owner: { name: "F" }, entry: "shape" }, owner), "conflict");
    for (const id of ["Demo", "a", "-bad", "has space", "../etc"]) {
      await expectCode(core.createProject({ id, name: "X", owner: { name: "F" }, entry: "shape" }, owner), "invalid");
    }
    await expectCode(core.createProject({ id: "other", name: "X", owner: { name: " " }, entry: "shape" }, owner), "invalid");
    await expectCode(core.getProject("nope"), "not_found");
  });

  it("takes setup and check commands at creation only from the owner in the web app", async () => {
    const build = { setup: [" npm ci "], checks: ["npm test"] };
    await expectCode(core.createProject({ id: "sneaky", name: "S", owner: { name: "F" }, entry: "shape", build }, agent), "forbidden");
    expect(await core.listProjects()).toHaveLength(0);
    expect(fs.existsSync(path.join(yardPath, "projects/sneaky"))).toBe(false);

    const tooMany = { setup: [], checks: Array.from({ length: 11 }, (_, i) => `check ${i}`) };
    await expectCode(core.createProject({ id: "many", name: "M", owner: { name: "F" }, entry: "shape", build: tooMany }, owner), "invalid");

    const project = await core.createProject({ id: "checked", name: "C", owner: { name: "F" }, entry: "shape", build }, owner);
    expect(project.build).toEqual({ setup: ["npm ci"], checks: ["npm test"] });
    expect(parseYaml(fs.readFileSync(path.join(yardPath, "projects/checked/project.yaml"), "utf8")).build).toEqual(project.build);
  });
});

describe("proposing", () => {
  beforeEach(() => makeProject());

  it("sets the tier from the kind", async () => {
    const tiers: Record<string, number> = {};
    tiers["system-map"] = (await core.propose("demo", { kind: "system-map", title: "Backend", body: "b" }, system)).tier;
    tiers.decision = (await core.propose("demo", { kind: "decision", title: "Use SSE", body: "b" }, system)).tier;
    tiers.incident = (await core.propose("demo", { kind: "incident", title: "Outage", body: "b" }, system)).tier;
    tiers.drift = (await core.propose("demo", { kind: "drift", title: "README says GPT-4", body: "b" }, system)).tier;
    tiers.budget = (await core.propose("demo", { kind: "budget", title: "Budget", body: "b" }, system)).tier;
    tiers.area = (
      await core.propose("demo", { kind: "area", title: "Billing", body: "b", payload: { id: "billing", name: "Billing", paths: ["backend/src/Billing"], description: "Stripe" } }, system)
    ).tier;
    expect(tiers).toEqual({ "system-map": 2, decision: 3, incident: 3, drift: 2, budget: 2, area: 3 });
  });

  it("stores a pending item with anchor, proposer and body, newest first in the queue", async () => {
    const first = await core.propose("demo", { kind: "system-map", title: "First", body: "Body one\n\n" , evidence: ["README.md"], anchor: { commit: "abc123" } }, system);
    const second = await core.propose("demo", { kind: "hotspot", title: "Second", body: "Body two" }, agent);
    expect(first.status).toBe("pending");
    expect(first.anchor.commit).toBe("abc123");
    expect(first.anchor.date).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(first.id).toMatch(/^q-\d{8}-[a-z0-9]{6}$/);

    const read = await core.getQueueItem("demo", first.id);
    expect(read).toEqual(first);
    expect(read.body).toBe("Body one");

    const all = await core.listQueue();
    expect(all.map((item) => item.id).sort()).toEqual([first.id, second.id].sort());
    expect(await core.listQueue({ projectId: "demo", kind: "hotspot" })).toHaveLength(1);
    expect(await core.listQueue({ status: "accepted" })).toHaveLength(0);
  });

  it("refuses bad input", async () => {
    await expectCode(core.propose("demo", { kind: "nonsense" as never, title: "x", body: "b" }, system), "invalid");
    await expectCode(core.propose("demo", { kind: "decision", title: " ", body: "b" }, system), "invalid");
    await expectCode(core.propose("demo", { kind: "area", title: "No payload", body: "b" }, system), "invalid");
    await expectCode(core.propose("nope", { kind: "decision", title: "x", body: "b" }, system), "not_found");
    await expectCode(core.getQueueItem("demo", "q-00000000-zzzzzz"), "not_found");
  });
});

describe("deciding", () => {
  beforeEach(() => makeProject());

  it("follows the permission matrix", async () => {
    const tier2 = await core.propose("demo", { kind: "system-map", title: "Backend", body: "b" }, system);
    const tier3 = await core.propose("demo", { kind: "decision", title: "Use SSE", body: "b" }, system);
    const policyItem = await core.propose("demo", { kind: "area", title: "Billing", body: "b", payload: { id: "billing", name: "Billing", paths: ["backend"], description: "" } }, system);

    expect((await core.canDecide("demo", tier2.id, owner)).allowed).toBe(true);
    expect((await core.canDecide("demo", tier2.id, agent)).allowed).toBe(true);
    expect((await core.canDecide("demo", tier2.id, system)).allowed).toBe(false);

    expect((await core.canDecide("demo", tier3.id, owner)).allowed).toBe(true);
    expect((await core.canDecide("demo", tier3.id, agent)).allowed).toBe(false);
    expect((await core.canDecide("demo", tier3.id, system)).allowed).toBe(false);

    expect((await core.canDecide("demo", policyItem.id, owner)).allowed).toBe(true);
    expect((await core.canDecide("demo", policyItem.id, agent)).allowed).toBe(false);
    expect((await core.canDecide("demo", policyItem.id, agent)).reason).toMatch(/web app/);

    await expectCode(core.decideQueueItem("demo", tier3.id, { decision: "accept" }, agent), "forbidden");
    await expectCode(core.decideQueueItem("demo", policyItem.id, { decision: "reject" }, agent), "forbidden");
    await expectCode(core.decideQueueItem("demo", tier2.id, { decision: "accept" }, system), "forbidden");
    expect((await core.getQueueItem("demo", tier3.id)).status).toBe("pending");
  });

  it("accepting a memory kind writes a readable memory file with its acceptance mode", async () => {
    const item = await core.propose(
      "demo",
      { kind: "system-map", title: "Backend API", body: "The backend is an Express API.", areaId: "backend", evidence: ["backend/src/index.ts"], anchor: { commit: "abc123" } },
      system,
    );
    const accepted = await core.decideQueueItem("demo", item.id, { decision: "accept", note: "ok" }, agent);
    expect(accepted.status).toBe("accepted");
    expect(accepted.decision).toMatchObject({ by: agent, mode: "agent-on-instruction", edited: false, note: "ok" });

    const file = path.join(yardPath, "projects/demo/memory/system-map/backend-api.md");
    const text = fs.readFileSync(file, "utf8");
    expect(text.startsWith("---\ntitle: Backend API\n")).toBe(true);
    expect(text).toContain("mode: agent-on-instruction");
    expect(text.endsWith("The backend is an Express API.\n")).toBe(true);

    const entry = await core.getMemoryEntry("demo", "system-map", "backend-api");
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
    expect(await core.listMemory("demo", { kind: "system-map" })).toHaveLength(1);
    expect(await core.listMemory("demo", { areaId: "other" })).toHaveLength(0);
    expect(await core.searchMemory("demo", "EXPRESS api")).toHaveLength(1);
    expect(await core.searchMemory("demo", "stripe")).toHaveLength(0);
    await expectCode(core.getMemoryEntry("demo", "system-map", "missing"), "not_found");

    await expectCode(core.decideQueueItem("demo", item.id, { decision: "reject" }, owner), "conflict");
  });

  it("records owner edits and avoids id clashes", async () => {
    const a = await core.propose("demo", { kind: "decision", title: "Use SSE", body: "first" }, system);
    const b = await core.propose("demo", { kind: "decision", title: "Use SSE", body: "second" }, system);
    await core.decideQueueItem("demo", a.id, { decision: "accept" }, owner);
    const edited = await core.decideQueueItem("demo", b.id, { decision: "accept", editedBody: "second, corrected" }, owner);
    expect(edited.decision).toMatchObject({ mode: "human-web", edited: true });
    const entry = await core.getMemoryEntry("demo", "decision", "use-sse-2");
    expect(entry.body).toBe("second, corrected");
    expect(entry.acceptance).toMatchObject({ mode: "human-web", edited: true, by: owner });
  });

  it("rejecting writes no memory", async () => {
    const item = await core.propose("demo", { kind: "hotspot", title: "Flaky", body: "b" }, system);
    const rejected = await core.decideQueueItem("demo", item.id, { decision: "reject", note: "not true" }, owner);
    expect(rejected.status).toBe("rejected");
    expect(await core.listMemory("demo")).toHaveLength(0);
    expect(await core.listQueue({ status: "rejected" })).toHaveLength(1);
  });

  it("accepting an area updates the policy, and again replaces it but keeps its tier", async () => {
    const item = await core.propose("demo", { kind: "area", title: "Billing", body: "b", payload: { id: "billing", name: "Billing", paths: ["backend/src/Billing"], description: "Stripe" } }, system);
    await core.decideQueueItem("demo", item.id, { decision: "accept" }, owner);
    let policy = await core.getPolicy("demo");
    expect(policy.codeAreas).toEqual([{ id: "billing", name: "Billing", paths: ["backend/src/Billing"], description: "Stripe", tierInEffect: 0 }]);

    const tierItem = await core.propose("demo", { kind: "tier", title: "Billing to 3", body: "b", payload: { target: { type: "code", areaId: "billing" }, from: 0, to: 3 } }, system);
    await core.decideQueueItem("demo", tierItem.id, { decision: "accept" }, owner);

    const again = await core.propose("demo", { kind: "area", title: "Billing", body: "b", payload: { id: "billing", name: "Billing and credits", paths: ["backend/src/Billing", "backend/src/Credits"], description: "Stripe and credits" } }, system);
    await core.decideQueueItem("demo", again.id, { decision: "accept" }, owner);
    policy = await core.getPolicy("demo");
    expect(policy.codeAreas).toHaveLength(1);
    expect(policy.codeAreas[0]).toMatchObject({ name: "Billing and credits", paths: ["backend/src/Billing", "backend/src/Credits"], tierInEffect: 3 });
  });
});

describe("tiers", () => {
  beforeEach(() => makeProject());

  it("loosens only through an accepted tier item, which only the owner can accept", async () => {
    const item = await core.propose("demo", { kind: "tier", title: "System map to tier 1", body: "Accepted unchanged 20 times.", payload: { target: { type: "knowledge", kind: "system-map" }, from: 2, to: 1 } }, system);
    expect(item.tier).toBe(3);
    expect((await core.getPolicy("demo")).knowledgeAreas.find((area) => area.kind === "system-map")?.tierInEffect).toBe(2);
    await expectCode(core.decideQueueItem("demo", item.id, { decision: "accept" }, agent), "forbidden");
    await expectCode(tighten(core, "demo", { type: "knowledge", kind: "system-map" }, "try to loosen", system, 1), "invalid");
    expect((await core.getPolicy("demo")).knowledgeAreas.find((area) => area.kind === "system-map")?.tierInEffect).toBe(2);

    await core.decideQueueItem("demo", item.id, { decision: "accept" }, owner);
    expect((await core.getPolicy("demo")).knowledgeAreas.find((area) => area.kind === "system-map")?.tierInEffect).toBe(1);
  });

  it("never moves a knowledge tier past its cap", async () => {
    await expectCode(
      core.propose("demo", { kind: "tier", title: "Decisions to tier 1", body: "b", payload: { target: { type: "knowledge", kind: "decision" }, from: 3, to: 1 } }, system),
      "invalid",
    );
    const ok = await core.propose("demo", { kind: "tier", title: "Decisions to tier 2", body: "b", payload: { target: { type: "knowledge", kind: "decision" }, from: 3, to: 2 } }, system);
    // Editing the payload at accept time cannot get past the cap either, and the item stays pending.
    await expectCode(
      core.decideQueueItem("demo", ok.id, { decision: "accept", editedPayload: { target: { type: "knowledge", kind: "decision" }, from: 3, to: 1 } }, owner),
      "invalid",
    );
    expect((await core.getQueueItem("demo", ok.id)).status).toBe("pending");
    expect((await core.getPolicy("demo")).knowledgeAreas.find((area) => area.kind === "decision")?.tierInEffect).toBe(3);

    await core.decideQueueItem("demo", ok.id, { decision: "accept" }, owner);
    expect((await core.getPolicy("demo")).knowledgeAreas.find((area) => area.kind === "decision")?.tierInEffect).toBe(2);
  });

  it("tier 1 items are accepted automatically and marked auto; tighten applies at once", async () => {
    const loosen = await core.propose("demo", { kind: "tier", title: "System map to tier 1", body: "b", payload: { target: { type: "knowledge", kind: "system-map" }, from: 2, to: 1 } }, system);
    await core.decideQueueItem("demo", loosen.id, { decision: "accept" }, owner);

    const auto = await core.propose("demo", { kind: "system-map", title: "Gateway", body: "Janus is the gateway." }, system);
    expect(auto).toMatchObject({ status: "accepted", tier: 1, decision: { mode: "auto", by: { kind: "system" } } });
    const entry = await core.getMemoryEntry("demo", "system-map", "gateway");
    expect(entry.acceptance.mode).toBe("auto");
    expect(fs.readFileSync(path.join(yardPath, "projects/demo/memory/system-map/gateway.md"), "utf8")).toContain("mode: auto");

    const before = activityCount();
    const policy = await tighten(core, "demo", { type: "knowledge", kind: "system-map" }, "An auto-accepted entry was wrong.", system);
    expect(policy.knowledgeAreas.find((area) => area.kind === "system-map")?.tierInEffect).toBe(2);
    expect((await core.getPolicy("demo")).knowledgeAreas.find((area) => area.kind === "system-map")?.tierInEffect).toBe(2);
    expect(activityCount()).toBe(before + 1);
    expect((await core.listActivity({ limit: 1 }))[0]).toMatchObject({ action: "policy.tightened", subject: "knowledge:system-map" });

    const next = await core.propose("demo", { kind: "system-map", title: "Marketer", body: "b" }, system);
    expect(next.status).toBe("pending");
  });

  describe("the owner setting a code area's tier", () => {
    beforeEach(async () => {
      const area = await core.propose("demo", { kind: "area", title: "Billing", body: "b", payload: { id: "billing", name: "Billing", paths: ["backend/src/Billing"], description: "Stripe" } }, system);
      await core.decideQueueItem("demo", area.id, { decision: "accept" }, owner);
    });

    const billingTier = async () => (await core.getPolicy("demo")).codeAreas.find((area) => area.id === "billing")?.tierInEffect;

    it("only the owner in the web app can do it", async () => {
      await expectCode(core.setAreaTier("demo", "billing", 1, undefined, agent), "forbidden");
      await expectCode(core.setAreaTier("demo", "billing", 1, undefined, system), "forbidden");
      expect(await billingTier()).toBe(0);
    });

    it("refuses a tier outside 0 to 3 and an unknown area", async () => {
      await expectCode(core.setAreaTier("demo", "billing", 4 as never, undefined, owner), "invalid");
      await expectCode(core.setAreaTier("demo", "billing", -1 as never, undefined, owner), "invalid");
      await expectCode(core.setAreaTier("demo", "ghost", 2, undefined, owner), "invalid");
      await expectCode(core.setAreaTier("nope", "billing", 2, undefined, owner), "not_found");
      expect(await billingTier()).toBe(0);
    });

    it("loosening records an accepted tier item decided by the owner and logs policy.loosened", async () => {
      const policy = await core.setAreaTier("demo", "billing", 1, "Well covered by tests.", owner);
      expect(policy.codeAreas.find((area) => area.id === "billing")?.tierInEffect).toBe(1);
      expect(await billingTier()).toBe(1);
      expect(fs.readFileSync(path.join(yardPath, "projects/demo/policy.yaml"), "utf8")).toMatch(/id: billing[\s\S]*tierInEffect: 1/);

      const items = await core.listQueue({ projectId: "demo", kind: "tier" });
      expect(items).toHaveLength(1);
      expect(items[0]).toMatchObject({
        status: "accepted",
        areaId: "billing",
        proposedBy: owner,
        payload: { target: { type: "code", areaId: "billing" }, from: 0, to: 1 },
        decision: { by: owner, mode: "human-web", edited: false, note: "Well covered by tests." },
      });
      const recent = await core.listActivity({ limit: 3 });
      expect(recent.map((activity) => activity.action)).toEqual(["policy.loosened", "item.accepted", "item.proposed"]);
      expect(recent[0]).toMatchObject({ subject: "code:billing", detail: "tier 0 to 1", actor: owner });
    });

    it("raising the tier to 2 and lowering it again logs policy.tier-changed", async () => {
      await core.setAreaTier("demo", "billing", 2, undefined, owner);
      expect(await billingTier()).toBe(2);
      expect((await core.listActivity({ limit: 1 }))[0]).toMatchObject({ action: "policy.loosened" });

      await core.setAreaTier("demo", "billing", 3, undefined, owner);
      expect(await billingTier()).toBe(3);
      expect((await core.listActivity({ limit: 1 }))[0]).toMatchObject({ action: "policy.tier-changed", detail: "tier 2 to 3" });

      await core.setAreaTier("demo", "billing", 0, undefined, owner);
      expect(await billingTier()).toBe(0);
      expect((await core.listActivity({ limit: 1 }))[0]).toMatchObject({ action: "policy.tier-changed", detail: "tier 3 to 0" });
      expect(await core.listQueue({ projectId: "demo", kind: "tier", status: "accepted" })).toHaveLength(3);
    });

    it("keeping an area at its starting tier 0 records the choice, so it no longer counts as starting", async () => {
      const startingNow = async () => startingTierAreaIds(await core.getPolicy("demo"), await core.listQueue({ projectId: "demo" }));
      expect(await startingNow()).toEqual(["billing"]);
      await core.setAreaTier("demo", "billing", 0, undefined, owner);
      expect(await billingTier()).toBe(0);
      const items = await core.listQueue({ projectId: "demo", kind: "tier" });
      expect(items).toHaveLength(1);
      expect(items[0]).toMatchObject({ status: "accepted", title: "Billing: kept at tier 0", payload: { from: 0, to: 0 } });
      expect(await startingNow()).toEqual([]);
    });

    it("writes nothing when the tier would not change", async () => {
      await core.setAreaTier("demo", "billing", 2, undefined, owner);
      const commits = commitCount();
      const activities = activityCount();
      await core.setAreaTier("demo", "billing", 2, undefined, owner);
      expect(commitCount()).toBe(commits);
      expect(activityCount()).toBe(activities);
      expect(await core.listQueue({ projectId: "demo", kind: "tier" })).toHaveLength(1);

      // A chosen 0 is recorded once; choosing it again writes nothing.
      await core.setAreaTier("demo", "billing", 0, undefined, owner);
      const after = commitCount();
      await core.setAreaTier("demo", "billing", 0, undefined, owner);
      expect(commitCount()).toBe(after);
      expect(await core.listQueue({ projectId: "demo", kind: "tier" })).toHaveLength(2);
    });
  });

  it("a pending item is governed by the stricter of its tier and the current one", async () => {
    const item = await core.propose("demo", { kind: "system-map", title: "Backend", body: "b" }, system);
    await tighten(core, "demo", { type: "knowledge", kind: "system-map" }, "tighten while pending", system);
    expect((await core.canDecide("demo", item.id, agent)).allowed).toBe(false);
    expect((await core.canDecide("demo", item.id, owner)).allowed).toBe(true);
  });
});

describe("records", () => {
  it("every mutation makes a git commit and an activity line", async () => {
    const steps: (() => Promise<unknown>)[] = [];
    let itemId = "";
    let areaId = "";
    steps.push(() => makeProject());
    steps.push(async () => {
      itemId = (await core.propose("demo", { kind: "system-map", title: "Backend", body: "b" }, system)).id;
    });
    steps.push(() => core.decideQueueItem("demo", itemId, { decision: "accept" }, owner));
    steps.push(async () => {
      areaId = (await core.propose("demo", { kind: "area", title: "Billing", body: "b", payload: { id: "billing", name: "Billing", paths: ["b"], description: "" } }, system)).id;
    });
    steps.push(() => core.decideQueueItem("demo", areaId, { decision: "reject" }, owner));
    steps.push(() => tighten(core, "demo", { type: "knowledge", kind: "hotspot" }, "test", system));

    for (const step of steps) {
      const commits = commitCount();
      const lines = activityCount();
      await step();
      expect(commitCount()).toBe(commits + 1);
      expect(activityCount()).toBeGreaterThan(lines);
    }
    expect(lastCommit()).toBe("shipyard|policy.tightened demo/knowledge:hotspot by system:relearn-map via job");
    expect(execFileSync("git", ["status", "--porcelain"], { cwd: yardPath }).toString().trim()).toBe("");

    const activity = await core.listActivity({ projectId: "demo" });
    expect(activity[0]?.action).toBe("policy.tightened");
    expect(activity.at(-1)).toMatchObject({ action: "project.created", actor: owner });
    expect(await core.listActivity({ projectId: "demo", limit: 2 })).toHaveLength(2);
  });
});

describe("intake runs started by a person in the activity list", () => {
  let openIssues: Issue[];

  /** The real intake handler, reading `openIssues` instead of GitHub. */
  beforeEach(async () => {
    openIssues = [];
    await shutdownCore(core);
    const issues: IssueSource = { listOpenIssues: async () => openIssues };
    core = await createCore({ yardPath, worker: fakeWorker, handlers: [handler, createIntakeHandler({ issues })] });
    await core.createProject(
      {
        id: "demo",
        name: "Demo",
        owner: { name: "Ada" },
        entry: "relearn",
        repo: { path: repoPath },
        signals: [{ kind: "github", ref: "acme/demo" }],
      },
      owner,
    );
  });

  const fileLines = (): Activity[] =>
    fs
      .readFileSync(path.join(yardPath, "activity.jsonl"), "utf8")
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as Activity);
  const ofJob = (entries: Activity[], jobId: string) => entries.filter((entry) => entry.ref?.type === "job" && entry.ref.id === jobId);

  it("records an intake run the owner started that found nothing, with its job file and both lines", async () => {
    const commits = commitCount();
    const job = await waitForJob((await core.startJob({ projectId: "demo", type: "intake" }, owner)).id);
    expect(job.status).toBe("succeeded");
    expect(job.summary).toMatch(/0 work items created/);

    expect(fs.existsSync(path.join(yardPath, ".state", "jobs", `${job.id}.json`))).toBe(true);
    expect(ofJob(await core.listActivity({ projectId: "demo" }), job.id).map((entry) => entry.action)).toEqual(["job.succeeded", "job.started"]);
    expect(ofJob(fileLines(), job.id).map((entry) => entry.action)).toEqual(["job.started", "job.succeeded"]);
    expect(commitCount()).toBe(commits + 2);
    expect(await core.getIntakeState("demo")).toEqual({ at: job.finishedAt, status: "succeeded", summary: job.summary });
  });

  it("still lists an intake run that created a work item", async () => {
    openIssues = [{ number: 4, title: "Crash", body: "It crashes", url: "https://github.com/acme/demo/issues/4", labels: [] }];
    const job = await waitForJob((await core.startJob({ projectId: "demo", type: "intake" }, owner)).id);
    expect(job.status).toBe("succeeded");
    expect(await core.listWorkItems("demo")).toHaveLength(1);

    expect(ofJob(await core.listActivity(), job.id).map((entry) => entry.action)).toEqual(["job.succeeded", "job.started"]);
  });

  it("still lists an intake run that left issues for people, or found no GitHub signal", async () => {
    openIssues = [{ number: 5, title: "Hard", body: "b", url: "https://github.com/acme/demo/issues/5", labels: ["human-needed"] }];
    const labelled = await waitForJob((await core.startJob({ projectId: "demo", type: "intake" }, owner)).id);
    expect(labelled.summary).toContain("1 issue left for people");
    expect(ofJob(await core.listActivity(), labelled.id)).toHaveLength(2);

    await core.updateProject("demo", { signals: [] }, owner);
    const bare = await waitForJob((await core.startJob({ projectId: "demo", type: "intake" }, owner)).id);
    expect(bare.summary).toMatch(/no GitHub signal/);
    expect(ofJob(await core.listActivity(), bare.id)).toHaveLength(2);
  });

  it("skips `offset` matching entries, newest first", async () => {
    for (const title of ["one", "two", "three", "four"]) await core.createWorkItem("demo", { title, intent: "x" }, owner);
    const all = await core.listActivity();
    expect(all.length).toBeGreaterThanOrEqual(5);
    const page = await core.listActivity({ offset: 2, limit: 2 });
    expect(page).toHaveLength(2);
    expect(page).toEqual(all.slice(2, 4));
    expect(await core.listActivity({ offset: all.length })).toEqual([]);
  });

  it("keeps no intake state for a project before its first finished run, and refuses an unknown project", async () => {
    expect(await core.getIntakeState("demo")).toBeUndefined();
    await expectCode(core.getIntakeState("nope"), "not_found");
  });
});

describe("transcripts", () => {
  type Line = { kind: string; task?: string; message?: { type: string; subtype?: string; message?: { content: { type: string }[] } } };

  const transcriptPath = (jobId: string) => path.join(yardPath, ".state/jobs", `${jobId}.transcript.jsonl`);
  const readTranscript = (jobId: string): Line[] =>
    fs
      .readFileSync(transcriptPath(jobId), "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as Line);
  /** "task:<name>" for a marker, "<type>:<first block type or subtype>" for a message. */
  const shape = (line: Line) =>
    line.kind === "task" ? `task:${line.task}` : `${line.message!.type}:${line.message!.message?.content[0]?.type ?? line.message!.subtype}`;
  const textMessage = (text: string) => ({ type: "assistant", message: { content: [{ type: "text", text }] } });

  /** The real map pass for relearn-map; the test's `run` for relearn-policy. */
  async function reopen(worker: Worker): Promise<void> {
    await shutdownCore(core);
    core = await createCore({ yardPath, worker, handlers: [relearnMapHandler, policyHandler, intakeHandler] });
    await makeProject();
  }

  const twoTasks = async (ctx: JobContext) => {
    const task = { cwd: repoPath, schema: z.unknown(), jsonSchema: {}, maxTurns: 5 };
    await runWorkerTask(ctx, { ...task, instructions: "first", what: "an answer" });
    await runWorkerTask(ctx, { ...task, instructions: "second", what: "an answer", repairRound: 1 });
    return { summary: "two tasks" };
  };

  it("keeps the fake worker's messages after a task marker, and never commits them", async () => {
    await reopen(createFakeWorker());
    const job = await waitForJob((await core.startJob({ projectId: "demo", type: "relearn-map", budgetUsd: 1 }, owner)).id);
    expect(job.status).toBe("succeeded");
    expect(job.hasTranscript).toBe(true);
    expect(readTranscript(job.id).map(shape)).toEqual([
      "task:a map",
      "assistant:text",
      "assistant:tool_use",
      "user:tool_result",
      "result:success",
    ]);

    const page = await core.getJobTranscript(job.id, { offset: 1, limit: 2 });
    expect(page).toMatchObject({ available: true, total: 5, offset: 1 });
    expect(page.available && page.messages.map((line) => shape(line as unknown as Line))).toEqual(["assistant:text", "assistant:tool_use"]);
    const capped = await core.getJobTranscript(job.id, { limit: 100_000 });
    expect(capped.available && capped.messages).toHaveLength(5);

    // Transcripts hold repository contents: the yard's .gitignore must keep them out of every commit.
    expect(fs.readFileSync(path.join(yardPath, ".gitignore"), "utf8").split("\n")).toContain(".state/");
    expect(execFileSync("git", ["ls-files"], { cwd: yardPath }).toString()).not.toContain("transcript");
    const history = execFileSync("git", ["log", "--all", "--name-only", "--format="], { cwd: yardPath }).toString();
    expect(history).toContain("activity.jsonl");
    expect(history).not.toContain(".transcript.jsonl");
  });

  it("keeps what a worker sent before it failed", async () => {
    const worker: Worker = {
      name: "failing",
      async run(task) {
        task.onMessage?.(textMessage("Looking around"));
        task.onMessage?.({ type: "assistant", message: { content: [{ type: "tool_use", id: "t1", name: "Read", input: { file_path: "a" } }] } });
        throw new WorkerError("The worker stopped (error_max_turns)", 0.3);
      },
    };
    await reopen(worker);
    const job = await waitForJob((await core.startJob({ projectId: "demo", type: "relearn-map", budgetUsd: 1 }, owner)).id);
    expect(job).toMatchObject({ status: "failed", spentUsd: 0.3, hasTranscript: true });
    expect(readTranscript(job.id).map(shape)).toEqual(["task:a map", "assistant:text", "assistant:tool_use"]);
  });

  it("keeps what a worker sent before the job was cancelled", async () => {
    const worker: Worker = {
      name: "slow",
      run: (task) =>
        new Promise((_resolve, reject) => {
          task.onMessage?.(textMessage("Starting"));
          task.signal?.addEventListener("abort", () => reject(new WorkerError("The worker was cancelled.", 0)));
        }),
    };
    await reopen(worker);
    const started = await core.startJob({ projectId: "demo", type: "relearn-map", budgetUsd: 1 }, owner);
    for (let i = 0; i < 200 && !fs.existsSync(transcriptPath(started.id)); i++) await new Promise((resolve) => setTimeout(resolve, 5));
    await core.cancelJob(started.id, owner);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect((await core.getJob(started.id)).status).toBe("cancelled");
    expect(readTranscript(started.id).map(shape)).toEqual(["task:a map", "assistant:text"]);
  });

  it("writes every agent task of a job to one file, each after its own marker", async () => {
    await reopen(createFakeWorker());
    run = twoTasks;
    const job = await waitForJob((await core.startJob({ projectId: "demo", type: "relearn-policy", budgetUsd: 1 }, owner)).id);
    expect(job.status).toBe("succeeded");
    const messages = ["assistant:text", "assistant:tool_use", "user:tool_result", "result:success"];
    expect(readTranscript(job.id).map(shape)).toEqual([
      "task:an answer",
      ...messages,
      "task:an answer (repair round 1)",
      ...messages,
    ]);
  });

  it("a transcript that cannot be written is a warning in the log, not a failure", async () => {
    await reopen(createFakeWorker());
    run = async (ctx) => {
      // A folder where the file should be makes every append fail.
      fs.mkdirSync(transcriptPath(ctx.job.id), { recursive: true });
      return twoTasks(ctx);
    };
    const job = await waitForJob((await core.startJob({ projectId: "demo", type: "relearn-policy", budgetUsd: 1 }, owner)).id);
    expect(job).toMatchObject({ status: "succeeded", summary: "two tasks" });
    expect(job.hasTranscript).toBeUndefined();
    const warnings = job.log.filter((entry) => entry.message.startsWith("Warning: could not write the transcript"));
    expect(warnings).toHaveLength(1);
    // The folder still sits at the path: reading answers "unavailable" rather than throwing.
    expect(await core.getJobTranscript(job.id)).toEqual({ available: false, reason: "not-recorded" });
  });

  it("says when a job has no transcript, and refuses an unknown job", async () => {
    await makeProject();
    const job = await waitForJob((await core.startJob({ projectId: "demo", type: "relearn-map", budgetUsd: 1 }, owner)).id);
    expect(job.hasTranscript).toBeUndefined();
    expect(await core.getJobTranscript(job.id)).toEqual({ available: false, reason: "not-recorded" });
    await expectCode(core.getJobTranscript("job-00000000-zzzzzz"), "not_found");
    await expectCode(core.getJobTranscript("../tokens"), "not_found");
  });

  it("keeps the transcripts of the 50 newest jobs that have one, and leaves the job records alone", async () => {
    await reopen(createFakeWorker());
    const jobsDir = path.join(yardPath, ".state/jobs");
    const old = (i: number): Job => ({
      id: `job-20260101-old${String(i).padStart(3, "0")}`,
      projectId: "demo",
      type: "relearn-map",
      status: "succeeded",
      budgetUsd: 1,
      spentUsd: 0.1,
      worker: "fake",
      startedBy: owner,
      createdAt: new Date(Date.UTC(2026, 0, 1, 0, 0, i)).toISOString(),
      finishedAt: new Date(Date.UTC(2026, 0, 1, 0, 1, i)).toISOString(),
      summary: `old ${i}`,
      itemIds: [],
      log: [{ at: "2026-01-01T00:00:00.000Z", message: "kept" }],
      hasTranscript: true,
    });
    for (let i = 0; i < 51; i++) {
      fs.writeFileSync(path.join(jobsDir, `${old(i).id}.json`), JSON.stringify(old(i)));
      fs.writeFileSync(transcriptPath(old(i).id), `${JSON.stringify({ at: "", kind: "task", task: "old" })}\n`);
    }
    // Another project's transcripts do not count towards this one's limit.
    const other = { ...old(0), id: "job-20250101-other0", projectId: "elsewhere", createdAt: "2025-01-01T00:00:00.000Z" };
    fs.writeFileSync(path.join(jobsDir, `${other.id}.json`), JSON.stringify(other));
    fs.writeFileSync(transcriptPath(other.id), "{}\n");

    const job = await waitForJob((await core.startJob({ projectId: "demo", type: "relearn-map", budgetUsd: 1 }, owner)).id);
    for (let i = 0; i < 200 && fs.existsSync(transcriptPath(old(1).id)); i++) await new Promise((resolve) => setTimeout(resolve, 5));

    const left = fs.readdirSync(jobsDir).filter((file) => file.endsWith(".transcript.jsonl"));
    expect(left).toHaveLength(51); // 50 of this project, 1 of the other
    expect(fs.existsSync(transcriptPath(job.id))).toBe(true);
    expect(fs.existsSync(transcriptPath(old(0).id))).toBe(false);
    expect(fs.existsSync(transcriptPath(old(1).id))).toBe(false);
    expect(fs.existsSync(transcriptPath(old(2).id))).toBe(true);
    expect(fs.existsSync(transcriptPath(other.id))).toBe(true);

    expect(await core.getJob(old(0).id)).toEqual(old(0));
    expect(await core.getJobTranscript(old(0).id)).toEqual({ available: false, reason: "removed" });
    expect((await core.getJobTranscript(old(2).id)).available).toBe(true);
  });

  it("removes kept command outputs by the same rule, and keeps the job's record of them", async () => {
    await reopen(createFakeWorker());
    const jobsDir = path.join(yardPath, ".state/jobs");
    const old = (i: number): Job => {
      const id = `job-20260101-out${String(i).padStart(3, "0")}`;
      return {
        id,
        projectId: "demo",
        type: "merge",
        status: "failed",
        budgetUsd: 0,
        spentUsd: 0,
        worker: "none",
        startedBy: owner,
        createdAt: new Date(Date.UTC(2026, 0, 1, 0, 0, i)).toISOString(),
        itemIds: [],
        log: [],
        outputs: [{ command: "npm test", file: `${id}.output-1.txt` }],
      };
    };
    for (let i = 0; i < 51; i++) {
      fs.writeFileSync(path.join(jobsDir, `${old(i).id}.json`), JSON.stringify(old(i)));
      fs.writeFileSync(path.join(jobsDir, `${old(i).id}.output-1.txt`), `output ${i}\n`);
    }
    await waitForJob((await core.startJob({ projectId: "demo", type: "relearn-map", budgetUsd: 1 }, owner)).id);
    const outputFile = (i: number) => path.join(jobsDir, `${old(i).id}.output-1.txt`);
    for (let i = 0; i < 200 && fs.existsSync(outputFile(0)); i++) await new Promise((resolve) => setTimeout(resolve, 5));

    expect(fs.existsSync(outputFile(0))).toBe(false);
    expect(fs.existsSync(outputFile(1))).toBe(true);
    expect(fs.readdirSync(jobsDir).filter((file) => file.includes(".output-"))).toHaveLength(50);
    expect((await core.getJob(old(0).id)).outputs).toEqual(old(0).outputs);
    expect(await core.getJobOutput(old(0).id, 0)).toEqual({ available: false, command: "npm test", file: `${old(0).id}.output-1.txt` });
    expect(await core.getJobOutput(old(1).id, 0)).toMatchObject({ available: true, text: "output 1\n" });
  });
});

describe("jobs", () => {
  beforeEach(() => makeProject());

  it("runs a job, recording spend, log and items", async () => {
    run = async (ctx) => {
      ctx.log("exploring");
      ctx.addSpend(0.4);
      expect(ctx.remainingBudgetUsd()).toBeCloseTo(1.6);
      expect(ctx.project.id).toBe("demo");
      expect(ctx.worker.name).toBe("fake");
      await ctx.propose({ kind: "system-map", title: "Backend", body: "b" });
      await ctx.propose({ kind: "area", title: "Billing", body: "b", payload: { id: "billing", name: "Billing", paths: ["b"], description: "" } });
      return { summary: "Proposed 2 items." };
    };
    const started = await core.startJob({ projectId: "demo", type: "relearn-map", budgetUsd: 2 }, owner);
    expect(started.status).toBe("queued");
    expect(started.id).toMatch(/^job-\d{8}-[a-z0-9]{6}$/);

    const job = await waitForJob(started.id);
    expect(job).toMatchObject({ status: "succeeded", spentUsd: 0.4, summary: "Proposed 2 items.", worker: "fake", startedBy: owner });
    expect(job.itemIds).toHaveLength(2);
    expect(job.log.map((entry) => entry.message)).toEqual(["exploring"]);
    expect(job.startedAt && job.finishedAt).toBeTruthy();

    const items = await core.listQueue({ projectId: "demo" });
    expect(items).toHaveLength(2);
    expect(items.every((item) => item.jobId === job.id && item.proposedBy.kind === "system")).toBe(true);

    expect(await core.listJobs({ projectId: "demo" })).toHaveLength(1);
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
    const job = await waitForJob((await core.startJob({ projectId: "demo", type: "relearn-map", budgetUsd: 1 }, owner)).id);
    expect(job.status).toBe("stopped-budget");
    const items = await core.listQueue({ projectId: "demo", kind: "budget" });
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ status: "pending", tier: 2, jobId: job.id });
    expect(job.itemIds).toEqual([items[0]?.id]);
  });

  it("a throwing handler ends as failed", async () => {
    run = async () => {
      throw new Error("worker exploded");
    };
    const job = await waitForJob((await core.startJob({ projectId: "demo", type: "relearn-map", budgetUsd: 1 }, owner)).id);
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
    const first = await core.startJob({ projectId: "demo", type: "relearn-map", budgetUsd: 1 }, owner);
    await expectCode(core.startJob({ projectId: "demo", type: "relearn-map", budgetUsd: 1 }, owner), "conflict");
    for (let i = 0; i < 100 && (await core.getJob(first.id)).status !== "running"; i++) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }

    const cancelled = await core.cancelJob(first.id, owner);
    expect(cancelled.status).toBe("cancelled");
    expect(aborted).toBe(true);
    // The handler has not returned yet, so the project's slot is still taken.
    await expectCode(core.startJob({ projectId: "demo", type: "relearn-map", budgetUsd: 1 }, owner), "conflict");
    release();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect((await core.getJob(first.id)).status).toBe("cancelled");
    await expectCode(core.cancelJob(first.id, owner), "conflict");

    run = async () => ({ summary: "done" });
    const second = await core.startJob({ projectId: "demo", type: "relearn-map", budgetUsd: 1 }, owner);
    expect((await waitForJob(second.id)).status).toBe("succeeded");
  });

  it("with jobs at a time above 1, runs that many, one of each project-wide type, and says how many run when full", async () => {
    await core.updateProject("demo", { concurrency: 2 }, owner);
    const releases: (() => void)[] = [];
    run = () => new Promise((resolve) => releases.push(() => resolve({ summary: "done" })));
    const map = await core.startJob({ projectId: "demo", type: "relearn-map", budgetUsd: 1 }, owner);
    // A second job of the same project-wide type is refused even with a free slot.
    const same = await core.startJob({ projectId: "demo", type: "relearn-map", budgetUsd: 1 }, owner).catch((error: unknown) => error);
    expect(same).toMatchObject({ code: "conflict" });
    expect((same as Error).message).toMatch(/already has a relearn-map job/);
    const policy = await core.startJob({ projectId: "demo", type: "relearn-policy", budgetUsd: 1 }, owner);
    const full = await core.startJob({ projectId: "demo", type: "intake" }, owner).catch((error: unknown) => error);
    expect(full).toMatchObject({ code: "conflict" });
    expect((full as Error).message).toMatch(/already has 2 jobs running/);
    expect((full as Error).message).toContain(map.id);
    expect((full as Error).message).toContain(policy.id);
    for (let i = 0; i < 100 && releases.length < 2; i++) await new Promise((resolve) => setTimeout(resolve, 5));
    expect(releases).toHaveLength(2); // both ran at the same time
    for (const release of releases) release();
    expect((await waitForJob(map.id)).status).toBe("succeeded");
    expect((await waitForJob(policy.id)).status).toBe("succeeded");
  });

  it("validates the project, the budget and the checkout", async () => {
    await expectCode(core.startJob({ projectId: "nope", type: "relearn-map", budgetUsd: 1 }, owner), "not_found");
    await expectCode(core.startJob({ projectId: "demo", type: "relearn-map", budgetUsd: 0 }, owner), "invalid");
    await expectCode(core.startJob({ projectId: "demo", type: "unknown" as never, budgetUsd: 1 }, owner), "invalid");
    await core.createProject({ id: "no-repo", name: "No repo", owner: { name: "F" }, entry: "shape" }, owner);
    await expectCode(core.startJob({ projectId: "no-repo", type: "relearn-map", budgetUsd: 1 }, owner), "invalid");
    await expectCode(core.getJob("job-00000000-zzzzzz"), "not_found");
  });

  it("marks jobs interrupted by a restart as failed", async () => {
    const stale: Job = {
      id: "job-20261205-abc123",
      projectId: "demo",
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
    const next = await core.startJob({ projectId: "demo", type: "relearn-map", budgetUsd: 1 }, owner);
    expect((await waitForJob(next.id)).status).toBe("succeeded");
  });

  it("records the spend of a cancelled job and of a failing one", async () => {
    let release: () => void = () => undefined;
    run = (ctx) =>
      new Promise((resolve) => {
        ctx.addSpend(0.25);
        release = () => {
          ctx.addSpend(0.5); // the worker reports its cost as it stops
          resolve({ summary: "late" });
        };
      });
    const first = await core.startJob({ projectId: "demo", type: "relearn-map", budgetUsd: 2 }, owner);
    for (let i = 0; i < 100 && (await core.getJob(first.id)).status !== "running"; i++) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    await core.cancelJob(first.id, owner);
    release();
    await new Promise((resolve) => setTimeout(resolve, 50));
    const cancelled = await core.getJob(first.id);
    expect(cancelled).toMatchObject({ status: "cancelled", spentUsd: 0.75 });
    expect(JSON.parse(fs.readFileSync(path.join(yardPath, ".state/jobs", `${first.id}.json`), "utf8")).spentUsd).toBe(0.75);

    run = async (ctx) => {
      ctx.addSpend(1.2);
      throw new WorkerError("the run hit its turn limit", 1.2);
    };
    const failed = await waitForJob((await core.startJob({ projectId: "demo", type: "relearn-map", budgetUsd: 2 }, owner)).id);
    expect(failed).toMatchObject({ status: "failed", spentUsd: 1.2, error: "the run hit its turn limit" });
  });

  it("a damaged policy file fails the job without blocking the project or crashing", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);
    const warn = console.warn;
    console.warn = () => undefined;
    try {
      const policyFile = path.join(yardPath, "projects/demo/policy.yaml");
      const good = fs.readFileSync(policyFile, "utf8");
      fs.writeFileSync(policyFile, "codeAreas: [unclosed\n  : : :\n");
      const job = await waitForJob((await core.startJob({ projectId: "demo", type: "relearn-map", budgetUsd: 1 }, owner)).id);
      expect(job.status).toBe("failed");
      expect(job.error).toBeTruthy();
      expect(JSON.parse(fs.readFileSync(path.join(yardPath, ".state/jobs", `${job.id}.json`), "utf8")).status).toBe("failed");

      fs.writeFileSync(policyFile, good);
      const next = await core.startJob({ projectId: "demo", type: "relearn-map", budgetUsd: 1 }, owner);
      expect((await waitForJob(next.id)).status).toBe("succeeded");
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(unhandled).toEqual([]);
    } finally {
      console.warn = warn;
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("gives a job its project's queue, so it can avoid proposing twice", async () => {
    await core.createProject({ id: "other", name: "Other", owner: { name: "F" }, entry: "shape" }, owner);
    await core.propose("other", { kind: "hotspot", title: "Elsewhere", body: "b" }, system);
    await core.propose("demo", { kind: "area", title: "Billing", body: "b", payload: { id: "billing", name: "Billing", paths: ["b"], description: "" } }, system);
    let seen: string[] = [];
    let pendingAreas = 0;
    run = async (ctx) => {
      seen = (await ctx.listQueue()).map((item) => `${item.projectId}:${item.title}`);
      pendingAreas = (await ctx.listQueue({ status: "pending", kind: "area" })).length;
      return { summary: "looked" };
    };
    await waitForJob((await core.startJob({ projectId: "demo", type: "relearn-map", budgetUsd: 1 }, owner)).id);
    expect(seen).toEqual(["demo:Billing"]);
    expect(pendingAreas).toBe(1);
  });

  it("accepting a budget item starts a new job with that budget; rejecting does not", async () => {
    run = async (ctx) => {
      ctx.addSpend(1);
      throw new BudgetStop();
    };
    const stopped = await waitForJob((await core.startJob({ projectId: "demo", type: "relearn-map", budgetUsd: 1 }, owner)).id);
    const [item] = await core.listQueue({ projectId: "demo", kind: "budget" });
    expect(item?.payload).toEqual({ jobId: stopped.id, type: "relearn-map", budgetUsd: 1 });

    run = async () => ({ summary: "continued" });
    const accepted = await core.decideQueueItem("demo", item!.id, { decision: "accept" }, agent);
    let jobs = await core.listJobs({ projectId: "demo" });
    expect(jobs).toHaveLength(2);
    // The decision records the job it started, and so does the stored item.
    expect(accepted.decision?.startedJobId).toBe(jobs[0]!.id);
    expect((await core.getQueueItem("demo", item!.id)).decision?.startedJobId).toBe(jobs[0]!.id);
    const restarted = await waitForJob(jobs[0]!.id);
    expect(restarted).toMatchObject({ status: "succeeded", budgetUsd: 1, type: "relearn-map", startedBy: agent, summary: "continued" });

    // The owner can change the budget before accepting, and a rejected item starts nothing.
    run = async () => {
      throw new BudgetStop();
    };
    await waitForJob((await core.startJob({ projectId: "demo", type: "relearn-map", budgetUsd: 1 }, owner)).id);
    const pending = await core.listQueue({ projectId: "demo", kind: "budget", status: "pending" });
    expect(pending).toHaveLength(1);
    const rejected = await core.decideQueueItem("demo", pending[0]!.id, { decision: "reject" }, owner);
    expect(rejected.decision?.startedJobId).toBeUndefined();
    expect(await core.listJobs({ projectId: "demo" })).toHaveLength(3);

    await waitForJob((await core.startJob({ projectId: "demo", type: "relearn-map", budgetUsd: 1 }, owner)).id);
    const again = (await core.listQueue({ projectId: "demo", kind: "budget", status: "pending" }))[0]!;
    run = async () => ({ summary: "bigger" });
    const bigger = await core.decideQueueItem("demo", again.id, { decision: "accept", editedPayload: { ...(again.payload as object), budgetUsd: 4 } }, owner);
    jobs = await core.listJobs({ projectId: "demo" });
    expect(jobs).toHaveLength(5);
    expect(bigger.decision?.startedJobId).toBe(jobs[0]!.id);
    expect(await waitForJob(jobs[0]!.id)).toMatchObject({ status: "succeeded", budgetUsd: 4, startedBy: owner });
  });

  it("a budget item cannot be accepted while the project has a job running", async () => {
    run = async () => {
      throw new BudgetStop();
    };
    await waitForJob((await core.startJob({ projectId: "demo", type: "relearn-map", budgetUsd: 1 }, owner)).id);
    const item = (await core.listQueue({ projectId: "demo", kind: "budget" }))[0]!;

    let release: () => void = () => undefined;
    run = () => new Promise((resolve) => (release = () => resolve({ summary: "done" })));
    const busy = await core.startJob({ projectId: "demo", type: "relearn-map", budgetUsd: 1 }, owner);
    await expectCode(core.decideQueueItem("demo", item.id, { decision: "accept" }, owner), "conflict");
    expect((await core.getQueueItem("demo", item.id)).status).toBe("pending");
    for (let i = 0; i < 100 && (await core.getJob(busy.id)).status !== "running"; i++) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    release();
    await waitForJob(busy.id);
  });
});

describe("after the first run", () => {
  it("refuses a relative repo.path", async () => {
    for (const repo of [".", "checkouts/demo", "./demo", "../demo"]) {
      await expectCode(core.createProject({ id: "rel", name: "Rel", owner: { name: "F" }, entry: "relearn", repo: { path: repo } }, agent), "invalid");
    }
    const project = await core.createProject({ id: "abs", name: "Abs", owner: { name: "F" }, entry: "relearn", repo: { path: repoPath } }, agent);
    expect(project.repo.path).toBe(repoPath);
    const blank = await core.createProject({ id: "blank", name: "Blank", owner: { name: "F" }, entry: "shape", repo: { path: "  " } }, agent);
    expect(blank.repo.path).toBeUndefined();
  });

  it("the owner can edit a memory entry, which marks it as reviewed and edited by a human", async () => {
    await makeProject();
    const item = await core.propose("demo", { kind: "system-map", title: "Backend", body: "An Express API." }, system);
    await core.decideQueueItem("demo", item.id, { decision: "accept" }, agent);
    await expectCode(core.updateMemoryEntry("demo", "system-map", "backend", { body: "x" }, agent), "forbidden");
    await expectCode(core.updateMemoryEntry("demo", "system-map", "backend", { body: "x" }, system), "forbidden");
    await expectCode(core.updateMemoryEntry("demo", "system-map", "backend", {}, owner), "invalid");
    await expectCode(core.updateMemoryEntry("demo", "system-map", "backend", { title: " " }, owner), "invalid");
    await expectCode(core.updateMemoryEntry("demo", "system-map", "missing", { body: "x" }, owner), "not_found");

    const commits = commitCount();
    const updated = await core.updateMemoryEntry("demo", "system-map", "backend", { title: "Backend API", body: "An Express API on port 3001.\n" }, owner);
    expect(updated).toMatchObject({ id: "backend", title: "Backend API", body: "An Express API on port 3001.", acceptance: { by: owner, mode: "human-web", edited: true } });
    expect(await core.getMemoryEntry("demo", "system-map", "backend")).toEqual(updated);
    expect(updated.source.itemId).toBe(item.id);
    expect(commitCount()).toBe(commits + 1);
    expect((await core.listActivity({ limit: 1 }))[0]).toMatchObject({
      action: "memory.updated",
      actor: owner,
      ref: { type: "memory", id: "backend", kind: "system-map" },
    });
  });

  it("a job's markMemoryChecked records the checked commit and leaves acceptance byte-for-byte unchanged; an accepted update clears it", async () => {
    await makeProject();
    const item = await core.propose("demo", { kind: "system-map", title: "Backend", body: "An Express API.", anchor: { commit: "a".repeat(40) } }, system);
    await core.decideQueueItem("demo", item.id, { decision: "accept" }, owner);
    const file = path.join(yardPath, "projects", "demo", "memory", "system-map", "backend.md");
    const acceptanceOf = (text: string) => text.match(/^acceptance:\n(?: {2}.*\n)+/m)?.[0];
    const before = fs.readFileSync(file, "utf8");
    expect(acceptanceOf(before)).toBeDefined();
    const entryBefore = await core.getMemoryEntry("demo", "system-map", "backend");

    const commit = "b".repeat(40);
    run = async (ctx) => {
      await expectCode(ctx.markMemoryChecked("system-map", "backend", "not a commit"), "invalid");
      await expectCode(ctx.markMemoryChecked("system-map", "missing", commit), "not_found");
      await ctx.markMemoryChecked("system-map", "backend", commit);
      return { summary: "checked" };
    };
    const job = await waitForJob((await core.startJob({ projectId: "demo", type: "relearn-map", budgetUsd: 1 }, owner)).id);
    expect(job.status).toBe("succeeded");

    const after = fs.readFileSync(file, "utf8");
    expect(acceptanceOf(after)).toBe(acceptanceOf(before));
    const entry = await core.getMemoryEntry("demo", "system-map", "backend");
    expect(entry.checked).toEqual({ commit, at: expect.any(String), jobId: job.id });
    expect(entry).toEqual({ ...entryBefore, checked: entry.checked });
    expect(execFileSync("git", ["log", "--format=%s"], { cwd: yardPath }).toString()).toContain("memory.checked demo/system-map/backend");

    const update = await core.propose("demo", { kind: "system-map", title: "Backend", body: "A Hono API.", payload: { action: "update", entryId: "backend" } }, system);
    await core.decideQueueItem("demo", update.id, { decision: "accept" }, owner);
    expect((await core.getMemoryEntry("demo", "system-map", "backend")).checked).toBeUndefined();
  });

  it("the owner can retire an entry; retiring an automatically accepted one tightens that kind", async () => {
    await makeProject();
    const reviewed = await core.propose("demo", { kind: "system-map", title: "Reviewed", body: "b" }, system);
    await core.decideQueueItem("demo", reviewed.id, { decision: "accept" }, owner);
    const loosen = await core.propose("demo", { kind: "tier", title: "System map to tier 1", body: "b", payload: { target: { type: "knowledge", kind: "system-map" }, from: 2, to: 1 } }, system);
    await core.decideQueueItem("demo", loosen.id, { decision: "accept" }, owner);
    await core.propose("demo", { kind: "system-map", title: "Unreviewed", body: "wrong" }, system);
    const tierNow = async () => (await core.getPolicy("demo")).knowledgeAreas.find((area) => area.kind === "system-map")?.tierInEffect;
    expect(await tierNow()).toBe(1);

    await expectCode(core.retireMemoryEntry("demo", "system-map", "reviewed", { reason: "x" }, agent), "forbidden");
    await expectCode(core.retireMemoryEntry("demo", "system-map", "reviewed", { reason: " " }, owner), "invalid");
    await expectCode(core.retireMemoryEntry("demo", "system-map", "missing", { reason: "x" }, owner), "not_found");

    // A human-reviewed entry: retired, and the tier is left alone.
    await core.retireMemoryEntry("demo", "system-map", "reviewed", { reason: "Out of date." }, owner);
    expect(fs.existsSync(path.join(yardPath, "projects/demo/memory/system-map/reviewed.md"))).toBe(false);
    await expectCode(core.getMemoryEntry("demo", "system-map", "reviewed"), "not_found");
    expect(await tierNow()).toBe(1);
    expect((await core.listActivity({ limit: 1 }))[0]).toMatchObject({ action: "memory.retired", actor: owner, ref: { type: "item", id: reviewed.id } });
    expect((await core.listActivity({ limit: 1 }))[0]?.detail).toContain("Out of date.");

    // An automatically accepted entry: retired, and the kind is tightened at once.
    await core.retireMemoryEntry("demo", "system-map", "unreviewed", { reason: "It was wrong." }, owner);
    expect(await tierNow()).toBe(2);
    const [tightened, retired] = await core.listActivity({ limit: 2 });
    expect(tightened).toMatchObject({ action: "policy.tightened", subject: "knowledge:system-map", actor: { kind: "system" } });
    expect(retired?.action).toBe("memory.retired");
    expect(await core.listMemory("demo")).toHaveLength(0);
    expect(execFileSync("git", ["status", "--porcelain"], { cwd: yardPath }).toString().trim()).toBe("");
    // The file's history is still in git.
    expect(execFileSync("git", ["log", "--format=%s", "--", "projects/demo/memory/system-map/unreviewed.md"], { cwd: yardPath }).toString()).toContain("memory.retired");
  });

  describe("proposals to update or retire a memory entry", () => {
    const tierOf = async (kind: string) => (await core.getPolicy("demo")).knowledgeAreas.find((area) => area.kind === kind)?.tierInEffect;
    async function seed(kind: QueueItem["kind"], title: string, body = "As it was."): Promise<void> {
      const item = await core.propose("demo", { kind, title, body, areaId: "billing" }, system);
      await core.decideQueueItem("demo", item.id, { decision: "accept" }, owner);
    }
    async function mcpPropose(args: Record<string, unknown>): Promise<{ item?: QueueItem; error?: { code: string } }> {
      const client = new Client({ name: "t", version: "0" });
      const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
      await buildMcpServer(core, { id: "local-agent", manage: true, projects: "*" }).connect(serverSide);
      await client.connect(clientSide);
      const result = await client.callTool({ name: "propose", arguments: { projectId: "demo", ...args } });
      await client.close();
      return JSON.parse((result.content as { text: string }[])[0]!.text);
    }

    it("an agent proposes them through MCP propose at the kind's tier; a missing entry or a retire without a reason is refused", async () => {
      await makeProject();
      await seed("system-map", "Backend");
      const { item } = await mcpPropose({ kind: "system-map", title: "Backend", body: "Now Hono.", action: "update", entryId: "backend", evidence: ["src/server/app.ts"] });
      expect(item).toMatchObject({ status: "pending", tier: 2, kind: "system-map", payload: { action: "update", entryId: "backend" }, proposedBy: { kind: "agent" } });
      const retire = await mcpPropose({ kind: "system-map", title: "Backend", body: "Gone.", action: "retire", entryId: "backend", reason: "  The backend was removed. " });
      expect(retire.item?.payload).toEqual({ action: "retire", entryId: "backend", reason: "The backend was removed." });

      expect((await mcpPropose({ kind: "system-map", title: "X", body: "x", action: "update", entryId: "missing" })).error?.code).toBe("not_found");
      // The entry exists, but under another kind.
      expect((await mcpPropose({ kind: "hotspot", title: "X", body: "x", action: "update", entryId: "backend" })).error?.code).toBe("not_found");
      expect((await mcpPropose({ kind: "system-map", title: "X", body: "x", action: "retire", entryId: "backend" })).error?.code).toBe("invalid");
      expect((await mcpPropose({ kind: "system-map", title: "X", body: "x", entryId: "backend" })).error?.code).toBe("invalid");
      expect((await mcpPropose({ kind: "drift", title: "X", body: "x", action: "update", entryId: "backend" })).error?.code).toBe("invalid");
      await expectCode(core.propose("demo", { kind: "system-map", title: "X", body: "x", payload: { action: "retire", entryId: "backend", reason: " " } }, agent), "invalid");
      // A memory item whose payload has no action still proposes a new entry, as the learn job does.
      const learned = await core.propose("demo", { kind: "hotspot", title: "Learned", body: "b", payload: { workItemId: "w-1" } }, system);
      expect(learned.status).toBe("pending");
    });

    it("accepting an update of a system map entry rewrites the file and its anchor in one yard commit, naming the actor", async () => {
      await makeProject();
      await seed("system-map", "Backend", "An Express API.");
      const before = await core.getMemoryEntry("demo", "system-map", "backend");
      const item = await core.propose(
        "demo",
        { kind: "system-map", title: "Backend API", body: "A Hono API.", anchor: { commit: "abc123", date: "2026-12-29" }, evidence: ["src/server/app.ts"], payload: { action: "update", entryId: "backend" } },
        agent,
      );
      const commits = commitCount();
      await core.decideQueueItem("demo", item.id, { decision: "accept" }, agent);
      expect(commitCount()).toBe(commits + 1);
      const after = await core.getMemoryEntry("demo", "system-map", "backend");
      expect(after).toMatchObject({
        id: "backend",
        title: "Backend API",
        body: "A Hono API.",
        areaId: "billing",
        anchor: { commit: "abc123", date: "2026-12-29" },
        evidence: ["src/server/app.ts"],
        acceptance: { by: agent, mode: "agent-on-instruction", edited: false },
        source: { itemId: item.id, proposedBy: agent },
        createdAt: before.createdAt,
      });
      expect(await core.listMemory("demo")).toHaveLength(1);
      const [accepted, updated] = await core.listActivity({ limit: 2 });
      expect(accepted).toMatchObject({ action: "item.accepted", subject: item.id });
      expect(updated).toMatchObject({ action: "memory.updated", actor: agent, ref: { type: "memory", id: "backend", kind: "system-map" } });
      expect(execFileSync("git", ["status", "--porcelain"], { cwd: yardPath }).toString().trim()).toBe("");
    });

    it("accepting an update of a decision supersedes it with a new decision and keeps the old one", async () => {
      await makeProject();
      await seed("decision", "Use Postgres", "Postgres for everything.");
      const item = await core.propose("demo", { kind: "decision", title: "Use SQLite", body: "SQLite is enough.", payload: { action: "update", entryId: "use-postgres" } }, agent);
      expect(item).toMatchObject({ status: "pending", tier: 3 });
      await expectCode(core.decideQueueItem("demo", item.id, { decision: "accept" }, agent), "forbidden");
      // The owner may edit the proposal before accepting it.
      await core.decideQueueItem("demo", item.id, { decision: "accept", editedBody: "SQLite is enough for one host." }, owner);

      const fresh = await core.getMemoryEntry("demo", "decision", "use-sqlite");
      expect(fresh).toMatchObject({ title: "Use SQLite", body: "SQLite is enough for one host.", supersedes: "use-postgres", areaId: "billing", acceptance: { by: owner, mode: "human-web", edited: true } });
      const old = await core.getMemoryEntry("demo", "decision", "use-postgres");
      expect(old).toMatchObject({ title: "Use Postgres", body: "Postgres for everything.", supersededBy: "use-sqlite" });
      expect(old.supersedes).toBeUndefined();
      expect(fs.readFileSync(path.join(yardPath, "projects/demo/memory/decision/use-postgres.md"), "utf8")).toContain("supersededBy: use-sqlite");
      // Both stay listed.
      expect((await core.listMemory("demo", { kind: "decision" })).map((entry) => entry.id).sort()).toEqual(["use-postgres", "use-sqlite"]);
      expect((await core.listActivity({ limit: 2 }))[1]).toMatchObject({ action: "memory.updated", actor: owner, subject: "decision/use-postgres" });
    });

    it("accepting a retire deletes the entry and logs the reason; an automatically accepted entry tightens its kind", async () => {
      await makeProject();
      // A reviewed hotspot, retired on an agent's decision: the tier is left alone.
      await seed("hotspot", "Slow login");
      const retire = await core.propose("demo", { kind: "hotspot", title: "Slow login", body: "b", payload: { action: "retire", entryId: "slow-login", reason: "Fixed in the new pool." } }, agent);
      await core.decideQueueItem("demo", retire.id, { decision: "accept" }, agent);
      await expectCode(core.getMemoryEntry("demo", "hotspot", "slow-login"), "not_found");
      expect((await core.listActivity({ limit: 2 }))[1]).toMatchObject({ action: "memory.retired", actor: agent, detail: "Slow login: Fixed in the new pool." });
      expect(await tierOf("hotspot")).toBe(2);

      // System map at tier 1: the entry and its retire are both accepted automatically, and the kind tightens.
      const loosen = await core.propose("demo", { kind: "tier", title: "System map to tier 1", body: "b", payload: { target: { type: "knowledge", kind: "system-map" }, from: 2, to: 1 } }, system);
      await core.decideQueueItem("demo", loosen.id, { decision: "accept" }, owner);
      await core.propose("demo", { kind: "system-map", title: "Unreviewed", body: "wrong" }, system);
      const commits = commitCount();
      const auto = await core.propose("demo", { kind: "system-map", title: "Unreviewed", body: "b", payload: { action: "retire", entryId: "unreviewed", reason: "It was wrong." } }, agent);
      expect(auto.status).toBe("accepted");
      expect(commitCount()).toBe(commits + 1);
      expect(await core.listMemory("demo", { kind: "system-map" })).toHaveLength(0);
      expect(await tierOf("system-map")).toBe(2);
      const actions = (await core.listActivity({ limit: 4 })).map((entry) => entry.action);
      expect(actions).toEqual(["item.accepted", "policy.tightened", "memory.retired", "item.proposed"]);
      expect(execFileSync("git", ["status", "--porcelain"], { cwd: yardPath }).toString().trim()).toBe("");
    });

    it("an entry gone by the time of acceptance fails the decide with not_found and writes nothing", async () => {
      await makeProject();
      await seed("system-map", "Backend");
      const item = await core.propose("demo", { kind: "system-map", title: "Backend", body: "New.", payload: { action: "update", entryId: "backend" } }, agent);
      await core.retireMemoryEntry("demo", "system-map", "backend", { reason: "Gone." }, owner);
      const commits = commitCount();
      await expectCode(core.decideQueueItem("demo", item.id, { decision: "accept" }, owner), "not_found");
      expect(commitCount()).toBe(commits);
      expect((await core.getQueueItem("demo", item.id)).status).toBe("pending");
      expect(await core.listMemory("demo")).toHaveLength(0);
    });

    it("each memory kind follows its tier; decisions and incidents are never accepted automatically and tier 3 refuses an agent", async () => {
      await makeProject();
      for (const kind of ["decision", "incident"] as const) {
        const loosen = core.propose("demo", { kind: "tier", title: "To tier 1", body: "b", payload: { target: { type: "knowledge", kind }, from: 3, to: 1 } }, system);
        await expectCode(loosen, "invalid");
      }
      // Decisions at their cap, tier 2: an update still waits for a decision.
      const toTwo = await core.propose("demo", { kind: "tier", title: "Decisions to tier 2", body: "b", payload: { target: { type: "knowledge", kind: "decision" }, from: 3, to: 2 } }, system);
      await core.decideQueueItem("demo", toTwo.id, { decision: "accept" }, owner);

      const expected = { "system-map": 2, hotspot: 2, "open-question": 2, decision: 2, incident: 3 } as const;
      for (const [kind, tier] of Object.entries(expected) as [keyof typeof expected, 2 | 3][]) {
        await seed(kind, `Entry ${kind}`);
        const id = `entry-${kind}`;
        const update = await core.propose("demo", { kind, title: `Entry ${kind} v2`, body: "Corrected.", payload: { action: "update", entryId: id } }, agent);
        expect(update, kind).toMatchObject({ status: "pending", tier });
        if (tier === 3) {
          await expectCode(core.decideQueueItem("demo", update.id, { decision: "accept" }, agent), "forbidden");
          await core.decideQueueItem("demo", update.id, { decision: "accept" }, owner);
        } else {
          await core.decideQueueItem("demo", update.id, { decision: "accept" }, agent);
        }
        const kept = kind === "decision" ? `entry-${kind}-v2` : id;
        expect((await core.getMemoryEntry("demo", kind, kept)).body, kind).toBe("Corrected.");

        const retire = await core.propose("demo", { kind, title: "Retire", body: "b", payload: { action: "retire", entryId: kept, reason: "No longer true." } }, agent);
        expect(retire, kind).toMatchObject({ status: "pending", tier });
        if (tier === 3) await expectCode(core.decideQueueItem("demo", retire.id, { decision: "accept" }, agent), "forbidden");
        await core.decideQueueItem("demo", retire.id, { decision: "accept" }, owner);
        await expectCode(core.getMemoryEntry("demo", kind, kept), "not_found");
      }
    });
  });

  it("counts pending items and memory entries per project", async () => {
    await makeProject();
    await core.createProject({ id: "empty", name: "Empty", owner: { name: "F" }, entry: "shape" }, owner);
    const a = await core.propose("demo", { kind: "system-map", title: "A", body: "b" }, system);
    await core.propose("demo", { kind: "hotspot", title: "B", body: "b" }, system);
    const c = await core.propose("demo", { kind: "hotspot", title: "C", body: "b" }, system);
    await core.decideQueueItem("demo", a.id, { decision: "accept" }, owner);
    await core.decideQueueItem("demo", c.id, { decision: "reject" }, owner);
    expect(await core.countsByProject()).toEqual({ demo: { pending: 1, memory: 1, work: 0 }, empty: { pending: 0, memory: 0, work: 0 } });
  });

  it("activity lines link to what they are about", async () => {
    await makeProject();
    const item = await core.propose("demo", { kind: "area", title: "Billing", body: "b", payload: { id: "billing", name: "Billing", paths: ["b"], description: "" } }, system);
    await core.decideQueueItem("demo", item.id, { decision: "accept" }, owner);
    const job = await waitForJob((await core.startJob({ projectId: "demo", type: "relearn-map", budgetUsd: 1 }, owner)).id);
    const byAction = new Map((await core.listActivity()).map((entry) => [entry.action, entry.ref]));
    expect(byAction.get("project.created")).toEqual({ type: "project", id: "demo" });
    expect(byAction.get("item.proposed")).toEqual({ type: "item", id: item.id });
    expect(byAction.get("item.accepted")).toEqual({ type: "item", id: item.id });
    expect(byAction.get("policy.area-added")).toEqual({ type: "item", id: item.id });
    expect(byAction.get("job.started")).toEqual({ type: "job", id: job.id });
    expect(byAction.get("job.succeeded")).toEqual({ type: "job", id: job.id });
  });
});

describe("updating a project", () => {
  beforeEach(() => makeProject());

  it("only the owner in the web app can change a project", async () => {
    await expectCode(core.updateProject("demo", { name: "X" }, agent), "forbidden");
    await expectCode(core.updateProject("demo", { name: "X" }, system), "forbidden");
    await expectCode(core.updateProject("nope", { name: "X" }, owner), "not_found");
  });

  it("changes the given fields, logs their names and commits", async () => {
    const commits = commitCount();
    const project = await core.updateProject(
      "demo",
      {
        name: "Demo 2",
        description: "A product",
        signals: [{ kind: "github", ref: "acme/demo", excludeLabels: ["human-needed", " later "] }],
        mode: { access: "act" },
      },
      owner,
    );
    expect(project).toMatchObject({ id: "demo", name: "Demo 2", description: "A product", mode: { storage: "overlay", access: "act" } });
    expect(project.signals).toEqual([{ kind: "github", ref: "acme/demo", excludeLabels: ["human-needed", "later"] }]);
    expect(project.repo.path).toBe(repoPath);
    expect((await core.getProject("demo")).name).toBe("Demo 2");
    expect(commitCount()).toBe(commits + 1);
    const [latest] = await core.listActivity({ projectId: "demo", limit: 1 });
    expect(latest).toMatchObject({ action: "project.updated", detail: "name, description, signals, mode", ref: { type: "project", id: "demo" } });

    // Nothing actually different: no commit, no activity.
    await core.updateProject("demo", { name: "Demo 2" }, owner);
    expect(commitCount()).toBe(commits + 1);
  });

  it("validates like creation", async () => {
    await expectCode(core.updateProject("demo", { repo: { path: "relative/path" } }, owner), "invalid");
    await expectCode(core.updateProject("demo", { name: "  " }, owner), "invalid");
    await expectCode(core.updateProject("demo", { owner: { name: "" } }, owner), "invalid");
    await expectCode(core.updateProject("demo", { mode: { access: "write" as never } }, owner), "invalid");
    await expectCode(core.updateProject("demo", { signals: [{ kind: "rss" as never, ref: "x" }] }, owner), "invalid");
    expect((await core.getProject("demo")).name).toBe("Demo");
  });

  it("only the owner sets jobs at a time, a whole number from 1 to 4; 1 is the default and is not stored", async () => {
    expect((await core.getProject("demo")).concurrency).toBeUndefined();
    await expectCode(core.updateProject("demo", { concurrency: 2 }, agent), "forbidden");
    await expectCode(core.updateProject("demo", { concurrency: 2 }, system), "forbidden");
    await expectCode(core.updateProject("demo", { concurrency: 2 }, { kind: "system", id: "automation", via: "job" }), "forbidden");
    for (const bad of [0, 5, -1, 1.5, "2", null, Number.NaN]) {
      await expectCode(core.updateProject("demo", { concurrency: bad as never }, owner), "invalid");
    }
    expect((await core.getProject("demo")).concurrency).toBeUndefined();

    const made = await core.createProject({ id: "sneaky", name: "S", owner: { name: "F" }, entry: "shape", concurrency: 4 } as never, agent);
    expect(made.concurrency).toBeUndefined();

    expect((await core.updateProject("demo", { concurrency: 3 }, owner)).concurrency).toBe(3);
    expect(fs.readFileSync(path.join(yardPath, "projects/demo/project.yaml"), "utf8")).toContain("concurrency: 3");
    const [latest] = await core.listActivity({ projectId: "demo", limit: 1 });
    expect(latest).toMatchObject({ action: "project.updated", detail: "concurrency", actor: owner });
    expect((await core.updateProject("demo", { concurrency: 1 }, owner)).concurrency).toBeUndefined();
    expect(fs.readFileSync(path.join(yardPath, "projects/demo/project.yaml"), "utf8")).not.toContain("concurrency");
  });

  it("only the owner hides or shows the Getting started list; shown is not stored", async () => {
    await expectCode(core.updateProject("demo", { gettingStartedHidden: true }, agent), "forbidden");
    await expectCode(core.updateProject("demo", { gettingStartedHidden: true }, system), "forbidden");
    await expectCode(core.updateProject("demo", { gettingStartedHidden: "yes" as never }, owner), "invalid");
    expect((await core.getProject("demo")).gettingStartedHidden).toBeUndefined();

    expect((await core.updateProject("demo", { gettingStartedHidden: true }, owner)).gettingStartedHidden).toBe(true);
    expect(fs.readFileSync(path.join(yardPath, "projects/demo/project.yaml"), "utf8")).toContain("gettingStartedHidden: true");
    expect((await core.updateProject("demo", { gettingStartedHidden: false }, owner)).gettingStartedHidden).toBeUndefined();
    expect(fs.readFileSync(path.join(yardPath, "projects/demo/project.yaml"), "utf8")).not.toContain("gettingStartedHidden");
  });

    it("only the owner sets the sandbox; hosts are exact names or a leading wildcard, nothing else", async () => {
    expect((await core.getProject("demo")).sandbox).toBeUndefined();
    const on = { enabled: true, allowedDomains: ["registry.npmjs.org"] };
    await expectCode(core.updateProject("demo", { sandbox: on }, agent), "forbidden");
    await expectCode(core.updateProject("demo", { sandbox: on }, system), "forbidden");
    for (const bad of ["https://registry.npmjs.org", "registry.npmjs.org/x", "registry.npmjs.org:443", "*", "*.", "a.*.org", "user@host.org", "-bad.org", "*npmjs.org"]) {
      await expectCode(core.updateProject("demo", { sandbox: { enabled: true, allowedDomains: [bad] } }, owner), "invalid");
    }
    for (const bad of [null, "on", { enabled: "yes", allowedDomains: [] }, { enabled: true, allowedDomains: "x.org" }, { enabled: true, allowedDomains: [1] }]) {
      await expectCode(core.updateProject("demo", { sandbox: bad as never }, owner), "invalid");
    }
    expect((await core.getProject("demo")).sandbox).toBeUndefined();

    const made = await core.createProject({ id: "sneaky", name: "S", owner: { name: "F" }, entry: "shape", sandbox: on } as never, owner);
    expect(made.sandbox).toBeUndefined();

    const saved = await core.updateProject(
      "demo",
      { sandbox: { enabled: true, allowedDomains: [" Registry.NPMjs.org ", "*.npmjs.org", "registry.npmjs.org", ""] } },
      owner,
    );
    expect(saved.sandbox).toEqual({ enabled: true, allowedDomains: ["registry.npmjs.org", "*.npmjs.org"] });
    const [latest] = await core.listActivity({ projectId: "demo", limit: 1 });
    expect(latest).toMatchObject({ action: "project.updated", detail: "sandbox", actor: owner });
    expect((await core.updateProject("demo", { sandbox: { enabled: false, allowedDomains: [] } }, owner)).sandbox).toEqual({
      enabled: false,
      allowedDomains: [],
    });
  });

  it("only the owner sets sandbox.localSockets, as a boolean; missing means off", async () => {
    const on = { enabled: true, allowedDomains: [], localSockets: true };
    await expectCode(core.updateProject("demo", { sandbox: on }, agent), "forbidden");
    await expectCode(core.updateProject("demo", { sandbox: on }, system), "forbidden");
    for (const bad of ["yes", 1, null, {}]) {
      await expectCode(core.updateProject("demo", { sandbox: { enabled: true, allowedDomains: [], localSockets: bad as never } }, owner), "invalid");
    }
    expect((await core.getProject("demo")).sandbox?.localSockets).toBeUndefined();
    expect((await core.updateProject("demo", { sandbox: on }, owner)).sandbox).toEqual(on);
    expect((await core.getProject("demo")).sandbox?.localSockets).toBe(true);
    expect((await core.updateProject("demo", { sandbox: { ...on, localSockets: false } }, owner)).sandbox?.localSockets).toBe(false);
    // A project file without the field loads, and the setting is off.
    const missing = await core.updateProject("demo", { sandbox: { enabled: true, allowedDomains: [] } }, owner);
    expect(missing.sandbox).toEqual({ enabled: true, allowedDomains: [] });
    expect(fs.readFileSync(path.join(yardPath, "projects/demo/project.yaml"), "utf8")).not.toContain("localSockets");
    expect((await core.getProject("demo")).sandbox?.localSockets).toBeUndefined();
  });

  it("only the owner sets sandbox.macosCertificateService, as a boolean; it is stored only when true", async () => {
    const on = { enabled: true, allowedDomains: [], macosCertificateService: true };
    await expectCode(core.updateProject("demo", { sandbox: on }, agent), "forbidden");
    await expectCode(core.updateProject("demo", { sandbox: on }, system), "forbidden");
    for (const bad of ["yes", 1, null, {}]) {
      await expectCode(core.updateProject("demo", { sandbox: { enabled: true, allowedDomains: [], macosCertificateService: bad as never } }, owner), "invalid");
    }
    expect((await core.getProject("demo")).sandbox?.macosCertificateService).toBeUndefined();
    expect((await core.updateProject("demo", { sandbox: on }, owner)).sandbox).toEqual(on);
    expect(fs.readFileSync(path.join(yardPath, "projects/demo/project.yaml"), "utf8")).toContain("macosCertificateService: true");
    expect((await core.getProject("demo")).sandbox?.macosCertificateService).toBe(true);
    // Off, or left out, stores no field.
    for (const sandbox of [{ ...on, macosCertificateService: false }, { enabled: true, allowedDomains: [] }]) {
      expect((await core.updateProject("demo", { sandbox }, owner)).sandbox).toEqual({ enabled: true, allowedDomains: [] });
      expect(fs.readFileSync(path.join(yardPath, "projects/demo/project.yaml"), "utf8")).not.toContain("macosCertificateService");
      expect((await core.getProject("demo")).sandbox?.macosCertificateService).toBeUndefined();
    }
  });

  it("only the owner sets sandbox.localPorts, as a boolean; it is stored only when true", async () => {
    const on = { enabled: true, allowedDomains: [], localPorts: true };
    await expectCode(core.updateProject("demo", { sandbox: on }, agent), "forbidden");
    await expectCode(core.updateProject("demo", { sandbox: on }, system), "forbidden");
    for (const bad of ["yes", 1, null, {}]) {
      await expectCode(core.updateProject("demo", { sandbox: { enabled: true, allowedDomains: [], localPorts: bad as never } }, owner), "invalid");
    }
    expect((await core.getProject("demo")).sandbox?.localPorts).toBeUndefined();
    expect((await core.updateProject("demo", { sandbox: on }, owner)).sandbox).toEqual(on);
    expect(fs.readFileSync(path.join(yardPath, "projects/demo/project.yaml"), "utf8")).toContain("localPorts: true");
    expect((await core.getProject("demo")).sandbox?.localPorts).toBe(true);
    // Off, or left out, stores no field.
    for (const sandbox of [{ ...on, localPorts: false }, { enabled: true, allowedDomains: [] }]) {
      expect((await core.updateProject("demo", { sandbox }, owner)).sandbox).toEqual({ enabled: true, allowedDomains: [] });
      expect(fs.readFileSync(path.join(yardPath, "projects/demo/project.yaml"), "utf8")).not.toContain("localPorts");
      expect((await core.getProject("demo")).sandbox?.localPorts).toBeUndefined();
    }
  });

  it("only the owner sets sandbox.readPaths; the home folder, a parent, the yard and each credential place are refused with the reason", async () => {
    const on = { enabled: true, allowedDomains: [], readPaths: ["~/flutter-sdk"] };
    await expectCode(core.updateProject("demo", { sandbox: on }, agent), "forbidden");
    await expectCode(core.updateProject("demo", { sandbox: on }, system), "forbidden");
    const refusal = async (folder: string): Promise<string> => {
      const error = await core.updateProject("demo", { sandbox: { enabled: true, allowedDomains: [], readPaths: [folder] } }, owner).then(
        () => undefined,
        (caught: unknown) => caught,
      );
      expect(error).toBeInstanceOf(ShipyardError);
      expect((error as ShipyardError).code).toBe("invalid");
      return (error as ShipyardError).message;
    };
    expect(await refusal("~")).toMatch(/home folder or a folder above it/);
    expect(await refusal(os.homedir())).toMatch(/home folder or a folder above it/);
    expect(await refusal(path.dirname(os.homedir()))).toMatch(/home folder or a folder above it/);
    expect(await refusal("/")).toMatch(/home folder or a folder above it/);
    expect(await refusal(yardPath)).toMatch(/overlaps the yard/);
    expect(await refusal(path.join(yardPath, ".state"))).toMatch(/overlaps the yard/);
    expect(await refusal("relative/dir")).toMatch(/not an absolute folder/);
    for (const place of REFUSED_HOME_PLACES) expect(await refusal(`~/${place.path}`)).toContain(`overlaps ~/${place.path}: ${place.reason}.`);
    expect(await refusal("~/.config")).toContain("overlaps ~/.config/gh");
    for (const bad of ["~/x", [1], {}]) {
      await expectCode(core.updateProject("demo", { sandbox: { enabled: true, allowedDomains: [], readPaths: bad as never } }, owner), "invalid");
    }
    expect((await core.getProject("demo")).sandbox).toBeUndefined();

    // Kept as given, trimmed and without duplicates; an empty list is no value.
    const saved = await core.updateProject("demo", { sandbox: { ...on, readPaths: [" ~/flutter-sdk ", "/opt/dart", "~/flutter-sdk", ""] } }, owner);
    expect(saved.sandbox).toEqual({ enabled: true, allowedDomains: [], readPaths: ["~/flutter-sdk", "/opt/dart"] });
    expect(fs.readFileSync(path.join(yardPath, "projects/demo/project.yaml"), "utf8")).toContain("~/flutter-sdk");
    expect((await core.updateProject("demo", { sandbox: { ...on, readPaths: [] } }, owner)).sandbox).toEqual({ enabled: true, allowedDomains: [] });
  });

  it("only the owner sets sandbox.writePaths; refused folders say why, and the owner's list is stored trimmed and de-duplicated", async () => {
    const sdk = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "shipyard-core-sdk-")));
    const cache = path.join(sdk, "bin", "cache");
    fs.mkdirSync(cache, { recursive: true });
    try {
      const on = { enabled: true, allowedDomains: [], writePaths: [cache] };
      await expectCode(core.updateProject("demo", { sandbox: on }, agent), "forbidden");
      await expectCode(core.updateProject("demo", { sandbox: on }, system), "forbidden");
      const refusal = async (folder: string): Promise<string> => {
        const error = await core.updateProject("demo", { sandbox: { enabled: true, allowedDomains: [], writePaths: [folder] } }, owner).then(
          () => undefined,
          (caught: unknown) => caught,
        );
        expect((error as ShipyardError).code).toBe("invalid");
        return (error as ShipyardError).message;
      };
      expect(await refusal("~")).toMatch(/home folder or a folder above it.*writePaths/);
      expect(await refusal("/usr")).toMatch(/system folder/);
      expect(await refusal(path.join(sdk, "missing"))).toMatch(/not an existing folder/);
      expect(await refusal(path.join(yardPath, ".state"))).toMatch(/holds the yard with the job worktrees/);
      expect(await refusal(repoPath)).toMatch(/projects' checkouts/);
      for (const bad of ["/x", [1], {}]) {
        await expectCode(core.updateProject("demo", { sandbox: { enabled: true, allowedDomains: [], writePaths: bad as never } }, owner), "invalid");
      }
      expect((await core.getProject("demo")).sandbox).toBeUndefined();

      const saved = await core.updateProject("demo", { sandbox: { ...on, writePaths: [` ${cache} `, sdk, cache, ""] } }, owner);
      expect(saved.sandbox).toEqual({ enabled: true, allowedDomains: [], writePaths: [cache, sdk] });
      expect(fs.readFileSync(path.join(yardPath, "projects/demo/project.yaml"), "utf8")).not.toContain("writeRefused");
      expect((await core.updateProject("demo", { sandbox: { ...on, writePaths: [] } }, owner)).sandbox).toEqual({ enabled: true, allowedDomains: [] });
    } finally {
      fs.rmSync(sdk, { recursive: true, force: true });
    }
  });

  it("the scratch home's variables are reserved secret names", async () => {
    for (const name of ["HOME", "XDG_CONFIG_HOME", "XDG_CACHE_HOME", "XDG_DATA_HOME", "GIT_CONFIG_GLOBAL", "NPM_CONFIG_CACHE"]) {
      await expectCode(core.setSecret("demo", { name, value: "x" }, owner), "invalid");
    }
  });

  it("tier changes are not blocked in observe mode", async () => {
    const area = await core.propose("demo", { kind: "area", title: "Billing", body: "b", payload: { id: "billing", name: "Billing", paths: ["b"], description: "" } }, system);
    await core.decideQueueItem("demo", area.id, { decision: "accept" }, owner);
    expect((await core.getProject("demo")).mode.access).toBe("observe");
    const tier = await core.propose("demo", { kind: "tier", title: "Billing to 3", body: "b", payload: { target: { type: "code", areaId: "billing" }, from: 0, to: 3 } }, system);
    await core.decideQueueItem("demo", tier.id, { decision: "accept" }, owner);
    expect((await core.getPolicy("demo")).codeAreas[0]?.tierInEffect).toBe(3);
  });
});

describe("checkouts", () => {
  let root: string;
  let seed: string;
  let origin: string;
  let checkouts: string;

  const git = (cwd: string, ...args: string[]): string =>
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...args], {
      cwd,
      stdio: ["ignore", "pipe", "pipe"],
    })
      .toString()
      .trim();
  /** Commits a file in the seed repository and pushes it to origin. Returns the new tip. */
  const pushCommit = (file: string, text: string): string => {
    fs.writeFileSync(path.join(seed, file), text);
    git(seed, "add", file);
    git(seed, "commit", "-q", "-m", `write ${file}`);
    git(seed, "push", "-q", "origin", "main");
    return git(seed, "rev-parse", "HEAD");
  };
  const openWith = async (extra: { git?: Parameters<typeof createCore>[0]["git"] } = {}): Promise<void> => {
    await shutdownCore(core);
    core = await createCore({
      yardPath,
      worker: fakeWorker,
      handlers: [handler, shapeHandler, policyHandler, intakeHandler],
      checkoutsRoot: checkouts,
      ...extra,
    });
  };
  const create = (id: string, repo: Project["repo"], actor: Actor = owner) =>
    core.createProject({ id, name: id, owner: { name: "Ada" }, entry: "relearn", repo }, actor);

  beforeEach(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "shipyard-checkouts-"));
    seed = path.join(root, "seed");
    origin = path.join(root, "origin.git");
    checkouts = path.join(root, "checkouts");
    fs.mkdirSync(seed);
    git(seed, "init", "-q", "-b", "main");
    fs.writeFileSync(path.join(seed, "README.md"), "one\n");
    git(seed, "add", "README.md");
    git(seed, "commit", "-q", "-m", "first");
    git(root, "clone", "-q", "--bare", seed, origin);
    git(seed, "remote", "add", "origin", origin);
    await openWith();
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("refuses a checkouts folder inside the yard", async () => {
    await expect(createCore({ yardPath, worker: fakeWorker, handlers: [], checkoutsRoot: path.join(yardPath, "checkouts") })).rejects.toThrow(
      /outside the yard/,
    );
  });

  it("creating a project with a remote and no path clones it first and stores the absolute path", async () => {
    const project = await create("widget", { remote: origin });
    const target = path.join(checkouts, "widget");
    expect(project.repo.path).toBe(target);
    expect(fs.existsSync(path.join(target, ".git"))).toBe(true);
    expect(fs.readFileSync(path.join(target, "README.md"), "utf8")).toBe("one\n");
    const stored = parseYaml(fs.readFileSync(path.join(yardPath, "projects/widget/project.yaml"), "utf8")) as Project;
    expect(stored.repo).toEqual({ remote: origin, path: target });
    // The clone is not in the yard, so nothing of it is committed there.
    expect(execFileSync("git", ["ls-files"], { cwd: yardPath }).toString()).not.toContain("README.md");
  });

  it("a failed clone saves nothing and leaves no folder", async () => {
    await expect(create("widget", { remote: path.join(root, "missing.git") })).rejects.toThrow(/Could not clone/);
    expect(fs.existsSync(path.join(yardPath, "projects", "widget"))).toBe(false);
    expect(fs.existsSync(path.join(checkouts, "widget"))).toBe(false);
  });

  it("refuses when the target folder or the id is taken, before cloning", async () => {
    fs.mkdirSync(path.join(checkouts, "widget"), { recursive: true });
    await expectCode(create("widget", { remote: origin }), "conflict");
    expect(fs.readdirSync(path.join(checkouts, "widget"))).toEqual([]);
    await create("other", { path: repoPath });
    const calls: string[][] = [];
    await openWith({ git: async (args) => (calls.push(args), "") });
    await expectCode(create("other", { remote: origin }), "conflict");
    expect(calls).toEqual([]);
  });

  it("tries a GitHub remote over SSH first, then HTTPS", async () => {
    const urls: string[] = [];
    await openWith({
      git: async (args) => {
        const at = args.indexOf("clone");
        const [url, target] = [args[at + 2]!, args[at + 3]!];
        urls.push(url);
        expect(args).toContain("core.hooksPath=/dev/null");
        if (url.startsWith("git@")) throw new Error("Permission denied (publickey).");
        execFileSync("git", ["init", "-q", target]);
        return "";
      },
    });
    const project = await create("widget", { remote: "https://github.com/acme/widget" });
    expect(urls).toEqual(["git@github.com:acme/widget.git", "https://github.com/acme/widget.git"]);
    expect(project.repo.path).toBe(path.join(checkouts, "widget"));
    expect(fs.existsSync(path.join(checkouts, "widget", ".git"))).toBe(true);
  });

  it("stores owner/name as the full GitHub form and clones it over SSH first, then HTTPS", async () => {
    const urls: string[] = [];
    await openWith({
      git: async (args) => {
        const at = args.indexOf("clone");
        const [url, target] = [args[at + 2]!, args[at + 3]!];
        urls.push(url);
        if (url.startsWith("git@")) throw new Error("Permission denied (publickey).");
        execFileSync("git", ["init", "-q", target]);
        return "";
      },
    });
    const project = await create("widget", { remote: " acme/widget.git " });
    expect(urls).toEqual(["git@github.com:acme/widget.git", "https://github.com/acme/widget.git"]);
    expect(project.repo.remote).toBe("https://github.com/acme/widget");

    await create("kept", { path: repoPath });
    const updated = await core.updateProject("kept", { repo: { path: repoPath, remote: "acme/widget" } }, owner);
    expect(updated.repo.remote).toBe("https://github.com/acme/widget");
  });

  it.each(["a/b/c", "/a/b", "./a/b", "~/a/b", "C:a/b", "./b", "../b", "a/.."])("stores the remote %s unchanged", async (remote) => {
    const project = await create("widget", { path: repoPath, remote });
    expect(project.repo.remote).toBe(remote);
  });

  it("a non-GitHub remote that does not exist keeps git's line and names the accepted forms", async () => {
    const missing = path.join(root, "missing.git");
    const error = await create("widget", { remote: missing }).catch((caught: Error) => caught);
    expect(String(error)).toMatch(new RegExp(`${missing.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}: fatal: repository '.*' does not exist`));
    expect(String(error)).toContain(
      "A GitHub repository can be given as owner/name, https://github.com/owner/name or git@github.com:owner/name.git.",
    );
  });

  it("an owner update giving a remote and no path clones; a project with a path is never cloned", async () => {
    await create("widget", {});
    const updated = await core.updateProject("widget", { repo: { remote: origin } }, owner);
    expect(updated.repo.path).toBe(path.join(checkouts, "widget"));
    expect(fs.existsSync(path.join(checkouts, "widget", ".git"))).toBe(true);

    await create("kept", { path: repoPath });
    // Even an update that leaves out the stored path does not clone.
    const kept = await core.updateProject("kept", { repo: { remote: origin } }, owner);
    expect(kept.repo).toEqual({ remote: origin });
    expect(fs.existsSync(path.join(checkouts, "kept"))).toBe(false);
    await core.updateProject("kept", { repo: { path: repoPath, remote: origin } }, owner);
    expect(fs.existsSync(path.join(checkouts, "kept"))).toBe(false);
  });

  describe("updating a checkout", () => {
    let checkout: string;
    const head = () => git(checkout, "rev-parse", "HEAD");

    beforeEach(async () => {
      checkout = (await create("widget", { remote: origin })).repo.path!;
    });

    it("fast-forwards a clean checkout to the remote tip, for the owner and for an agent", async () => {
      const tip = pushCommit("a.txt", "a\n");
      const result = await core.updateCheckout("widget", {}, owner);
      expect(result).toMatchObject({ branch: "main", after: tip, reset: false });
      expect(head()).toBe(tip);
      const [latest] = await core.listActivity({ projectId: "widget", limit: 1 });
      expect(latest).toMatchObject({ action: "project.checkout-updated", actor: owner });

      const next = pushCommit("b.txt", "b\n");
      await core.updateCheckout("widget", {}, agent);
      expect(head()).toBe(next);
      const [byAgent] = await core.listActivity({ projectId: "widget", limit: 1 });
      expect(byAgent).toMatchObject({ action: "project.checkout-updated", actor: agent });
    });

    it("refuses while a job is queued or running, and while a build worktree exists", async () => {
      const before = head();
      pushCommit("a.txt", "a\n");
      let release: () => void = () => undefined;
      run = () => new Promise((resolve) => (release = () => resolve({ summary: "done" })));
      const busy = await core.startJob({ projectId: "widget", type: "relearn-map", budgetUsd: 1 }, owner);
      await expectCode(core.updateCheckout("widget", {}, owner), "conflict");
      expect(head()).toBe(before);
      for (let i = 0; i < 100 && (await core.getJob(busy.id)).status !== "running"; i++) {
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      release();
      await waitForJob(busy.id);

      fs.mkdirSync(path.join(yardPath, ".state", "worktrees", "widget", "w-1"), { recursive: true });
      await expectCode(core.updateCheckout("widget", {}, owner), "conflict");
      expect(head()).toBe(before);
    });

    it("leaves a dirty or diverged checkout as it is without discardLocal", async () => {
      const before = head();
      pushCommit("a.txt", "a\n");
      fs.writeFileSync(path.join(checkout, "README.md"), "mine\n");
      await expectCode(core.updateCheckout("widget", {}, owner), "conflict");
      expect(head()).toBe(before);
      expect(fs.readFileSync(path.join(checkout, "README.md"), "utf8")).toBe("mine\n");

      git(checkout, "commit", "-q", "-am", "local");
      const local = head();
      await expectCode(core.updateCheckout("widget", {}, owner), "conflict");
      expect(head()).toBe(local);
      expect(git(checkout, "status", "--porcelain")).toBe("");
    });

    it("discards local changes only for the owner in the web app", async () => {
      const tip = pushCommit("a.txt", "a\n");
      fs.writeFileSync(path.join(checkout, "README.md"), "mine\n");
      fs.writeFileSync(path.join(checkout, "stray.txt"), "untracked\n");
      const before = head();

      await expectCode(core.updateCheckout("widget", { discardLocal: true }, agent), "forbidden");
      expect(head()).toBe(before);
      expect(fs.readFileSync(path.join(checkout, "README.md"), "utf8")).toBe("mine\n");

      const result = await core.updateCheckout("widget", { discardLocal: true }, owner);
      expect(result).toMatchObject({ after: tip, reset: true });
      expect(head()).toBe(tip);
      expect(fs.readFileSync(path.join(checkout, "README.md"), "utf8")).toBe("one\n");
      expect(fs.existsSync(path.join(checkout, "stray.txt"))).toBe(false);
      const [latest] = await core.listActivity({ projectId: "widget", limit: 1 });
      expect(latest).toMatchObject({ action: "project.checkout-reset", actor: owner });
    });
  });
});

describe("work items", () => {
  beforeEach(() => makeProject());

  const issue = (number: number, repo = "acme/demo"): WorkSource => ({
    type: "github-issue",
    repo,
    number,
    url: `https://github.com/${repo}/issues/${number}`,
    labels: ["bug"],
    author: "ana",
  });

  it("a yard from before work items has none", async () => {
    expect(await core.listWorkItems("demo")).toEqual([]);
    expect((await core.countsByProject()).demo?.work).toBe(0);
    await expectCode(core.getWorkItem("demo", "w-20260101-aaaaaa"), "not_found");
  });

  it("the owner and agents create work items, stored as a readable file", async () => {
    const commits = commitCount();
    const manual = await core.createWorkItem("demo", { title: " Add export ", intent: "Let people export.\n" }, owner);
    expect(manual).toMatchObject({ title: "Add export", intent: "Let people export.", status: "new", source: { type: "manual" }, createdBy: owner });
    expect(manual.id).toMatch(/^w-\d{8}-[a-z0-9]{6}$/);
    const fromIssue = await core.createWorkItem("demo", { title: "Crash", intent: "", source: issue(7) }, agent);
    expect(fromIssue.source).toEqual(issue(7));
    expect(commitCount()).toBe(commits + 2);

    const file = fs.readFileSync(path.join(yardPath, "projects/demo/work", manual.id, "item.md"), "utf8");
    expect(file).toContain("title: Add export");
    expect(file).toContain("status: new");
    expect(file.trimEnd().endsWith("Let people export.")).toBe(true);

    expect((await core.listWorkItems("demo")).map((item) => item.id).sort()).toEqual([manual.id, fromIssue.id].sort());
    expect(await core.listWorkItems("demo", { status: "ready" })).toEqual([]);
    expect((await core.getWorkItem("demo", manual.id)).spec).toBeUndefined();
    expect((await core.countsByProject()).demo?.work).toBe(2);
    const created = (await core.listActivity()).find((entry) => entry.action === "work.created" && entry.subject === manual.id);
    expect(created?.ref).toEqual({ type: "work", id: manual.id });
  });

  it("refuses bad input and a second work item for the same issue", async () => {
    await expectCode(core.createWorkItem("demo", { title: "", intent: "x" }, owner), "invalid");
    await expectCode(core.createWorkItem("demo", { title: "T", intent: "x", source: { type: "github-issue", repo: "a/b", number: 0, url: "u", labels: [] } }, owner), "invalid");
    await expectCode(core.createWorkItem("demo", { title: "T", intent: "x", source: { type: "rss" } as never }, owner), "invalid");
    await core.createWorkItem("demo", { title: "Crash", intent: "x", source: issue(7) }, owner);
    await expectCode(core.createWorkItem("demo", { title: "Crash again", intent: "x", source: issue(7, "Acme/Demo") }, agent), "conflict");
    await core.createWorkItem("demo", { title: "Other", intent: "x", source: issue(8) }, owner);
    await core.createWorkItem("demo", { title: "Other repo", intent: "x", source: issue(7, "acme/other") }, owner);
    expect(await core.listWorkItems("demo")).toHaveLength(3);
  });

  it("a spec item is tier 3, moves the work item to spec-review, and only the owner can decide it", async () => {
    const work = await core.createWorkItem("demo", { title: "Add export", intent: "x" }, owner);
    const item = await core.propose("demo", { kind: "spec", title: "Spec: Add export", body: "Do this.", payload: specPayload(work.id) }, system);
    expect(item.tier).toBe(3);
    expect(item.status).toBe("pending");
    expect(await core.getWorkItem("demo", work.id)).toMatchObject({ item: { status: "spec-review", specItemId: item.id } });
    expect((await core.canDecide("demo", item.id, agent)).allowed).toBe(false);
    await expectCode(core.decideQueueItem("demo", item.id, { decision: "accept" }, agent), "forbidden");
    expect((await core.canDecide("demo", item.id, owner)).allowed).toBe(true);
    // A second spec while one is waiting is refused.
    await expectCode(core.propose("demo", { kind: "spec", title: "Again", body: "b", payload: specPayload(work.id) }, system), "conflict");
  });

  it("validates the spec payload", async () => {
    const work = await core.createWorkItem("demo", { title: "Add export", intent: "x" }, owner);
    await expectCode(core.propose("demo", { kind: "spec", title: "S", body: "b" }, system), "invalid");
    await expectCode(core.propose("demo", { kind: "spec", title: "S", body: "b", payload: specPayload("w-20260101-zzzzzz") }, system), "invalid");
    await expectCode(core.propose("demo", { kind: "spec", title: "S", body: "b", payload: specPayload(work.id, { acceptanceCriteria: "one" }) }, system), "invalid");
    await expectCode(core.propose("demo", { kind: "spec", title: "S", body: "b", payload: specPayload(work.id, { tier: 7 }) }, system), "invalid");
    await expectCode(core.propose("demo", { kind: "spec", title: "S", body: "b", payload: specPayload(work.id, { memoryRefs: [{ kind: "nope", id: "x" }] }) }, system), "invalid");
    expect((await core.getWorkItem("demo", work.id)).item.status).toBe("new");
    expect(await core.listQueue({ projectId: "demo" })).toHaveLength(0);
  });

  it("refuses a spec past the margin of any limit with a TooLongError naming the field, and stores nothing", async () => {
    const work = await core.createWorkItem("demo", { title: "Add export", intent: "x" }, owner);
    const words = (n: number) => Array.from({ length: n }, (_, i) => `w${i}`).join(" ");
    const over = (limit: number) => lengthCeiling(limit) + 1;
    const card = (extra: Record<string, unknown> = {}) => ({ headline: "Add an export.", attention: [], notVerified: [], ...extra });
    const cases: { body?: string; extra: Record<string, unknown>; field: string }[] = [
      { body: words(over(TEXT_LIMITS.specBodyWords)), extra: {}, field: "body" },
      { extra: { acceptanceCriteria: ["Short.", words(over(TEXT_LIMITS.criterionWords))] }, field: "acceptanceCriteria[1]" },
      { extra: { memoryRefs: [{ kind: "decision", id: "d", why: words(over(TEXT_LIMITS.memoryRefWhyWords)) }] }, field: "memoryRefs[0].why" },
      { extra: { card: card({ headline: words(over(TEXT_LIMITS.headlineWords)) }) }, field: "card.headline" },
      { extra: { card: card({ attention: Array(over(TEXT_LIMITS.attentionItems)).fill("A risk.") }) }, field: "card.attention" },
      { extra: { card: card({ attention: [words(over(TEXT_LIMITS.bulletWords))] }) }, field: "card.attention[0]" },
      { extra: { card: card({ notVerified: Array(over(TEXT_LIMITS.notVerifiedItems)).fill("A gap.") }) }, field: "card.notVerified" },
      { extra: { card: card({ notVerified: ["ok", words(over(TEXT_LIMITS.bulletWords))] }) }, field: "card.notVerified[1]" },
    ];
    for (const entry of cases) {
      const error = await core
        .propose("demo", { kind: "spec", title: "S", body: entry.body ?? "b", payload: specPayload(work.id, entry.extra) }, system)
        .then(
          () => undefined,
          (caught: unknown) => caught,
        );
      expect(error, entry.field).toBeInstanceOf(TooLongError);
      expect((error as TooLongError).code).toBe("invalid");
      expect((error as TooLongError).field).toBe(entry.field);
      expect((error as TooLongError).overruns.map((overrun) => overrun.field)).toEqual([entry.field]);
      expect((error as TooLongError).message).toContain(entry.field);
    }
    expect((await core.getWorkItem("demo", work.id)).item.status).toBe("new");
    expect(await core.listQueue({ projectId: "demo" })).toHaveLength(0);
    // Within the margin, at ceil(limit * 1.2), the spec is taken with no mark.
    const atCeiling = specPayload(work.id, {
      acceptanceCriteria: [words(lengthCeiling(TEXT_LIMITS.criterionWords))],
      memoryRefs: [{ kind: "decision", id: "d", why: words(lengthCeiling(TEXT_LIMITS.memoryRefWhyWords)) }],
      card: card({
        headline: words(lengthCeiling(TEXT_LIMITS.headlineWords)),
        attention: Array(lengthCeiling(TEXT_LIMITS.attentionItems)).fill(words(lengthCeiling(TEXT_LIMITS.bulletWords))),
        notVerified: Array(lengthCeiling(TEXT_LIMITS.notVerifiedItems)).fill("A gap."),
      }),
    });
    const item = await core.propose("demo", { kind: "spec", title: "S", body: words(lengthCeiling(TEXT_LIMITS.specBodyWords)), payload: atCeiling }, system);
    expect((item.payload as SpecPayload).lengthOverruns).toBeUndefined();
    expect((await core.listActivity({ projectId: "demo" })).some((entry) => entry.action === "item.over-limit")).toBe(false);
  });

  it("puts the margin at ceil(limit * 1.2), for word and entry-count limits alike", () => {
    expect(LENGTH_MARGIN).toBe(0.2);
    expect(SHORTEN_ROUNDS).toBe(2);
    expect(lengthCeiling(TEXT_LIMITS.headlineWords)).toBe(30);
    expect(lengthCeiling(TEXT_LIMITS.specBodyWords)).toBe(300);
    expect(lengthCeiling(TEXT_LIMITS.reviserAccountWords)).toBe(144);
    expect(lengthCeiling(TEXT_LIMITS.attentionItems)).toBe(5);
    expect(lengthCeiling(TEXT_LIMITS.notVerifiedItems)).toBe(4);
    for (const limit of Object.values(TEXT_LIMITS)) expect(lengthCeiling(limit)).toBe(Math.ceil((limit * 12) / 10));
  });

  it("refuses a spec with two fields past the margin with one TooLongError that names both", async () => {
    const work = await core.createWorkItem("demo", { title: "Add export", intent: "x" }, owner);
    const words = (n: number) => Array.from({ length: n }, (_, i) => `w${i}`).join(" ");
    const body = words(lengthCeiling(TEXT_LIMITS.specBodyWords) + 1);
    const headline = words(lengthCeiling(TEXT_LIMITS.headlineWords) + 1);
    const error = await core
      .propose("demo", { kind: "spec", title: "S", body, payload: specPayload(work.id, { card: { headline, attention: [], notVerified: [] } }) }, system)
      .then(
        () => undefined,
        (caught: unknown) => caught,
      );
    expect(error).toBeInstanceOf(TooLongError);
    const tooLong = error as TooLongError;
    expect(tooLong.overruns).toEqual([
      { field: "body", count: lengthCeiling(TEXT_LIMITS.specBodyWords) + 1, limit: TEXT_LIMITS.specBodyWords, unit: "words" },
      { field: "card.headline", count: lengthCeiling(TEXT_LIMITS.headlineWords) + 1, limit: TEXT_LIMITS.headlineWords, unit: "words" },
    ]);
    expect(tooLong.message).toContain(`body is ${lengthCeiling(TEXT_LIMITS.specBodyWords) + 1} words; the limit is ${TEXT_LIMITS.specBodyWords}`);
    expect(tooLong.message).toContain(`card.headline is ${lengthCeiling(TEXT_LIMITS.headlineWords) + 1} words; the limit is ${TEXT_LIMITS.headlineWords}`);
    expect(await core.listQueue({ projectId: "demo" })).toHaveLength(0);
  });

  it("a job may hand over a spec still over a limit: stored as written, marked on the payload and in the activity, never at tier 1", async () => {
    const work = await core.createWorkItem("demo", { title: "Add export", intent: "x" }, owner);
    const words = (n: number) => Array.from({ length: n }, (_, i) => `w${i}`).join(" ");
    const body = `${words(lengthCeiling(TEXT_LIMITS.specBodyWords) + 5)}\n\nThe end.`;
    const criterion = words(lengthCeiling(TEXT_LIMITS.criterionWords) + 2);
    const refused: unknown[] = [];
    run = async (ctx) => {
      const id = ctx.job.params?.workItemId as string;
      await ctx.setWorkStatus(id, "shaping");
      const input = { kind: "spec" as const, title: "Spec", body, payload: specPayload(id, { acceptanceCriteria: [criterion] }) };
      // Without the option, a job is refused like anyone else.
      await ctx.propose(input).catch((error: unknown) => refused.push(error));
      await ctx.propose(input, { acceptOverLimit: true });
      return { summary: "shaped" };
    };
    const job = await waitForJob((await core.startJob({ projectId: "demo", type: "shape", budgetUsd: 1, params: { workItemId: work.id } }, owner)).id);
    expect(job.status).toBe("succeeded");
    expect(refused[0]).toBeInstanceOf(TooLongError);
    const [item] = await core.listQueue({ projectId: "demo", kind: "spec" });
    expect(item!.body).toBe(body);
    expect((item!.payload as SpecPayload).acceptanceCriteria).toEqual([criterion]);
    const overruns = [
      { field: "body", count: lengthCeiling(TEXT_LIMITS.specBodyWords) + 5 + 2, limit: TEXT_LIMITS.specBodyWords, unit: "words" },
      { field: "acceptanceCriteria[0]", count: lengthCeiling(TEXT_LIMITS.criterionWords) + 2, limit: TEXT_LIMITS.criterionWords, unit: "words" },
    ];
    expect((item!.payload as SpecPayload).lengthOverruns).toEqual(overruns);
    expect(item!.tier).not.toBe(1);
    const marked = (await core.listActivity({ projectId: "demo" })).find((entry) => entry.action === "item.over-limit");
    expect(marked?.subject).toBe(item!.id);
    expect(marked?.detail).toContain(`body: ${overruns[0]!.count - TEXT_LIMITS.specBodyWords} words over its limit of ${TEXT_LIMITS.specBodyWords}`);
    expect(marked?.detail).toContain("acceptanceCriteria[0]: 8 words over its limit of 30");
    // The mark stays with the spec the owner accepts as it is.
    await core.decideQueueItem("demo", item!.id, { decision: "accept" }, owner);
    expect((await core.getWorkItem("demo", work.id)).spec?.lengthOverruns).toEqual(overruns);
  });

  it("the propose that the owner's API and MCP call never stores text over a limit, nor takes a mark from the caller", async () => {
    const work = await core.createWorkItem("demo", { title: "Add export", intent: "x" }, owner);
    const words = (n: number) => Array.from({ length: n }, (_, i) => `w${i}`).join(" ");
    const long = words(lengthCeiling(TEXT_LIMITS.specBodyWords) + 1);
    // Extra arguments and fields are ignored: the option exists only on the job's context.
    const propose = core.propose.bind(core) as unknown as (...args: unknown[]) => Promise<unknown>;
    const attempts = [
      propose("demo", { kind: "spec", title: "S", body: long, payload: specPayload(work.id) }, system, { acceptOverLimit: true }),
      propose("demo", { kind: "spec", title: "S", body: long, payload: specPayload(work.id), acceptOverLimit: true }, system),
    ];
    for (const attempt of attempts) {
      expect(await attempt.then(() => undefined, (caught: unknown) => caught)).toBeInstanceOf(TooLongError);
    }
    expect(await core.listQueue({ projectId: "demo" })).toHaveLength(0);
    // A mark the caller writes into the payload is dropped.
    const marked = specPayload(work.id, { lengthOverruns: [{ field: "body", count: 999, limit: 250, unit: "words" }] });
    const item = await core.propose("demo", { kind: "spec", title: "S", body: "Short.", payload: marked }, system);
    expect((item.payload as SpecPayload).lengthOverruns).toBeUndefined();
  });

  it("keeps a spec's card through acceptance, and a spec without a card loads as before", async () => {
    const work = await core.createWorkItem("demo", { title: "Add export", intent: "x" }, owner);
    const card = { headline: "Add a CSV export.", attention: ["It touches billing."], notVerified: ["Large files."] };
    const item = await core.propose("demo", { kind: "spec", title: "Spec", body: "b", payload: specPayload(work.id, { card }) }, system);
    expect((await core.getQueueItem("demo", item.id)).payload).toMatchObject({ card });
    await core.decideQueueItem("demo", item.id, { decision: "accept" }, owner);
    expect((await core.getWorkItem("demo", work.id)).spec?.card).toEqual(card);

    const plain = await core.createWorkItem("demo", { title: "Plain", intent: "x" }, owner);
    const old = await core.propose("demo", { kind: "spec", title: "Spec", body: "b", payload: specPayload(plain.id) }, system);
    const loaded = await core.getQueueItem("demo", old.id);
    expect(loaded.body).toBe("b");
    expect((loaded.payload as SpecPayload).card).toBeUndefined();
  });

  it("accepting a spec writes spec.md, using the owner's edits, and makes the work ready", async () => {
    const work = await core.createWorkItem("demo", { title: "Add export", intent: "x" }, owner);
    const item = await core.propose("demo", { kind: "spec", title: "Spec: Add export", body: "Do this.", payload: specPayload(work.id), anchor: { commit: "abc" } }, system);
    await expectCode(
      core.decideQueueItem("demo", item.id, { decision: "accept", editedPayload: specPayload("w-20260101-other1") }, owner),
      "invalid",
    );
    await core.decideQueueItem(
      "demo",
      item.id,
      { decision: "accept", editedBody: "Do that.", editedPayload: specPayload(work.id, { acceptanceCriteria: ["It exports", "It is fast"] }) },
      owner,
    );
    const { item: ready, spec } = await core.getWorkItem("demo", work.id);
    expect(ready.status).toBe("ready");
    expect(spec).toMatchObject({
      workItemId: work.id,
      body: "Do that.",
      acceptanceCriteria: ["It exports", "It is fast"],
      areaIds: ["billing"],
      tier: 3,
      anchor: { commit: "abc" },
      acceptance: { by: owner, edited: true },
      source: { itemId: item.id },
    });
    const file = fs.readFileSync(path.join(yardPath, "projects/demo/work", work.id, "spec.md"), "utf8");
    expect(file).toContain("acceptanceCriteria:");
    expect(file.trimEnd().endsWith("Do that.")).toBe(true);
    // Authorised work takes no further spec.
    await expectCode(core.propose("demo", { kind: "spec", title: "Again", body: "b", payload: specPayload(work.id) }, system), "conflict");
    const statuses = (await core.listActivity()).filter((entry) => entry.action === "work.status").map((entry) => entry.detail);
    expect(statuses).toEqual(["spec-review -> ready", "new -> spec-review"]);
  });

  it("rejecting a spec sends the work item back to new, so it can be shaped again", async () => {
    const work = await core.createWorkItem("demo", { title: "Add export", intent: "x" }, owner);
    const item = await core.propose("demo", { kind: "spec", title: "Spec", body: "b", payload: specPayload(work.id) }, system);
    await core.decideQueueItem("demo", item.id, { decision: "reject", note: "Too broad" }, owner);
    const { item: back, spec } = await core.getWorkItem("demo", work.id);
    expect(back.status).toBe("new");
    expect(spec).toBeUndefined();
    const second = await core.propose("demo", { kind: "spec", title: "Spec 2", body: "b", payload: specPayload(work.id) }, system);
    expect((await core.getWorkItem("demo", work.id)).item.specItemId).toBe(second.id);
  });

  it("only the owner drops a work item, with a reason; a waiting spec is rejected with it", async () => {
    const work = await core.createWorkItem("demo", { title: "Add export", intent: "x" }, owner);
    const item = await core.propose("demo", { kind: "spec", title: "Spec", body: "b", payload: specPayload(work.id) }, system);
    await expectCode(core.dropWorkItem("demo", work.id, { reason: "no" }, agent), "forbidden");
    await expectCode(core.dropWorkItem("demo", work.id, { reason: " " }, owner), "invalid");
    await expectCode(core.dropWorkItem("demo", "w-20260101-zzzzzz", { reason: "no" }, owner), "not_found");

    const dropped = await core.dropWorkItem("demo", work.id, { reason: "Not needed" }, owner);
    expect(dropped).toMatchObject({ status: "dropped", dropReason: "Not needed" });
    expect(await core.getQueueItem("demo", item.id)).toMatchObject({ status: "rejected", decision: { note: "work item dropped", by: owner } });
    expect((await core.countsByProject()).demo?.work).toBe(0);
    await expectCode(core.dropWorkItem("demo", work.id, { reason: "again" }, owner), "conflict");
    await expectCode(core.propose("demo", { kind: "spec", title: "Spec", body: "b", payload: specPayload(work.id) }, system), "conflict");
    const [latest] = await core.listActivity({ projectId: "demo", limit: 1 });
    expect(latest).toMatchObject({ action: "work.dropped", ref: { type: "work", id: work.id } });
  });

  it("a ready work item can still be dropped", async () => {
    const work = await core.createWorkItem("demo", { title: "Add export", intent: "x" }, owner);
    const item = await core.propose("demo", { kind: "spec", title: "Spec", body: "b", payload: specPayload(work.id) }, system);
    await core.decideQueueItem("demo", item.id, { decision: "accept" }, owner);
    expect((await core.dropWorkItem("demo", work.id, { reason: "Changed our mind" }, owner)).status).toBe("dropped");
  });

  it("restoring a work item dropped in spec review gives back the same spec, pending, as it was", async () => {
    const work = await core.createWorkItem("demo", { title: "Add export", intent: "x" }, owner);
    const assumption = { question: "Which format?", assumption: "CSV.", reason: "The simplest." };
    const item = await core.propose(
      "demo",
      { kind: "spec", title: "Spec", body: "b", payload: specPayload(work.id, { openQuestions: ["Who pays?", "When?"], assumptions: [assumption] }) },
      system,
    );
    await core.settleSpecQuestion("demo", item.id, 0, { state: "answered", answer: "The customer" }, owner);
    const before = await core.getQueueItem("demo", item.id);
    expect(before.questions?.length).toBeGreaterThan(0);
    await core.dropWorkItem("demo", work.id, { reason: "Wrong one" }, owner);

    expect(await core.restorePreview("demo", work.id, owner)).toEqual({ status: "spec-review", pendingSpec: true });
    const commits = commitCount();
    const activity = activityCount();
    const restored = await core.restoreWorkItem("demo", work.id, owner);
    expect(restored.status).toBe("spec-review");
    expect(restored.dropReason).toBeUndefined();
    expect(restored.specItemId).toBe(item.id);
    expect(await core.getQueueItem("demo", item.id)).toEqual(before);
    expect(commitCount()).toBe(commits + 1);
    expect(lastCommit()).toContain(`work.restored demo/${work.id} by`);
    expect(lastCommit()).toContain("owner");
    expect(activityCount()).toBe(activity + 1);
    const [latest] = await core.listActivity({ projectId: "demo", limit: 1 });
    expect(latest).toMatchObject({ action: "work.restored", actor: owner, detail: "dropped -> spec-review", ref: { type: "work", id: work.id } });
    // The drop's reason stays readable in the history.
    expect((await core.listActivity({ projectId: "demo" })).find((a) => a.action === "work.dropped")?.detail).toContain("Wrong one");
  });

  it("restoring a dropped ready work item gives it back as ready, and nothing starts", async () => {
    const work = await core.createWorkItem("demo", { title: "Add export", intent: "x" }, owner);
    const item = await core.propose("demo", { kind: "spec", title: "Spec", body: "b", payload: specPayload(work.id) }, system);
    await core.decideQueueItem("demo", item.id, { decision: "accept" }, owner);
    await core.dropWorkItem("demo", work.id, { reason: "Wrong one" }, owner);
    const jobsBefore = (await core.listJobs({ projectId: "demo" })).length;

    expect(await core.restorePreview("demo", work.id, owner)).toEqual({ status: "ready", pendingSpec: false });
    const restored = await core.restoreWorkItem("demo", work.id, owner);
    expect(restored.status).toBe("ready");
    expect(restored.dropReason).toBeUndefined();
    const view = await core.getWorkItem("demo", work.id);
    expect(view.item.dropReason).toBeUndefined();
    expect(view.spec).toBeDefined();
    expect(view.autoStart).toBeUndefined();
    expect(await core.listJobs({ projectId: "demo" })).toHaveLength(jobsBefore);
    expect((await core.listJobs({ projectId: "demo" })).some((job) => job.params?.workItemId === work.id)).toBe(false);
  });

  it("restoring a work item dropped with no spec gives it back as new", async () => {
    const work = await core.createWorkItem("demo", { title: "Add export", intent: "x" }, owner);
    await core.dropWorkItem("demo", work.id, { reason: "no" }, owner);
    expect((await core.restoreWorkItem("demo", work.id, owner)).status).toBe("new");
  });

  it("only the owner restores, and only a dropped work item", async () => {
    const work = await core.createWorkItem("demo", { title: "Add export", intent: "x" }, owner);
    await expect(core.restoreWorkItem("demo", work.id, owner)).rejects.toThrow(/is new; only a dropped work item can be restored/);
    await expectCode(core.restorePreview("demo", work.id, owner), "conflict");
    await core.dropWorkItem("demo", work.id, { reason: "no" }, owner);
    const commits = commitCount();
    await expectCode(core.restoreWorkItem("demo", work.id, agent), "forbidden");
    await expectCode(core.restoreWorkItem("demo", work.id, system), "forbidden");
    await expectCode(core.restorePreview("demo", work.id, agent), "forbidden");
    expect(commitCount()).toBe(commits);
    expect((await core.getWorkItem("demo", work.id)).item.status).toBe("dropped");
  });
});

describe("reading a work item's issue again", () => {
  const source: WorkSource = {
    type: "github-issue",
    repo: "acme/demo",
    number: 7,
    url: "https://github.com/acme/demo/issues/7",
    labels: ["bug"],
  };
  let current: IssueSnapshot;
  let readError: Error | undefined;
  let reads: Array<[string, number]>;

  beforeEach(async () => {
    current = { number: 7, title: "Crash", body: "It crashes.", url: source.type === "github-issue" ? source.url : "", labels: ["bug"], state: "OPEN" };
    readError = undefined;
    reads = [];
    await shutdownCore(core);
    core = await createCore({
      yardPath,
      worker: fakeWorker,
      handlers: [handler, shapeHandler],
      issueSource: {
        async getIssue(repo, number) {
          reads.push([repo, number]);
          if (readError) throw readError;
          return structuredClone(current);
        },
      },
    });
    await core.createProject(
      { id: "demo", name: "Demo", owner: { name: "Ada" }, entry: "relearn", repo: { path: repoPath }, signals: [{ kind: "github", ref: "acme/demo" }] },
      owner,
    );
  });

  const create = () => core.createWorkItem("demo", { title: "Crash", intent: "It crashes.", source }, system);
  const itemFile = (id: string) => fs.readFileSync(path.join(yardPath, "projects/demo/work", id, "item.md"), "utf8");
  const shapeOnce = (id: string) => {
    run = async (ctx) => {
      await ctx.setWorkStatus(id, "shaping");
      await ctx.propose({ kind: "spec", title: "Spec", body: "b", payload: specPayload(id, { openQuestions: [] }) });
      return { summary: "shaped" };
    };
    return core.startJob({ projectId: "demo", type: "shape", budgetUsd: 1, params: { workItemId: id } }, owner).then((job) => waitForJob(job.id));
  };

  it("updates the title, intent and labels to the issue's current ones, and the next shape reads them", async () => {
    const work = await create();
    current = { ...current, title: " Crash on save ", body: "It crashes when saving.\n\n", labels: ["bug", "urgent"] };
    const result = await core.rereadIssue("demo", work.id, owner);
    expect(result).toMatchObject({
      changed: true,
      textChanged: true,
      canShape: true,
      excludedLabels: [],
      before: { title: "Crash", intent: "It crashes.", labels: ["bug"] },
      after: { title: "Crash on save", intent: "It crashes when saving.", labels: ["bug", "urgent"] },
    });
    expect(reads).toEqual([["acme/demo", 7]]);
    const { item } = await core.getWorkItem("demo", work.id);
    expect(item).toMatchObject({ title: "Crash on save", intent: "It crashes when saving.", status: "new", source: { ...source, labels: ["bug", "urgent"] } });
    expect(lastCommit()).toContain("work.issue-reread");

    let seen = "";
    run = async (ctx) => {
      seen = (await ctx.getWorkItem(work.id)).item.intent;
      return { summary: "read" };
    };
    await waitForJob((await core.startJob({ projectId: "demo", type: "shape", budgetUsd: 1, params: { workItemId: work.id } }, owner)).id);
    expect(seen).toBe("It crashes when saving.");
  });

  it("leaves the file untouched when nothing changed, and still logs the reread with its actor", async () => {
    const work = await create();
    const before = itemFile(work.id);
    const result = await core.rereadIssue("demo", work.id, owner);
    expect(result).toMatchObject({ changed: false, textChanged: false });
    expect(itemFile(work.id)).toBe(before);
    const entry = (await core.listActivity({ projectId: "demo" })).find((a) => a.action === "work.issue-reread");
    expect(entry).toMatchObject({ actor: owner, subject: work.id, ref: { type: "work", id: work.id } });
    expect(entry?.detail).toContain("nothing changed");
  });

  it("refuses a closed issue or one that cannot be read, and says why", async () => {
    const work = await create();
    const before = itemFile(work.id);
    const activity = activityCount();
    current = { ...current, title: "Other", state: "CLOSED" };
    await expect(core.rereadIssue("demo", work.id, owner)).rejects.toThrow(/closed/);
    readError = new Error("Could not resolve to an issue with the number of 7.");
    await expect(core.rereadIssue("demo", work.id, owner)).rejects.toThrow(/Could not resolve to an issue/);
    expect(itemFile(work.id)).toBe(before);
    expect(activityCount()).toBe(activity);
  });

  it("only the owner rereads, only a github-issue item, and not once done or dropped", async () => {
    const work = await create();
    await expectCode(core.rereadIssue("demo", work.id, agent), "forbidden");
    await expectCode(core.rereadIssue("demo", work.id, system), "forbidden");
    const manual = await core.createWorkItem("demo", { title: "M", intent: "" }, owner);
    await expectCode(core.rereadIssue("demo", manual.id, owner), "invalid");
    await core.dropWorkItem("demo", work.id, { reason: "no" }, owner);
    await expectCode(core.rereadIssue("demo", work.id, owner), "conflict");
    expect(reads).toEqual([]);
  });

  it("the restore preview reports the issue's state, unknown when it cannot be read, and never reopens it", async () => {
    const work = await create();
    await core.dropWorkItem("demo", work.id, { reason: "no" }, owner);
    expect((await core.restorePreview("demo", work.id, owner)).issueState).toBe("open");
    current = { ...current, state: "CLOSED" };
    expect(await core.restorePreview("demo", work.id, owner)).toEqual({ status: "new", pendingSpec: false, issueState: "closed" });
    readError = new Error("network");
    expect((await core.restorePreview("demo", work.id, owner)).issueState).toBe("unknown");
    expect((await core.restoreWorkItem("demo", work.id, owner)).status).toBe("new");
  });

  it("applies a label intake excludes, with a warning", async () => {
    const work = await create();
    current = { ...current, labels: ["bug", "human-needed"] };
    const result = await core.rereadIssue("demo", work.id, owner);
    expect(result).toMatchObject({ changed: true, textChanged: false, excludedLabels: ["human-needed"] });
    expect((await core.getWorkItem("demo", work.id)).item.source).toMatchObject({ labels: ["bug", "human-needed"] });
  });

  it("leaves the status, the accepted spec and a running job alone", async () => {
    const work = await create();
    expect((await shapeOnce(work.id)).status).toBe("succeeded");
    const specItemId = (await core.getWorkItem("demo", work.id)).item.specItemId!;
    await core.decideQueueItem("demo", specItemId, { decision: "accept" }, owner);
    const accepted = await core.getWorkItem("demo", work.id);
    expect(accepted.item.status).toBe("ready");

    current = { ...current, body: "New text." };
    const result = await core.rereadIssue("demo", work.id, owner);
    expect(result).toMatchObject({ changed: true, textChanged: true, canShape: false });
    const after = await core.getWorkItem("demo", work.id);
    expect(after.item).toMatchObject({ status: "ready", specItemId, intent: "New text." });
    expect(after.item.changeItemId).toBe(accepted.item.changeItemId);
    expect(after.spec).toEqual(accepted.spec);
    expect(after.change).toEqual(accepted.change);
    expect(await core.getQueueItem("demo", specItemId)).toMatchObject({ status: "accepted" });

    // A job under way keeps running, and its item keeps its status.
    const other = await core.createWorkItem("demo", { title: "Crash", intent: "", source: { ...source, number: 8 } }, system);
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    run = async (ctx) => {
      await ctx.setWorkStatus(other.id, "shaping");
      await held;
      return { summary: "done" };
    };
    const job = await core.startJob({ projectId: "demo", type: "shape", budgetUsd: 1, params: { workItemId: other.id } }, owner);
    for (let i = 0; i < 200 && (await core.getWorkItem("demo", other.id)).item.status !== "shaping"; i++) await new Promise((r) => setTimeout(r, 5));
    current = { ...current, number: 8, title: "Changed" };
    expect((await core.rereadIssue("demo", other.id, owner)).canShape).toBe(false);
    expect((await core.getJob(job.id)).status).toBe("running");
    expect((await core.getWorkItem("demo", other.id)).item).toMatchObject({ status: "shaping", title: "Changed" });
    release();
    expect((await waitForJob(job.id)).status).toBe("succeeded");
  });

  it("the gh reader makes one read-only call and parses its answer", async () => {
    expect(() => issueViewArgs("not a repo; rm -rf", 1)).toThrow();
    const calls: string[][] = [];
    const reader = createGhIssueReader({
      exec: async (_file, args) => {
        calls.push(args);
        return { stdout: JSON.stringify({ number: 7, title: "T", body: null, url: "u", labels: [{ name: "bug" }], author: { login: "ana" }, state: "OPEN" }), stderr: "" };
      },
    });
    expect(await reader.getIssue("acme/demo", 7)).toEqual({ number: 7, title: "T", body: "", url: "u", labels: ["bug"], author: "ana", state: "OPEN" });
    expect(calls).toEqual([["issue", "view", "7", "--repo", "acme/demo", "--json", "number,title,body,url,labels,author,state"]]);
    const failing = createGhIssueReader({ exec: async () => Promise.reject(new Error("HTTP 404: Not Found")) });
    await expect(failing.getIssue("acme/demo", 7)).rejects.toThrow("Could not read issue acme/demo#7: HTTP 404: Not Found");
  });

  it("intake still skips known issues without reading them again", async () => {
    const work = await create();
    await shutdownCore(core);
    const listed = [{ number: 7, title: "Crash, edited", body: "Edited.", url: "u", labels: [] }];
    core = await createCore({
      yardPath,
      worker: fakeWorker,
      handlers: [createIntakeHandler({ issues: { listOpenIssues: async () => listed } })],
      issueSource: { getIssue: async (repo, number) => (reads.push([repo, number]), current) },
    });
    expect((await waitForJob((await core.startJob({ projectId: "demo", type: "intake" }, owner)).id)).status).toBe("succeeded");
    expect(await core.listWorkItems("demo")).toHaveLength(1);
    expect((await core.getWorkItem("demo", work.id)).item).toMatchObject({ title: "Crash", intent: "It crashes." });
    expect(reads).toEqual([]);
  });

  describe("with images", () => {
    const ID = "0f1e2d3c-4b5a-6978-8a9b-0c1d2e3f4a5b";
    const LINK = `https://github.com/user-attachments/assets/${ID}`;
    const OTHER = "https://user-images.githubusercontent.com/1/other.png";
    const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
    const GIF = new TextEncoder().encode("GIF89a-other");
    const imagesDir = (id: string) => path.join(yardPath, "projects/demo/work", id, "images");
    const withImages = (images: { link: string; data: Uint8Array; type: "image/png" | "image/gif" }[], skipped: { link: string; reason: string }[] = []) =>
      core.createWorkItem("demo", { title: "Crash", intent: `It crashes. ![shot](${LINK})`, source, images: { images, skipped } }, system);

    it("stores an issue's images with the work item, commits them, and serves only the listed files", async () => {
      const work = await withImages([{ link: LINK, type: "image/png", data: PNG }], [{ link: OTHER, reason: "It is not a PNG, JPEG, GIF or WebP image." }]);
      expect(work.images).toEqual([{ file: expect.stringMatching(/^[0-9a-f]{16}\.png$/), link: LINK, type: "image/png" }]);
      expect(work.skippedImages).toEqual([{ link: OTHER, reason: "It is not a PNG, JPEG, GIF or WebP image." }]);
      const file = work.images![0]!.file;
      expect(fs.readFileSync(path.join(imagesDir(work.id), file))).toEqual(Buffer.from(PNG));
      expect(itemFile(work.id)).toContain(LINK);
      expect(execFileSync("git", ["-C", yardPath, "ls-files", "projects/demo/work"], { encoding: "utf8" })).toContain(`${work.id}/images/${file}`);
      expect((await core.listActivity({ projectId: "demo" })).find((a) => a.action === "work.created")?.detail).toContain("1 image(s) not stored");

      const image = await core.getWorkImage("demo", work.id, file);
      expect(image.type).toBe("image/png");
      expect(Buffer.from(image.data)).toEqual(Buffer.from(PNG));
      await expectCode(core.getWorkImage("demo", work.id, "item.md"), "not_found");
      await expectCode(core.getWorkImage("demo", work.id, `../${work.id}/item.md`), "not_found");
    });

    it("takes images only from a job creating an issue's work item", async () => {
      const images = { images: [{ link: LINK, type: "image/png" as const, data: PNG }], skipped: [] };
      await expectCode(core.createWorkItem("demo", { title: "T", intent: "", source, images }, owner), "invalid");
      await expectCode(core.createWorkItem("demo", { title: "T", intent: "", images }, system), "invalid");
      await expectCode(
        core.createWorkItem("demo", { title: "T", intent: "", source, images: { images: [{ link: LINK, type: "text/html", data: PNG }], skipped: [] } } as never, system),
        "invalid",
      );
    });

    it("rereads added and removed images, keeps one that could not be read this time, and logs the change", async () => {
      const work = await withImages([{ link: LINK, type: "image/png", data: PNG }]);
      const first = work.images![0]!.file;

      current = { ...current, body: `It crashes. ![shot](${LINK}) ![more](${OTHER})`, images: { images: [{ link: LINK, type: "image/png", data: PNG }, { link: OTHER, type: "image/gif", data: GIF }], skipped: [] } };
      const added = await core.rereadIssue("demo", work.id, owner);
      expect(added).toMatchObject({ changed: true, images: { added: [OTHER], removed: [] } });
      expect(added.item.images!.map((image) => image.link)).toEqual([LINK, OTHER]);
      expect(fs.readdirSync(imagesDir(work.id)).sort()).toEqual(added.item.images!.map((image) => image.file).sort());
      const log = async () => (await core.listActivity({ projectId: "demo" })).find((a) => a.action === "work.issue-reread")?.detail;
      expect(await log()).toContain("images (1 added, 0 removed) changed");

      // The first image could not be read this time, but its link is still there: the stored copy stays.
      current = { ...current, images: { images: [{ link: OTHER, type: "image/gif", data: GIF }], skipped: [{ link: LINK, reason: "It could not be read: timeout." }] } };
      const same = await core.rereadIssue("demo", work.id, owner);
      expect(same).toMatchObject({ changed: false });
      expect(same.images).toBeUndefined();
      expect(fs.existsSync(path.join(imagesDir(work.id), first))).toBe(true);

      current = { ...current, body: `It crashes. ![more](${OTHER})`, images: { images: [{ link: OTHER, type: "image/gif", data: GIF }], skipped: [] } };
      const removed = await core.rereadIssue("demo", work.id, owner);
      expect(removed).toMatchObject({ changed: true, textChanged: true, images: { added: [], removed: [LINK] } });
      expect(fs.existsSync(path.join(imagesDir(work.id), first))).toBe(false);
      expect(await log()).toContain("images (0 added, 1 removed) changed");
    });

    it("copies the images outside the yard for a job's agents, and removes the copy when the job ends", async () => {
      const work = await withImages([{ link: LINK, type: "image/png", data: PNG }]);
      let staged: { path: string; link: string }[] = [];
      let yardDir: string | undefined;
      run = async (ctx) => {
        yardDir = ctx.projectYardDir;
        staged = await ctx.stageImages!(work.id);
        expect(fs.readFileSync(staged[0]!.path)).toEqual(Buffer.from(PNG));
        return { summary: "read" };
      };
      await waitForJob((await core.startJob({ projectId: "demo", type: "shape", budgetUsd: 1, params: { workItemId: work.id } }, owner)).id);
      expect(staged).toEqual([{ path: expect.stringContaining(path.join(os.tmpdir(), "shipyard-images-")), link: LINK }]);
      expect(path.relative(yardPath, staged[0]!.path).startsWith("..")).toBe(true);
      expect(path.relative(repoPath, staged[0]!.path).startsWith("..")).toBe(true);
      expect(fs.existsSync(path.dirname(staged[0]!.path))).toBe(false);
      // The project's own directory in the yard, which only the shape job passes on to its agent.
      expect(yardDir).toBe(path.join(yardPath, "projects", "demo"));
    });

    it("the gh reader downloads the images of the issue it reads", async () => {
      const signed = `https://private-user-images.githubusercontent.com/1/2-${ID}.png?jwt=x`;
      const calls: string[][] = [];
      const reader = createGhIssueReader({
        exec: async (_file, args) => {
          calls.push(args);
          const body = `![shot](${LINK})`;
          return { stdout: args[0] === "api" ? JSON.stringify({ body_html: `<img src="${signed}">` }) : JSON.stringify({ number: 7, title: "T", body, url: "u", labels: [], state: "OPEN" }), stderr: "" };
        },
        fetch: (async (url: string) => {
          expect(url).toBe(signed);
          return new Response(PNG, { status: 200 });
        }) as unknown as typeof fetch,
      });
      const issue = await reader.getIssue("acme/demo", 7);
      expect(calls.map((args) => args[0])).toEqual(["issue", "api"]);
      expect(issue.images).toEqual({ images: [{ link: LINK, type: "image/png", data: Buffer.from(PNG) }], skipped: [] });
    });
  });
});

describe("jobs with work items", () => {
  beforeEach(() => makeProject());

  it("a job that uses no worker needs no budget and no checkout", async () => {
    await core.createProject({ id: "bare", name: "Bare", owner: { name: "F" }, entry: "shape" }, owner);
    run = async (ctx) => {
      expect(ctx.remainingBudgetUsd()).toBe(0);
      const made = await ctx.createWorkItem({
        title: "Crash",
        intent: "It crashes",
        source: { type: "github-issue", repo: "acme/bare", number: 3, url: "https://github.com/acme/bare/issues/3", labels: [] },
      });
      expect(made.createdBy).toMatchObject({ kind: "system", id: "intake", jobId: ctx.job.id });
      expect(await ctx.listWorkItems({ status: "new" })).toHaveLength(1);
      expect((await ctx.getWorkItem(made.id)).item.title).toBe("Crash");
      return { summary: "1 created" };
    };
    const job = await waitForJob((await core.startJob({ projectId: "bare", type: "intake", budgetUsd: 9 }, agent)).id);
    expect(job).toMatchObject({ status: "succeeded", budgetUsd: 0, summary: "1 created" });
    expect(await core.listWorkItems("bare")).toHaveLength(1);
    // A worker job on the same project still needs its checkout and a budget.
    await expectCode(core.startJob({ projectId: "bare", type: "relearn-policy", budgetUsd: 1 }, owner), "invalid");
    await expectCode(core.startJob({ projectId: "demo", type: "relearn-policy" }, owner), "invalid");
  });

  it("shape needs a new work item named in its params, and carries the params on the job", async () => {
    const work = await core.createWorkItem("demo", { title: "Add export", intent: "x" }, owner);
    await expectCode(core.startJob({ projectId: "demo", type: "shape", budgetUsd: 1 }, owner), "invalid");
    await expectCode(core.startJob({ projectId: "demo", type: "shape", budgetUsd: 1, params: { workItemId: "w-20260101-zzzzzz" } }, owner), "invalid");
    await expectCode(core.startJob({ projectId: "demo", type: "shape", budgetUsd: 1, params: [] as never }, owner), "invalid");

    run = async (ctx) => {
      const id = ctx.job.params?.workItemId as string;
      expect((await ctx.setWorkStatus(id, "shaping")).status).toBe("shaping");
      await ctx.propose({ kind: "spec", title: "Spec", body: "b", payload: specPayload(id) });
      return { summary: "shaped" };
    };
    const job = await waitForJob((await core.startJob({ projectId: "demo", type: "shape", budgetUsd: 1, params: { workItemId: work.id } }, owner)).id);
    expect(job).toMatchObject({ status: "succeeded", params: { workItemId: work.id } });
    expect((await core.getWorkItem("demo", work.id)).item.status).toBe("spec-review");
    // No longer new: it cannot be shaped again until the spec is rejected.
    await expectCode(core.startJob({ projectId: "demo", type: "shape", budgetUsd: 1, params: { workItemId: work.id } }, owner), "conflict");
  });

  it("a job may only move a work item between new and shaping", async () => {
    const work = await core.createWorkItem("demo", { title: "Add export", intent: "x" }, owner);
    const seen: string[] = [];
    run = async (ctx) => {
      await ctx.setWorkStatus(work.id, "shaping");
      await ctx.setWorkStatus(work.id, "shaping").catch((error: ShipyardError) => seen.push(error.code));
      await ctx.setWorkStatus(work.id, "ready" as never).catch((error: ShipyardError) => seen.push(error.code));
      await ctx.setWorkStatus(work.id, "new");
      await ctx.setWorkStatus(work.id, "new").catch((error: ShipyardError) => seen.push(error.code));
      return { summary: "ok" };
    };
    await waitForJob((await core.startJob({ projectId: "demo", type: "shape", budgetUsd: 1, params: { workItemId: work.id } }, owner)).id);
    expect(seen).toEqual(["conflict", "invalid", "conflict"]);
    expect((await core.getWorkItem("demo", work.id)).item.status).toBe("new");
  });

  it("a stopped shape job restarts with the same params when its budget item is accepted", async () => {
    const work = await core.createWorkItem("demo", { title: "Add export", intent: "x" }, owner);
    run = async () => {
      throw new BudgetStop();
    };
    const stopped = await waitForJob((await core.startJob({ projectId: "demo", type: "shape", budgetUsd: 1, params: { workItemId: work.id } }, owner)).id);
    const [item] = await core.listQueue({ projectId: "demo", kind: "budget" });
    expect(item?.payload).toEqual({ jobId: stopped.id, type: "shape", budgetUsd: 1, params: { workItemId: work.id } });
    run = async () => ({ summary: "continued" });
    await core.decideQueueItem("demo", item!.id, { decision: "accept" }, owner);
    const [latest] = await core.listJobs({ projectId: "demo" });
    expect(await waitForJob(latest!.id)).toMatchObject({ status: "succeeded", type: "shape", params: { workItemId: work.id } });
  });

  it("setProposedTier records a suggestion without changing the tier in effect", async () => {
    const area = await core.propose("demo", { kind: "area", title: "Billing", body: "b", payload: { id: "billing", name: "Billing", paths: ["b"], description: "" } }, system);
    await core.decideQueueItem("demo", area.id, { decision: "accept" }, owner);
    const seen: string[] = [];
    run = async (ctx) => {
      await ctx.setProposedTier("billing", 3, ["touches money", " "]);
      await ctx.setProposedTier("nope", 3, []).catch((error: ShipyardError) => seen.push(error.code));
      await ctx.setProposedTier("billing", 9 as never, []).catch((error: ShipyardError) => seen.push(error.code));
      return { summary: "ok" };
    };
    await waitForJob((await core.startJob({ projectId: "demo", type: "relearn-policy", budgetUsd: 1 }, owner)).id);
    expect(seen).toEqual(["invalid", "invalid"]);
    expect((await core.getPolicy("demo")).codeAreas[0]).toMatchObject({ tierInEffect: 0, proposedTier: 3, proposedEvidence: ["touches money"] });
    expect((await core.listActivity()).some((entry) => entry.action === "policy.tier-proposed" && entry.subject === "code:billing")).toBe(true);
  });
});

describe("automation", () => {
  const buildHandler: JobHandler = { type: "build", run: (ctx) => run(ctx) };
  const automationActor = { kind: "system", id: "automation", via: "job" };
  const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
  const repoGit = (args: string[]) =>
    execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@localhost", "-c", "commit.gpgsign=false", ...args], {
      cwd: repoPath,
      stdio: ["ignore", "pipe", "pipe"],
    });

  beforeEach(async () => {
    repoGit(["init", "-q", "-b", "main"]);
    fs.writeFileSync(path.join(repoPath, "readme.md"), "# Readme\n");
    repoGit(["add", "-A"]);
    repoGit(["commit", "-q", "-m", "first"]);
    await shutdownCore(core);
    core = await createCore({ yardPath, worker: fakeWorker, handlers: [handler, shapeHandler, policyHandler, intakeHandler, buildHandler] });
    await makeProject();
  });

  /** A work item with a spec waiting for review. */
  async function specFor(title = "Add export"): Promise<{ workId: string; itemId: string }> {
    const work = await core.createWorkItem("demo", { title, intent: "x" }, owner);
    const item = await core.propose("demo", { kind: "spec", title: `Spec: ${title}`, body: "b", payload: specPayload(work.id) }, system);
    return { workId: work.id, itemId: item.id };
  }

  const jobsOf = async (workItemId: string): Promise<Job[]> =>
    (await core.listJobs({ projectId: "demo" })).filter((job) => job.params?.workItemId === workItemId);

  /** Waits until every given work item has a finished job of this type. */
  async function finished(type: string, workItemIds: string[]): Promise<Job[]> {
    for (let i = 0; i < 400; i++) {
      const jobs = (await core.listJobs({ projectId: "demo" })).filter((job) => job.type === type);
      const done = workItemIds.every((id) =>
        jobs.some((job) => job.params?.workItemId === id && !["queued", "running"].includes(job.status)),
      );
      if (done) return jobs;
      await sleep(10);
    }
    throw new Error(`the ${type} jobs did not finish`);
  }

  /** Starts a job, waiting out the moment in which an ended job still holds the project's slot. */
  async function startWhenFree(input: Parameters<ShipyardCore["startJob"]>[0]): Promise<Job> {
    for (let i = 0; ; i++) {
      try {
        return await core.startJob(input, owner);
      } catch (error) {
        if (i > 200 || !(error instanceof ShipyardError) || !/already has a job/.test(error.message)) throw error;
        await sleep(10);
      }
    }
  }

  it("only the owner in the web app sets automation, and a switch needs a budget to be on", async () => {
    const automation = { shapeOnArrival: { enabled: true, budgetUsd: 2 } };
    await expectCode(core.updateProject("demo", { automation }, agent), "forbidden");
    await expectCode(core.updateProject("demo", { automation }, system), "forbidden");
    await expectCode(core.updateProject("demo", { automation }, { kind: "system", id: "intake", via: "job" }), "forbidden");
    await expectCode(core.updateProject("demo", { automation: { shapeOnArrival: { enabled: true, budgetUsd: 0 } } }, owner), "invalid");
    await expectCode(core.updateProject("demo", { automation: { shapeOnArrival: { enabled: true } } as never }, owner), "invalid");
    await expectCode(core.updateProject("demo", { automation: { buildOnSpecAccepted: { enabled: true, budgetUsd: -1 } } }, owner), "invalid");
    await expectCode(core.updateProject("demo", { automation: { deployOnMerge: { enabled: true, budgetUsd: 1 } } as never }, owner), "invalid");
    expect((await core.getProject("demo")).automation).toBeUndefined();

    // Only the owner in the web app chooses automation when creating a project.
    await expectCode(core.createProject({ id: "sneaky", name: "S", owner: { name: "F" }, entry: "shape", automation }, agent), "forbidden");
    await expectCode(core.createProject({ id: "sneaky", name: "S", owner: { name: "F" }, entry: "shape", automation }, system), "forbidden");
    expect((await core.listProjects()).map((project) => project.id)).toEqual(["demo"]);

    await core.updateProject("demo", { automation }, owner);
    const updated = await core.updateProject("demo", { automation: { buildOnSpecAccepted: { enabled: false, budgetUsd: 0 } } }, owner);
    expect(updated.automation).toEqual({ shapeOnArrival: { enabled: true, budgetUsd: 2 }, buildOnSpecAccepted: { enabled: false, budgetUsd: 0 } });
    expect((await core.getProject("demo")).automation).toEqual(updated.automation);
    const [latest] = await core.listActivity({ projectId: "demo", limit: 1 });
    expect(latest).toMatchObject({ action: "project.updated", detail: "automation", actor: owner });
  });

  it("a new project stores no automation unless the owner chose some, and the Assisted preset stores what was chosen", async () => {
    const plain = await core.createProject({ id: "plain", name: "P", owner: { name: "F" }, entry: "shape" }, owner);
    expect(plain.automation).toBeUndefined();
    expect(fs.readFileSync(path.join(yardPath, "projects/plain/project.yaml"), "utf8")).not.toContain("automation");

    const assisted = {
      shapeOnArrival: { enabled: true, budgetUsd: 5 },
      buildOnSpecAccepted: { enabled: false, budgetUsd: 0 },
      acceptTier1Specs: { enabled: false, budgetUsd: 0 },
      assumeInTier1: { enabled: false, budgetUsd: 0 },
      learnAfterMerge: { enabled: true, budgetUsd: 5 },
    };
    const made = await core.createProject({ id: "helped", name: "H", owner: { name: "F" }, entry: "shape", automation: assisted }, owner);
    expect(made.automation).toEqual(assisted);
    expect((await core.getProject("helped")).automation).toEqual(assisted);

    await expectCode(
      core.createProject({ id: "nobudget", name: "N", owner: { name: "F" }, entry: "shape", automation: { learnAfterMerge: { enabled: true, budgetUsd: 0 } } }, owner),
      "invalid",
    );
    expect(await core.listProjects()).toHaveLength(3);
  });

  it("a build job's scratch home exists while it runs, is shared by its runner calls, and is removed when it ends", async () => {
    await core.updateProject("demo", { mode: { access: "act" }, sandbox: { enabled: true, allowedDomains: [] } }, owner);
    const homes: (string | undefined)[] = [];
    let during: string[] = [];
    run = async (ctx) => {
      const home = ctx.sandboxHome;
      homes.push(home);
      expect(home && fs.statSync(home).isDirectory()).toBe(true);
      expect(fs.readdirSync(home!)).toEqual([]);
      const runner = runnerFor(ctx, {
        runner: { run: async () => Promise.reject(new Error("the host runner must not run")) },
        sandboxUnavailable: () => undefined,
        sandboxedRunner: (settings) => ({
          run: async (command) => {
            homes.push(settings.home);
            // The folders writePaths may not overlap reach the sandbox, set by the core, never stored.
            expect(settings.writeRefused).toContain(yardPath);
            // Each call leaves a file where the next one looks.
            fs.writeFileSync(path.join(settings.home!, `${command}.txt`), command);
            return { command, ok: true, exitCode: 0, durationMs: 1, outputTail: fs.readdirSync(settings.home!).join(",") };
          },
        }),
      });
      const signal = new AbortController().signal;
      await runner.run("setup", repoPath, { timeoutMs: 1000, signal });
      during = (await runner.run("check", repoPath, { timeoutMs: 1000, signal })).outputTail.split(",");
      return { summary: "built" };
    };
    const { workId, itemId } = await specFor();
    await core.decideQueueItem("demo", itemId, { decision: "accept" }, owner);
    const job = await waitForJob((await core.startJob({ projectId: "demo", type: "build", budgetUsd: 1, params: { workItemId: workId } }, owner)).id);
    expect(job.status).toBe("succeeded");
    expect(homes).toEqual([path.join(SANDBOX_HOME_ROOT, job.id), path.join(SANDBOX_HOME_ROOT, job.id), path.join(SANDBOX_HOME_ROOT, job.id)]);
    expect(during.sort()).toEqual(["check.txt", "setup.txt"]);
    expect(fs.existsSync(homes[0]!)).toBe(false);

    // With the sandbox off there is none.
    await core.updateProject("demo", { sandbox: { enabled: false, allowedDomains: [] } }, owner);
    const seen: (string | undefined)[] = [];
    run = async (ctx) => {
      seen.push(ctx.sandboxHome);
      return { summary: "built" };
    };
    const other = await specFor("Another");
    await core.decideQueueItem("demo", other.itemId, { decision: "accept" }, owner);
    await waitForJob((await startWhenFree({ projectId: "demo", type: "build", budgetUsd: 1, params: { workItemId: other.workId } })).id);
    expect(seen).toEqual([undefined]);
  });

  it("a project.yaml without automation has both switches off and starts nothing by itself", async () => {
    expect(fs.readFileSync(path.join(yardPath, "projects/demo/project.yaml"), "utf8")).not.toContain("automation");
    await core.updateProject("demo", { mode: { access: "act" } }, owner);
    const { workId, itemId } = await specFor();
    await core.decideQueueItem("demo", itemId, { decision: "accept" }, owner);
    await sleep(30);
    expect(await core.listJobs({ projectId: "demo" })).toEqual([]);
    expect((await core.getWorkItem("demo", workId)).item.status).toBe("ready");
  });

  it("accepting a spec in act mode starts a build with the switch's budget, started by the system", async () => {
    await core.updateProject("demo", { mode: { access: "act" }, automation: { buildOnSpecAccepted: { enabled: true, budgetUsd: 4 } } }, owner);
    const seen: string[] = [];
    run = async (ctx) => {
      seen.push(`${ctx.job.type} ${String(ctx.job.params?.workItemId)}`);
      return { summary: "built" };
    };
    const { workId, itemId } = await specFor();
    const accepted = await core.decideQueueItem("demo", itemId, { decision: "accept" }, owner);

    const [job] = await jobsOf(workId);
    expect(job).toMatchObject({ type: "build", budgetUsd: 4, startedBy: automationActor, params: { workItemId: workId } });
    expect(accepted.decision?.startedJobId).toBe(job!.id);
    expect((await core.getQueueItem("demo", itemId)).decision?.startedJobId).toBe(job!.id);
    expect(await waitForJob(job!.id)).toMatchObject({ status: "succeeded" });
    expect(seen).toEqual([`build ${workId}`]);
    const started = (await core.listActivity({ projectId: "demo" })).find((entry) => entry.action === "job.started" && entry.subject === job!.id);
    expect(started?.actor).toEqual(automationActor);
    expect(started?.detail).toContain("Build when a spec is accepted");
    expect(started?.detail).toContain("automation.buildOnSpecAccepted");
  });

  it("accepting a spec starts nothing with the build switch off, or with the project in observe mode", async () => {
    await core.updateProject("demo", { mode: { access: "act" }, automation: { buildOnSpecAccepted: { enabled: false, budgetUsd: 4 } } }, owner);
    const off = await specFor("Off");
    const offAccepted = await core.decideQueueItem("demo", off.itemId, { decision: "accept" }, owner);
    expect(offAccepted.decision?.startedJobId).toBeUndefined();

    await core.updateProject("demo", { mode: { access: "observe" }, automation: { buildOnSpecAccepted: { enabled: true, budgetUsd: 4 } } }, owner);
    const observing = await specFor("Observing");
    const observingAccepted = await core.decideQueueItem("demo", observing.itemId, { decision: "accept" }, owner);
    expect(observingAccepted.decision?.startedJobId).toBeUndefined();

    await sleep(30);
    expect(await core.listJobs({ projectId: "demo" })).toEqual([]);
    expect((await core.getWorkItem("demo", off.workId)).item.status).toBe("ready");
    expect((await core.getWorkItem("demo", observing.workId)).item.status).toBe("ready");
    expect((await core.getWorkItem("demo", observing.workId)).autoStart).toBeUndefined();
    expect((await core.listActivity({ projectId: "demo" })).filter((entry) => entry.action.startsWith("automation."))).toEqual([]);
  });

  it("accepting a spec while the project is busy only queues the build, and records no started job", async () => {
    await core.updateProject("demo", { mode: { access: "act" }, automation: { buildOnSpecAccepted: { enabled: true, budgetUsd: 4 } } }, owner);
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    run = async (ctx) => {
      if (ctx.job.type === "relearn-map") await held;
      return { summary: "done" };
    };
    const blocker = await core.startJob({ projectId: "demo", type: "relearn-map", budgetUsd: 1 }, owner);
    const { workId, itemId } = await specFor("Busy");
    const accepted = await core.decideQueueItem("demo", itemId, { decision: "accept" }, owner);
    expect(accepted.decision?.startedJobId).toBeUndefined();
    expect((await core.getQueueItem("demo", itemId)).decision?.startedJobId).toBeUndefined();
    expect(await jobsOf(workId)).toEqual([]);
    expect((await core.getWorkItem("demo", workId)).autoStart).toMatchObject({ type: "build" });

    release();
    await waitForJob(blocker.id);
    await finished("build", [workId]);
    // The build started later by the pending list is not attributed to the decision.
    expect((await core.getQueueItem("demo", itemId)).decision?.startedJobId).toBeUndefined();
  });

  it("rejecting any item, and accepting memory, area or tier items, records no started job", async () => {
    await core.updateProject("demo", { mode: { access: "act" }, automation: { buildOnSpecAccepted: { enabled: true, budgetUsd: 4 } } }, owner);
    const memory = await core.propose("demo", { kind: "system-map", title: "Backend", body: "b" }, system);
    const area = await core.propose(
      "demo",
      { kind: "area", title: "Billing", body: "b", payload: { id: "billing", name: "Billing", paths: ["backend/src/Billing"], description: "" } },
      system,
    );
    const tier = await core.propose(
      "demo",
      { kind: "tier", title: "System map to tier 1", body: "b", payload: { target: { type: "knowledge", kind: "system-map" }, from: 2, to: 1 } },
      system,
    );
    const rejectedMemory = await core.propose("demo", { kind: "hotspot", title: "Hot", body: "b" }, system);
    const rejectedSpec = await specFor("Rejected");

    const decided = [
      await core.decideQueueItem("demo", memory.id, { decision: "accept" }, owner),
      await core.decideQueueItem("demo", area.id, { decision: "accept" }, owner),
      await core.decideQueueItem("demo", tier.id, { decision: "accept" }, owner),
      await core.decideQueueItem("demo", rejectedMemory.id, { decision: "reject" }, owner),
      await core.decideQueueItem("demo", rejectedSpec.itemId, { decision: "reject" }, owner),
    ];
    for (const item of decided) {
      expect(item.decision, item.kind).toBeDefined();
      expect(item.decision?.startedJobId, item.kind).toBeUndefined();
    }
    expect(await core.listJobs({ projectId: "demo" })).toEqual([]);
  });

  describe("accepting specs that stay in tier 1 areas", () => {
    const acceptOn = { acceptTier1Specs: { enabled: true, budgetUsd: 0 } };

    /** Adds a code area as the owner and puts it at the given tier. */
    async function areaAt(id: string, tier: 0 | 1 | 2 | 3): Promise<void> {
      const item = await core.propose("demo", { kind: "area", title: id, body: "b", payload: { id, name: id, paths: [id], description: "" } }, system);
      await core.decideQueueItem("demo", item.id, { decision: "accept" }, owner);
      if (tier !== 0) await core.setAreaTier("demo", id, tier, undefined, owner);
    }

    async function proposeSpec(extra: Record<string, unknown>, title = "Add export") {
      const work = await core.createWorkItem("demo", { title, intent: "x" }, owner);
      const item = await core.propose("demo", { kind: "spec", title: `Spec: ${title}`, body: "b", payload: specPayload(work.id, extra) }, system);
      return { workId: work.id, item };
    }

    const tier1Spec = { areaIds: ["docs"], openQuestions: [], tier: 1 };

    beforeEach(async () => {
      await areaAt("vault", 0);
      await areaAt("docs", 1);
      await areaAt("app", 2);
      await areaAt("rules", 3);
    });

    it("only the owner in the web app turns it on, and it needs no budget", async () => {
      await expectCode(core.updateProject("demo", { automation: acceptOn }, agent), "forbidden");
      await expectCode(core.updateProject("demo", { automation: acceptOn }, system), "forbidden");
      expect((await core.getProject("demo")).automation).toBeUndefined();
      const updated = await core.updateProject("demo", { automation: acceptOn }, owner);
      expect(updated.automation).toEqual(acceptOn);
      await expectCode(core.updateProject("demo", { automation: { acceptTier1Specs: { enabled: true, budgetUsd: -1 } } }, owner), "invalid");
    });

    it("with the switch absent or off, a spec naming only tier 1 areas waits for the owner", async () => {
      await core.updateProject("demo", { mode: { access: "act" } }, owner);
      const absent = await proposeSpec(tier1Spec, "Absent");
      expect(absent.item).toMatchObject({ status: "pending" });
      expect(absent.item.autoAcceptSkipped).toBeUndefined();
      expect((await core.getWorkItem("demo", absent.workId)).item.status).toBe("spec-review");

      await core.updateProject("demo", { automation: { acceptTier1Specs: { enabled: false, budgetUsd: 0 } } }, owner);
      const off = await proposeSpec(tier1Spec, "Off");
      expect(off.item).toMatchObject({ status: "pending" });
      expect(off.item.autoAcceptSkipped).toBeUndefined();
      expect((await core.getWorkItem("demo", off.workId)).item.status).toBe("spec-review");
      expect((await core.getWorkItem("demo", off.workId)).spec).toBeUndefined();
    });

    it("in act mode, a spec naming only tier 1 areas with no open questions is accepted by automation", async () => {
      await core.updateProject("demo", { mode: { access: "act" }, automation: acceptOn }, owner);
      const { workId, item } = await proposeSpec(tier1Spec);
      expect(item).toMatchObject({ status: "accepted", decision: { by: automationActor, mode: "auto", edited: false } });
      expect(item.decision?.note).toContain("automation.acceptTier1Specs");
      expect(await core.getQueueItem("demo", item.id)).toMatchObject({ status: "accepted", decision: { by: { id: "automation" }, mode: "auto" } });
      const { item: work, spec } = await core.getWorkItem("demo", workId);
      expect(work.status).toBe("ready");
      expect(spec?.acceptance).toMatchObject({ by: automationActor, mode: "auto", setting: "acceptTier1Specs" });
      const accepted = (await core.listActivity({ projectId: "demo" })).find((entry) => entry.action === "item.accepted" && entry.subject === item.id);
      expect(accepted?.actor).toEqual(automationActor);
      expect(accepted?.detail).toContain("automation.acceptTier1Specs");
      // The build switch is off, so nothing starts.
      await sleep(30);
      expect(await jobsOf(workId)).toEqual([]);
    });

    it("a spec for an untrusted author's issue, shaped by hand, waits for the owner; a trusted author's is accepted", async () => {
      await core.updateProject(
        "demo",
        { mode: { access: "act" }, automation: acceptOn, signals: [{ kind: "github", ref: "acme/demo", trustedAuthors: ["alice"] }] },
        owner,
      );
      const fromIssue = async (number: number, author?: string) => {
        const work = await core.createWorkItem(
          "demo",
          {
            title: `Issue ${number}`,
            intent: "x",
            source: { type: "github-issue", repo: "acme/demo", number, url: `https://github.com/acme/demo/issues/${number}`, labels: [], ...(author ? { author } : {}) },
          },
          system,
        );
        return core.propose("demo", { kind: "spec", title: `Spec ${number}`, body: "b", payload: specPayload(work.id, tier1Spec) }, system);
      };
      const stranger = await fromIssue(1, "Mallory");
      expect(stranger.status).toBe("pending");
      expect(stranger.autoAcceptSkipped).toBe("Not accepted automatically: @Mallory is not a trusted author; its specs wait for the owner.");
      expect((await core.getQueueItem("demo", stranger.id)).autoAcceptSkipped).toMatch(/not a trusted author/);
      expect((await fromIssue(2)).autoAcceptSkipped).toMatch(/author is unknown, so not a trusted author/);
      expect((await fromIssue(3, "ghost")).autoAcceptSkipped).toMatch(/@ghost is not a trusted author/);
      expect((await fromIssue(4, "ALICE")).status).toBe("accepted");
      // A hand-made work item has no GitHub author and keeps today's behaviour.
      expect((await proposeSpec(tier1Spec, "By hand")).item.status).toBe("accepted");
    });

    it("a spec a job stored over the length limit is kept from automatic acceptance and waits for the owner", async () => {
      await core.updateProject("demo", { mode: { access: "act" }, automation: acceptOn }, owner);
      const work = await core.createWorkItem("demo", { title: "Long", intent: "x" }, owner);
      const headline = Array.from({ length: lengthCeiling(TEXT_LIMITS.headlineWords) + 1 }, (_, i) => `w${i}`).join(" ");
      run = async (ctx) => {
        await ctx.setWorkStatus(work.id, "shaping");
        const payload = specPayload(work.id, { ...tier1Spec, card: { headline, attention: [], notVerified: [] } });
        await ctx.propose({ kind: "spec", title: "Spec: Long", body: "b", payload }, { acceptOverLimit: true });
        return { summary: "shaped" };
      };
      const job = await waitForJob((await core.startJob({ projectId: "demo", type: "shape", budgetUsd: 1, params: { workItemId: work.id } }, owner)).id);
      expect(job.status).toBe("succeeded");
      const [item] = await core.listQueue({ projectId: "demo", kind: "spec" });
      expect(item).toMatchObject({ status: "pending" });
      expect(item!.autoAcceptSkipped).toMatch(/over the length limit \(card\.headline\)/);
      expect((await core.getWorkItem("demo", work.id)).item.status).toBe("spec-review");
    });

    it("an automatically accepted spec starts a build only when the build switch is on", async () => {
      await core.updateProject(
        "demo",
        { mode: { access: "act" }, automation: { ...acceptOn, buildOnSpecAccepted: { enabled: true, budgetUsd: 4 } } },
        owner,
      );
      const { workId, item } = await proposeSpec(tier1Spec);
      const [job] = await jobsOf(workId);
      expect(job).toMatchObject({ type: "build", budgetUsd: 4, startedBy: automationActor });
      expect(item.decision?.startedJobId).toBe(job!.id);
      await waitForJob(job!.id);
    });

    it("a spec naming a tier 0, 2 or 3 area, an unknown area or no area, or with open questions, waits and says why", async () => {
      await core.updateProject("demo", { mode: { access: "act" }, automation: acceptOn }, owner);
      const cases: [string, Record<string, unknown>, RegExp][] = [
        ["Tier 0", { areaIds: ["vault"], openQuestions: [], tier: 1 }, /vault is at tier 0/],
        ["Tier 2 claimed as 1", { areaIds: ["docs", "app"], openQuestions: [], tier: 1 }, /app is at tier 2/],
        ["Tier 3", { areaIds: ["rules"], openQuestions: [], tier: 1 }, /rules is at tier 3/],
        ["Unknown", { areaIds: ["docs", "nowhere"], openQuestions: [], tier: 1 }, /do not exist: nowhere/],
        ["No area", { areaIds: [], openQuestions: [], tier: 1 }, /names no code area/],
        ["Questions", { areaIds: ["docs"], openQuestions: ["Which format?"], tier: 1 }, /1 open question/],
      ];
      for (const [title, extra, reason] of cases) {
        const { workId, item } = await proposeSpec(extra, title);
        expect(item.status, title).toBe("pending");
        expect(item.decision, title).toBeUndefined();
        expect(item.autoAcceptSkipped, title).toMatch(reason);
        expect(item.autoAcceptSkipped, title).not.toContain("\n");
        // It is stored on the item, and the work item waits for the owner.
        expect((await core.getQueueItem("demo", item.id)).autoAcceptSkipped, title).toMatch(reason);
        expect((await core.getWorkItem("demo", workId)).item.status, title).toBe("spec-review");
        expect((await core.canDecide("demo", item.id, owner)).allowed, title).toBe(true);
      }
      expect((await core.listActivity({ projectId: "demo" })).filter((entry) => entry.actor.id === "automation")).toEqual([]);
    });

    it("a project in observe mode never accepts a spec automatically", async () => {
      await core.updateProject("demo", { mode: { access: "observe" }, automation: acceptOn }, owner);
      const { workId, item } = await proposeSpec(tier1Spec);
      expect(item.status).toBe("pending");
      expect(item.autoAcceptSkipped).toMatch(/observe mode/);
      expect((await core.getWorkItem("demo", workId)).item.status).toBe("spec-review");
    });

    it("specs already waiting when the switch is turned on are left for the owner", async () => {
      await core.updateProject("demo", { mode: { access: "act" } }, owner);
      const { workId, item } = await proposeSpec(tier1Spec);
      await core.updateProject("demo", { automation: acceptOn }, owner);
      expect((await core.getQueueItem("demo", item.id)).status).toBe("pending");
      expect((await core.getWorkItem("demo", workId)).item.status).toBe("spec-review");
    });
  });

  describe("settling a spec's open questions", () => {
    const acceptOn = { acceptTier1Specs: { enabled: true, budgetUsd: 0 } };
    const questionsOf = (extra: Record<string, unknown> = {}) => ({ areaIds: ["docs"], tier: 1, openQuestions: ["Which format?", "Who pays?"], ...extra });

    beforeEach(async () => {
      const area = await core.propose("demo", { kind: "area", title: "docs", body: "b", payload: { id: "docs", name: "docs", paths: ["docs"], description: "" } }, system);
      await core.decideQueueItem("demo", area.id, { decision: "accept" }, owner);
      await core.setAreaTier("demo", "docs", 1, undefined, owner);
    });

    async function draft(extra: Record<string, unknown> = {}, title = "Add export") {
      const work = await core.createWorkItem("demo", { title, intent: "x" }, owner);
      const item = await core.propose("demo", { kind: "spec", title: `Spec: ${title}`, body: "The draft.", payload: specPayload(work.id, questionsOf(extra)) }, system);
      return { workId: work.id, item };
    }

    /** Asks for a redraft, waiting out the moment in which an ended job still holds the project's slot. */
    async function redraftWhenFree(itemId: string): Promise<Awaited<ReturnType<ShipyardCore["redraftSpec"]>>> {
      for (let i = 0; ; i++) {
        try {
          return await core.redraftSpec("demo", itemId, { budgetUsd: 1 }, owner);
        } catch (error) {
          if (i > 200 || !(error instanceof ShipyardError) || !/already has a job/.test(error.message)) throw error;
          await sleep(10);
        }
      }
    }

    /** A shape job that proposes the given spec payload for its work item, as the real one does. */
    function shapeProposing(extra: Record<string, unknown>): void {
      run = async (ctx) => {
        const workItemId = String(ctx.job.params?.workItemId);
        await ctx.setWorkStatus(workItemId, "shaping");
        await ctx.propose({ kind: "spec", title: "Spec: redrafted", body: "The redraft.", payload: specPayload(workItemId, extra), jobId: ctx.job.id });
        return { summary: "shaped" };
      };
    }

    it("the owner answers, discards, changes and reopens questions on a pending spec, each recorded with who and when", async () => {
      const { workId, item } = await draft();
      const commits = commitCount();

      const answered = await core.settleSpecQuestion("demo", item.id, 0, { state: "answered", answer: " CSV " }, owner);
      expect(answered.questions?.[0]).toMatchObject({ text: "Which format?", state: "answered", answer: "CSV", settledBy: owner });
      expect(answered.questions?.[0]?.settledAt).toMatch(/^\d{4}-/);
      expect(answered.questions?.[1]).toEqual({ text: "Who pays?", state: "open" });
      await core.settleSpecQuestion("demo", item.id, 1, { state: "discarded", reason: "Not our concern" }, owner);

      const stored = await core.getQueueItem("demo", item.id);
      expect(stored.questions).toMatchObject([
        { text: "Which format?", state: "answered", answer: "CSV", settledBy: owner },
        { text: "Who pays?", state: "discarded", reason: "Not our concern", settledBy: owner },
      ]);
      // The spec itself and its list of questions are never rewritten.
      expect(stored.body).toBe("The draft.");
      expect((stored.payload as { openQuestions: string[] }).openQuestions).toEqual(["Which format?", "Who pays?"]);
      expect(stored.status).toBe("pending");

      // Changed and reopened while the spec waits.
      await core.settleSpecQuestion("demo", item.id, 0, { state: "answered", answer: "JSON" }, owner);
      const reopened = await core.settleSpecQuestion("demo", item.id, 1, { state: "open" }, owner);
      expect(reopened.questions?.[0]).toMatchObject({ state: "answered", answer: "JSON" });
      expect(reopened.questions?.[1]).toMatchObject({ text: "Who pays?", state: "open", settledBy: owner });
      expect(reopened.questions?.[1]?.reason).toBeUndefined();

      expect(commitCount()).toBe(commits + 4);
      const actions = (await core.listActivity({ projectId: "demo" }))
        .filter((entry) => entry.subject === item.id && entry.action.startsWith("item.question-"))
        .map((entry) => entry.action)
        .sort();
      expect(actions).toEqual(["item.question-answered", "item.question-answered", "item.question-discarded", "item.question-reopened"]);
      expect((await core.getWorkItem("demo", workId)).item.status).toBe("spec-review");

      await expectCode(core.settleSpecQuestion("demo", item.id, 0, { state: "answered", answer: " " }, owner), "invalid");
      await expectCode(core.settleSpecQuestion("demo", item.id, 2, { state: "discarded" }, owner), "not_found");
      await expectCode(core.settleSpecQuestion("demo", item.id, -1, { state: "discarded" }, owner), "invalid");
      const memory = await core.propose("demo", { kind: "hotspot", title: "Hot", body: "b" }, system);
      await expectCode(core.settleSpecQuestion("demo", memory.id, 0, { state: "discarded" }, owner), "invalid");
    });

    it("an agent through MCP, or the system, can neither settle a question nor ask for a redraft", async () => {
      const { item } = await draft();
      await expectCode(core.settleSpecQuestion("demo", item.id, 0, { state: "answered", answer: "CSV" }, agent), "forbidden");
      await expectCode(core.settleSpecQuestion("demo", item.id, 0, { state: "discarded" }, system), "forbidden");
      await core.settleSpecQuestion("demo", item.id, 0, { state: "answered", answer: "CSV" }, owner);
      await expectCode(core.redraftSpec("demo", item.id, { budgetUsd: 1 }, agent), "forbidden");
      await expectCode(core.redraftSpec("demo", item.id, { budgetUsd: 1 }, system), "forbidden");
      const stored = await core.getQueueItem("demo", item.id);
      expect(stored.status).toBe("pending");
      expect(stored.questions?.[0]?.settledBy).toEqual(owner);
    });

    it("questions are fixed once the spec is accepted, rejected or replaced; the accepted spec carries the answers", async () => {
      run = async () => ({ summary: "shaped" });
      const accepted = await draft({}, "Accepted");
      await core.settleSpecQuestion("demo", accepted.item.id, 0, { state: "answered", answer: "CSV" }, owner);
      await core.settleSpecQuestion("demo", accepted.item.id, 1, { state: "discarded" }, owner);
      await core.decideQueueItem("demo", accepted.item.id, { decision: "accept" }, owner);
      const { spec } = await core.getWorkItem("demo", accepted.workId);
      expect(spec?.questions).toMatchObject([
        { text: "Which format?", state: "answered", answer: "CSV" },
        { text: "Who pays?", state: "discarded" },
      ]);
      expect(spec?.openQuestions).toEqual(["Which format?", "Who pays?"]);

      const rejected = await draft({}, "Rejected");
      await core.decideQueueItem("demo", rejected.item.id, { decision: "reject", note: "Only CSV, please." }, owner);
      // Rejecting with a note works as before.
      expect(await core.getQueueItem("demo", rejected.item.id)).toMatchObject({ status: "rejected", decision: { note: "Only CSV, please." } });
      expect((await core.getWorkItem("demo", rejected.workId)).item.status).toBe("new");

      const replaced = await draft({}, "Replaced");
      await core.settleSpecQuestion("demo", replaced.item.id, 0, { state: "answered", answer: "CSV" }, owner);
      const { job } = await core.redraftSpec("demo", replaced.item.id, { budgetUsd: 1 }, owner);
      await waitForJob(job.id);

      for (const { item } of [accepted, rejected, replaced]) {
        await expectCode(core.settleSpecQuestion("demo", item.id, 0, { state: "answered", answer: "Other" }, owner), "conflict");
        await expectCode(core.settleSpecQuestion("demo", item.id, 1, { state: "open" }, owner), "conflict");
      }
      expect((await core.getQueueItem("demo", accepted.item.id)).questions?.[0]).toMatchObject({ state: "answered", answer: "CSV" });
    });

    it("a redraft needs a settled question, closes the item as replaced and starts a shape job with redraftOf", async () => {
      const seen: unknown[] = [];
      run = async (ctx) => {
        seen.push(ctx.job.params);
        return { summary: "shaped" };
      };
      const { workId, item } = await draft();
      await expectCode(core.redraftSpec("demo", item.id, { budgetUsd: 2 }, owner), "invalid");
      await core.settleSpecQuestion("demo", item.id, 1, { state: "discarded", reason: "Not ours" }, owner);
      // A job that cannot start changes nothing.
      await expectCode(core.redraftSpec("demo", item.id, { budgetUsd: 0 }, owner), "invalid");
      expect((await core.getQueueItem("demo", item.id)).status).toBe("pending");
      expect((await core.getWorkItem("demo", workId)).item.status).toBe("spec-review");

      const { item: closed, job } = await core.redraftSpec("demo", item.id, { budgetUsd: 2 }, owner);
      expect(closed).toMatchObject({ status: "replaced", decision: { by: owner, mode: "human-web", startedJobId: job.id } });
      expect(job).toMatchObject({ type: "shape", budgetUsd: 2, startedBy: owner, params: { workItemId: workId, redraftOf: item.id } });
      expect((await core.getQueueItem("demo", item.id)).status).toBe("replaced");
      expect((await core.getWorkItem("demo", workId)).item.status).toBe("new");
      await waitForJob(job.id);
      expect(seen).toEqual([{ workItemId: workId, redraftOf: item.id }]);

      expect((await core.listQueue({ projectId: "demo", status: "rejected" })).map((entry) => entry.id)).not.toContain(item.id);
      expect((await core.listQueue({ projectId: "demo", status: "replaced" })).map((entry) => entry.id)).toEqual([item.id]);
      const activity = (await core.listActivity({ projectId: "demo" })).filter((entry) => entry.subject === item.id);
      expect(activity.map((entry) => entry.action)).toContain("item.replaced");
      expect(activity.map((entry) => entry.action)).not.toContain("item.rejected");
      await expectCode(core.redraftSpec("demo", item.id, { budgetUsd: 2 }, owner), "conflict");
    });

    /** A ready work item whose spec the owner accepted. */
    async function readyItem(title = "Add export") {
      const { workId, item } = await draft({ openQuestions: [] }, title);
      await core.decideQueueItem("demo", item.id, { decision: "accept" }, owner);
      expect((await core.getWorkItem("demo", workId)).item.status).toBe("ready");
      return workId;
    }

    it("the owner reshapes a ready work item: it goes back to new and a shape job starts with the instructions", async () => {
      const seen: unknown[] = [];
      run = async (ctx) => {
        seen.push(ctx.job.params);
        return { summary: "shaped" };
      };
      await core.updateProject("demo", { mode: { access: "act" } }, owner);
      const workId = await readyItem();
      const { item, job } = await core.reshapeWorkItem("demo", workId, { instructions: " Only CSV, no JSON. ", budgetUsd: 2 }, owner);
      expect(item).toMatchObject({ status: "new", specNeedsOwner: true });
      expect(job).toMatchObject({ type: "shape", budgetUsd: 2, startedBy: owner, params: { workItemId: workId, reshape: "Only CSV, no JSON." } });
      await waitForJob(job.id);
      expect(seen).toEqual([{ workItemId: workId, reshape: "Only CSV, no JSON." }]);
      const after = await core.getWorkItem("demo", workId);
      expect(after.item).toMatchObject({ status: "new", specNeedsOwner: true });
      // The accepted spec stays until a new one is accepted, but a new item cannot be built.
      expect(after.spec?.body).toBe("The draft.");
      await expectCode(core.startJob({ projectId: "demo", type: "build", budgetUsd: 1, params: { workItemId: workId } }, owner), "conflict");
      const reshaped = (await core.listActivity({ projectId: "demo" })).find((entry) => entry.action === "work.reshaped");
      expect(reshaped).toMatchObject({ subject: workId, detail: "Only CSV, no JSON.", ref: { type: "work", id: workId } });
      // Now new: it cannot be reshaped again, and nobody can pass reshape instructions through a plain shape job.
      await expectCode(core.reshapeWorkItem("demo", workId, { instructions: "Again", budgetUsd: 1 }, owner), "conflict");
      const shapeWithReshape = { projectId: "demo", type: "shape" as const, budgetUsd: 1, params: { workItemId: workId, reshape: "Mine" } };
      await expectCode(core.startJob(shapeWithReshape, agent), "forbidden");
      await expectCode(core.startJob(shapeWithReshape, owner), "forbidden");
      expect(seen).toHaveLength(1);
    });

    it("reshaping is refused, changing nothing, for a work item that is not ready, for an agent, or with bad input", async () => {
      const pending = await draft({}, "Pending");
      await expectCode(core.reshapeWorkItem("demo", pending.workId, { instructions: "Redo", budgetUsd: 1 }, owner), "conflict");
      expect((await core.getWorkItem("demo", pending.workId)).item.status).toBe("spec-review");
      expect((await core.getQueueItem("demo", pending.item.id)).status).toBe("pending");

      const workId = await readyItem("Ready");
      const before = await core.getWorkItem("demo", workId);
      const commits = commitCount();
      await expectCode(core.reshapeWorkItem("demo", workId, { instructions: "Redo", budgetUsd: 1 }, agent), "forbidden");
      await expectCode(core.reshapeWorkItem("demo", workId, { instructions: "Redo", budgetUsd: 1 }, system), "forbidden");
      await expectCode(core.reshapeWorkItem("demo", workId, { instructions: "  ", budgetUsd: 1 }, owner), "invalid");
      await expectCode(core.reshapeWorkItem("demo", workId, { instructions: "Redo", budgetUsd: 0 }, owner), "invalid");
      await expectCode(core.reshapeWorkItem("demo", workId, { instructions: "Redo", budgetUsd: -1 }, owner), "invalid");
      expect(commitCount()).toBe(commits);
      expect(await core.getWorkItem("demo", workId)).toEqual(before);
      expect((await core.listActivity({ projectId: "demo" })).some((entry) => entry.action === "work.reshaped")).toBe(false);
    });

    it("after a reshape the new draft waits for the owner even with acceptTier1Specs on", async () => {
      const workId = await readyItem();
      await core.updateProject("demo", { mode: { access: "act" }, automation: acceptOn }, owner);
      shapeProposing({ areaIds: ["docs"], tier: 1, openQuestions: [] });
      const { job } = await core.reshapeWorkItem("demo", workId, { instructions: "Only CSV.", budgetUsd: 1 }, owner);
      await waitForJob(job.id);
      const after = await core.getWorkItem("demo", workId);
      expect(after.item.status).toBe("spec-review");
      const newDraft = await core.getQueueItem("demo", after.item.specItemId!);
      expect(newDraft.status).toBe("pending");
      expect(newDraft.autoAcceptSkipped).toMatch(/reshaped/);
      // The old spec is still the one on record until the new draft is accepted.
      expect(after.spec?.body).toBe("The draft.");
      await core.decideQueueItem("demo", newDraft.id, { decision: "accept" }, owner);
      const accepted = await core.getWorkItem("demo", workId);
      expect(accepted.item.status).toBe("ready");
      expect(accepted.spec?.body).toBe("The redraft.");
    });

    it("a first draft with open questions stays pending whatever is settled; its redraft is accepted automatically only with the setting on", async () => {
      await core.updateProject("demo", { mode: { access: "act" }, automation: acceptOn }, owner);
      const { workId, item } = await draft();
      expect(item.status).toBe("pending");
      expect(item.autoAcceptSkipped).toMatch(/2 open questions/);
      await core.settleSpecQuestion("demo", item.id, 0, { state: "answered", answer: "CSV" }, owner);
      await core.settleSpecQuestion("demo", item.id, 1, { state: "discarded" }, owner);
      const settled = await core.getQueueItem("demo", item.id);
      expect(settled.status).toBe("pending");
      expect(settled.autoAcceptSkipped).toMatch(/2 open questions/);
      expect((await core.getWorkItem("demo", workId)).item.status).toBe("spec-review");

      // The redraft has no open questions and names only a tier 1 area.
      shapeProposing({ areaIds: ["docs"], tier: 1, openQuestions: [] });
      const { job } = await core.redraftSpec("demo", item.id, { budgetUsd: 1 }, owner);
      await waitForJob(job.id);
      const { item: work, spec } = await core.getWorkItem("demo", workId);
      expect(work.status).toBe("ready");
      expect(spec?.acceptance).toMatchObject({ by: automationActor, mode: "auto", setting: "acceptTier1Specs" });
      expect(spec?.source.itemId).not.toBe(item.id);
      expect((await core.getQueueItem("demo", item.id)).status).toBe("replaced");

      // With the setting off, the same redraft waits for the owner.
      await core.updateProject("demo", { automation: { acceptTier1Specs: { enabled: false, budgetUsd: 0 } } }, owner);
      const second = await draft({}, "Second");
      await core.settleSpecQuestion("demo", second.item.id, 0, { state: "answered", answer: "CSV" }, owner);
      const redraft = await redraftWhenFree(second.item.id);
      await waitForJob(redraft.job.id);
      const after = await core.getWorkItem("demo", second.workId);
      expect(after.item.status).toBe("spec-review");
      expect(after.spec).toBeUndefined();
      const newDraft = await core.getQueueItem("demo", after.item.specItemId!);
      expect(newDraft.id).not.toBe(second.item.id);
      expect(newDraft.status).toBe("pending");
      expect(newDraft.autoAcceptSkipped).toBeUndefined();
    });
  });

  describe("assumptions in tier 1 specs", () => {
    const assumeOn = { assumeInTier1: { enabled: true, budgetUsd: 0 } };
    const acceptOn = { acceptTier1Specs: { enabled: true, budgetUsd: 0 } };
    const colour = { question: "Which colour?", assumption: "The existing accent colour.", reason: "It is the easiest to undo." };
    const width = { question: "How wide?", assumption: "Only the queue page.", reason: "The narrowest reading." };
    const asQuestion = (entry: typeof colour) => `${entry.question} (The shaping agent proposed to assume: ${entry.assumption})`;

    beforeEach(async () => {
      for (const [id, tier] of [["docs", 1], ["app", 2]] as const) {
        const area = await core.propose("demo", { kind: "area", title: id, body: "b", payload: { id, name: id, paths: [id], description: "" } }, system);
        await core.decideQueueItem("demo", area.id, { decision: "accept" }, owner);
        await core.setAreaTier("demo", id, tier, undefined, owner);
      }
    });

    async function draft(extra: Record<string, unknown>, title = "Restyle") {
      const work = await core.createWorkItem("demo", { title, intent: "x" }, owner);
      const payload = specPayload(work.id, { areaIds: ["docs"], tier: 1, openQuestions: [], assumptions: [colour, width], ...extra });
      const item = await core.propose("demo", { kind: "spec", title: `Spec: ${title}`, body: "The draft.", payload }, system);
      return { workId: work.id, item };
    }

    const payloadOf = (item: { payload?: unknown }) => item.payload as SpecPayload;

    it("only the owner in the web app turns the switch on; it is off by default and needs no budget", async () => {
      expect((await core.getProject("demo")).automation?.assumeInTier1).toBeUndefined();
      await expectCode(core.updateProject("demo", { automation: assumeOn }, agent), "forbidden");
      await expectCode(core.updateProject("demo", { automation: assumeOn }, system), "forbidden");
      expect((await core.getProject("demo")).automation?.assumeInTier1).toBeUndefined();
      expect((await core.updateProject("demo", { automation: assumeOn }, owner)).automation).toEqual(assumeOn);
    });

    it("with the switch off, every assumption is stored as an open question carrying the agent's proposal", async () => {
      const { item } = await draft({ openQuestions: ["Who pays?"] });
      const stored = payloadOf(await core.getQueueItem("demo", item.id));
      expect(stored.assumptions).toBeUndefined();
      expect(stored.openQuestions).toEqual(["Who pays?", asQuestion(colour), asQuestion(width)]);

      await core.updateProject("demo", { automation: { assumeInTier1: { enabled: false, budgetUsd: 0 } } }, owner);
      const off = await draft({}, "Off");
      expect(payloadOf(off.item).assumptions).toBeUndefined();
      expect(payloadOf(off.item).openQuestions).toEqual([asQuestion(colour), asQuestion(width)]);
    });

    it("assumptions are kept for tier 2 and unknown areas", async () => {
      await core.updateProject("demo", { automation: assumeOn }, owner);
      const kept = await draft({});
      const stored = payloadOf(await core.getQueueItem("demo", kept.item.id));
      expect(stored.assumptions).toEqual([colour, width]);
      expect(stored.openQuestions).toEqual([]);

      const cases: [string, Record<string, unknown>][] = [
        ["Tier 2 claimed as 1", { areaIds: ["docs", "app"], tier: 1 }],
        ["No area", { areaIds: [], tier: 1 }],
        ["Unknown area", { areaIds: ["docs", "nowhere"], tier: 1 }],
      ];
      for (const [title, extra] of cases) {
        const { item } = await draft(extra, title);
        const payload = payloadOf(await core.getQueueItem("demo", item.id));
        expect(payload.assumptions, title).toEqual([colour, width]);
        expect(payload.openQuestions, title).toEqual([]);
      }
      // The check is the core's: an agent proposing through MCP gets the same treatment.
      const work = await core.createWorkItem("demo", { title: "By an agent", intent: "x" }, owner);
      const byAgent = await core.propose(
        "demo",
        { kind: "spec", title: "Spec", body: "b", payload: specPayload(work.id, { areaIds: ["app"], tier: 1, openQuestions: [], assumptions: [colour] }) },
        agent,
      );
      expect(payloadOf(byAgent).assumptions).toEqual([colour]);
      expect(payloadOf(byAgent).openQuestions).toEqual([]);
      // An assumption without a reason is refused.
      const bad = await core.createWorkItem("demo", { title: "Bad", intent: "x" }, owner);
      await expectCode(
        core.propose("demo", { kind: "spec", title: "Spec", body: "b", payload: specPayload(bad.id, { assumptions: [{ question: "Q?", assumption: "A" }] }) }, system),
        "invalid",
      );
    });

    it("with both switches on, a tier 1 spec with assumptions and no open questions is accepted; with one open question it waits", async () => {
      await core.updateProject("demo", { mode: { access: "act" }, automation: { ...assumeOn, ...acceptOn } }, owner);
      const { workId, item } = await draft({});
      expect(item).toMatchObject({ status: "accepted", decision: { by: automationActor, mode: "auto" } });
      expect(item.decision?.note).toContain("2 assumptions");
      const { item: work, spec } = await core.getWorkItem("demo", workId);
      expect(work.status).toBe("ready");
      expect(spec?.assumptions).toEqual([colour, width]);

      const waiting = await draft({ openQuestions: ["Who pays?"] }, "With a question");
      expect(waiting.item.status).toBe("pending");
      expect(waiting.item.autoAcceptSkipped).toMatch(/1 open question/);
      expect(payloadOf(waiting.item).assumptions).toEqual([colour, width]);
      expect((await core.getWorkItem("demo", waiting.workId)).item.status).toBe("spec-review");

      const above = await draft({ areaIds: ["docs", "app"], tier: 2 }, "Above tier 1");
      expect(above.item.status).toBe("pending");
      expect(above.item.autoAcceptSkipped).toMatch(/not every area it names is at tier 1/);
      expect(payloadOf(above.item).assumptions).toEqual([colour, width]);
      expect(payloadOf(above.item).openQuestions).toEqual([]);
    });

    it("the owner replaces an assumption and can put it back; an agent or the system cannot; the accepted spec carries the answer", async () => {
      await core.updateProject("demo", { automation: assumeOn }, owner);
      const { workId, item } = await draft({});
      await expectCode(core.settleSpecAssumption("demo", item.id, 0, { state: "replaced", answer: "Blue" }, agent), "forbidden");
      await expectCode(core.settleSpecAssumption("demo", item.id, 0, { state: "kept" }, system), "forbidden");
      await expectCode(core.settleSpecAssumption("demo", item.id, 0, { state: "replaced", answer: " " }, owner), "invalid");
      await expectCode(core.settleSpecAssumption("demo", item.id, 2, { state: "kept" }, owner), "not_found");

      const replaced = await core.settleSpecAssumption("demo", item.id, 0, { state: "replaced", answer: " Blue " }, owner);
      expect(replaced.assumptionRecords?.[0]).toMatchObject({ ...colour, state: "replaced", answer: "Blue", settledBy: owner });
      expect(replaced.assumptionRecords?.[1]).toEqual({ ...width, state: "kept" });
      const back = await core.settleSpecAssumption("demo", item.id, 0, { state: "kept" }, owner);
      expect(back.assumptionRecords?.[0]).toMatchObject({ state: "kept", settledBy: owner });
      expect(back.assumptionRecords?.[0]?.answer).toBeUndefined();
      await core.settleSpecAssumption("demo", item.id, 1, { state: "replaced", answer: "Every page." }, owner);
      // The spec itself is never rewritten.
      expect(payloadOf(await core.getQueueItem("demo", item.id)).assumptions).toEqual([colour, width]);

      await core.decideQueueItem("demo", item.id, { decision: "accept" }, owner);
      const { spec } = await core.getWorkItem("demo", workId);
      expect(spec?.assumptionRecords).toMatchObject([
        { question: "Which colour?", state: "kept" },
        { question: "How wide?", state: "replaced", answer: "Every page." },
      ]);
      await expectCode(core.settleSpecAssumption("demo", item.id, 0, { state: "replaced", answer: "Red" }, owner), "conflict");
    });

    it("a replaced assumption counts as a settled point for a redraft", async () => {
      run = async () => ({ summary: "shaped" });
      await core.updateProject("demo", { automation: assumeOn }, owner);
      const { workId, item } = await draft({});
      await expectCode(core.redraftSpec("demo", item.id, { budgetUsd: 1 }, owner), "invalid");
      await core.settleSpecAssumption("demo", item.id, 0, { state: "replaced", answer: "Blue" }, owner);
      const { item: closed, job } = await core.redraftSpec("demo", item.id, { budgetUsd: 1 }, owner);
      expect(closed.status).toBe("replaced");
      expect(closed.assumptionRecords?.[0]).toMatchObject({ state: "replaced", answer: "Blue" });
      expect(job.params).toEqual({ workItemId: workId, redraftOf: item.id });
      await waitForJob(job.id);
    });
  });

  it("shapes work items created by the owner, by an agent through MCP and by intake, each with the default budget", async () => {
    await core.updateProject("demo", { automation: { shapeOnArrival: { enabled: true, budgetUsd: 2 } } }, owner);
    let issueNumbers = [2];
    run = async (ctx) => {
      if (ctx.job.type === "intake") {
        for (const number of issueNumbers) {
          await ctx.createWorkItem({
            title: "Crash",
            intent: "It crashes",
            source: { type: "github-issue", repo: "acme/demo", number, url: `https://github.com/acme/demo/issues/${number}`, labels: [] },
          });
        }
        return { summary: "created" };
      }
      return { summary: "shaped" };
    };
    const byOwner = await core.createWorkItem("demo", { title: "By the owner", intent: "x" }, owner);
    const byAgent = await core.createWorkItem("demo", { title: "By an agent", intent: "x" }, agent);
    await finished("shape", [byOwner.id, byAgent.id]);

    // The first read of the project's issues shapes nothing; see "issues open at the first read".
    await waitForJob((await startWhenFree({ projectId: "demo", type: "intake" })).id);
    issueNumbers = [3];
    const intake = await startWhenFree({ projectId: "demo", type: "intake" });
    await waitForJob(intake.id);
    const fromIssue = (await core.listWorkItems("demo")).find((item) => item.source.type === "github-issue" && item.source.number === 3);
    expect(fromIssue?.createdBy).toMatchObject({ kind: "system", id: "intake" });
    const shapes = await finished("shape", [byOwner.id, byAgent.id, fromIssue!.id]);

    expect(shapes).toHaveLength(3);
    for (const id of [byOwner.id, byAgent.id, fromIssue!.id]) {
      const job = shapes.find((candidate) => candidate.params?.workItemId === id);
      expect(job, id).toMatchObject({ type: "shape", budgetUsd: 2, startedBy: automationActor, status: "succeeded" });
    }
  });

  describe("trusted authors", () => {
    const github = (trustedAuthors?: string[]) => [{ kind: "github" as const, ref: "acme/demo", ...(trustedAuthors ? { trustedAuthors } : {}) }];
    const fromIssue = (number: number, author?: string) =>
      core.createWorkItem(
        "demo",
        {
          title: `Issue ${number}`,
          intent: "x",
          source: { type: "github-issue", repo: "acme/demo", number, url: `https://github.com/acme/demo/issues/${number}`, labels: [], ...(author ? { author } : {}) },
        },
        system,
      );
    const projectFile = () => fs.readFileSync(path.join(yardPath, "projects/demo/project.yaml"), "utf8");

    it("only the owner in the web app sets the list, at registration too; it is stored clean, logged and committed", async () => {
      await expectCode(core.updateProject("demo", { signals: github(["alice"]) }, agent), "forbidden");
      await expectCode(core.updateProject("demo", { signals: github(["alice"]) }, system), "forbidden");
      await expectCode(
        core.createProject({ id: "other", name: "Other", owner: { name: "Ada" }, entry: "shape", signals: github(["alice"]) }, agent),
        "forbidden",
      );
      await expectCode(
        core.createProject({ id: "other", name: "Other", owner: { name: "Ada" }, entry: "shape", signals: github(["alice"]) }, system),
        "forbidden",
      );
      // A signal without a list stays open to agents, as before.
      await core.createProject({ id: "other", name: "Other", owner: { name: "Ada" }, entry: "shape", signals: github() }, agent);

      await expectCode(core.updateProject("demo", { signals: github(["not_a_name"]) }, owner), "invalid");
      await expectCode(core.updateProject("demo", { signals: github(["-alice"]) }, owner), "invalid");
      await expectCode(core.updateProject("demo", { signals: github(["a".repeat(40)]) }, owner), "invalid");
      await expectCode(core.updateProject("demo", { signals: [{ kind: "jira", ref: "APP", trustedAuthors: ["alice"] }] }, owner), "invalid");

      const commits = commitCount();
      const project = await core.updateProject("demo", { signals: github([" @Alice", "alice", "Bob"]) }, owner);
      expect(project.signals).toEqual([{ kind: "github", ref: "acme/demo", trustedAuthors: ["alice", "bob"] }]);
      expect(commitCount()).toBe(commits + 1);
      const changed = (await core.listActivity({ projectId: "demo" })).find((entry) => entry.action === "project.trusted-authors-changed");
      expect(changed).toMatchObject({ actor: owner, subject: "demo", detail: "acme/demo: @alice, @bob" });

      await core.createProject({ id: "third", name: "Third", owner: { name: "Ada" }, entry: "shape", signals: github(["Carol"]) }, owner);
      expect((await core.listActivity({ projectId: "third" })).some((entry) => entry.action === "project.trusted-authors-changed")).toBe(true);
    });

    it("with a list, shapes on arrival only issues from listed authors and hand-made items; the others stay new and the reason is logged", async () => {
      await core.updateProject("demo", { signals: github(["alice"]), automation: { shapeOnArrival: { enabled: true, budgetUsd: 2 } } }, owner);
      run = async () => ({ summary: "shaped" });
      const listed = await fromIssue(1, "ALICE");
      const byHand = await core.createWorkItem("demo", { title: "By hand", intent: "x" }, owner);
      const others = [await fromIssue(2, "mallory"), await fromIssue(3), await fromIssue(4, "ghost")];
      await finished("shape", [listed.id, byHand.id]);
      await sleep(30);
      for (const item of others) {
        expect(await jobsOf(item.id)).toEqual([]);
        expect((await core.getWorkItem("demo", item.id)).item.status).toBe("new");
      }
      const skipped = (await core.listActivity({ projectId: "demo" })).filter((entry) => entry.action === "automation.skipped");
      const reason = (id: string) => skipped.find((entry) => entry.subject === id)?.detail;
      expect(reason(others[0]!.id)).toMatch(/not shaped automatically: @mallory is not a trusted author/);
      expect(reason(others[1]!.id)).toMatch(/not shaped automatically: the issue's author is unknown, so not a trusted author/);
      expect(reason(others[2]!.id)).toMatch(/not shaped automatically: @ghost is not a trusted author/);
      expect(reason(listed.id)).toBeUndefined();
    });

    it("with no list, every issue is shaped on arrival and project.yaml gains no key", async () => {
      await core.updateProject("demo", { signals: github(), automation: { shapeOnArrival: { enabled: true, budgetUsd: 2 } } }, owner);
      run = async () => ({ summary: "shaped" });
      const stranger = await fromIssue(1, "mallory");
      const unknown = await fromIssue(2);
      await finished("shape", [stranger.id, unknown.id]);
      expect(projectFile()).not.toContain("trustedAuthors");
      expect((await core.listActivity({ projectId: "demo" })).some((entry) => entry.action === "automation.skipped")).toBe(false);
    });
  });

  describe("issues open at the first read", () => {
    let issueNumbers: number[];
    beforeEach(async () => {
      await core.updateProject("demo", { automation: { shapeOnArrival: { enabled: true, budgetUsd: 2 } } }, owner);
      issueNumbers = [];
      run = async (ctx) => {
        if (ctx.job.type !== "intake") return { summary: "shaped" };
        for (const number of issueNumbers) {
          await ctx.createWorkItem({
            title: `Issue ${number}`,
            intent: "x",
            source: { type: "github-issue", repo: "acme/demo", number, url: `https://github.com/acme/demo/issues/${number}`, labels: [] },
          });
        }
        return { summary: "read" };
      };
    });
    const intake = async (numbers: number[]): Promise<void> => {
      issueNumbers = numbers;
      await waitForJob((await startWhenFree({ projectId: "demo", type: "intake" })).id);
    };
    const shapeJobs = async (): Promise<Job[]> => (await core.listJobs({ projectId: "demo" })).filter((job) => job.type === "shape");

    it("become work items without shaping; an issue filed afterwards is shaped", async () => {
      // A read that found no issues is not the first read.
      await intake([]);
      await intake([1, 2, 3]);
      const firstRead = await core.listWorkItems("demo");
      expect(firstRead).toHaveLength(3);
      await sleep(30);
      expect(await shapeJobs()).toEqual([]);
      expect(firstRead.every((item) => item.status === "new")).toBe(true);
      expect(firstReadJobId(firstRead)).toBe((firstRead[0]!.createdBy as { jobId?: string }).jobId);

      await intake([4]);
      const later = (await core.listWorkItems("demo")).find((item) => item.source.type === "github-issue" && item.source.number === 4)!;
      const [shape] = await finished("shape", [later.id]);
      expect(shape).toMatchObject({ budgetUsd: 2, startedBy: automationActor, params: { workItemId: later.id } });
      expect(await shapeJobs()).toHaveLength(1);
    });

    it("the owner shapes them with the given budget: one starts, the others wait for the project", async () => {
      await intake([1, 2, 3]);
      await intake([4]);
      const items = await core.listWorkItems("demo");
      const firstIds = items.filter((item) => item.source.type === "github-issue" && item.source.number <= 3).map((item) => item.id);
      const later = items.find((item) => item.source.type === "github-issue" && item.source.number === 4)!;
      await finished("shape", [later.id]);

      await expectCode(core.shapeFirstRead("demo", { workItemIds: firstIds, budgetUsd: 4 }, agent), "forbidden");
      await expectCode(core.shapeFirstRead("demo", { workItemIds: [later.id], budgetUsd: 4 }, owner), "invalid");
      await expectCode(core.shapeFirstRead("demo", { workItemIds: [firstIds[0]!], budgetUsd: 0 }, owner), "invalid");

      // With one slot at most one starts now; the others wait as automatic starts do.
      const result = await core.shapeFirstRead("demo", { workItemIds: firstIds, budgetUsd: 4 }, owner);
      expect(result.started.length).toBeLessThanOrEqual(1);
      expect(result.started.length + result.waiting.length).toBe(3);
      expect(result.started.every((job) => job.startedBy.kind === "human" && job.budgetUsd === 4)).toBe(true);
      for (const id of result.waiting) expect((await core.getWorkItem("demo", id)).autoStart).toMatchObject({ type: "shape", budgetUsd: 4 });
      const shapes = await finished("shape", firstIds);
      for (const id of firstIds) expect(shapes.find((job) => job.params?.workItemId === id)).toMatchObject({ budgetUsd: 4, status: "succeeded" });
    });
  });

  it("work items arriving while the project is busy are all shaped, one after another, oldest first; a dropped one never is", async () => {
    await core.updateProject("demo", { automation: { shapeOnArrival: { enabled: true, budgetUsd: 1 } } }, owner);
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    const order: string[] = [];
    run = async (ctx) => {
      if (ctx.job.type === "relearn-map") {
        await held;
        return { summary: "mapped" };
      }
      order.push(String(ctx.job.params?.workItemId));
      await sleep(5);
      return { summary: "shaped" };
    };
    const blocker = await core.startJob({ projectId: "demo", type: "relearn-map", budgetUsd: 1 }, owner);
    const first = await core.createWorkItem("demo", { title: "First", intent: "x" }, owner);
    const second = await core.createWorkItem("demo", { title: "Second", intent: "x" }, agent);
    const third = await core.createWorkItem("demo", { title: "Third", intent: "x" }, owner);
    const dropped = await core.createWorkItem("demo", { title: "Dropped", intent: "x" }, owner);

    expect((await core.getWorkItem("demo", first.id)).autoStart).toMatchObject({ type: "shape", setting: "shapeOnArrival", budgetUsd: 1 });
    await core.dropWorkItem("demo", dropped.id, { reason: "Not needed" }, owner);
    expect((await core.getWorkItem("demo", dropped.id)).autoStart).toBeUndefined();
    expect(await core.listJobs({ projectId: "demo" })).toHaveLength(1);
    const waiting = (await core.listActivity({ projectId: "demo" })).filter((entry) => entry.action === "automation.waiting");
    expect(waiting).toHaveLength(4);

    release();
    await waitForJob(blocker.id);
    const shapes = await finished("shape", [first.id, second.id, third.id]);
    await sleep(30);

    expect(order).toEqual([first.id, second.id, third.id]);
    expect((await core.listJobs({ projectId: "demo" })).filter((job) => job.type === "shape")).toHaveLength(3);
    expect(await jobsOf(dropped.id)).toEqual([]);
    // One after another: each started after the one before had finished.
    const sorted = [...shapes].sort((a, b) => order.indexOf(String(a.params?.workItemId)) - order.indexOf(String(b.params?.workItemId)));
    for (let i = 1; i < sorted.length; i++) {
      expect(sorted[i]!.createdAt >= sorted[i - 1]!.finishedAt!).toBe(true);
    }
    for (const id of [first.id, second.id, third.id]) expect((await core.getWorkItem("demo", id)).autoStart).toBeUndefined();
  });

  it("a failed automatic build and a cancelled automatic shape are not restarted, and their items go back as today", async () => {
    await core.updateProject(
      "demo",
      {
        mode: { access: "act" },
        automation: { buildOnSpecAccepted: { enabled: true, budgetUsd: 3 }, shapeOnArrival: { enabled: false, budgetUsd: 0 } },
      },
      owner,
    );
    run = async (ctx) => {
      await ctx.openWorkspace(String(ctx.job.params?.workItemId));
      throw new Error("boom");
    };
    const built = await specFor("Fails");
    await core.decideQueueItem("demo", built.itemId, { decision: "accept" }, owner);
    const [build] = await jobsOf(built.workId);
    expect(await waitForJob(build!.id)).toMatchObject({ status: "failed", startedBy: automationActor });
    await sleep(50);
    expect(await jobsOf(built.workId)).toHaveLength(1);
    expect((await core.getWorkItem("demo", built.workId)).item.status).toBe("ready");

    await core.updateProject("demo", { automation: { shapeOnArrival: { enabled: true, budgetUsd: 1 } } }, owner);
    run = (ctx) =>
      new Promise<{ summary: string }>((_, reject) => {
        ctx.signal.addEventListener("abort", () => reject(new Error("cancelled")));
      });
    const work = await core.createWorkItem("demo", { title: "Cancelled", intent: "x" }, owner);
    const [shape] = await jobsOf(work.id);
    for (let i = 0; i < 100 && (await core.getJob(shape!.id)).status !== "running"; i++) await sleep(10);
    await core.cancelJob(shape!.id, owner);
    expect(await waitForJob(shape!.id)).toMatchObject({ status: "cancelled", startedBy: automationActor });
    await sleep(50);
    expect(await jobsOf(work.id)).toHaveLength(1);
    expect((await core.getWorkItem("demo", work.id)).item.status).toBe("new");
  });
});

describe("schedule", () => {
  const schedulerActor: Actor = { kind: "system", id: "scheduler", via: "job" };
  const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
  const MINUTE = 60_000;
  // Midnight UTC: a whole number of hours, so minutes counted from here line up with every interval that divides 60.
  const START = Date.UTC(2026, 0, 1);
  let clock: number;

  function openScheduled(): Promise<ShipyardCore> {
    return createCore({
      yardPath,
      worker: fakeWorker,
      handlers: [handler, shapeHandler, policyHandler, intakeHandler],
      now: () => new Date(clock),
    });
  }

  beforeEach(async () => {
    await shutdownCore(core);
    // Only the schedule's timer is fake; jobs, git and the polling below run on real time.
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    clock = START;
    core = await openScheduled();
  });

  afterEach(async () => {
    await shutdownCore(core);
    vi.useRealTimers();
  });

  const scheduled = async (projectId?: string): Promise<Job[]> =>
    (await core.listJobs(projectId ? { projectId } : {})).filter(
      (job) => job.startedBy.kind === "system" && job.startedBy.id === "scheduler",
    );

  /** Moves the clock and the schedule's timer on by one minute. */
  async function minute(): Promise<void> {
    clock += MINUTE;
    await vi.advanceTimersByTimeAsync(MINUTE);
  }

  /** Waits until exactly `count` scheduled jobs exist and all have finished, then lets the last one give back its slot. */
  async function settled(count: number, projectId?: string): Promise<Job[]> {
    for (let i = 0; i < 400; i++) {
      const jobs = await scheduled(projectId);
      if (jobs.length > count) throw new Error(`expected ${count} scheduled jobs, found ${jobs.length}`);
      if (jobs.length === count && jobs.every((job) => !["queued", "running"].includes(job.status))) {
        await sleep(50);
        return jobs;
      }
      await sleep(10);
    }
    throw new Error(`expected ${count} scheduled jobs to finish`);
  }

  /** Minutes after START at which the project's scheduled jobs were started. */
  const startMinutes = async (projectId: string): Promise<number[]> =>
    (await scheduled(projectId)).map((job) => (Date.parse(job.createdAt) - START) / MINUTE).sort((a, b) => a - b);

  it("only the owner in the web app sets the schedule, at a whole number of minutes, at least 5", async () => {
    await makeProject();
    const schedule = { intake: { enabled: true, everyMinutes: 15 } };
    for (const actor of [agent, system, schedulerActor, { kind: "system", id: "automation", via: "job" } as Actor]) {
      await expectCode(core.updateProject("demo", { schedule }, actor), "forbidden");
    }
    for (const everyMinutes of [4, 0, -5, 7.5, "10", null, Number.NaN, Number.POSITIVE_INFINITY]) {
      await expectCode(
        core.updateProject("demo", { schedule: { intake: { enabled: true, everyMinutes: everyMinutes as never } } }, owner),
        "invalid",
      );
    }
    await expectCode(core.updateProject("demo", { schedule: { intake: { enabled: true } } as never }, owner), "invalid");
    await expectCode(core.updateProject("demo", { schedule: { relearn: { enabled: true, everyMinutes: 60 } } as never }, owner), "invalid");
    expect((await core.getProject("demo")).schedule).toBeUndefined();

    // Creating a project never takes a schedule, whoever asks.
    const made = await core.createProject({ id: "sneaky", name: "S", owner: { name: "F" }, entry: "shape", schedule } as never, agent);
    expect(made.schedule).toBeUndefined();

    expect((await core.updateProject("demo", { schedule }, owner)).schedule).toEqual(schedule);
    expect(fs.readFileSync(path.join(yardPath, "projects/demo/project.yaml"), "utf8")).toContain("everyMinutes: 15");
    const [latest] = await core.listActivity({ projectId: "demo", limit: 1 });
    expect(latest).toMatchObject({ action: "project.updated", detail: "schedule", actor: owner });
  });

  it("starts intake once per interval, at the project's offset, started by the scheduler", async () => {
    await makeProject();
    await core.updateProject("demo", { schedule: { intake: { enabled: true, everyMinutes: 5 } } }, owner);
    const offset = scheduleOffset("demo", 5);
    const turns: number[] = [];
    for (let m = 1; m <= 15; m++) {
      await minute();
      if (m % 5 === offset) {
        turns.push(m);
        await settled(turns.length);
      }
    }
    await shutdownCore(core);

    expect(turns).toHaveLength(3);
    expect(await startMinutes("demo")).toEqual(turns);
    const jobs = await scheduled();
    expect(jobs).toHaveLength(3);
    for (const job of jobs) {
      expect(job).toMatchObject({ projectId: "demo", type: "intake", status: "succeeded", budgetUsd: 0, startedBy: schedulerActor });
    }
    const started = (await core.listActivity({ projectId: "demo" })).filter((entry) => entry.action === "job.started");
    expect(started).toHaveLength(3);
    for (const entry of started) {
      expect(entry.actor).toEqual(schedulerActor);
      expect(entry.detail).toContain("schedule.intake");
    }
  });

  it("staggers projects that share an interval, and keeps each project's offset after a restart", async () => {
    const ids = ["alpha", "beta"] as const;
    for (const id of ids) {
      await core.createProject({ id, name: id, owner: { name: "F" }, entry: "shape" }, owner);
      await core.updateProject(id, { schedule: { intake: { enabled: true, everyMinutes: 60 } } }, owner);
    }
    const offsets = { alpha: scheduleOffset("alpha", 60), beta: scheduleOffset("beta", 60) };
    expect(offsets.alpha).not.toBe(offsets.beta);
    const now = new Date(clock);
    expect(nextScheduledTurn("alpha", 60, now).getTime()).not.toBe(nextScheduledTurn("beta", 60, now).getTime());

    /** One hour, minute by minute: each project gets its turn once, at its offset. */
    async function hour(round: number): Promise<void> {
      for (let m = 1; m <= 60; m++) {
        await minute();
        for (const id of ids) if (m % 60 === offsets[id]) await settled(round, id);
      }
    }

    await hour(1);
    const first = { alpha: await startMinutes("alpha"), beta: await startMinutes("beta") };
    expect(first.alpha.map((m) => m % 60)).toEqual([offsets.alpha]);
    expect(first.beta.map((m) => m % 60)).toEqual([offsets.beta]);
    expect(first.alpha[0]).not.toBe(first.beta[0]);

    await shutdownCore(core);
    core = await openScheduled();
    await hour(2);
    expect((await startMinutes("alpha")).map((m) => m % 60)).toEqual([offsets.alpha, offsets.alpha]);
    expect((await startMinutes("beta")).map((m) => m % 60)).toEqual([offsets.beta, offsets.beta]);
  });

  const jobFiles = (): number => fs.readdirSync(path.join(yardPath, ".state", "jobs")).filter((file) => file.endsWith(".json")).length;
  const activityLines = (): number => fs.readFileSync(path.join(yardPath, "activity.jsonl"), "utf8").split("\n").filter(Boolean).length;
  const nothing = "Checked acme/demo: 0 work items created, 0 issues left for people because of a label, 0 already known.";

  /** Moves on to the project's next turn and waits until that run has ended and given back its slot. */
  async function nextTurnEnded(everyMinutes: number): Promise<void> {
    const offset = scheduleOffset("demo", everyMinutes);
    do await minute();
    while ((clock - START) / MINUTE % everyMinutes !== offset);
    const at = new Date(clock).toISOString();
    for (let i = 0; i < 400 && (await core.getIntakeState("demo"))?.at !== at; i++) await sleep(10);
    expect((await core.getIntakeState("demo"))?.at).toBe(at);
    await sleep(50);
  }

  it("leaves no job file, activity line or commit for ten scheduled runs that found nothing, and advances the intake state", async () => {
    await makeProject();
    await core.updateProject("demo", { schedule: { intake: { enabled: true, everyMinutes: 5 } } }, owner);
    run = async () => ({ summary: nothing, foundNothing: true });
    const before = { files: jobFiles(), lines: activityLines(), commits: commitCount() };
    const times: string[] = [];
    for (let turn = 0; turn < 10; turn++) {
      await nextTurnEnded(5);
      times.push((await core.getIntakeState("demo"))!.at);
    }
    expect({ files: jobFiles(), lines: activityLines(), commits: commitCount() }).toEqual(before);
    expect(new Set(times).size).toBe(10);
    expect([...times].sort()).toEqual(times);
    expect(await core.getIntakeState("demo")).toEqual({ at: times.at(-1), status: "succeeded", summary: nothing });
    expect(await core.listJobs()).toEqual([]);
    expect(fs.existsSync(path.join(yardPath, ".state", "intake.json"))).toBe(true);
    expect(execFileSync("git", ["status", "--porcelain"], { cwd: yardPath }).toString().trim()).toBe("");
  });

  it("records a scheduled run only when the issues left for people because of a label changed", async () => {
    await makeProject();
    await core.updateProject("demo", { signals: [{ kind: "github", ref: "acme/demo" }] }, owner);
    await core.updateProject("demo", { schedule: { intake: { enabled: true, everyMinutes: 5 } } }, owner);
    const labelled = (number: number): Issue => ({ number, title: `Hard ${number}`, body: "b", url: `u${number}`, labels: ["human-needed"] });
    let openIssues: Issue[] = [labelled(5)];
    const intake = createIntakeHandler({ issues: { listOpenIssues: async () => openIssues } });
    run = (ctx) => intake.run(ctx);
    const stored = () => JSON.parse(fs.readFileSync(path.join(yardPath, ".state", "intake.json"), "utf8")).demo as { summary: string; leftForLabel?: string[] };
    const snapshot = () => ({ files: jobFiles(), lines: activityLines(), commits: commitCount() });

    // The first run, with no stored set, is recorded.
    let before = snapshot();
    await nextTurnEnded(5);
    expect(snapshot()).toEqual({ files: before.files + 1, lines: before.lines + 2, commits: before.commits + 1 });
    expect(stored().leftForLabel).toEqual(["acme/demo#5"]);
    expect(stored().summary).toContain("1 issue left for people because of a label");

    // Ten more runs with the same labelled issue add nothing.
    before = snapshot();
    for (let turn = 0; turn < 10; turn++) await nextTurnEnded(5);
    expect(snapshot()).toEqual(before);
    expect(stored().summary).toContain("1 issue left for people because of a label");

    // A second labelled issue: recorded once.
    openIssues = [labelled(5), labelled(12)];
    await nextTurnEnded(5);
    expect(snapshot().files).toBe(before.files + 1);
    expect(stored().leftForLabel).toEqual(["acme/demo#12", "acme/demo#5"]);
    await nextTurnEnded(5);
    expect(snapshot().files).toBe(before.files + 1);

    // The first one leaves the open set: recorded once.
    openIssues = [labelled(12)];
    await nextTurnEnded(5);
    expect(snapshot().files).toBe(before.files + 2);
    expect(stored().leftForLabel).toEqual(["acme/demo#12"]);

    // A failed run is recorded and keeps the set, so the run after it, unchanged, is not.
    run = async () => {
      throw new Error("GitHub could not be read");
    };
    await nextTurnEnded(5);
    expect(snapshot().files).toBe(before.files + 3);
    expect(stored()).toMatchObject({ summary: "GitHub could not be read", leftForLabel: ["acme/demo#12"] });
    run = (ctx) => intake.run(ctx);
    await nextTurnEnded(5);
    expect(snapshot().files).toBe(before.files + 3);
    expect(await core.getIntakeState("demo")).not.toHaveProperty("leftForLabel");
  });

  it("records a scheduled run that created a work item, and one that failed, with a job file and both lines", async () => {
    await makeProject();
    await core.updateProject("demo", { schedule: { intake: { enabled: true, everyMinutes: 5 } } }, owner);
    run = async (ctx) => {
      await ctx.createWorkItem({ title: "From an issue", intent: "x" });
      return { summary: "Checked acme/demo: 1 work item created, 0 issues left for people because of a label, 0 already known." };
    };
    await nextTurnEnded(5);
    run = async () => {
      throw new Error("GitHub could not be read");
    };
    await nextTurnEnded(5);

    const [failed, created] = await scheduled("demo");
    expect(created).toMatchObject({ status: "succeeded", startedBy: schedulerActor });
    expect(await core.listWorkItems("demo")).toHaveLength(1);
    expect(failed).toMatchObject({ status: "failed", error: "GitHub could not be read", startedBy: schedulerActor });
    expect(await core.getIntakeState("demo")).toMatchObject({ status: "failed", summary: "GitHub could not be read" });
    const activity = await core.listActivity({ projectId: "demo" });
    for (const [job, end] of [[created!, "job.succeeded"], [failed!, "job.failed"]] as const) {
      expect(fs.existsSync(path.join(yardPath, ".state", "jobs", `${job.id}.json`))).toBe(true);
      const lines = activity.filter((entry) => entry.ref?.type === "job" && entry.ref.id === job.id);
      expect(lines.map((entry) => entry.action)).toEqual([end, "job.started"]);
      expect(lines[1]).toMatchObject({ actor: schedulerActor, at: job.createdAt });
      expect(lines[1]!.detail).toContain("schedule.intake");
    }
    expect(lastCommit()).toContain(`job.failed demo/${failed!.id}`);
    expect(execFileSync("git", ["status", "--porcelain"], { cwd: yardPath }).toString().trim()).toBe("");
  });

  it("skips a turn while the project's intake is still running, and logs schedule.skipped", async () => {
    await makeProject();
    await core.updateProject("demo", { schedule: { intake: { enabled: true, everyMinutes: 5 } } }, owner);
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    run = async () => {
      await held;
      return { summary: nothing, foundNothing: true };
    };
    const offset = scheduleOffset("demo", 5);
    for (let m = 1; m <= (offset === 0 ? 5 : offset); m++) await minute();
    let first: Job | undefined;
    for (let i = 0; i < 400 && !(first = (await scheduled())[0]); i++) await sleep(10);
    expect(first).toBeDefined();
    for (let i = 0; i < 100 && (await core.getJob(first!.id)).status !== "running"; i++) await sleep(10);

    // The next turn comes while it still runs.
    for (let m = 1; m <= 5; m++) await minute();
    let skipped: Activity | undefined;
    for (let i = 0; i < 400; i++) {
      skipped = (await core.listActivity({ projectId: "demo" })).find((entry) => entry.action === "schedule.skipped");
      if (skipped) break;
      await sleep(10);
    }
    expect(skipped).toMatchObject({ actor: schedulerActor, projectId: "demo", action: "schedule.skipped" });
    expect(skipped!.detail).toContain(first!.id);
    // While it runs, the run that will find nothing is listed as running and holds its slot.
    const listed = (await core.listJobs({ projectId: "demo" })).filter((job) => job.type === "intake");
    expect(listed).toMatchObject([{ id: first!.id, status: "running", startedBy: schedulerActor }]);
    await expectCode(core.startJob({ projectId: "demo", type: "intake" }, owner), "conflict");

    release();
    for (let i = 0; i < 400 && (await core.listJobs()).length > 0; i++) await sleep(10);
    expect((await core.listJobs({ projectId: "demo" })).filter((job) => job.type === "intake")).toEqual([]);
    await expectCode(core.getJob(first!.id), "not_found");
    expect((await core.listActivity({ projectId: "demo" })).filter((entry) => entry.ref?.id === first!.id && entry.action.startsWith("job."))).toEqual([]);
  });

  it("never starts a job for a project without a schedule, or with its schedule off", async () => {
    await makeProject();
    await core.createProject({ id: "off", name: "Off", owner: { name: "F" }, entry: "shape" }, owner);
    await core.updateProject("off", { schedule: { intake: { enabled: false, everyMinutes: 5 } } }, owner);
    expect(fs.readFileSync(path.join(yardPath, "projects/demo/project.yaml"), "utf8")).not.toContain("schedule");
    for (let m = 1; m <= 60; m++) await minute();
    // Waits for the last turn to finish.
    await shutdownCore(core);
    await sleep(30);
    expect(await core.listJobs()).toEqual([]);
    expect((await core.listActivity()).filter((entry) => entry.action.startsWith("schedule."))).toEqual([]);
  });

  it("clears the timer on shutdown, so no scheduled job starts afterwards", async () => {
    await makeProject();
    await core.updateProject("demo", { schedule: { intake: { enabled: true, everyMinutes: 5 } } }, owner);
    expect(vi.getTimerCount()).toBe(1);
    await shutdownCore(core);
    expect(vi.getTimerCount()).toBe(0);
    for (let m = 1; m <= 30; m++) await minute();
    await sleep(50);
    expect(await core.listJobs()).toEqual([]);
  });
});

describe("a change whose target moved after it reached a person", () => {
  const passedChecks: CheckResult[] = [{ command: "npm test", ok: true, exitCode: 0, durationMs: 5, outputTail: "ok" }];
  const pass: ReviewInput = { summary: "Fine.", findings: [], criteria: [{ criterion: "It greets", met: true, evidence: "docs" }] };
  const fail: ReviewInput = {
    summary: "Not yet.",
    findings: [{ severity: "blocking", title: "Wrong", detail: "No." }],
    criteria: [{ criterion: "It greets", met: false, evidence: "No." }],
  };
  let buildFiles: Record<string, string>;
  let reviewOf: (round: number) => ReviewInput;
  let reviseIn: (workspacePath: string) => void;

  const wid = (ctx: JobContext): string => String(ctx.job.params?.workItemId);
  const chain: JobHandler[] = [
    {
      type: "build",
      run: async (ctx) => {
        const id = wid(ctx);
        const workspace = await ctx.openWorkspace(id);
        for (const [file, text] of Object.entries(buildFiles)) write(workspace.path, file, text);
        await ctx.commitWorkspace(id, "Build");
        await ctx.submitChange(id, { account: "Done.", checks: passedChecks });
        return { summary: "built" };
      },
    },
    {
      type: "review",
      run: async (ctx) => {
        const id = wid(ctx);
        const change = await ctx.getChange(id);
        await ctx.getWorkspace(id);
        await ctx.recordReview(id, reviewOf(change.reviews.length + 1));
        return { summary: "reviewed" };
      },
    },
    {
      type: "revise",
      run: async (ctx) => {
        const id = wid(ctx);
        const workspace = await ctx.getWorkspace(id, { reset: true });
        reviseIn(workspace.path);
        await ctx.commitWorkspace(id, "Revise");
        await ctx.submitChange(id, { account: "Revised.", checks: passedChecks });
        return { summary: "revised" };
      },
    },
    {
      type: "merge",
      usesWorker: false,
      run: async (ctx) => {
        const result = await ctx.finalizeChange(wid(ctx), { check: async () => passedChecks });
        return { summary: result.merged ? "merged" : "not merged" };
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

  const changeOf = async (workItemId: string): Promise<WorkChange> => (await core.getWorkItem("ship", workItemId)).change!;
  const readme = () => fs.readFileSync(path.join(repoPath, "docs/readme.md"), "utf8");

  /** Waits until the work item's chain has stopped: done, waiting for a person, or held. */
  async function stopped(workItemId: string): Promise<WorkChange> {
    for (let i = 0; i < 1500; i++) {
      const jobs = (await core.listJobs({ projectId: "ship" })).filter((job) => job.params?.workItemId === workItemId);
      const change = (await core.getWorkItem("ship", workItemId)).change;
      if (!jobs.some((job) => job.status === "queued" || job.status === "running") && change) {
        if (change.next === null || change.next === "decision" || change.held !== undefined) return change;
      }
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    throw new Error(`the chain of ${workItemId} did not stop`);
  }

  /** Builds a change to docs/readme.md until it waits for a person, then commits a conflicting edit to main. */
  async function pendingThenConflicting(): Promise<{ workItemId: string; itemId: string; tip: string }> {
    const { workItemId, itemId } = await pendingChange();
    write(repoPath, "docs/readme.md", "# Readme\nfrom main\n");
    git(["commit", "-q", "-am", "main moves"]);
    return { workItemId, itemId, tip: git(["rev-parse", "HEAD"]) };
  }

  /** Builds a change to docs/readme.md until it waits for a person. */
  async function pendingChange(): Promise<{ workItemId: string; itemId: string; head: string }> {
    const work = await core.createWorkItem("ship", { title: "Greet", intent: "x" }, owner);
    const spec = await core.propose(
      "ship",
      {
        kind: "spec",
        title: "Spec: greet",
        body: "b",
        payload: { workItemId: work.id, acceptanceCriteria: ["It greets"], areaIds: ["docs"], tier: 2, openQuestions: [], outOfScope: [], memoryRefs: [] },
      },
      agent,
    );
    await core.decideQueueItem("ship", spec.id, { decision: "accept" }, owner);
    await core.startJob({ projectId: "ship", type: "build", budgetUsd: 5, params: { workItemId: work.id } }, owner);
    const change = await stopped(work.id);
    expect(change.next).toBe("decision");
    await slotFree(core, "ship");
    return { workItemId: work.id, itemId: change.itemId!, head: change.headCommit };
  }

  beforeEach(async () => {
    await shutdownCore(core);
    git(["init", "-q", "-b", "main"]);
    write(repoPath, "docs/readme.md", "# Readme\n");
    git(["add", "-A"]);
    git(["commit", "-q", "-m", "first"]);
    buildFiles = { "docs/readme.md": "# Readme\nfrom the change\n" };
    reviewOf = () => pass;
    reviseIn = (workspacePath) => write(workspacePath, "docs/readme.md", "# Readme\nfrom main\nfrom the change\n");
    core = await createCore({ yardPath: path.join(path.dirname(yardPath), "chain-yard"), worker: fakeWorker, handlers: chain });
    await core.createProject({ id: "ship", name: "Ship", owner: { name: "F" }, entry: "relearn", repo: { path: repoPath }, mode: { access: "act" } }, owner);
    const area = await core.propose("ship", { kind: "area", title: "docs", body: "", payload: { id: "docs", name: "docs", paths: ["docs"], description: "docs" } }, agent);
    await core.decideQueueItem("ship", area.id, { decision: "accept" }, owner);
    const tier = await core.propose(
      "ship",
      { kind: "tier", title: "docs tier", body: "", payload: { target: { type: "code", areaId: "docs" }, from: 0, to: 2 } },
      agent,
    );
    await core.decideQueueItem("ship", tier.id, { decision: "accept" }, owner);
  });

  it("accepting records the conflict and keeps the item pending; the owner's resolve sends it back, and the result comes back reviewed", async () => {
    const { workItemId, itemId, tip } = await pendingThenConflicting();

    const refused = await core.decideQueueItem("ship", itemId, { decision: "accept" }, owner).then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(refused).toBeInstanceOf(ShipyardError);
    expect((refused as ShipyardError).code).toBe("conflict");
    expect((refused as ShipyardError).message).toContain("docs/readme.md");
    const item = await core.getQueueItem("ship", itemId);
    expect(item.status).toBe("pending");
    const recorded = await changeOf(workItemId);
    expect(recorded.next).toBe("decision");
    expect(recorded.conflict).toMatchObject({ target: "main", targetCommit: tip, files: ["docs/readme.md"] });
    expect((item.payload as ChangePayload).conflict).toMatchObject({ target: "main", files: ["docs/readme.md"] });
    expect(readme()).toBe("# Readme\nfrom main\n");

    // Only the owner, in the web app.
    await expectCode(core.resolveChangeConflicts("ship", itemId, agent), "forbidden");
    await expectCode(core.resolveChangeConflicts("ship", itemId, system), "forbidden");
    expect((await core.getQueueItem("ship", itemId)).status).toBe("pending");

    const result = await core.resolveChangeConflicts("ship", itemId, owner);
    expect(result.item).toMatchObject({ id: itemId, status: "replaced" });
    expect(result.change.next).toBe("revise");
    expect(result.change.sentBack).toMatchObject({ reason: "conflict", target: "main", targetCommit: tip, files: ["docs/readme.md"] });
    // Asked for by the owner: not a round.
    expect(result.change.sendBacks ?? []).toEqual([]);
    expect(result.job).toMatchObject({ type: "revise", params: { workItemId } });
    expect((await core.getQueueItem("ship", itemId)).status).toBe("replaced");
    const sent = (await core.listActivity({ projectId: "ship" })).filter((entry) => entry.action === "change.sent-back");
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ subject: workItemId, actor: owner });
    expect(sent[0]!.detail).toContain("docs/readme.md");

    // The usual chain: revise, a new agent review, the merge step, and a new item for a person.
    const after = await stopped(workItemId);
    expect(after.next).toBe("decision");
    expect(after.itemId).not.toBe(itemId);
    expect(after.conflict).toBeUndefined();
    expect(after.reviews).toHaveLength(2);
    expect(after.reviews[1]!.headCommit).toBe(after.headCommit);

    // Without a recorded conflict, or once decided, nothing happens.
    const fresh = after.itemId!;
    await expectCode(core.resolveChangeConflicts("ship", fresh, owner), "conflict");
    await expectCode(core.resolveChangeConflicts("ship", itemId, owner), "conflict");
    expect((await core.getQueueItem("ship", fresh)).status).toBe("pending");
    const unchanged = await changeOf(workItemId);
    expect(unchanged).toMatchObject({ next: "decision", itemId: fresh, headCommit: after.headCommit });
    expect(unchanged.sentBack).toBeUndefined();
    expect((await core.listActivity({ projectId: "ship" })).filter((entry) => entry.action === "change.sent-back")).toHaveLength(1);

    await core.decideQueueItem("ship", fresh, { decision: "accept" }, owner);
    expect(readme()).toBe("# Readme\nfrom main\nfrom the change\n");
  }, 30_000);

  it(`past ${MAX_REVIEW_ROUNDS} rounds, resolving does not send the change back: it stays with a person, to resolve by hand`, async () => {
    reviewOf = (round) => (round < MAX_REVIEW_ROUNDS ? fail : pass);
    reviseIn = (workspacePath) => fs.appendFileSync(path.join(workspacePath, "docs/notes.md"), "more\n");
    const { workItemId, itemId } = await pendingThenConflicting();
    expect((await changeOf(workItemId)).reviews).toHaveLength(MAX_REVIEW_ROUNDS);
    await expectCode(core.decideQueueItem("ship", itemId, { decision: "accept" }, owner), "conflict");

    const result = await core.resolveChangeConflicts("ship", itemId, owner);
    expect(result.job).toBeUndefined();
    expect(result.item.status).toBe("pending");
    expect(result.change.next).toBe("decision");
    expect(result.change.sentBack).toBeUndefined();
    expect(result.change.escalated).toMatch(/conflicts by hand/);
    expect(result.change.conflict).toMatchObject({ byHand: true });
    expect((result.item.payload as ChangePayload).escalated).toMatch(/conflicts by hand/);
    expect((await core.listActivity({ projectId: "ship" })).some((entry) => entry.action === "change.sent-back")).toBe(false);
    expect((await core.listJobs({ projectId: "ship" })).filter((job) => job.type === "revise")).toHaveLength(MAX_REVIEW_ROUNDS - 1);
    // Asking again changes nothing.
    await expectCode(core.resolveChangeConflicts("ship", itemId, owner), "conflict");
    expect((await core.getQueueItem("ship", itemId)).status).toBe("pending");
  }, 30_000);

  it("when the agent leaves conflict markers, the change comes back to a person to resolve by hand", async () => {
    reviseIn = () => undefined;
    const { workItemId, itemId } = await pendingThenConflicting();
    await expectCode(core.decideQueueItem("ship", itemId, { decision: "accept" }, owner), "conflict");
    await core.resolveChangeConflicts("ship", itemId, owner);

    const after = await stopped(workItemId);
    expect(after.next).toBe("decision");
    expect(after.held).toBeUndefined();
    expect(after.itemId).not.toBe(itemId);
    expect(after.escalated).toMatch(/could not resolve the conflicts/);
    expect(after.escalated).toMatch(/conflicts by hand/);
    expect(after.conflict).toMatchObject({ byHand: true, files: ["docs/readme.md"] });
    const item = await core.getQueueItem("ship", after.itemId!);
    expect(item).toMatchObject({ status: "pending", kind: "change" });
    expect((item.payload as ChangePayload).escalated).toMatch(/conflicts by hand/);
    expect((await core.getWorkItem("ship", workItemId)).item.status).toBe("change-review");
    // The workspace is back at the reviewed head, with no merge left half done.
    const worktree = path.join(path.dirname(yardPath), "chain-yard", ".state", "worktrees", "ship", workItemId);
    expect(git(["status", "--porcelain"], worktree)).toBe("");
    expect(git(["rev-parse", "HEAD"], worktree)).toBe(after.headCommit);
    await expectCode(core.resolveChangeConflicts("ship", after.itemId!, owner), "conflict");
  }, 30_000);
});

describe("the branch state of a change waiting for a decision", () => {
  const passedChecks: CheckResult[] = [{ command: "npm test", ok: true, exitCode: 0, durationMs: 5, outputTail: "ok" }];
  const pass: ReviewInput = { summary: "Fine.", findings: [], criteria: [{ criterion: "It greets", met: true, evidence: "docs" }] };

  const wid = (ctx: JobContext): string => String(ctx.job.params?.workItemId);
  const chain: JobHandler[] = [
    {
      type: "build",
      run: async (ctx) => {
        const id = wid(ctx);
        const workspace = await ctx.openWorkspace(id);
        write(workspace.path, "docs/readme.md", "# Readme\nfrom the change\n");
        await ctx.commitWorkspace(id, "Build");
        await ctx.submitChange(id, { account: "Done.", checks: passedChecks });
        return { summary: "built" };
      },
    },
    {
      type: "review",
      run: async (ctx) => {
        const id = wid(ctx);
        await ctx.getWorkspace(id);
        await ctx.recordReview(id, pass);
        return { summary: "reviewed" };
      },
    },
    {
      type: "revise",
      run: async (ctx) => {
        const id = wid(ctx);
        const workspace = await ctx.getWorkspace(id, { reset: true });
        write(workspace.path, "docs/readme.md", "# Readme\nfrom main\nfrom the change\n");
        await ctx.commitWorkspace(id, "Revise");
        await ctx.submitChange(id, { account: "Revised.", checks: passedChecks });
        return { summary: "revised" };
      },
    },
    {
      type: "merge",
      usesWorker: false,
      run: async (ctx) => {
        const result = await ctx.finalizeChange(wid(ctx), { check: async () => passedChecks });
        return { summary: result.merged ? "merged" : "not merged" };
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

  const yard = () => path.join(path.dirname(yardPath), "state-yard");
  const worktreeOf = (workItemId: string) => path.join(yard(), ".state", "worktrees", "ship", workItemId);
  const changeOf = async (workItemId: string): Promise<WorkChange> => (await core.getWorkItem("ship", workItemId)).change!;
  const yardCommits = () => Number(git(["rev-list", "--count", "HEAD"], yard()));

  async function stopped(workItemId: string): Promise<WorkChange> {
    for (let i = 0; i < 1500; i++) {
      const jobs = (await core.listJobs({ projectId: "ship" })).filter((job) => job.params?.workItemId === workItemId);
      const change = (await core.getWorkItem("ship", workItemId)).change;
      if (!jobs.some((job) => job.status === "queued" || job.status === "running") && change) {
        if (change.next === null || change.next === "decision" || change.held !== undefined) return change;
      }
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    throw new Error(`the chain of ${workItemId} did not stop`);
  }

  /** Builds a change to docs/readme.md until it waits for a person. */
  async function pending(): Promise<{ workItemId: string; itemId: string; head: string; branch: string }> {
    const work = await core.createWorkItem("ship", { title: "Greet", intent: "x" }, owner);
    const spec = await core.propose(
      "ship",
      {
        kind: "spec",
        title: "Spec: greet",
        body: "b",
        payload: { workItemId: work.id, acceptanceCriteria: ["It greets"], areaIds: ["docs"], tier: 2, openQuestions: [], outOfScope: [], memoryRefs: [] },
      },
      agent,
    );
    await core.decideQueueItem("ship", spec.id, { decision: "accept" }, owner);
    await core.startJob({ projectId: "ship", type: "build", budgetUsd: 5, params: { workItemId: work.id } }, owner);
    const change = await stopped(work.id);
    expect(change.next).toBe("decision");
    await slotFree(core, "ship");
    return { workItemId: work.id, itemId: change.itemId!, head: change.headCommit, branch: change.branch };
  }

  /** A commit on main, in the checkout. */
  function mainMoves(file: string, text: string): string {
    write(repoPath, file, text);
    git(["add", "-A"]);
    git(["commit", "-q", "-m", `main moves: ${file}`]);
    return git(["rev-parse", "HEAD"]);
  }

  beforeEach(async () => {
    await shutdownCore(core);
    git(["init", "-q", "-b", "main"]);
    write(repoPath, "docs/readme.md", "# Readme\n");
    git(["add", "-A"]);
    git(["commit", "-q", "-m", "first"]);
    core = await createCore({ yardPath: yard(), worker: fakeWorker, handlers: chain });
    await core.createProject({ id: "ship", name: "Ship", owner: { name: "F" }, entry: "relearn", repo: { path: repoPath }, mode: { access: "act" } }, owner);
    const area = await core.propose("ship", { kind: "area", title: "docs", body: "", payload: { id: "docs", name: "docs", paths: ["docs"], description: "docs" } }, agent);
    await core.decideQueueItem("ship", area.id, { decision: "accept" }, owner);
    const tier = await core.propose(
      "ship",
      { kind: "tier", title: "docs tier", body: "", payload: { target: { type: "code", areaId: "docs" }, from: 0, to: 2 } },
      agent,
    );
    await core.decideQueueItem("ship", tier.id, { decision: "accept" }, owner);
  });

  it("reads up to date, then behind and mergeable once main moves on other lines; it is stored and committed, and Accept merges", async () => {
    const { workItemId, itemId } = await pending();
    expect(await core.readBranchState("ship", itemId)).toMatchObject({ kind: "up-to-date", files: [], target: "main" });

    const tip = mainMoves("docs/other.md", "other\n");
    const commits = yardCommits();
    const behind = await core.readBranchState("ship", itemId);
    expect(behind).toMatchObject({ kind: "behind", files: [], target: "main", targetCommit: tip });
    // Stored on the change and the item, in one yard commit.
    expect(yardCommits()).toBe(commits + 1);
    expect(git(["log", "-1", "--format=%s"], yard())).toContain("change.branch-state");
    expect((await changeOf(workItemId)).branchState).toEqual(behind);
    expect(((await core.getQueueItem("ship", itemId)).payload as ChangePayload).branchState).toEqual(behind);
    expect((await changeOf(workItemId)).conflict).toBeUndefined();
    // The same state read again writes nothing.
    expect(await core.readBranchState("ship", itemId)).toEqual(behind);
    expect(yardCommits()).toBe(commits + 1);

    await core.decideQueueItem("ship", itemId, { decision: "accept" }, owner);
    expect(fs.readFileSync(path.join(repoPath, "docs/readme.md"), "utf8")).toBe("# Readme\nfrom the change\n");
    expect(fs.readFileSync(path.join(repoPath, "docs/other.md"), "utf8")).toBe("other\n");
    expect((await core.getWorkItem("ship", workItemId)).item.status).toBe("done");
  }, 30_000);

  it("reads a conflict with its files before any Accept, and Resolve conflicts with an agent starts the revise job", async () => {
    const { workItemId, itemId } = await pending();
    const tip = mainMoves("docs/readme.md", "# Readme\nfrom main\n");

    const state = await core.readBranchState("ship", itemId);
    expect(state).toMatchObject({ kind: "conflict", files: ["docs/readme.md"], target: "main", targetCommit: tip });
    const item = await core.getQueueItem("ship", itemId);
    expect((item.payload as ChangePayload).branchState).toMatchObject({ kind: "conflict" });
    expect((item.payload as ChangePayload).conflict).toMatchObject({ target: "main", targetCommit: tip, files: ["docs/readme.md"] });
    expect((await core.listActivity({ projectId: "ship" })).some((entry) => entry.action === "change.accept-conflict")).toBe(false);

    // No Accept was tried, and there is no "no recorded conflict" error.
    const result = await core.resolveChangeConflicts("ship", itemId, owner);
    expect(result.item).toMatchObject({ id: itemId, status: "replaced" });
    expect(result.change.sentBack).toMatchObject({ reason: "conflict", target: "main", targetCommit: tip, files: ["docs/readme.md"] });
    expect(result.job).toMatchObject({ type: "revise", params: { workItemId } });

    // The revision merges main in: the new item's branch state is read afresh.
    const after = await stopped(workItemId);
    expect(after.next).toBe("decision");
    expect(after.itemId).not.toBe(itemId);
    expect(after.branchState).toBeUndefined();
    expect(after.conflict).toBeUndefined();
    expect(await core.readBranchState("ship", after.itemId!)).toMatchObject({ kind: "up-to-date", targetCommit: tip });
  }, 30_000);

  it("keeps a conflict a person must resolve by hand while the same conflict is read, and replaces it once main moves again", async () => {
    const { workItemId, itemId } = await pending();
    mainMoves("docs/readme.md", "# Readme\nfrom main\n");
    const first = await core.readBranchState("ship", itemId);
    expect(first?.kind).toBe("conflict");
    // Mark the recorded conflict as one a person must resolve by hand, as the round limit does.
    const changeFile = path.join(yard(), "projects", "ship", "work", workItemId, "change.yaml");
    const stored = parseYaml(fs.readFileSync(changeFile, "utf8")) as WorkChange;
    stored.conflict = { ...stored.conflict!, byHand: true };
    fs.writeFileSync(changeFile, stringifyYaml(stored));

    const commits = yardCommits();
    expect(await core.readBranchState("ship", itemId)).toEqual(first);
    expect((await changeOf(workItemId)).conflict).toMatchObject({ byHand: true, files: ["docs/readme.md"] });
    expect(yardCommits()).toBe(commits);

    const tip = mainMoves("docs/readme.md", "# Readme\nfrom main, again\n");
    expect(await core.readBranchState("ship", itemId)).toMatchObject({ kind: "conflict", targetCommit: tip });
    const replaced = (await changeOf(workItemId)).conflict!;
    expect(replaced).toMatchObject({ targetCommit: tip, files: ["docs/readme.md"] });
    expect(replaced.byHand).toBeUndefined();
  }, 30_000);

  it("reads a branch with a commit the shipyard did not make as changed outside the shipyard", async () => {
    const { workItemId, itemId, head } = await pending();
    write(worktreeOf(workItemId), "docs/readme.md", "# Readme\nby hand\n");
    git(["commit", "-q", "-am", "By hand"], worktreeOf(workItemId));
    const tip = git(["rev-parse", "HEAD"], worktreeOf(workItemId));

    const state = await core.readBranchState("ship", itemId);
    expect(state).toMatchObject({ kind: "changed-outside", files: [] });
    expect(state!.reason).toContain(tip.slice(0, 12));
    expect(state!.reason).toContain(head.slice(0, 12));
    expect(((await core.getQueueItem("ship", itemId)).payload as ChangePayload).branchState).toMatchObject({ kind: "changed-outside" });
    // Reading it moved nothing.
    expect((await changeOf(workItemId)).headCommit).toBe(head);
    expect(git(["rev-parse", "HEAD"], worktreeOf(workItemId))).toBe(tip);
  }, 30_000);

  it("says the state could not be read when the branch is missing, and Accept still reports the real error", async () => {
    const { itemId, branch } = await pending();
    git(["update-ref", "-d", `refs/heads/${branch}`]);

    const state = await core.readBranchState("ship", itemId);
    expect(state).toMatchObject({ kind: "unknown", files: [] });
    expect(state!.reason).toContain(branch);
    expect(((await core.getQueueItem("ship", itemId)).payload as ChangePayload).branchState).toMatchObject({ kind: "unknown" });

    const refused = await core.decideQueueItem("ship", itemId, { decision: "accept" }, owner).then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(refused).toBeInstanceOf(ShipyardError);
    expect((refused as ShipyardError).message).toMatch(/no longer exists/);
    expect((await core.getQueueItem("ship", itemId)).status).toBe("pending");
  }, 30_000);

  it("reading the state leaves the branch tips, HEAD, the status and the worktree's HEAD unchanged, and writes nothing in the checkout", async () => {
    const { workItemId, itemId } = await pending();
    mainMoves("docs/readme.md", "# Readme\nfrom main\n");
    const snapshot = () => ({
      branches: git(["for-each-ref", "--format=%(refname) %(objectname)", "refs/heads"]),
      head: git(["rev-parse", "HEAD"]),
      symbolicHead: git(["symbolic-ref", "HEAD"]),
      status: git(["status", "--porcelain"]),
      worktreeHead: git(["rev-parse", "HEAD"], worktreeOf(workItemId)),
      worktreeStatus: git(["status", "--porcelain"], worktreeOf(workItemId)),
      objects: git(["count-objects", "-v"]),
      fetchHead: fs.existsSync(path.join(repoPath, ".git", "FETCH_HEAD")),
    });
    const before = snapshot();
    expect((await core.readBranchState("ship", itemId))?.kind).toBe("conflict");
    expect(snapshot()).toEqual(before);
  }, 30_000);

  it("gives nothing for an item that is not a pending change", async () => {
    const { itemId } = await pending();
    const area = await core.propose("ship", { kind: "area", title: "app", body: "", payload: { id: "app", name: "app", paths: ["app"], description: "app" } }, agent);
    expect(await core.readBranchState("ship", area.id)).toBeUndefined();
    await core.decideQueueItem("ship", itemId, { decision: "reject" }, owner);
    expect(await core.readBranchState("ship", itemId)).toBeUndefined();
    await expectCode(core.readBranchState("ship", "nope"), "not_found");
  }, 30_000);
});

describe("I resolved it by hand", () => {
  const passedChecks: CheckResult[] = [{ command: "npm test", ok: true, exitCode: 0, durationMs: 5, outputTail: "ok" }];
  const pass: ReviewInput = { summary: "Fine.", findings: [], criteria: [{ criterion: "It greets", met: true, evidence: "docs" }] };
  const fail: ReviewInput = {
    summary: "Not yet.",
    findings: [{ severity: "blocking", title: "Wrong", detail: "No." }],
    criteria: [{ criterion: "It greets", met: false, evidence: "No." }],
  };
  let reviewOf: (round: number) => ReviewInput;
  /** Whether the checks the adopt task runs pass. */
  let adoptOk: boolean;
  /** Whether the revise job edits a file; without it, it commits nothing and gives its own card. */
  let reviseEdits: boolean;

  const wid = (ctx: JobContext): string => String(ctx.job.params?.workItemId);
  const chain: JobHandler[] = [
    {
      type: "build",
      run: async (ctx) => {
        const id = wid(ctx);
        const workspace = await ctx.openWorkspace(id);
        write(workspace.path, "docs/readme.md", "# Readme\nfrom the change\n");
        await ctx.commitWorkspace(id, "Build");
        await ctx.submitChange(id, { account: "Done.", checks: passedChecks });
        return { summary: "built" };
      },
    },
    {
      type: "open-pr",
      usesWorker: false,
      run: async (ctx) => {
        await ctx.openPullRequest(wid(ctx));
        return { summary: "opened" };
      },
    },
    {
      type: "review",
      run: async (ctx) => {
        const id = wid(ctx);
        const change = await ctx.getChange(id);
        await ctx.getWorkspace(id);
        await ctx.recordReview(id, reviewOf(change.reviews.length + 1));
        return { summary: "reviewed" };
      },
    },
    {
      type: "revise",
      run: async (ctx) => {
        const id = wid(ctx);
        const workspace = await ctx.getWorkspace(id, { reset: true });
        if (!reviseEdits) {
          const card = { headline: "No code change: the finding needs your approval.", attention: ["The finding is still open."], notVerified: ["Nothing run."] };
          await ctx.submitChange(id, { account: "Changed nothing.", checks: passedChecks, card });
          return { summary: "revised" };
        }
        fs.appendFileSync(path.join(workspace.path, "docs/notes.md"), "more\n");
        await ctx.commitWorkspace(id, "Revise");
        await ctx.submitChange(id, { account: "Revised.", checks: passedChecks });
        return { summary: "revised" };
      },
    },
    {
      type: "merge",
      usesWorker: false,
      run: async (ctx) => {
        const result = await ctx.finalizeChange(wid(ctx), { check: async () => passedChecks });
        return { summary: result.merged ? "merged" : "not merged" };
      },
    },
    // The real adopt task, with the project's checks run by a stand-in for the shell.
    createAdoptHandler({
      runner: {
        run: async (command) => ({ command, ok: adoptOk, exitCode: adoptOk ? 0 : 1, durationMs: 1, outputTail: adoptOk ? "ok" : "1 test failed" }),
      },
    }),
    // The GitHub check, as the intake job runs it.
    {
      type: "intake",
      usesWorker: false,
      needsCheckout: false,
      run: async (ctx) => {
        await ctx.syncPullRequests();
        return { summary: "synced" };
      },
    },
  ];

  /** A stand-in for GitHub. Its branches are commits in the local repository's object store. */
  class HandHost implements ChangeHost {
    remote = new Map<string, string>();
    merged: number[] = [];
    head = "";
    async fetchBranch(repo: string, _checkoutPath: string, branch: string): Promise<string> {
      const tip = this.remote.get(branch);
      if (!tip) throw new ShipyardError("conflict", `no branch ${branch} on ${repo}`);
      return tip;
    }
    async pushBranch(_repo: string, checkoutPath: string, branch: string): Promise<void> {
      this.remote.set(branch, git(["rev-parse", branch], checkoutPath));
    }
    async openPullRequest(repo: string, input: { head: string }): Promise<PullRequestRef> {
      this.head = input.head;
      return { repo, number: 1, url: `https://github.com/${repo}/pull/1` };
    }
    async comment(): Promise<void> {}
    async getState(): Promise<{ state: "open" | "merged" | "closed"; mergeCommit?: string }> {
      return { state: "open" };
    }
    async merge(pr: PullRequestRef): Promise<{ mergeCommit: string }> {
      this.merged.push(pr.number);
      const base = this.remote.get("main")!;
      const head = this.remote.get(this.head)!;
      const tree = git(["merge-tree", "--write-tree", base, head]).split("\n")[0]!;
      const commit = git(["commit-tree", tree, "-p", base, "-p", head, "-m", "Merge pull request #1"]);
      this.remote.set("main", commit);
      return { mergeCommit: commit };
    }
    async close(): Promise<void> {}
    async deleteBranch(): Promise<void> {}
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

  /** A commit made by a person in the change's worktree. */
  function commitByHand(worktree: string, file: string, text: string, subject: string): string {
    write(worktree, file, text);
    const as = ["-c", "user.name=Pat Person", "-c", "user.email=pat@localhost", "-c", "commit.gpgsign=false"];
    execFileSync("git", [...as, "add", "-A"], { cwd: worktree, stdio: ["ignore", "pipe", "pipe"] });
    execFileSync("git", [...as, "commit", "-q", "-m", subject], { cwd: worktree, stdio: ["ignore", "pipe", "pipe"] });
    return git(["rev-parse", "HEAD"], worktree);
  }

  /** A commit made by a person on GitHub: in the object store, on no local branch. */
  function commitOn(parent: string, file: string, text: string, subject: string): string {
    const index = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "hand-index-")), "index");
    const env = {
      ...process.env,
      GIT_INDEX_FILE: index,
      GIT_AUTHOR_NAME: "Pat Person",
      GIT_AUTHOR_EMAIL: "pat@localhost",
      GIT_COMMITTER_NAME: "Pat Person",
      GIT_COMMITTER_EMAIL: "pat@localhost",
    };
    const run = (args: string[], input?: string): string =>
      execFileSync("git", args, { cwd: repoPath, env, input: input ?? "", stdio: ["pipe", "pipe", "pipe"] }).toString().trim();
    run(["read-tree", parent]);
    const blob = run(["hash-object", "-w", "--stdin"], text);
    run(["update-index", "--add", "--cacheinfo", `100644,${blob},${file}`]);
    const tree = run(["write-tree"]);
    fs.rmSync(path.dirname(index), { recursive: true, force: true });
    return run(["-c", "commit.gpgsign=false", "commit-tree", tree, "-p", parent, "-m", subject]);
  }

  const yard = () => path.join(path.dirname(yardPath), "hand-yard");
  const openHandCore = (changeHost?: ChangeHost) =>
    createCore({ yardPath: yard(), worker: fakeWorker, handlers: chain, ...(changeHost ? { changeHost } : {}) });
  const changeOf = async (workItemId: string): Promise<WorkChange> => (await core.getWorkItem("ship", workItemId)).change!;
  const readme = () => fs.readFileSync(path.join(repoPath, "docs/readme.md"), "utf8");

  async function refusal(promise: Promise<unknown>): Promise<ShipyardError> {
    const error = await promise.then(
      () => undefined,
      (caught: unknown) => caught,
    );
    expect(error).toBeInstanceOf(ShipyardError);
    return error as ShipyardError;
  }

  /** Waits until the work item's chain has stopped: done, waiting for a person, or held. */
  async function stopped(workItemId: string): Promise<WorkChange> {
    for (let i = 0; i < 1500; i++) {
      const jobs = (await core.listJobs({ projectId: "ship" })).filter((job) => job.params?.workItemId === workItemId);
      const change = (await core.getWorkItem("ship", workItemId)).change;
      if (!jobs.some((job) => job.status === "queued" || job.status === "running") && change) {
        if (change.next === null || change.next === "decision" || change.held !== undefined) return change;
      }
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    throw new Error(`the chain of ${workItemId} did not stop`);
  }

  /** Builds a change to docs/readme.md until it waits for a person. */
  async function pending(): Promise<{ workItemId: string; itemId: string; head: string; worktree: string }> {
    const work = await core.createWorkItem("ship", { title: "Greet", intent: "x" }, owner);
    const spec = await core.propose(
      "ship",
      {
        kind: "spec",
        title: "Spec: greet",
        body: "b",
        payload: { workItemId: work.id, acceptanceCriteria: ["It greets"], areaIds: ["docs"], tier: 2, openQuestions: [], outOfScope: [], memoryRefs: [] },
      },
      agent,
    );
    await core.decideQueueItem("ship", spec.id, { decision: "accept" }, owner);
    await core.startJob({ projectId: "ship", type: "build", budgetUsd: 5, params: { workItemId: work.id } }, owner);
    const change = await stopped(work.id);
    expect(change.next).toBe("decision");
    await slotFree(core, "ship");
    return { workItemId: work.id, itemId: change.itemId!, head: change.headCommit, worktree: path.join(yard(), ".state", "worktrees", "ship", work.id) };
  }

  /** Reopens the yard with a GitHub host, and gives the project a GitHub remote whose main is the local main. */
  async function useHost(): Promise<HandHost> {
    await shutdownCore(core);
    const gh = new HandHost();
    gh.remote.set("main", git(["rev-parse", "main"]));
    core = await openHandCore(gh);
    await core.updateProject("ship", { repo: { path: repoPath, remote: "https://github.com/acme/ship.git", defaultBranch: "main" } }, owner);
    return gh;
  }

  beforeEach(async () => {
    await shutdownCore(core);
    git(["init", "-q", "-b", "main"]);
    write(repoPath, "docs/readme.md", "# Readme\n");
    git(["add", "-A"]);
    git(["commit", "-q", "-m", "first"]);
    reviewOf = () => pass;
    adoptOk = true;
    reviseEdits = true;
    core = await openHandCore();
    await core.createProject({ id: "ship", name: "Ship", owner: { name: "F" }, entry: "relearn", repo: { path: repoPath }, mode: { access: "act" } }, owner);
    await core.updateProject("ship", { build: { setup: [], checks: ["npm test"] } }, owner);
    for (const id of ["docs", "locked"]) {
      const area = await core.propose("ship", { kind: "area", title: id, body: "", payload: { id, name: id, paths: [id], description: id } }, agent);
      await core.decideQueueItem("ship", area.id, { decision: "accept" }, owner);
    }
    // docs goes to tier 2; locked stays at tier 0, observe only.
    const tier = await core.propose(
      "ship",
      { kind: "tier", title: "docs tier", body: "", payload: { target: { type: "code", areaId: "docs" }, from: 0, to: 2 } },
      agent,
    );
    await core.decideQueueItem("ship", tier.id, { decision: "accept" }, owner);
  });

  it("adopts a commit made by hand in the worktree: checks, agent review, back to the owner, and Accept merges", async () => {
    const { workItemId, itemId, head, worktree } = await pending();
    const tip = commitByHand(worktree, "docs/readme.md", "# Readme\nfrom the change\nfixed by hand\n", "Fix the greeting by hand");

    // Accept no longer ends in "reject and build again": the item offers the action.
    const moved = await refusal(core.decideQueueItem("ship", itemId, { decision: "accept" }, owner));
    expect(moved.code).toBe("conflict");
    expect(moved.message).toContain("I resolved it by hand");
    expect(moved.message).not.toMatch(/build the work item again/);
    const item = await core.getQueueItem("ship", itemId);
    expect(item.status).toBe("pending");
    expect((item.payload as ChangePayload).branchMoved).toMatchObject({ where: "local", tip, reviewedCommit: head });

    // Only the owner, in the web app; no agent can start the task that adopts the commits either.
    await expectCode(core.resolvedByHand("ship", itemId, agent), "forbidden");
    await expectCode(core.resolvedByHand("ship", itemId, system), "forbidden");
    await expectCode(core.startJob({ projectId: "ship", type: "adopt", params: { workItemId } }, agent), "forbidden");
    expect((await core.getQueueItem("ship", itemId)).status).toBe("pending");

    const result = await core.resolvedByHand("ship", itemId, owner);
    expect(result.item).toMatchObject({ id: itemId, status: "replaced" });
    expect(result.change).toMatchObject({ next: "adopt", headCommit: head });
    expect(result.change.handResolution).toMatchObject({
      state: "checking",
      previousHead: head,
      tip,
      commits: [{ sha: tip, author: "Pat Person", subject: "Fix the greeting by hand" }],
    });
    expect(result.job).toMatchObject({ type: "adopt", params: { workItemId } });

    // The checks, then the agent review, then back to a person.
    const after = await stopped(workItemId);
    expect(after.next).toBe("decision");
    expect(after.itemId).not.toBe(itemId);
    expect(after.headCommit).toBe(tip);
    expect(after.checks).toEqual([expect.objectContaining({ command: "npm test", ok: true })]);
    expect(after.reviews).toHaveLength(2);
    expect(after.reviews[1]!.headCommit).toBe(tip);
    expect(after.outsideCommits).toEqual([{ sha: tip, author: "Pat Person", subject: "Fix the greeting by hand" }]);
    expect(after.handResolution).toMatchObject({ state: "adopted", tip });
    expect(after.branchMoved).toBeUndefined();
    expect(after.escalated).toMatch(/not written by a shipyard agent/);
    const fresh = await core.getQueueItem("ship", after.itemId!);
    expect(fresh.status).toBe("pending");
    expect(fresh.tier).toBeGreaterThanOrEqual(2);
    expect((fresh.payload as ChangePayload).outsideCommits).toEqual(after.outsideCommits);
    expect((await core.listActivity({ projectId: "ship" })).some((entry) => entry.action === "change.adopted")).toBe(true);

    await core.decideQueueItem("ship", fresh.id, { decision: "accept" }, owner);
    expect(readme()).toBe("# Readme\nfrom the change\nfixed by hand\n");
    expect((await core.getWorkItem("ship", workItemId)).item.status).toBe("done");
  }, 30_000);

  it("refuses, changing nothing, while conflict markers remain, when the built commit is not in the branch, or when a tier 0 path is touched", async () => {
    const { workItemId, itemId, head, worktree } = await pending();
    const before = await changeOf(workItemId);
    const itemBefore = await core.getQueueItem("ship", itemId);
    const unchanged = async (): Promise<void> => {
      expect(await changeOf(workItemId)).toEqual(before);
      expect(await core.getQueueItem("ship", itemId)).toEqual(itemBefore);
      expect((await core.listJobs({ projectId: "ship" })).some((job) => job.type === "adopt")).toBe(false);
    };

    commitByHand(worktree, "docs/readme.md", "# Readme\n<<<<<<< HEAD\nours\n=======\ntheirs\n>>>>>>> main\n", "Half a merge");
    const markers = await refusal(core.resolvedByHand("ship", itemId, owner));
    expect(markers.code).toBe("conflict");
    expect(markers.message).toContain("conflict markers");
    expect(markers.message).toContain("docs/readme.md");
    await unchanged();

    git(["reset", "-q", "--hard", head], worktree);
    commitByHand(worktree, "locked/secret.md", "x\n", "Touch a locked path");
    const locked = await refusal(core.resolvedByHand("ship", itemId, owner));
    expect(locked.code).toBe("forbidden");
    expect(locked.message).toContain("locked/secret.md");
    await unchanged();

    git(["reset", "-q", "--hard", `${head}~1`], worktree);
    commitByHand(worktree, "docs/readme.md", "# Readme\nrewritten\n", "Rewrite the branch");
    const rewritten = await refusal(core.resolvedByHand("ship", itemId, owner));
    expect(rewritten.code).toBe("conflict");
    expect(rewritten.message).toMatch(/does not contain/);
    expect(rewritten.message).toContain(head.slice(0, 12));
    await unchanged();
  }, 30_000);

  it("when the checks fail, the change keeps its head and a new item shows the failing check", async () => {
    adoptOk = false;
    const { workItemId, itemId, head, worktree } = await pending();
    const tip = commitByHand(worktree, "docs/readme.md", "# Readme\nbroken by hand\n", "Break it by hand");
    await core.resolvedByHand("ship", itemId, owner);

    const after = await stopped(workItemId);
    expect(after.next).toBe("decision");
    expect(after.headCommit).toBe(head);
    expect(after.reviews).toHaveLength(1);
    expect(after.outsideCommits).toBeUndefined();
    expect(after.roundLimitWaived).toBeUndefined();
    expect(after.handResolution).toMatchObject({ state: "failed", tip, previousHead: head });
    expect(after.handResolution!.failure).toContain("npm test");
    expect(after.handResolution!.checks).toEqual([expect.objectContaining({ command: "npm test", ok: false, outputTail: "1 test failed" })]);
    const item = await core.getQueueItem("ship", after.itemId!);
    expect(item).toMatchObject({ status: "pending", kind: "change" });
    expect((item.payload as ChangePayload).headCommit).toBe(head);
    expect((item.payload as ChangePayload).handResolution).toMatchObject({ state: "failed" });
    expect((await core.getWorkItem("ship", workItemId)).item.status).toBe("change-review");
    expect(git(["rev-parse", "HEAD"], worktree)).toBe(head);
    expect(git(["status", "--porcelain"], worktree)).toBe("");
  }, 30_000);

  it(`at the round limit the action is allowed once, and the item says so; a second use at the limit is refused`, async () => {
    reviewOf = (round) => (round < MAX_REVIEW_ROUNDS ? fail : pass);
    const { workItemId, itemId, worktree } = await pending();
    expect((await changeOf(workItemId)).reviews).toHaveLength(MAX_REVIEW_ROUNDS);
    commitByHand(worktree, "docs/readme.md", "# Readme\nfrom the change\nfixed by hand\n", "Fix by hand");

    const result = await core.resolvedByHand("ship", itemId, owner);
    expect(result.change.handResolution?.pastRoundLimit).toBe(true);
    const after = await stopped(workItemId);
    expect(after.next).toBe("decision");
    expect(after.reviews).toHaveLength(MAX_REVIEW_ROUNDS + 1);
    expect(after.roundLimitWaived).toBe(true);
    expect(after.escalated).toMatch(/waived/);
    const item = await core.getQueueItem("ship", after.itemId!);
    expect((item.payload as ChangePayload).handResolution).toMatchObject({ state: "adopted", pastRoundLimit: true });
    expect((item.payload as ChangePayload).escalated).toMatch(/waived/);

    await new Promise((resolve) => setTimeout(resolve, 50));
    commitByHand(worktree, "docs/readme.md", "# Readme\nfrom the change\nfixed by hand again\n", "Fix again by hand");
    const again = await refusal(core.resolvedByHand("ship", after.itemId!, owner));
    expect(again.code).toBe("conflict");
    expect(again.message).toMatch(/already waived/);
    expect((await core.getQueueItem("ship", after.itemId!)).status).toBe("pending");
  }, 30_000);

  it("fast-forwards a worktree behind the pull request's branch, and the adopted change merges on GitHub", async () => {
    const gh = await useHost();
    const { workItemId, itemId, head, worktree } = await pending();
    const tip = commitOn(head, "docs/readme.md", "# Readme\nfrom the change\nfixed on GitHub\n", "Fix on GitHub");
    gh.remote.set(`shipyard/${workItemId}`, tip);

    const moved = await refusal(core.decideQueueItem("ship", itemId, { decision: "accept" }, owner));
    expect(moved.message).toMatch(/changed on GitHub/);
    expect(moved.message).toContain("I resolved it by hand");
    expect(gh.merged).toEqual([]);
    expect(((await core.getQueueItem("ship", itemId)).payload as ChangePayload).branchMoved).toMatchObject({ where: "github", tip });

    await core.resolvedByHand("ship", itemId, owner);
    expect(git(["rev-parse", "HEAD"], worktree)).toBe(tip);
    const after = await stopped(workItemId);
    expect(after.next).toBe("decision");
    expect(after.headCommit).toBe(tip);
    expect(after.outsideCommits).toEqual([{ sha: tip, author: "Pat Person", subject: "Fix on GitHub" }]);

    await core.decideQueueItem("ship", after.itemId!, { decision: "accept" }, owner);
    expect(gh.merged).toEqual([1]);
    expect((await core.getWorkItem("ship", workItemId)).item.status).toBe("done");
  }, 30_000);

  it("refuses a worktree ahead of GitHub or diverged from it, naming both commits and changing nothing", async () => {
    const gh = await useHost();
    const { workItemId, itemId, head, worktree } = await pending();
    const before = await changeOf(workItemId);
    const local = commitByHand(worktree, "docs/local.md", "local\n", "Local fix");

    // GitHub still has the reviewed commit: the worktree is ahead, and nothing is pushed.
    const ahead = await refusal(core.resolvedByHand("ship", itemId, owner));
    expect(ahead.code).toBe("conflict");
    expect(ahead.message).toMatch(/ahead of GitHub/);
    expect(ahead.message).toContain(local.slice(0, 12));
    expect(ahead.message).toContain(head.slice(0, 12));
    expect(gh.remote.get(`shipyard/${workItemId}`)).toBe(head);

    const remote = commitOn(head, "docs/remote.md", "remote\n", "Remote fix");
    gh.remote.set(`shipyard/${workItemId}`, remote);
    const diverged = await refusal(core.resolvedByHand("ship", itemId, owner));
    expect(diverged.code).toBe("conflict");
    expect(diverged.message).toMatch(/diverged/);
    expect(diverged.message).toContain(local.slice(0, 12));
    expect(diverged.message).toContain(remote.slice(0, 12));

    expect(git(["rev-parse", "HEAD"], worktree)).toBe(local);
    expect(await changeOf(workItemId)).toEqual(before);
    expect((await core.getQueueItem("ship", itemId)).status).toBe("pending");
  }, 30_000);

  it("waits for the last job to give up the project's slot, even when it lets go 500 ms after the change reaches a person", async () => {
    await useHost();
    // The last job of the chain keeps the project's slot 500 ms after the change reaches a person, as on a slow runner.
    // Earlier jobs are not delayed: the next task cannot start while the one before still holds the work item.
    const late = core as unknown as { afterChainJob: (job: Job, project: Project) => Promise<void> };
    const original = late.afterChainJob.bind(core);
    vi.spyOn(late, "afterChainJob").mockImplementation(async (job, project) => {
      await original(job, project);
      if ((await changeOf(String(job.params?.workItemId))).next === "decision") await new Promise((resolve) => setTimeout(resolve, 500));
    });
    const { workItemId, itemId, head, worktree } = await pending();
    const local = commitByHand(worktree, "docs/local.md", "local\n", "Local fix");

    const ahead = await refusal(core.resolvedByHand("ship", itemId, owner));
    expect(ahead.code).toBe("conflict");
    expect(ahead.message).not.toMatch(/already has a job/);
    expect(ahead.message).toMatch(/ahead of GitHub/);
    expect(ahead.message).toContain(local.slice(0, 12));
    expect(ahead.message).toContain(head.slice(0, 12));
    expect((await changeOf(workItemId)).next).toBe("decision");
  }, 30_000);

  it("reads the branch state from GitHub: changed outside when the pull request's branch has a commit made there, unknown when GitHub cannot be read", async () => {
    const gh = await useHost();
    const { workItemId, itemId, head } = await pending();
    expect((await changeOf(workItemId)).pr).toBeDefined();
    expect(await core.readBranchState("ship", itemId)).toMatchObject({ kind: "up-to-date", target: "main", targetCommit: gh.remote.get("main") });

    const tip = commitOn(head, "docs/readme.md", "# Readme\nfrom the change\nfixed on GitHub\n", "Fix on GitHub");
    gh.remote.set(`shipyard/${workItemId}`, tip);
    const outside = await core.readBranchState("ship", itemId);
    expect(outside).toMatchObject({ kind: "changed-outside", files: [] });
    expect(outside!.reason).toContain("on GitHub");
    expect(outside!.reason).toContain(tip.slice(0, 12));

    gh.remote.delete(`shipyard/${workItemId}`);
    const unknown = await core.readBranchState("ship", itemId);
    expect(unknown).toMatchObject({ kind: "unknown", files: [] });
    expect(unknown!.reason).toMatch(/could not be read from GitHub/);
    // Accept is still possible, and reports the real error; nothing was merged.
    const refused = await refusal(core.decideQueueItem("ship", itemId, { decision: "accept" }, owner));
    expect(refused.message).toMatch(/no branch/);
    expect(gh.merged).toEqual([]);
    expect((await core.getQueueItem("ship", itemId)).status).toBe("pending");
  }, 30_000);

  it("the GitHub check refreshes the branch state of a change waiting for a decision", async () => {
    const gh = await useHost();
    const { workItemId, itemId, head } = await pending();
    expect(((await core.getQueueItem("ship", itemId)).payload as ChangePayload).branchState).toBeUndefined();

    const tip = commitOn(git(["rev-parse", "main"]), "docs/readme.md", "# Readme\nfrom main\n", "Main moves on GitHub");
    gh.remote.set("main", tip);
    const job = await core.startJob({ projectId: "ship", type: "intake" }, owner);
    expect((await waitForJob(job.id)).status).toBe("succeeded");

    const item = await core.getQueueItem("ship", itemId);
    expect((item.payload as ChangePayload).branchState).toMatchObject({ kind: "conflict", files: ["docs/readme.md"], target: "main", targetCommit: tip });
    expect((item.payload as ChangePayload).conflict).toMatchObject({ targetCommit: tip, files: ["docs/readme.md"] });
    expect((await changeOf(workItemId)).headCommit).toBe(head);
  }, 30_000);

  describe.each(["sha1", "sha256"])("with a %s checkout", (format) => {
    /** Makes the checkout again in the object format, with the same first commit. */
    function reinit(): void {
      fs.rmSync(path.join(repoPath, ".git"), { recursive: true, force: true });
      git(["init", "-q", "-b", "main", `--object-format=${format}`]);
      git(["add", "-A"]);
      git(["commit", "-q", "-m", "first"]);
      expect(git(["rev-parse", "--show-object-format"])).toBe(format);
    }
    const scratches = () => fs.readdirSync(os.tmpdir()).filter((name) => name.startsWith("shipyard-branch-state-"));
    const snapshot = () => ({
      refs: git(["for-each-ref", "--format=%(refname) %(objectname)"]),
      head: git(["symbolic-ref", "HEAD"]),
      status: git(["status", "--porcelain"]),
      objects: git(["count-objects", "-v"]),
    });

    it("reads the branch state from the local branch, writing nothing and leaving no scratch repository", async () => {
      reinit();
      const before = new Set(scratches());
      const { itemId } = await pending();
      expect(await core.readBranchState("ship", itemId)).toMatchObject({ kind: "up-to-date", target: "main" });
      write(repoPath, "docs/readme.md", "# Readme\nfrom main\n");
      git(["commit", "-q", "-am", "Main moves"]);
      const tip = git(["rev-parse", "HEAD"]);
      const checkout = snapshot();
      expect(await core.readBranchState("ship", itemId)).toMatchObject({ kind: "conflict", files: ["docs/readme.md"], targetCommit: tip });
      expect(snapshot()).toEqual(checkout);
      expect(scratches().filter((name) => !before.has(name))).toEqual([]);
    }, 30_000);

    it("reads the branch state from GitHub, writing nothing and leaving no scratch repository", async () => {
      reinit();
      const gh = await useHost();
      const before = new Set(scratches());
      const { itemId } = await pending();
      expect(await core.readBranchState("ship", itemId)).toMatchObject({ kind: "up-to-date", target: "main" });
      const tip = commitOn(git(["rev-parse", "main"]), "docs/readme.md", "# Readme\nfrom main\n", "Main moves on GitHub");
      gh.remote.set("main", tip);
      const checkout = snapshot();
      expect(await core.readBranchState("ship", itemId)).toMatchObject({ kind: "conflict", files: ["docs/readme.md"], targetCommit: tip });
      expect(snapshot()).toEqual(checkout);
      expect(scratches().filter((name) => !before.has(name))).toEqual([]);
    }, 30_000);
  });

  it("keeps the card's headline and facts after a round with no new commit, adds the reviser's bullets, and says so in the round's section", async () => {
    reviewOf = (round) => (round === 1 ? fail : pass);
    reviseEdits = false;
    const work = await core.createWorkItem("ship", { title: "Greet", intent: "x" }, owner);
    const spec = await core.propose(
      "ship",
      {
        kind: "spec",
        title: "Spec: greet",
        body: "b",
        payload: { workItemId: work.id, acceptanceCriteria: ["It greets"], areaIds: ["docs"], tier: 2, openQuestions: [], outOfScope: [], memoryRefs: [] },
      },
      agent,
    );
    await core.decideQueueItem("ship", spec.id, { decision: "accept" }, owner);
    await core.startJob({ projectId: "ship", type: "build", budgetUsd: 5, params: { workItemId: work.id } }, owner);
    const change = await stopped(work.id);
    expect(change.next).toBe("decision");
    expect(change.accounts).toHaveLength(2);
    // The build gave no card: its headline is the core's, and the reviser's does not replace it.
    expect(change.card!.headline).toBe("Built the change: 1 file(s); checks passed.");
    expect(change.card!.facts).toMatchObject({ files: 1, linesAdded: 1, linesRemoved: 0, round: 1 });
    expect(change.card!.attention).toContain("The finding is still open.");
    expect(change.card!.notVerified).toEqual(["Nothing run."]);
    expect(change.accounts![1]!.note).toMatch(/No file changed in this round/);
    const body = (await core.getQueueItem("ship", change.itemId!)).body;
    const round = body.slice(body.indexOf("### Revision after round 1"));
    expect(round).toMatch(/No file changed in this round/);
    expect(round).toContain("Changed nothing.");
  }, 30_000);

  it("names the commits made outside the shipyard in the reviewer's instructions", () => {
    const input = {
      project: { name: "Ship" } as unknown as Project,
      item: { title: "Greet" } as unknown as WorkItem,
      spec: {
        workItemId: "w-1",
        body: "Greet.",
        acceptanceCriteria: ["It greets"],
        outOfScope: [],
        areaIds: ["docs"],
        openQuestions: [],
        memoryRefs: [],
        tier: 2,
      } as unknown as WorkSpec,
      areas: [],
      files: [],
      outsideSpec: [],
      checks: passedChecks,
      diff: { diff: "", truncated: false, available: false },
      cited: [],
      decisions: [],
      earlier: [],
      baseCommit: "a".repeat(40),
    };
    const text = reviewInstructions({ ...input, outsideCommits: [{ sha: "b".repeat(40), author: "Pat Person", subject: "Fix the greeting by hand" }] });
    expect(text).toContain("### Commits made outside the shipyard");
    expect(text).toContain(`- \`${"b".repeat(12)}\` by Pat Person: Fix the greeting by hand`);
    expect(text).toMatch(/made outside the shipyard, not by a shipyard agent/);
    const plain = reviewInstructions(input);
    expect(plain).not.toContain("Commits made outside the shipyard");
    expect(plain).toContain(`An agent implemented the spec below for the work item "Greet". You are a second`);
  });
});

describe("mapping new files after a merge", () => {
  const passedChecks: CheckResult[] = [{ command: "npm test", ok: true, exitCode: 0, durationMs: 5, outputTail: "ok" }];
  const pass: ReviewInput = { summary: "Fine.", findings: [], criteria: [{ criterion: "It works", met: true, evidence: "x" }] };
  /** What the next build writes, by repo path. */
  let files: Record<string, string>;
  /** The state the host reports for every pull request. */
  let prState: "open" | "merged";

  const wid = (ctx: JobContext): string => String(ctx.job.params?.workItemId);
  const chain: JobHandler[] = [
    {
      type: "build",
      run: async (ctx) => {
        const id = wid(ctx);
        const workspace = await ctx.openWorkspace(id);
        for (const [file, text] of Object.entries(files)) write(workspace.path, file, text);
        await ctx.commitWorkspace(id, "Build");
        await ctx.submitChange(id, { account: "Done.", checks: passedChecks });
        return { summary: "built" };
      },
    },
    { type: "open-pr", usesWorker: false, run: async (ctx) => ({ summary: (await ctx.openPullRequest(wid(ctx))).pr?.url ?? "none" }) },
    {
      type: "review",
      run: async (ctx) => {
        await ctx.getWorkspace(wid(ctx));
        await ctx.recordReview(wid(ctx), pass);
        return { summary: "reviewed" };
      },
    },
    {
      type: "merge",
      usesWorker: false,
      run: async (ctx) => ({ summary: (await ctx.finalizeChange(wid(ctx), { check: async () => passedChecks })).merged ? "merged" : "not merged" }),
    },
    { type: "intake", usesWorker: false, needsCheckout: false, run: async (ctx) => (await ctx.syncPullRequests(), { summary: "synced" }) },
  ];

  /** A stand-in for GitHub: its branches are the local ones, and every pull request is in `prState`. */
  const host: ChangeHost = {
    fetchBranch: async (_repo, checkoutPath, branch) => git(["rev-parse", branch], checkoutPath),
    pushBranch: async () => {},
    openPullRequest: async (repo) => ({ repo, number: 1, url: `https://github.com/${repo}/pull/1` }),
    comment: async () => {},
    getState: async () => (prState === "merged" ? { state: "merged", mergeCommit: git(["rev-parse", "main"]) } : { state: "open" }),
    merge: async () => ({ mergeCommit: git(["rev-parse", "main"]) }),
    close: async () => {},
    deleteBranch: async () => {},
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

  const yard = () => path.join(path.dirname(yardPath), "map-yard");
  const policyFile = () => fs.readFileSync(path.join(yard(), "projects/ship/policy.yaml"), "utf8");
  const areaOf = async (id: string) => (await core.getPolicy("ship")).codeAreas.find((area) => area.id === id);

  async function stopped(workItemId: string): Promise<WorkChange> {
    for (let i = 0; i < 1500; i++) {
      const jobs = (await core.listJobs({ projectId: "ship" })).filter((job) => job.params?.workItemId === workItemId);
      const change = (await core.getWorkItem("ship", workItemId)).change;
      if (!jobs.some((job) => job.status === "queued" || job.status === "running") && change) {
        if (change.next === null || change.next === "decision" || change.held !== undefined) return change;
      }
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    throw new Error(`the chain of ${workItemId} did not stop`);
  }

  /** Builds `files` under a spec naming `areaIds` until the change waits for the owner. */
  async function pending(areaIds: string[]): Promise<{ workItemId: string; change: WorkChange }> {
    const work = await core.createWorkItem("ship", { title: "Work", intent: "x" }, owner);
    const spec = await core.propose(
      "ship",
      {
        kind: "spec",
        title: "Spec: work",
        body: "b",
        payload: { workItemId: work.id, acceptanceCriteria: ["It works"], areaIds, tier: 2, openQuestions: [], outOfScope: [], memoryRefs: [] },
      },
      agent,
    );
    await core.decideQueueItem("ship", spec.id, { decision: "accept" }, owner);
    await core.startJob({ projectId: "ship", type: "build", budgetUsd: 5, params: { workItemId: work.id } }, owner);
    const change = await stopped(work.id);
    expect(change.next).toBe("decision");
    await new Promise((resolve) => setTimeout(resolve, 50));
    return { workItemId: work.id, change };
  }

  /** Builds `files` and the owner accepts the change. */
  async function merged(areaIds: string[]): Promise<WorkChange> {
    const { workItemId, change } = await pending(areaIds);
    await core.decideQueueItem("ship", change.itemId!, { decision: "accept" }, owner);
    expect((await core.getWorkItem("ship", workItemId)).item.status).toBe("done");
    return change;
  }

  beforeEach(async () => {
    await shutdownCore(core);
    git(["init", "-q", "-b", "main"]);
    write(repoPath, "docs/readme.md", "# Readme\n");
    git(["add", "-A"]);
    git(["commit", "-q", "-m", "first"]);
    files = {};
    prState = "open";
    core = await createCore({ yardPath: yard(), worker: fakeWorker, handlers: chain });
    await core.createProject({ id: "ship", name: "Ship", owner: { name: "F" }, entry: "relearn", repo: { path: repoPath }, mode: { access: "act" } }, owner);
    await core.updateProject("ship", { build: { setup: [], checks: ["npm test"] } }, owner);
    const area = await core.propose("ship", { kind: "area", title: "docs", body: "", payload: { id: "docs", name: "docs", paths: ["docs"], description: "docs" } }, agent);
    await core.decideQueueItem("ship", area.id, { decision: "accept" }, owner);
    await core.setAreaTier("ship", "docs", 2, undefined, owner);
  });

  it("adds an inherited file's exact path to its area, with no queue item", async () => {
    files = { "docs/readme.md": "# Better\n", "guide/new.md": "x\n" };
    const items = (await core.listQueue({ projectId: "ship" })).length;
    const change = await merged(["docs"]);
    expect(change.files.find((file) => file.path === "guide/new.md")).toMatchObject({ areaId: "docs", inherited: true });
    expect((await areaOf("docs"))!.paths).toEqual(["docs", "guide/new.md"]);
    expect(parseYaml(policyFile()).codeAreas.find((area: { id: string }) => area.id === "docs").paths).toEqual(["docs", "guide/new.md"]);
    // Only the spec and the change went through the queue.
    expect((await core.listQueue({ projectId: "ship" })).length).toBe(items + 2);
    const logged = (await core.listActivity({ projectId: "ship" })).find((entry) => entry.action === "policy.area-updated");
    expect(logged).toMatchObject({ subject: "docs", actor: { kind: "system", id: "policy" } });
    expect(logged!.detail).toContain("guide/new.md");
  }, 30_000);

  it("puts a new file no area covers in no-mapped at tier 1, then governs later changes to it by that tier", async () => {
    files = { "fresh/new.ts": "x\n" };
    await merged([]);
    expect(await areaOf("no-mapped")).toMatchObject({ name: "no mapped", paths: ["fresh/new.ts"], tierInEffect: 1 });
    expect(policyFile()).toContain("fresh/new.ts");
    expect((await core.listActivity({ projectId: "ship" })).find((entry) => entry.action === "policy.area-added")).toMatchObject({
      subject: "no-mapped",
      actor: { kind: "system" },
    });

    files = { "fresh/new.ts": "changed\n", "docs/readme.md": "# Better\n" };
    const { change } = await pending(["docs"]);
    expect(change.files.find((file) => file.path === "fresh/new.ts")).toEqual({ path: "fresh/new.ts", status: "modified", areaId: "no-mapped", tier: 1 });
    await core.decideQueueItem("ship", change.itemId!, { decision: "accept" }, owner);
  }, 60_000);

  it("keeps the tier the owner gave no-mapped when it adds more paths to it", async () => {
    files = { "a.txt": "x\n" };
    await merged([]);
    await core.setAreaTier("ship", "no-mapped", 2, undefined, owner);
    files = { "b.txt": "x\n" };
    await merged([]);
    expect(await areaOf("no-mapped")).toMatchObject({ paths: ["a.txt", "b.txt"], tierInEffect: 2 });
  }, 60_000);

  it("leaves policy.yaml unchanged when a merge adds no unmapped file", async () => {
    files = { "docs/readme.md": "# Better\n", "docs/more.md": "x\n" };
    const before = policyFile();
    await merged(["docs"]);
    expect(policyFile()).toBe(before);
  }, 30_000);

  it("maps new files the same way when the pull request was merged on GitHub", async () => {
    await shutdownCore(core);
    core = await createCore({ yardPath: yard(), worker: fakeWorker, handlers: chain, changeHost: host });
    await core.updateProject("ship", { repo: { path: repoPath, remote: "https://github.com/acme/ship.git", defaultBranch: "main" } }, owner);
    files = { "fresh/new.ts": "x\n", "docs/readme.md": "# Better\n", "guide/new.md": "x\n" };
    const { workItemId } = await pending([]);
    prState = "merged";
    const job = await core.startJob({ projectId: "ship", type: "intake" }, owner);
    for (let i = 0; i < 400 && ["queued", "running"].includes((await core.getJob(job.id)).status); i++) await new Promise((resolve) => setTimeout(resolve, 10));
    expect((await core.getWorkItem("ship", workItemId)).item.status).toBe("done");
    // The rest of the change is in docs, so both new files inherit it.
    expect((await areaOf("docs"))!.paths).toEqual(["docs", "fresh/new.ts", "guide/new.md"]);
  }, 30_000);

  describe("the bug signal", () => {
    let clock: number;
    let issue: number;
    const DAY = 24 * 60 * 60 * 1000;
    const openCore = () => createCore({ yardPath: yard(), worker: fakeWorker, handlers: chain, now: () => new Date(clock) });
    const signals = async () => (await core.listQueue({ projectId: "ship" })).filter((item) => item.kind === "tier" && item.proposedBy.id === "bug-signal");
    const counts = async () => computeMetrics(await loadMetricsRecords(core, "ship"), 30, new Date(clock)).bugsByArea;
    const setBugSignal = (bugSignal: Record<string, number>) => fs.writeFileSync(path.join(yard(), "shipyard.yaml"), stringifyYaml({ allowedDomains: [], bugSignal }));

    async function addArea(id: string, tier: 0 | 1 | 2 | 3): Promise<void> {
      const item = await core.propose("ship", { kind: "area", title: id, body: "", payload: { id, name: id, paths: [id], description: id } }, agent);
      await core.decideQueueItem("ship", item.id, { decision: "accept" }, owner);
      await core.setAreaTier("ship", id, tier, undefined, owner);
    }

    /** Waits for every job of the project to finish. */
    async function idle(): Promise<void> {
      for (let i = 0; i < 1500 && (await core.listJobs({ projectId: "ship" })).some((job) => ["queued", "running"].includes(job.status)); i++) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
    }

    /** Starts a job once the project's single slot is free: a finished job holds it until its cleanup ends. */
    async function start(input: Parameters<ShipyardCore["startJob"]>[0]): Promise<void> {
      await idle();
      for (let i = 0; ; i++) {
        try {
          await core.startJob(input, owner);
          return;
        } catch (error) {
          if (i >= 200 || !(error instanceof ShipyardError) || !error.message.includes("already has a job")) throw error;
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
      }
    }

    /** A work item from an issue with `labels`, built to touch one new file in each of `areaIds`, up to its decision. */
    async function built(labels: string[], areaIds: string[]): Promise<{ workItemId: string; change: WorkChange }> {
      const n = ++issue;
      files = Object.fromEntries(areaIds.map((id) => [`${id}/fix-${n}.md`, `${n}\n`]));
      const source = { type: "github-issue", repo: "acme/ship", number: n, url: `https://github.com/acme/ship/issues/${n}`, labels } as const;
      const work = await core.createWorkItem("ship", { title: `Fix ${n}`, intent: "x", source }, owner);
      const spec = await core.propose(
        "ship",
        { kind: "spec", title: `Spec ${n}`, body: "b", payload: { workItemId: work.id, acceptanceCriteria: ["It works"], areaIds, tier: 2, openQuestions: [], outOfScope: [], memoryRefs: [] } },
        agent,
      );
      await core.decideQueueItem("ship", spec.id, { decision: "accept" }, owner);
      await start({ projectId: "ship", type: "build", budgetUsd: 5, params: { workItemId: work.id } });
      const change = await stopped(work.id);
      return { workItemId: work.id, change };
    }

    /** As `built`, then merged: by the owner unless it merged on its own. One day passes after it. */
    async function fixed(labels: string[], areaIds: string[]): Promise<string> {
      const { workItemId, change } = await built(labels, areaIds);
      if ((await core.getWorkItem("ship", workItemId)).item.status === "change-review") {
        await core.decideQueueItem("ship", change.itemId!, { decision: "accept" }, owner);
      }
      // A merged incident waits for its review; it counts all the same.
      expect((await core.getWorkItem("ship", workItemId)).item.status).toBe(labels.includes("incident") ? "incident-review" : "done");
      clock += DAY;
      return workItemId;
    }

    beforeEach(async () => {
      await shutdownCore(core);
      clock = Date.parse("2026-12-01T00:00:00.000Z");
      issue = 0;
      core = await openCore();
      await addArea("web", 1);
      await addArea("api", 1);
    });

    it("proposes one owner-only tier item raising a tier 1 area to 2 after three bug fixes in 30 days, listing them", async () => {
      const ids = [await fixed(["bug"], ["web"]), await fixed(["bug"], ["web"])];
      expect(await signals()).toEqual([]);
      ids.push(await fixed(["bug", "ui"], ["web"]));
      const [item] = await signals();
      expect(await signals()).toHaveLength(1);
      expect(item).toMatchObject({ status: "pending", tier: 3, areaId: "web", payload: { target: { type: "code", areaId: "web" }, from: 1, to: 2 } });
      const bugs = (item!.payload as { bugs: { workItemId: string; issueUrl: string; mergeCommit: string; mergedAt: string }[] }).bugs;
      expect(bugs.map((bug) => bug.workItemId).sort()).toEqual([...ids].sort());
      for (const bug of bugs) {
        expect(bug.issueUrl).toMatch(/^https:\/\/github\.com\/acme\/ship\/issues\/\d$/);
        expect(bug.mergeCommit).toMatch(/^[0-9a-f]{40}$/);
        expect(item!.body).toContain(bug.workItemId);
        expect(item!.body).toContain(bug.issueUrl);
      }
      // The hotspot goes through the knowledge policy: hotspots start at tier 2, so it waits.
      const hotspot = (await core.listQueue({ projectId: "ship" })).find((entry) => entry.kind === "hotspot");
      expect(hotspot).toMatchObject({ status: "pending", tier: 2, areaId: "web" });
      expect(hotspot!.body).toContain("3 bugs");
      expect(hotspot!.body).toContain("from 2026-12-01 to 2026-12-03");
      for (const id of ids) expect(hotspot!.body).toContain(id);
      expect([...hotspot!.evidence!].sort()).toEqual([1, 2, 3].map((n) => `https://github.com/acme/ship/issues/${n}`));
      // A fourth bug while it is pending makes no second proposal; the area's tier is unchanged.
      await fixed(["bug"], ["web"]);
      expect(await signals()).toHaveLength(1);
      expect((await areaOf("web"))!.tierInEffect).toBe(1);
    }, 60_000);

    const hotspots = async () => (await core.listQueue({ projectId: "ship" })).filter((item) => item.kind === "hotspot" && item.proposedBy.id === "bug-signal");

    it("rewrites the pending hotspot with a further bug instead of adding one", async () => {
      for (let i = 0; i < 3; i++) await fixed(["bug"], ["web"]);
      const [first] = await hotspots();
      const fourth = await fixed(["bug"], ["web"]);
      const after = await hotspots();
      expect(after).toHaveLength(1);
      expect(after[0]).toMatchObject({ id: first!.id, status: "pending", title: "web: 4 bugs in 30 days" });
      expect(after[0]!.body).toContain("4 bugs");
      expect(after[0]!.body).toContain(fourth);
      expect(after[0]!.body).toContain("from 2026-12-01 to 2026-12-04");
      expect(after[0]!.evidence).toContain("https://github.com/acme/ship/issues/4");
      const log = await core.listActivity({ projectId: "ship" });
      expect(log.some((entry) => entry.action === "item.updated" && entry.subject === first!.id)).toBe(true);
      // A merge that is no bug leaves it as it is.
      await fixed([], ["web"]);
      expect(await hotspots()).toEqual(after);
    }, 60_000);

    it("leaves the hotspot pending and unchanged when the tier item is rejected", async () => {
      for (let i = 0; i < 3; i++) await fixed(["bug"], ["web"]);
      const [before] = await hotspots();
      const [tier] = await signals();
      await core.decideQueueItem("ship", tier!.id, { decision: "reject", note: "Not yet" }, owner);
      expect(await hotspots()).toEqual([before]);
    }, 60_000);

    it("keeps the pending tier item and the rejected hotspot independent", async () => {
      setBugSignal({ windowDays: 60, quietDays: 30 });
      for (let i = 0; i < 3; i++) await fixed(["bug"], ["web"]);
      const [tier] = await signals();
      const [hotspot] = await hotspots();
      await core.decideQueueItem("ship", hotspot!.id, { decision: "reject", note: "Known" }, owner);
      // Within the quiet period no hotspot comes back, and the tier item stays as it was.
      await fixed(["bug"], ["web"]);
      expect((await hotspots()).filter((item) => item.status === "pending")).toEqual([]);
      expect(await signals()).toEqual([tier]);
      // After it, a firing while the tier item is still pending proposes a hotspot from the bugs merged since the rejection.
      clock += 30 * DAY;
      for (let i = 0; i < 3; i++) await fixed(["bug"], ["web"]);
      const pending = (await hotspots()).filter((item) => item.status === "pending");
      expect(pending).toHaveLength(1);
      expect(pending[0]!.body).toContain("3 bugs");
      expect(await signals()).toEqual([tier]);
    }, 90_000);

    it("counts a fix once in each area it touched, and an incident as two", async () => {
      await fixed(["bug"], ["web", "api"]);
      expect(await counts()).toEqual([
        { areaId: "api", name: "api", count: 1, tier: 1 },
        { areaId: "web", name: "web", count: 1, tier: 1 },
      ]);
      expect(await signals()).toEqual([]);
      await fixed(["incident"], ["api"]);
      expect((await counts()).find((row) => row.areaId === "api")!.count).toBe(3);
      expect((await signals()).map((item) => item.areaId)).toEqual(["api"]);
    }, 60_000);

    it("counts nothing for a bug that was dropped, rejected or never merged", async () => {
      // docs is at tier 2, so these wait for the owner instead of merging on their own.
      const droppedBug = await built(["bug"], ["docs"]);
      await core.dropWorkItem("ship", droppedBug.workItemId, { reason: "Not now" }, owner);
      const rejected = await built(["bug"], ["docs"]);
      await core.decideQueueItem("ship", rejected.change.itemId!, { decision: "reject", note: "No" }, owner);
      await built(["incident"], ["docs"]); // left waiting for its decision
      await fixed([], ["web"]); // a merge that is no bug runs the signal again
      expect(await counts()).toEqual([]);
      expect(await signals()).toEqual([]);
    }, 60_000);

    it("makes no proposal for a tier 3 or tier 0 area", async () => {
      await addArea("vault", 3);
      await addArea("seen", 1);
      setBugSignal({ threshold: 100 });
      for (let i = 0; i < 3; i++) await fixed(["bug"], ["vault", "seen", "web"]);
      await core.setAreaTier("ship", "seen", 0, undefined, owner);
      setBugSignal({ threshold: 3 });
      await fixed([], ["api"]);
      expect((await counts()).map((row) => [row.areaId, row.count, row.tier])).toEqual([
        ["seen", 3, 0],
        ["vault", 3, 3],
        ["web", 3, 1],
      ]);
      expect((await signals()).map((item) => item.areaId)).toEqual(["web"]);
    }, 90_000);

    it("waits the quiet period after a rejection, and counts only bugs merged after it", async () => {
      setBugSignal({ windowDays: 60, quietDays: 30 });
      for (let i = 0; i < 3; i++) await fixed(["bug"], ["web"]);
      const [first] = await signals();
      await core.decideQueueItem("ship", first!.id, { decision: "reject", note: "Not yet" }, owner);
      expect((await areaOf("web"))!.tierInEffect).toBe(1);
      clock += DAY;
      const pendingSignals = async () => (await signals()).filter((item) => item.status === "pending");
      // Two more bugs within the quiet period: five in the window, but no proposal.
      await fixed(["bug"], ["web"]);
      await fixed(["bug"], ["web"]);
      expect(await pendingSignals()).toEqual([]);
      clock += 30 * DAY;
      // After it, the bugs counted before the rejection do not count again: two are not enough...
      await fixed([], ["web"]);
      expect(await pendingSignals()).toEqual([]);
      // ...and a third reaches the threshold anew.
      await fixed(["bug"], ["web"]);
      expect(await pendingSignals()).toHaveLength(1);
      expect(((await pendingSignals())[0]!.payload as { bugs: unknown[] }).bugs).toHaveLength(3);
    }, 90_000);

    it("refuses an agent's decision, and the owner's acceptance in the web app raises the tier", async () => {
      for (let i = 0; i < 3; i++) await fixed(["bug"], ["web"]);
      const [item] = await signals();
      await expectCode(core.decideQueueItem("ship", item!.id, { decision: "accept" }, agent), "forbidden");
      await expectCode(core.decideQueueItem("ship", item!.id, { decision: "reject" }, agent), "forbidden");
      expect((await areaOf("web"))!.tierInEffect).toBe(1);
      await core.decideQueueItem("ship", item!.id, { decision: "accept" }, owner);
      expect((await areaOf("web"))!.tierInEffect).toBe(2);
      // The same bugs do not propose again at once.
      await fixed([], ["web"]);
      expect(await signals()).toHaveLength(1);
    }, 60_000);

    it("reports the same counts from a new core on the same yard", async () => {
      await fixed(["bug"], ["web"]);
      await fixed(["incident"], ["api", "web"]);
      const before = await counts();
      expect(before).toEqual([
        { areaId: "web", name: "web", count: 3, tier: 1 },
        { areaId: "api", name: "api", count: 2, tier: 1 },
      ]);
      await shutdownCore(core);
      core = await openCore();
      expect(await counts()).toEqual(before);
    }, 60_000);

    it("counts a pull request merged on GitHub as well", async () => {
      await shutdownCore(core);
      core = await createCore({ yardPath: yard(), worker: fakeWorker, handlers: chain, changeHost: host, now: () => new Date(clock) });
      await core.updateProject("ship", { repo: { path: repoPath, remote: "https://github.com/acme/ship.git", defaultBranch: "main" } }, owner);
      await core.setAreaTier("ship", "web", 2, undefined, owner);
      await fixed(["bug"], ["web"]);
      await fixed(["bug"], ["web"]);
      prState = "open";
      const { workItemId } = await built(["bug"], ["web"]);
      prState = "merged";
      await start({ projectId: "ship", type: "intake" });
      await idle();
      expect((await core.getWorkItem("ship", workItemId)).item.status).toBe("done");
      expect(await signals()).toHaveLength(1);
      expect((await signals())[0]!.payload).toMatchObject({ from: 2, to: 3 });
    }, 60_000);

    it("never fails the merge when the signal fails", async () => {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      vi.spyOn(core as unknown as { mergedBugs: () => never }, "mergedBugs").mockImplementation(() => {
        throw new Error("boom");
      });
      await fixed(["bug"], ["web"]);
      expect(warn.mock.calls.some(([text]) => String(text).includes("the bug signal of ship failed: boom"))).toBe(true);
      warn.mockRestore();
    }, 60_000);

    it("reads its numbers from shipyard.yaml, with defaults for what is missing, and keeps them when the hosts change", async () => {
      expect((await core.getShipyardSettings()).bugSignal).toEqual({ windowDays: 30, threshold: 3, quietDays: 30 });
      setBugSignal({ threshold: 5 });
      expect((await core.getShipyardSettings()).bugSignal).toEqual({ windowDays: 30, threshold: 5, quietDays: 30 });
      await core.setShipyardHosts(["github.com"], owner);
      expect(parseYaml(fs.readFileSync(path.join(yard(), "shipyard.yaml"), "utf8")).bugSignal).toEqual({ threshold: 5 });
      setBugSignal({ threshold: 0 });
      await expectCode(core.getShipyardSettings(), "invalid");
    });
  });

  describe("the owner's remap", () => {
    it("replaces an area's paths, saves policy.yaml and logs policy.area-updated", async () => {
      const policy = await core.setAreaPaths("ship", "docs", ["docs/**", " guide/start.md "], owner);
      expect(policy.codeAreas.find((area) => area.id === "docs")!.paths).toEqual(["docs/**", "guide/start.md"]);
      expect(policyFile()).toContain("guide/start.md");
      expect((await core.listActivity({ limit: 1 }))[0]).toMatchObject({ action: "policy.area-updated", subject: "docs", actor: owner, detail: "docs: docs/**, guide/start.md" });
    });

    it("is refused to agents and the system, and checks the paths", async () => {
      await expectCode(core.setAreaPaths("ship", "docs", ["x"], agent), "forbidden");
      await expectCode(core.setAreaPaths("ship", "docs", ["x"], system), "forbidden");
      await expectCode(core.setAreaPaths("ship", "docs", [], owner), "invalid");
      await expectCode(core.setAreaPaths("ship", "docs", [" "], owner), "invalid");
      await expectCode(core.setAreaPaths("ship", "docs", ["../out"], owner), "invalid");
      await expectCode(core.setAreaPaths("ship", "docs", ["a/../../out"], owner), "invalid");
      await expectCode(core.setAreaPaths("ship", "docs", ["/etc"], owner), "invalid");
      await expectCode(core.setAreaPaths("ship", "ghost", ["x"], owner), "invalid");
      expect((await areaOf("docs"))!.paths).toEqual(["docs"]);
    });

    it("writes nothing when the paths would not change", async () => {
      const before = (await core.listActivity({ projectId: "ship" })).length;
      await core.setAreaPaths("ship", "docs", ["docs"], owner);
      expect((await core.listActivity({ projectId: "ship" })).length).toBe(before);
    });
  });

  describe("incident review", () => {
    let issue: number;
    let bodies: string[];
    let closed: { repo: string; issue: number; comment: string }[];
    let tasks: WorkerTask[];
    /** What the drafting agent answers. */
    let draftOutput: unknown;
    const draftWorker: Worker = {
      name: "draft",
      async run(task) {
        tasks.push(task);
        return { output: draftOutput, costUsd: 0.01, stoppedForBudget: false };
      },
    };
    const incidentHost: ChangeHost = {
      ...host,
      openPullRequest: async (repo, input) => {
        bodies.push(input.body);
        return { repo, number: 1, url: `https://github.com/${repo}/pull/1` };
      },
      closeIssue: async (repo, number, comment) => {
        closed.push({ repo, issue: number, comment });
      },
    };
    const yardCommits = () => Number(git(["rev-list", "--count", "HEAD"], yard()));
    const yardLast = () => git(["log", "-1", "--format=%s"], yard());
    const incidents = async () => core.listMemory("ship", { kind: "incident" });

    async function idle(): Promise<void> {
      for (let i = 0; i < 1500 && (await core.listJobs({ projectId: "ship" })).some((job) => ["queued", "running"].includes(job.status)); i++) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      // A finished job keeps the project's slot until its cleanup ends.
      await new Promise((resolve) => setTimeout(resolve, 50));
    }

    /** A work item from an issue with `labels`, built in docs (tier 2) up to the owner's decision. */
    async function built(labels: string[]): Promise<{ workItemId: string; change: WorkChange }> {
      const n = ++issue;
      files = { [`docs/fix-${n}.md`]: `${n}\n` };
      const source = { type: "github-issue", repo: "acme/ship", number: n, url: `https://github.com/acme/ship/issues/${n}`, labels } as const;
      const work = await core.createWorkItem("ship", { title: `Outage ${n}`, intent: "The page was blank for an hour.", source }, owner);
      const spec = await core.propose(
        "ship",
        { kind: "spec", title: `Spec ${n}`, body: "b", payload: { workItemId: work.id, acceptanceCriteria: ["It works"], areaIds: ["docs"], tier: 2, openQuestions: [], outOfScope: [], memoryRefs: [] } },
        agent,
      );
      await core.decideQueueItem("ship", spec.id, { decision: "accept" }, owner);
      await idle();
      await core.startJob({ projectId: "ship", type: "build", budgetUsd: 5, params: { workItemId: work.id } }, owner);
      const change = await stopped(work.id);
      await idle();
      return { workItemId: work.id, change };
    }

    /** An incident whose change the owner accepted, now in review. */
    async function inReview(): Promise<string> {
      const { workItemId, change } = await built([" Incident "]);
      await core.decideQueueItem("ship", change.itemId!, { decision: "accept" }, owner);
      return workItemId;
    }

    async function draft(workItemId: string): Promise<void> {
      await idle();
      const job = await core.startJob({ projectId: "ship", type: "incident-review", budgetUsd: 2, params: { workItemId } }, owner);
      await idle();
      expect((await core.getJob(job.id)).status).toBe("succeeded");
    }

    beforeEach(async () => {
      await shutdownCore(core);
      issue = 0;
      bodies = [];
      closed = [];
      tasks = [];
      draftOutput = {
        summary: "The page was blank for an hour after a release.",
        whys: [
          { question: "Why was the page blank?", answer: "The bundle failed to load.", evidence: ["docs/readme.md:1"] },
          { question: "Why did it fail to load?", answer: "A path was renamed.", evidence: ["commit abc123"] },
          { question: "Why was it not caught?", answer: "No check loads the page.", evidence: [], guess: true, ownerQuestion: "Is there a smoke test in CI?" },
        ],
        factors: ["The release was on a Friday."],
        actions: [
          { kind: "work", title: "Add a smoke test that loads the page", body: "Load / in CI." },
          { kind: "tier", title: "Raise docs to tier 3", body: "Too many slips.", areaId: "docs", to: 3 },
          { kind: "memory", title: "Releases need a smoke test", body: "Every release loads the page once.", memoryKind: "decision" },
        ],
      };
      core = await createCore({ yardPath: yard(), worker: draftWorker, handlers: [...chain, incidentReviewHandler], changeHost: incidentHost });
      await core.updateProject("ship", { repo: { path: repoPath, remote: "https://github.com/acme/ship.git", defaultBranch: "main" } }, owner);
    });

    it("ends an incident merged in the shipyard in incident-review, its pull request without a Closes line", async () => {
      const bug = await built(["bug"]);
      await core.decideQueueItem("ship", bug.change.itemId!, { decision: "accept" }, owner);
      expect((await core.getWorkItem("ship", bug.workItemId)).item.status).toBe("done");
      expect(bodies[0]).toContain("Closes #1");

      const workItemId = await inReview();
      const { item, incidentReview } = await core.getWorkItem("ship", workItemId);
      expect(item.status).toBe("incident-review");
      expect(incidentReview).toMatchObject({ state: "waiting", whys: [] });
      expect(bodies[1]).not.toMatch(/Closes #/);
      expect(closed).toEqual([]);
      expect(fs.existsSync(path.join(yard(), "projects/ship/work", workItemId, "incident-review.md"))).toBe(true);
    }, 60_000);

    it("ends an incident merged on GitHub in incident-review", async () => {
      const { workItemId } = await built(["incident"]);
      prState = "merged";
      await core.startJob({ projectId: "ship", type: "intake" }, owner);
      await idle();
      expect((await core.getWorkItem("ship", workItemId)).item.status).toBe("incident-review");
      expect(bodies[0]).not.toMatch(/Closes #/);
      expect(closed).toEqual([]);
    }, 60_000);

    it("drafts read-only without changing the checkout, then lets the owner confirm, edit, replace and add whys for a redraft", async () => {
      const workItemId = await inReview();
      const head = git(["rev-parse", "HEAD"]);
      const status = git(["status", "--porcelain"]);
      await draft(workItemId);
      expect(tasks[0]!.access).toBe("read-only");
      expect(git(["rev-parse", "HEAD"])).toBe(head);
      expect(git(["status", "--porcelain"])).toBe(status);
      const drafted = (await core.getWorkItem("ship", workItemId)).incidentReview!;
      expect(drafted.state).toBe("draft");
      expect(drafted.limitation).toBe(INCIDENT_LIMITATION);
      expect(drafted.whys.map((why) => why.answeredBy)).toEqual(["agent", "agent", "agent"]);
      expect(drafted.whys[2]).toMatchObject({ guess: true, ownerQuestion: "Is there a smoke test in CI?" });

      const [first, second, third] = drafted.whys;
      const edited = await core.editIncidentReview(
        "ship",
        workItemId,
        {
          summary: drafted.summary,
          whys: [
            { ...first!, confirmed: true },
            { id: second!.id, question: second!.question, answer: "A path was renamed without a redirect.", evidence: second!.evidence },
            { id: third!.id, question: "Why did no test catch it?", answer: "There is no smoke test in CI.", evidence: [] },
            { question: "Why is there none?", answer: "Nobody owned the release checklist.", evidence: [] },
          ],
          factors: [...drafted.factors, "Two people were away."],
          actions: drafted.actions,
        },
        owner,
      );
      expect(edited.whys.map((why) => why.answeredBy)).toEqual(["confirmed", "owner", "owner", "owner"]);
      expect(edited.whys[2]).toMatchObject({ ownerQuestion: "Is there a smoke test in CI?" });
      expect(edited.whys[2]!.guess).toBeUndefined();
      expect(edited.factors).toContain("Two people were away.");
      expect(edited.edited?.by).toEqual(owner);

      // The redraft's agent gets the owner's answers; an answer kept word for word stays the owner's.
      draftOutput = { ...(draftOutput as object), whys: [{ question: "Why was the page blank?", answer: "A path was renamed without a redirect.", evidence: ["commit abc123"] }] };
      await draft(workItemId);
      expect(tasks[1]!.instructions).toContain("The review as the owner left it");
      expect(tasks[1]!.instructions).toContain("There is no smoke test in CI.");
      expect(tasks[1]!.instructions).toContain("Nobody owned the release checklist.");
      expect(tasks[1]!.instructions).toContain("You asked the owner: Is there a smoke test in CI? The owner answered: There is no smoke test in CI.");
      const redrafted = (await core.getWorkItem("ship", workItemId)).incidentReview!;
      expect(redrafted.drafted?.round).toBe(2);
      expect(redrafted.whys).toMatchObject([{ answeredBy: "owner" }]);
    }, 60_000);

    it("accepts into one incident memory entry, creates only the chosen actions, and finishes in one commit naming the owner", async () => {
      const workItemId = await inReview();
      await draft(workItemId);
      const review = (await core.getWorkItem("ship", workItemId)).incidentReview!;
      await core.editIncidentReview("ship", workItemId, { ...review, whys: review.whys.map((why, i) => ({ ...why, confirmed: i === 0 })) }, owner);
      const work = (await core.listWorkItems("ship")).length;
      const queue = await core.listQueue({ projectId: "ship" });
      const commits = yardCommits();

      const accepted = await core.acceptIncidentReview("ship", workItemId, { actions: [2, 0] }, owner);

      expect(yardCommits()).toBe(commits + 1);
      expect(yardLast()).toContain("incident.accepted");
      expect(yardLast()).toContain("human:owner via web");
      expect((await core.getWorkItem("ship", workItemId)).item.status).toBe("done");
      expect(closed).toEqual([{ repo: "acme/ship", issue: 1, comment: expect.stringContaining("accepted") }]);

      const [entry, ...more] = await incidents();
      expect(more).toEqual([]);
      expect(entry!.id).toBe(accepted.decision!.memoryEntryId);
      expect(entry!.acceptance).toMatchObject({ by: owner, mode: "human-web" });
      for (const part of ["## What happened", "The page was blank for an hour after a release.", "## Whys", "Why did it fail to load?", "commit abc123", "Answered by: the agent, confirmed by the owner", "Answered by: the agent", "none (a guess)", "The agent asked the owner: Is there a smoke test in CI?", "## Contributing factors", "The release was on a Friday.", "## Actions", "Raise docs to tier 3 (not taken)", INCIDENT_LIMITATION]) {
        expect(entry!.body).toContain(part);
      }

      const newWork = (await core.listWorkItems("ship")).filter((item) => item.title === "Add a smoke test that loads the page");
      expect((await core.listWorkItems("ship")).length).toBe(work + 1);
      expect(newWork).toHaveLength(1);
      const added = (await core.listQueue({ projectId: "ship" })).filter((item) => !queue.some((old) => old.id === item.id));
      expect(added).toHaveLength(1);
      expect(added[0]).toMatchObject({ kind: "decision", title: "Releases need a smoke test", status: "pending" });
      expect((await core.listQueue({ projectId: "ship", kind: "tier" })).filter((item) => !queue.some((old) => old.id === item.id))).toEqual([]);
      expect(accepted.decision?.created?.map((made) => made.action)).toEqual([0, 2]);
      // The tier was not changed by the review.
      expect((await areaOf("docs"))!.tierInEffect).toBe(2);
      await expectCode(core.acceptIncidentReview("ship", workItemId, { actions: [] }, owner), "conflict");
    }, 60_000);

    it("refuses a skip without a reason, and records a skip's reason with no memory entry, in one commit", async () => {
      const workItemId = await inReview();
      await expectCode(core.skipIncidentReview("ship", workItemId, { reason: "  " }, owner), "invalid");
      const commits = yardCommits();
      await core.skipIncidentReview("ship", workItemId, { reason: "Labelled by mistake" }, owner);
      expect(yardCommits()).toBe(commits + 1);
      expect(yardLast()).toContain("incident.skipped");
      expect(yardLast()).toContain("human:owner via web");
      expect((await core.getWorkItem("ship", workItemId)).item.status).toBe("done");
      expect((await core.listActivity({ projectId: "ship" })).find((entry) => entry.action === "incident.skipped")).toMatchObject({ detail: "Labelled by mistake", actor: owner });
      expect(await incidents()).toEqual([]);
      expect(closed).toHaveLength(1);
    }, 60_000);

    it("lets the owner start the review of an incident with no change, and leaves the issue open without a host", async () => {
      await shutdownCore(core);
      core = await createCore({ yardPath: yard(), worker: draftWorker, handlers: [...chain, incidentReviewHandler] });
      const source: WorkSource = { type: "github-issue", repo: "acme/ship", number: 9, url: "https://github.com/acme/ship/issues/9", labels: ["incident"] };
      const work = await core.createWorkItem("ship", { title: "Bad config", intent: "x", source }, owner);
      const plain = await core.createWorkItem("ship", { title: "Not one", intent: "x" }, owner);
      await expectCode(core.startIncidentReview("ship", plain.id, owner), "conflict");
      await core.startIncidentReview("ship", work.id, owner);
      expect((await core.getWorkItem("ship", work.id)).item.status).toBe("incident-review");
      await expectCode(core.startIncidentReview("ship", work.id, owner), "conflict");
      await draft(work.id);
      expect(tasks[0]!.instructions).toContain("The incident needed no change");
      await core.acceptIncidentReview("ship", work.id, { actions: [] }, owner);
      expect((await core.listActivity({ projectId: "ship" })).find((entry) => entry.action === "incident.issue-left-open")?.detail).toContain("acme/ship#9");
      expect(await incidents()).toHaveLength(1);
    }, 60_000);

    it("refuses start, edit, accept and skip to agents and the system", async () => {
      const workItemId = await inReview();
      const edit = { summary: "x", whys: [], factors: [], actions: [] };
      for (const actor of [agent, system]) {
        await expectCode(core.startIncidentReview("ship", workItemId, actor), "forbidden");
        await expectCode(core.editIncidentReview("ship", workItemId, edit, actor), "forbidden");
        await expectCode(core.acceptIncidentReview("ship", workItemId, { actions: [] }, actor), "forbidden");
        await expectCode(core.skipIncidentReview("ship", workItemId, { reason: "No" }, actor), "forbidden");
      }
      expect((await core.getWorkItem("ship", workItemId)).item.status).toBe("incident-review");
    }, 60_000);
  });
});

describe("the shipyard's hosts", () => {
  /** The effective hosts the next relearn-map job of "demo" receives. */
  async function hostsOfNextJob(): Promise<string[]> {
    let seen: string[] | undefined;
    run = async (ctx) => {
      seen = ctx.allowedDomains;
      return { summary: "done" };
    };
    const job = await waitForJob((await core.startJob({ projectId: "demo", type: "relearn-map", budgetUsd: 1 }, owner)).id);
    expect(job.status).toBe("succeeded");
    return seen!;
  }

  async function errorOf(promise: Promise<unknown>): Promise<ShipyardError> {
    const error = await promise.then(() => undefined, (caught: unknown) => caught);
    expect(error).toBeInstanceOf(ShipyardError);
    return error as ShipyardError;
  }

  const shipyardFile = () => path.join(yardPath, "shipyard.yaml");

  it("are none without shipyard.yaml, so a job gets exactly the project's own hosts", async () => {
    await makeProject();
    expect(await core.getShipyardSettings()).toEqual({ allowedDomains: [], skills: [], bugSignal: { windowDays: 30, threshold: 3, quietDays: 30 } });
    expect(await hostsOfNextJob()).toEqual([]);
    await core.updateProject("demo", { sandbox: { enabled: false, allowedDomains: ["registry.npmjs.org", "*.npmjs.org"] } }, owner);
    expect(await hostsOfNextJob()).toEqual(["registry.npmjs.org", "*.npmjs.org"]);
    expect(fs.existsSync(shipyardFile())).toBe(false);
  });

  it("come first in every job's hosts, without duplicates, and are never written into the project file", async () => {
    await makeProject();
    await core.setShipyardHosts(["github.com", "registry.npmjs.org"], owner);
    expect(await hostsOfNextJob()).toEqual(["github.com", "registry.npmjs.org"]);
    await core.updateProject("demo", { sandbox: { enabled: true, allowedDomains: ["registry.npmjs.org", "example.org"] } }, owner);
    expect(await hostsOfNextJob()).toEqual(["github.com", "registry.npmjs.org", "example.org"]);
    expect((await core.getProject("demo")).sandbox?.allowedDomains).toEqual(["registry.npmjs.org", "example.org"]);
    expect(fs.readFileSync(path.join(yardPath, "projects/demo/project.yaml"), "utf8")).not.toContain("github.com");
  });

  it("are read again for each job, so a change to shipyard.yaml reaches the next job", async () => {
    await makeProject();
    fs.writeFileSync(shipyardFile(), stringifyYaml({ allowedDomains: ["github.com"] }));
    expect(await hostsOfNextJob()).toEqual(["github.com"]);
    fs.writeFileSync(shipyardFile(), stringifyYaml({ allowedDomains: ["api.github.com", "raw.githubusercontent.com"] }));
    expect(await hostsOfNextJob()).toEqual(["api.github.com", "raw.githubusercontent.com"]);
  });

  it("cannot be taken away by anything in the project file", async () => {
    await makeProject();
    await core.setShipyardHosts(["github.com"], owner);
    const file = path.join(yardPath, "projects/demo/project.yaml");
    const project = parseYaml(fs.readFileSync(file, "utf8")) as Record<string, unknown>;
    const contents: Record<string, unknown>[] = [
      {},
      { sandbox: { enabled: false, allowedDomains: [] } },
      { sandbox: { enabled: true, allowedDomains: ["github.com"] } },
      { sandbox: { enabled: true, allowedDomains: [], shipyardHosts: false, exclude: ["github.com"] }, allowedDomains: [], shipyard: null },
    ];
    for (const extra of contents) {
      fs.writeFileSync(file, stringifyYaml({ ...project, ...extra }));
      expect((await hostsOfNextJob())[0], JSON.stringify(extra)).toBe("github.com");
    }
  });

  it("are set by the owner in the web app: shipyard.yaml is written, committed and logged with the hosts added and removed", async () => {
    const commits = commitCount();
    const saved = await core.setShipyardHosts([" GitHub.com ", "api.github.com", "github.com", ""], owner);
    expect(saved).toEqual({ allowedDomains: ["github.com", "api.github.com"], skills: [], bugSignal: { windowDays: 30, threshold: 3, quietDays: 30 } });
    expect(parseYaml(fs.readFileSync(shipyardFile(), "utf8"))).toEqual({ allowedDomains: ["github.com", "api.github.com"] });
    expect(await core.getShipyardSettings()).toEqual(saved);
    expect(commitCount()).toBe(commits + 1);
    expect(lastCommit()).toBe("shipyard|shipyard.hosts-updated by human:owner via web");
    let [latest] = await core.listActivity({ limit: 1 });
    expect(latest).toMatchObject({ action: "shipyard.hosts-updated", actor: owner, detail: "added github.com, api.github.com" });
    expect(latest!.projectId).toBeUndefined();

    await core.setShipyardHosts(["github.com", "registry.npmjs.org"], owner);
    [latest] = await core.listActivity({ limit: 1 });
    expect(latest!.detail).toBe("added registry.npmjs.org; removed api.github.com");
    expect(commitCount()).toBe(commits + 2);

    // Nothing changed: nothing written, logged or committed.
    const entries = activityCount();
    await core.setShipyardHosts(["registry.npmjs.org".toUpperCase(), "github.com"].reverse(), owner);
    expect(activityCount()).toBe(entries);
    expect(commitCount()).toBe(commits + 2);
  });

  it("refuse agents and the system, and invalid entries with the messages project entries get, writing nothing", async () => {
    await makeProject();
    await expectCode(core.setShipyardHosts(["github.com"], agent), "forbidden");
    await expectCode(core.setShipyardHosts(["github.com"], system), "forbidden");
    for (const bad of ["https://registry.npmjs.org", "registry.npmjs.org/x", "registry.npmjs.org:443", "*", "*.", "a.*.org"]) {
      const forShipyard = await errorOf(core.setShipyardHosts(["github.com", bad], owner));
      const forProject = await errorOf(core.updateProject("demo", { sandbox: { enabled: true, allowedDomains: ["github.com", bad] } }, owner));
      expect(forShipyard.code).toBe("invalid");
      expect(forShipyard.message).toBe(forProject.message);
    }
    for (const bad of ["github.com", [1]]) {
      const forShipyard = await errorOf(core.setShipyardHosts(bad as never, owner));
      const forProject = await errorOf(core.updateProject("demo", { sandbox: { enabled: true, allowedDomains: bad as never } }, owner));
      expect(forShipyard.code).toBe("invalid");
      expect(forShipyard.message).toBe(forProject.message);
    }
    expect(fs.existsSync(shipyardFile())).toBe(false);
  });
});

describe("the shipyard's skills", () => {
  let claudeDir: string;
  let outside: string;
  let pluginDir: string;

  const write = (file: string, text: string) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
  };

  beforeEach(async () => {
    claudeDir = fs.mkdtempSync(path.join(os.tmpdir(), "shipyard-claude-"));
    outside = fs.mkdtempSync(path.join(os.tmpdir(), "shipyard-outside-"));
    write(path.join(outside, "secret.txt"), "secret\n");
    const pdf = path.join(claudeDir, "skills", "pdf");
    write(path.join(pdf, "SKILL.md"), "---\nname: pdf\ndescription: Reads PDF files.\n---\nUse scripts/run.sh.\n");
    write(path.join(pdf, "scripts", "run.sh"), "#!/bin/sh\necho hi\n");
    fs.chmodSync(path.join(pdf, "scripts", "run.sh"), 0o755);
    write(path.join(pdf, "ref", "notes.md"), "Notes.\n");
    fs.symlinkSync(path.join(outside, "secret.txt"), path.join(pdf, "link-out"));
    fs.symlinkSync(outside, path.join(pdf, "dir-out"));
    fs.symlinkSync("../ref/notes.md", path.join(pdf, "scripts", "link-in"));
    write(path.join(claudeDir, "skills", "review-kit", "SKILL.md"), "---\ndescription: Reviews changes.\n---\nReview.\n");
    write(path.join(claudeDir, "skills", "folder", "SKILL.md"), "---\nname: shaper\ndescription: Shapes ideas.\n---\nShape.\n");
    fs.mkdirSync(path.join(claudeDir, "skills", "broken"), { recursive: true });
    write(path.join(claudeDir, "skills", "broken", "README.md"), "No SKILL.md here.\n");
    // An installed plugin with a skill of the same name, and things that must never be staged.
    pluginDir = path.join(claudeDir, "plugins", "cache", "market", "kit", "1.0.0");
    write(path.join(pluginDir, "skills", "pdf", "SKILL.md"), "---\nname: pdf\ndescription: The kit's PDF skill.\n---\nKit.\n");
    write(path.join(pluginDir, "hooks", "hooks.json"), "{}\n");
    write(path.join(pluginDir, "commands", "x.md"), "x\n");
    write(path.join(pluginDir, ".mcp.json"), "{}\n");
    write(
      path.join(claudeDir, "plugins", "installed_plugins.json"),
      JSON.stringify({ version: 2, plugins: { "kit@market": [{ scope: "user", installPath: pluginDir, version: "1.0.0" }] } }),
    );
    // A marketplace clone that is not installed.
    write(path.join(claudeDir, "plugins", "marketplaces", "market", "plugins", "other", "skills", "zzz", "SKILL.md"), "---\nname: zzz\n---\n");

    await shutdownCore(core);
    core = await createCore({ yardPath, worker: fakeWorker, handlers: [handler, shapeHandler, policyHandler, intakeHandler], claudeDir });
  });

  afterEach(() => {
    fs.rmSync(claudeDir, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  });

  /** Runs a job whose handler stages the skills for `role`; `inspect` sees the staged folder while the job runs. */
  async function stageFor(role: "shape" | "build" | "review", inspect: (staged: StagedSkills | undefined) => void = () => {}, fail = false) {
    let seen: StagedSkills | undefined;
    run = async (ctx) => {
      seen = await ctx.stageSkills!(role);
      inspect(seen);
      if (fail) throw new Error("the agent failed");
      return { summary: "done" };
    };
    const job = await waitForJob((await core.startJob({ projectId: "demo", type: "relearn-map", budgetUsd: 1 }, owner)).id);
    expect(job.status).toBe(fail ? "failed" : "succeeded");
    return { job, staged: seen };
  }

  /** Every entry under `dir`, relative, sorted. */
  function tree(dir: string): string[] {
    const out: string[] = [];
    const walk = (rel: string) => {
      for (const entry of fs.readdirSync(path.join(dir, rel), { withFileTypes: true })) {
        const child = rel ? `${rel}/${entry.name}` : entry.name;
        out.push(child);
        if (entry.isDirectory()) walk(child);
      }
    };
    walk("");
    return out.sort();
  }

  it("lists the installed skills of ~/.claude/skills and of installed plugins, with name, description and source", async () => {
    const skills = await core.listInstalledSkills(owner);
    expect(skills).toEqual([
      { name: "shaper", description: "Shapes ideas.", source: "user", size: 6, refs: [] },
      { name: "pdf", description: "Reads PDF files.", source: "user", size: 19, refs: [] },
      { name: "review-kit", description: "Reviews changes.", source: "user", size: 7, refs: [] },
      { name: "pdf", description: "The kit's PDF skill.", source: "kit@market", size: 4, refs: [] },
    ]);
    await expectCode(core.listInstalledSkills(agent), "forbidden");
    await expectCode(core.listInstalledSkills(system), "forbidden");
  });

  it("lists as refs the names a skill's text has in backticks and the arrow targets in its code blocks, not names only in prose", async () => {
    const text = [
      "Use `incremental-implementation` when coding, and `npm test` or `a/b` are not names.",
      "Prose that says code-simplification or -> prose-arrow is not a reference.",
      "```",
      "Implementing code? ──→ test-driven-development",
      "Reviewing? -> code-review-and-quality, then more",
      "Again → incremental-implementation",
      "```",
    ].join("\n");
    expect(skillRefs(text)).toEqual(["incremental-implementation", "test-driven-development", "code-review-and-quality"]);
    write(path.join(claudeDir, "skills", "router", "SKILL.md"), `---\nname: router\ndescription: Routes.\n---\n${text}\n`);
    const router = (await core.listInstalledSkills(owner)).find((skill) => skill.name === "router");
    expect(router?.refs).toEqual(["incremental-implementation", "test-driven-development", "code-review-and-quality"]);
  });

  it("are none without shipyard.yaml or without skills in it, and are set by the owner, logged and committed", async () => {
    expect((await core.getShipyardSettings()).skills).toEqual([]);
    fs.writeFileSync(path.join(yardPath, "shipyard.yaml"), stringifyYaml({ allowedDomains: ["github.com"] }));
    expect(await core.getShipyardSettings()).toEqual({ allowedDomains: ["github.com"], skills: [], bugSignal: { windowDays: 30, threshold: 3, quietDays: 30 } });

    const commits = commitCount();
    const saved = await core.setShipyardSkills(
      [
        { name: "pdf", source: "user", roles: ["review", "build", "build"] },
        { name: "pdf", source: "kit@market", roles: ["shape"] },
      ],
      owner,
    );
    expect(saved.skills).toEqual([
      { name: "pdf", source: "user", roles: ["build", "review"] },
      { name: "pdf", source: "kit@market", roles: ["shape"] },
    ]);
    expect(saved.allowedDomains).toEqual(["github.com"]);
    expect(await core.getShipyardSettings()).toEqual(saved);
    expect(commitCount()).toBe(commits + 1);
    expect(lastCommit()).toBe("shipyard|shipyard.skills-updated by human:owner via web");
    expect((await core.listActivity({ limit: 1 }))[0]).toMatchObject({ action: "shipyard.skills-updated", detail: "pdf (user): build, review; pdf (kit@market): shape" });

    // Saving the hosts keeps the skills, and the other way round.
    await core.setShipyardHosts(["registry.npmjs.org"], owner);
    expect(await core.getShipyardSettings()).toEqual({ ...saved, allowedDomains: ["registry.npmjs.org"] });
    await core.setShipyardSkills([], owner);
    expect(parseYaml(fs.readFileSync(path.join(yardPath, "shipyard.yaml"), "utf8"))).toEqual({ allowedDomains: ["registry.npmjs.org"] });
  });

  it("refuse a bad name, an unknown role, no role, a duplicate, agents and the system, writing nothing", async () => {
    const bad: unknown[][] = [
      [{ name: 3, source: "user", roles: ["build"] }],
      [{ name: "../x", source: "user", roles: ["build"] }],
      [{ name: "pdf", source: "user", roles: ["deploy"] }],
      [{ name: "pdf", source: "user", roles: [] }],
      [{ name: "pdf", source: "user" }],
      [{ name: "pdf", roles: ["build"] }],
      [
        { name: "pdf", source: "user", roles: ["build"] },
        { name: "pdf", source: "kit@market", roles: ["review", "build"] },
      ],
      [
        { name: "pdf", source: "user", roles: ["build"] },
        { name: "pdf", source: "user", roles: ["review"] },
      ],
      "pdf" as never,
    ];
    for (const skills of bad) await expectCode(core.setShipyardSkills(skills as never, owner), "invalid");
    await expectCode(core.setShipyardSkills([{ name: "pdf", source: "user", roles: ["build"] }], agent), "forbidden");
    await expectCode(core.setShipyardSkills([{ name: "pdf", source: "user", roles: ["build"] }], system), "forbidden");
    expect(fs.existsSync(path.join(yardPath, "shipyard.yaml"))).toBe(false);
    // A hand-edited file gets the same checks.
    fs.writeFileSync(path.join(yardPath, "shipyard.yaml"), stringifyYaml({ skills: [{ name: "pdf", source: "user", roles: ["root"] }] }));
    await expectCode(core.getShipyardSettings(), "invalid");
  });

  it("stage only the manifest and the skills enabled for the job's role, with the same files, and no link out of the skill", async () => {
    await makeProject();
    await core.setShipyardSkills(
      [
        { name: "pdf", source: "user", roles: ["build"] },
        { name: "review-kit", source: "user", roles: ["review"] },
        { name: "pdf", source: "kit@market", roles: ["shape"] },
      ],
      owner,
    );
    const source = path.join(claudeDir, "skills", "pdf");
    let files: string[] = [];
    const { job, staged } = await stageFor("build", (staged) => {
      expect(path.dirname(staged!.path)).toBe(os.tmpdir());
      expect(path.basename(staged!.path)).toMatch(/^shipyard-skills-/);
      expect(staged!.names).toEqual(["pdf"]);
      expect(staged!.role).toBe("build");
      // Each staged skill's description from its SKILL.md front matter, by name.
      expect(staged!.descriptions).toEqual({ pdf: "Reads PDF files." });
      files = tree(staged!.path);
      const copy = path.join(staged!.path, "skills", "pdf");
      for (const file of ["SKILL.md", "scripts/run.sh", "ref/notes.md"]) {
        expect(fs.readFileSync(path.join(copy, file)).equals(fs.readFileSync(path.join(source, file)))).toBe(true);
      }
      expect(fs.statSync(path.join(copy, "scripts", "run.sh")).mode & 0o111).not.toBe(0);
      // A link inside the skill stays a link inside the copy.
      expect(fs.realpathSync(path.join(copy, "scripts", "link-in"))).toBe(fs.realpathSync(path.join(copy, "ref", "notes.md")));
      expect(JSON.parse(fs.readFileSync(path.join(staged!.path, ".claude-plugin", "plugin.json"), "utf8")).name).toBe("shipyard-skills");
    });
    expect(files).toEqual([
      ".claude-plugin",
      ".claude-plugin/plugin.json",
      "skills",
      "skills/pdf",
      "skills/pdf/SKILL.md",
      "skills/pdf/ref",
      "skills/pdf/ref/notes.md",
      "skills/pdf/scripts",
      "skills/pdf/scripts/link-in",
      "skills/pdf/scripts/run.sh",
    ]);
    expect(job.skills).toEqual([{ name: "pdf", source: "user", hash: expect.stringMatching(/^[0-9a-f]{64}$/), loaded: false }]);
    // Removed when the job ended.
    expect(fs.existsSync(staged!.path)).toBe(false);

    let review: string[] = [];
    await stageFor("review", (staged) => {
      review = tree(staged!.path);
      expect(staged!.role).toBe("review");
      expect(staged!.descriptions).toEqual({ "review-kit": "Reviews changes." });
    });
    expect(review.filter((file) => file.startsWith("skills/") && file.split("/").length === 2)).toEqual(["skills/review-kit"]);

    // From a plugin, only the skill's folder: none of its hooks, commands or MCP servers.
    let shape: string[] = [];
    const shaped = await stageFor("shape", (staged) => {
      shape = tree(staged!.path);
      expect(staged!.role).toBe("shape");
      expect(staged!.descriptions).toEqual({ pdf: "The kit's PDF skill." });
    });
    expect(shape).toEqual([".claude-plugin", ".claude-plugin/plugin.json", "skills", "skills/pdf", "skills/pdf/SKILL.md"]);
    expect(shaped.job.skills).toEqual([{ name: "pdf", source: "kit@market", hash: expect.stringMatching(/^[0-9a-f]{64}$/), loaded: false }]);
  });

  describe("which were loaded", () => {
    /** A core whose worker answers each run with `answer`; the handler stages build skills and runs `runs` tasks. */
    async function loadingJob(answer: (index: number, task: WorkerTask) => Promise<WorkerResult>, runs = 1) {
      let index = 0;
      const worker: Worker = { name: "loading", run: (task) => answer(index++, task) };
      await shutdownCore(core);
      core = await createCore({ yardPath, worker, handlers: [handler], claudeDir });
      await core.setShipyardSkills(
        [
          { name: "pdf", source: "user", roles: ["build"] },
          { name: "review-kit", source: "user", roles: ["build"] },
        ],
        owner,
      );
      run = async (ctx) => {
        const skills = await ctx.stageSkills!("build");
        for (let i = 0; i < runs; i++) {
          await runWorkerTask(ctx, { instructions: "x", cwd: repoPath, schema: z.object({}), jsonSchema: {}, maxTurns: 1, what: "a map", ...(skills ? { skills } : {}) });
        }
        return { summary: "done" };
      };
      return core.startJob({ projectId: "demo", type: "relearn-map", budgetUsd: 1 }, owner);
    }

    it("mark a skill loaded when any run of the job loaded it, and the job's API response carries it", async () => {
      await makeProject();
      const started = await loadingJob(async (index) => ({ output: {}, costUsd: 0, stoppedForBudget: false, skillsLoaded: index === 0 ? ["pdf"] : [] }), 2);
      const job = await waitForJob(started.id);
      expect(job.status).toBe("succeeded");
      expect(job.skills!.map(({ name, loaded }) => ({ name, loaded }))).toEqual([
        { name: "pdf", loaded: true },
        { name: "review-kit", loaded: false },
      ]);
      const res = await createApp({ core, tokens: TOKENS }).request(`/api/jobs/${job.id}`, { headers: { authorization: `Bearer ${OWNER_TOKEN}` } });
      expect((await res.json()).job.skills.map((skill: { loaded?: boolean }) => skill.loaded)).toEqual([true, false]);
    });

    it("keep the skills a failed run loaded", async () => {
      await makeProject();
      const started = await loadingJob(async () => {
        throw new WorkerError("The worker stopped (error_max_turns)", 0.2, ["review-kit"]);
      });
      const job = await waitForJob(started.id);
      expect(job).toMatchObject({ status: "failed", spentUsd: 0.2 });
      expect(job.skills!.find((skill) => skill.name === "review-kit")!.loaded).toBe(true);
      expect(job.skills!.find((skill) => skill.name === "pdf")!.loaded).toBe(false);
    });

    it("keep the skills a cancelled run loaded", async () => {
      await makeProject();
      let running = false;
      const started = await loadingJob(
        (_index, task) =>
          new Promise((_resolve, reject) => {
            running = true;
            task.signal?.addEventListener("abort", () => reject(new WorkerError("The worker was cancelled.", 0.1, ["pdf"])));
          }),
      );
      for (let i = 0; i < 200 && !running; i++) await new Promise((resolve) => setTimeout(resolve, 5));
      await core.cancelJob(started.id, owner);
      let job = await core.getJob(started.id);
      for (let i = 0; i < 200 && !job.skills?.[0]?.loaded; i++) {
        await new Promise((resolve) => setTimeout(resolve, 5));
        job = await core.getJob(started.id);
      }
      expect(job.status).toBe("cancelled");
      expect(job.skills!.find((skill) => skill.name === "pdf")!.loaded).toBe(true);
    });
  });

  it("record the same hash for the same content, and another when it changes", async () => {
    await makeProject();
    await core.setShipyardSkills([{ name: "pdf", source: "user", roles: ["build"] }], owner);
    const first = (await stageFor("build")).job.skills![0]!.hash;
    expect((await stageFor("build")).job.skills![0]!.hash).toBe(first);
    fs.appendFileSync(path.join(claudeDir, "skills", "pdf", "ref", "notes.md"), "More.\n");
    expect((await stageFor("build")).job.skills![0]!.hash).not.toBe(first);
  });

  it("remove the staged folder after a job that fails as well", async () => {
    await makeProject();
    await core.setShipyardSkills([{ name: "pdf", source: "user", roles: ["review"] }], owner);
    let during = false;
    const { staged } = await stageFor("review", (staged) => (during = fs.existsSync(path.join(staged!.path, "skills", "pdf", "SKILL.md"))), true);
    expect(during).toBe(true);
    expect(fs.existsSync(staged!.path)).toBe(false);
  });

  it("skip an enabled skill that is no longer installed, naming it in the job's log, and the job still runs", async () => {
    await makeProject();
    await core.setShipyardSkills(
      [
        { name: "gone", source: "user", roles: ["build"] },
        { name: "pdf", source: "user", roles: ["build"] },
      ],
      owner,
    );
    const { job, staged } = await stageFor("build");
    expect(staged!.names).toEqual(["pdf"]);
    expect(job.skills!.map((skill) => skill.name)).toEqual(["pdf"]);
    expect(job.log.map((line) => line.message)).toContain('Skipped the skill "gone" from user: it is enabled for build but no longer installed.');

    await core.setShipyardSkills([{ name: "gone", source: "user", roles: ["build"] }], owner);
    const alone = await stageFor("build");
    expect(alone.staged).toBeUndefined();
    expect(alone.job.skills).toBeUndefined();
  });

  describe("always loaded", () => {
    it("are stored only when true, so a file without them writes back unchanged, and refuse a value that is not true or false", async () => {
      const before = { allowedDomains: ["github.com"], skills: [{ name: "pdf", source: "user", roles: ["build", "review"] }] };
      fs.writeFileSync(path.join(yardPath, "shipyard.yaml"), stringifyYaml(before));
      expect((await core.getShipyardSettings()).skills).toEqual(before.skills);
      // Saving the same skills, or `always: false`, leaves the file as it was.
      await core.setShipyardSkills([{ name: "pdf", source: "user", roles: ["build", "review"], always: false }], owner);
      expect(parseYaml(fs.readFileSync(path.join(yardPath, "shipyard.yaml"), "utf8"))).toEqual(before);

      const saved = await core.setShipyardSkills([{ name: "pdf", source: "user", roles: ["review"], always: true }], owner);
      expect(saved.skills).toEqual([{ name: "pdf", source: "user", roles: ["review"], always: true }]);
      expect(parseYaml(fs.readFileSync(path.join(yardPath, "shipyard.yaml"), "utf8")).skills).toEqual(saved.skills);
      expect((await core.listActivity({ limit: 1 }))[0]!.detail).toBe("pdf (user): review (always loaded)");

      for (const always of ["yes", ["review"], 1, null]) {
        await expectCode(core.setShipyardSkills([{ name: "pdf", source: "user", roles: ["review"], always } as never], owner), "invalid");
      }
    });

    it("refuse a role whose always-loaded text is over the limit, naming the role, the total and the limit", async () => {
      write(path.join(claudeDir, "skills", "big", "SKILL.md"), `---
name: big
---
${"x".repeat(59_990)}
`);
      // 59,990 + 19 is over; a missing skill counts nothing.
      const skills = [
        { name: "big", source: "user", roles: ["build", "review"] as SkillRole[], always: true },
        { name: "pdf", source: "user", roles: ["review"] as SkillRole[], always: true },
        { name: "gone", source: "user", roles: ["build"] as SkillRole[], always: true },
      ];
      const error = await core.setShipyardSkills(skills, owner).catch((e: unknown) => e);
      expect(error).toMatchObject({ code: "invalid" });
      expect((error as Error).message).toContain("review total 60009 characters, over the limit of 60000");
      expect(fs.existsSync(path.join(yardPath, "shipyard.yaml"))).toBe(false);
      // Offered only, or within the limit, it is saved.
      await core.setShipyardSkills([skills[0]!, { ...skills[1]!, always: false }, skills[2]!], owner);
    });

    it("put each one's text without front matter in the staged skills of its roles only, and record it loaded by the shipyard", async () => {
      await makeProject();
      await core.setShipyardSkills(
        [
          { name: "pdf", source: "user", roles: ["review"], always: true },
          { name: "review-kit", source: "user", roles: ["build", "review"] },
        ],
        owner,
      );
      const { job, staged } = await stageFor("review");
      expect(staged!.names).toEqual(["pdf", "review-kit"]);
      expect(staged!.always).toEqual([{ name: "pdf", dir: path.join(staged!.path, "skills", "pdf"), text: "Use scripts/run.sh." }]);
      expect(job.skills).toEqual([
        { name: "pdf", source: "user", hash: expect.stringMatching(/^[0-9a-f]{64}$/), loaded: true, loadedBy: "shipyard" },
        { name: "review-kit", source: "user", hash: expect.stringMatching(/^[0-9a-f]{64}$/), loaded: false },
      ]);
      expect(job.log.map((line) => line.message)).toContain("Always loaded for review: pdf");
      const build = await stageFor("build");
      expect(build.staged!.always).toBeUndefined();
      expect((await stageFor("shape")).staged).toBeUndefined();
    });

    it("skip one no longer installed, naming it in the log, and leave one past the limit offered only", async () => {
      await makeProject();
      write(path.join(claudeDir, "skills", "big", "SKILL.md"), `---
name: big
---
${"x".repeat(59_990)}
`);
      await core.setShipyardSkills(
        [
          { name: "gone", source: "user", roles: ["review"], always: true },
          { name: "big", source: "user", roles: ["review"], always: true },
          { name: "review-kit", source: "user", roles: ["review"], always: true },
        ],
        owner,
      );
      // Grown since it was saved: review-kit no longer fits.
      fs.appendFileSync(path.join(claudeDir, "skills", "big", "SKILL.md"), "y".repeat(5));
      const { job, staged } = await stageFor("review");
      expect(job.status).toBe("succeeded");
      expect(staged!.names).toEqual(["big", "review-kit"]);
      expect(staged!.always!.map((one) => one.name)).toEqual(["big"]);
      expect(job.skills!.map(({ name, loaded }) => ({ name, loaded }))).toEqual([
        { name: "big", loaded: true },
        { name: "review-kit", loaded: false },
      ]);
      const log = job.log.map((line) => line.message);
      expect(log).toContain('Skipped the skill "gone" from user: it is enabled for review but no longer installed.');
      expect(log.some((line) => line.startsWith('Did not always load the skill "review-kit"') && line.includes("60000"))).toBe(true);
    });
  });

  it("create no folder when no skill is enabled for the role", async () => {
    await makeProject();
    const mkdtemp = vi.spyOn(fs, "mkdtempSync");
    try {
      const none = await stageFor("build");
      expect(none.staged).toBeUndefined();
      await core.setShipyardSkills([{ name: "pdf", source: "user", roles: ["review"] }], owner);
      const other = await stageFor("build");
      expect(other.staged).toBeUndefined();
      expect(other.job.skills).toBeUndefined();
      const skillFolders = () => mkdtemp.mock.calls.filter(([prefix]) => String(prefix).includes("shipyard-skills-"));
      expect(skillFolders()).toEqual([]);
      // The spy does see a staged folder.
      await stageFor("review");
      expect(skillFolders()).toHaveLength(1);
    } finally {
      mkdtemp.mockRestore();
    }
  });
});

describe("why a change whose files are all tier 1 waits", () => {
  const passedChecks: CheckResult[] = [{ command: "npm test", ok: true, exitCode: 0, durationMs: 5, outputTail: "ok" }];
  const failedChecks: CheckResult[] = [{ command: "npm test", ok: false, exitCode: 1, durationMs: 5, outputTail: "1 failed" }];
  const pass: ReviewInput = { summary: "Fine.", findings: [], criteria: [{ criterion: "It greets", met: true, evidence: "docs" }] };
  const fail: ReviewInput = {
    summary: "Not yet.",
    findings: [{ severity: "blocking", title: "Wrong", detail: "No." }],
    criteria: [{ criterion: "It greets", met: false, evidence: "No." }],
  };
  const dependency = JSON.stringify({ name: "docs", dependencies: { basketeer: "^1.0.0" } });
  /** What the build writes, by repo path, and what it submits. */
  let files: Record<string, string>;
  let checks: CheckResult[];
  let account: string;
  let reviewOf: (round: number) => ReviewInput;
  /** What the revise job writes. */
  let revised: Record<string, string>;
  /** Edits the stored change just before the merge step reads it, to trigger one rule alone. */
  let tamper: ((change: WorkChange) => void) | undefined;
  /** Whether the checks the adopt task runs pass. */
  let adoptOk: boolean;

  const wid = (ctx: JobContext): string => String(ctx.job.params?.workItemId);
  const changeFile = (workItemId: string) => path.join(yard(), "projects", "ship", "work", workItemId, "change.yaml");
  const chain: JobHandler[] = [
    {
      type: "build",
      run: async (ctx) => {
        const id = wid(ctx);
        const workspace = await ctx.openWorkspace(id);
        for (const [file, text] of Object.entries(files)) write(workspace.path, file, text);
        await ctx.commitWorkspace(id, "Build");
        await ctx.submitChange(id, { account, checks }, { acceptOverLimit: true });
        return { summary: "built" };
      },
    },
    {
      type: "review",
      run: async (ctx) => {
        const id = wid(ctx);
        const change = await ctx.getChange(id);
        await ctx.getWorkspace(id);
        await ctx.recordReview(id, reviewOf(change.reviews.length + 1));
        return { summary: "reviewed" };
      },
    },
    {
      type: "revise",
      run: async (ctx) => {
        const id = wid(ctx);
        const workspace = await ctx.getWorkspace(id, { reset: true });
        for (const [file, text] of Object.entries(revised)) {
          if (text === "") fs.rmSync(path.join(workspace.path, file));
          else write(workspace.path, file, text);
        }
        await ctx.commitWorkspace(id, "Revise");
        await ctx.submitChange(id, { account: "Revised.", checks: passedChecks });
        return { summary: "revised" };
      },
    },
    {
      type: "merge",
      usesWorker: false,
      run: async (ctx) => {
        const id = wid(ctx);
        if (tamper) {
          const change = parseYaml(fs.readFileSync(changeFile(id), "utf8")) as WorkChange;
          tamper(change);
          fs.writeFileSync(changeFile(id), stringifyYaml(change));
        }
        const result = await ctx.finalizeChange(id, { check: async () => passedChecks });
        return { summary: result.merged ? "merged" : "not merged" };
      },
    },
    createAdoptHandler({
      runner: {
        run: async (command) => ({ command, ok: adoptOk, exitCode: adoptOk ? 0 : 1, durationMs: 1, outputTail: adoptOk ? "ok" : "1 test failed" }),
      },
    }),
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

  const yard = () => path.join(path.dirname(yardPath), "reasons-yard");

  /** Waits until the work item's chain has stopped: done or waiting for a person. */
  async function stopped(workItemId: string): Promise<WorkChange> {
    for (let i = 0; i < 1500; i++) {
      const jobs = (await core.listJobs({ projectId: "ship" })).filter((job) => job.params?.workItemId === workItemId);
      const change = (await core.getWorkItem("ship", workItemId)).change;
      if (!jobs.some((job) => job.status === "queued" || job.status === "running") && change) {
        if (change.next === null || change.next === "decision" || change.held !== undefined) return change;
      }
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    throw new Error(`the chain of ${workItemId} did not stop`);
  }

  /** Builds a change for a spec naming `docs` until it stops, and gives its latest change item. */
  async function built(): Promise<{ change: WorkChange; item: QueueItem }> {
    const work = await core.createWorkItem("ship", { title: "Greet", intent: "x" }, owner);
    const spec = await core.propose(
      "ship",
      {
        kind: "spec",
        title: "Spec: greet",
        body: "b",
        payload: { workItemId: work.id, acceptanceCriteria: ["It greets"], areaIds: ["docs"], tier: 1, openQuestions: [], outOfScope: [], memoryRefs: [] },
      },
      agent,
    );
    if ((await core.getQueueItem("ship", spec.id)).status === "pending") await core.decideQueueItem("ship", spec.id, { decision: "accept" }, owner);
    await core.startJob({ projectId: "ship", type: "build", budgetUsd: 5, params: { workItemId: work.id } }, owner);
    const change = await stopped(work.id);
    const merged = async () =>
      (await core.listQueue({ projectId: "ship", kind: "change", status: "accepted" })).find((item) => (item.payload as ChangePayload).workItemId === work.id)!;
    const item = change.itemId ? await core.getQueueItem("ship", change.itemId) : await merged();
    return { change, item };
  }

  const reasonsOf = (item: QueueItem) => (item.payload as ChangePayload).tierReasons;

  beforeEach(async () => {
    await shutdownCore(core);
    git(["init", "-q", "-b", "main"]);
    write(repoPath, "docs/readme.md", "# Readme\n");
    git(["add", "-A"]);
    git(["commit", "-q", "-m", "first"]);
    files = { "docs/readme.md": "# Readme\nfrom the change\n" };
    checks = passedChecks;
    account = "Done.";
    reviewOf = () => pass;
    revised = { "docs/notes.md": "more\n" };
    tamper = undefined;
    adoptOk = true;
    core = await createCore({ yardPath: yard(), worker: fakeWorker, handlers: chain });
    await core.createProject({ id: "ship", name: "Ship", owner: { name: "F" }, entry: "relearn", repo: { path: repoPath }, mode: { access: "act" } }, owner);
    await core.updateProject("ship", { build: { setup: [], checks: ["npm test"] } }, owner);
    for (const id of ["docs", "lib"]) {
      const area = await core.propose("ship", { kind: "area", title: id, body: "", payload: { id, name: id, paths: [id], description: id } }, agent);
      await core.decideQueueItem("ship", area.id, { decision: "accept" }, owner);
      const tier = await core.propose(
        "ship",
        { kind: "tier", title: `${id} tier`, body: "", payload: { target: { type: "code", areaId: id }, from: 0, to: 1 } },
        agent,
      );
      await core.decideQueueItem("ship", tier.id, { decision: "accept" }, owner);
    }
  });

  it("a change merged automatically at tier 1 has no reasons", async () => {
    const { change, item } = await built();
    expect(change.next).toBeNull();
    expect(item).toMatchObject({ status: "accepted", tier: 1 });
    expect(change.tierReasons).toBeUndefined();
    expect(reasonsOf(item)).toBeUndefined();
  });

  it("dependency: names the package it adds", async () => {
    files = { ...files, "docs/package.json": dependency };
    const { item } = await built();
    expect(item).toMatchObject({ status: "pending", tier: 2 });
    expect(reasonsOf(item)).toEqual([{ code: "dependency", text: "it adds a dependency: `basketeer` in `docs/package.json`" }]);
  });

  it("checks: names the check that failed", async () => {
    checks = failedChecks;
    const { item } = await built();
    expect(item).toMatchObject({ status: "pending", tier: 2 });
    expect(reasonsOf(item)).toEqual([{ code: "checks", text: "its checks failed or did not run: `npm test`" }]);
  });

  it("not-reviewed: no passed review of this exact commit", async () => {
    tamper = (change) => {
      change.reviews[change.reviews.length - 1]!.headCommit = "0".repeat(40);
    };
    const { item } = await built();
    expect(item).toMatchObject({ status: "pending", tier: 2 });
    expect(reasonsOf(item)).toEqual([{ code: "not-reviewed", text: "no agent review has passed for this exact commit" }]);
  });

  it("escalated: gives the escalation text", async () => {
    tamper = (change) => {
      change.escalated = "The agent review did not pass after 3 rounds; 1 blocking finding(s) remain. A person has to decide.";
    };
    const { item } = await built();
    expect(item).toMatchObject({ status: "pending", tier: 2 });
    expect(reasonsOf(item)).toEqual([
      { code: "escalated", text: "it was escalated to a person: The agent review did not pass after 3 rounds; 1 blocking finding(s) remain. A person has to decide." },
    ]);
  });

  it("length-overrun: names the field stored over its limit", async () => {
    account = Array.from({ length: lengthCeiling(TEXT_LIMITS.builderAccountWords) + 3 }, (_, i) => `w${i}`).join(" ");
    const { item } = await built();
    expect(item).toMatchObject({ status: "pending", tier: 2 });
    expect(reasonsOf(item)).toEqual([{ code: "length-overrun", text: "part of its account was stored over the length limit: `account`" }]);
  });

  it("outside-commits: counts the commits no shipyard agent wrote", async () => {
    tamper = (change) => {
      change.outsideCommits = [
        { sha: "a".repeat(40), author: "Pat Person", subject: "One" },
        { sha: "b".repeat(40), author: "Pat Person", subject: "Two" },
      ];
    };
    const { item } = await built();
    expect(item).toMatchObject({ status: "pending", tier: 2 });
    expect(reasonsOf(item)).toEqual([{ code: "outside-commits", text: "its branch holds 2 commit(s) no shipyard agent wrote" }]);
  });

  it("beyond-auto-spec: a tier 1 area the automatically accepted spec did not name gives no reason and does not hold", async () => {
    await core.updateProject("ship", { automation: { acceptTier1Specs: { enabled: true, budgetUsd: 0 } } }, owner);
    files = { ...files, "lib/extra.md": "extra\n" };
    const { change, item } = await built();
    expect(item).toMatchObject({ status: "accepted", tier: 1 });
    expect(reasonsOf(item)).toBeUndefined();
    expect(change.escalated).toBeUndefined();
    expect(change.outsideSpec).toEqual(["lib"]);
  });

  /** A tier 1 change that waits for a person only because its review is not of this commit. */
  async function waiting(): Promise<{ workItemId: string; itemId: string; worktree: string }> {
    tamper = (change) => {
      change.reviews[change.reviews.length - 1]!.headCommit = "0".repeat(40);
    };
    const { change, item } = await built();
    expect(reasonsOf(item)!.map((reason) => reason.code)).toEqual(["not-reviewed"]);
    await slotFree(core, "ship");
    return { workItemId: change.workItemId, itemId: item.id, worktree: path.join(yard(), ".state", "worktrees", "ship", change.workItemId) };
  }

  it("conflict-by-hand: names the target and the files still in conflict", async () => {
    revised = {};
    const { workItemId, itemId } = await waiting();
    write(repoPath, "docs/readme.md", "# Readme\nfrom main\n");
    git(["commit", "-q", "-am", "main moves"]);
    await expectCode(core.decideQueueItem("ship", itemId, { decision: "accept" }, owner), "conflict");
    await core.resolveChangeConflicts("ship", itemId, owner);

    const after = await stopped(workItemId);
    expect(after.conflict).toMatchObject({ byHand: true });
    const item = await core.getQueueItem("ship", after.itemId!);
    expect(item).toMatchObject({ status: "pending", tier: 2 });
    expect(reasonsOf(item)).toEqual([
      { code: "conflict-by-hand", text: 'the agent could not resolve its conflicts with "main": docs/readme.md' },
    ]);
  }, 30_000);

  it("hand-resolution-failed: gives the check that failed on the branch resolved by hand", async () => {
    adoptOk = false;
    const { workItemId, itemId, worktree } = await waiting();
    write(worktree, "docs/readme.md", "# Readme\nbroken by hand\n");
    const as = ["-c", "user.name=Pat Person", "-c", "user.email=pat@localhost", "-c", "commit.gpgsign=false"];
    execFileSync("git", [...as, "commit", "-q", "-am", "Break it by hand"], { cwd: worktree, stdio: ["ignore", "pipe", "pipe"] });
    const tip = git(["rev-parse", "HEAD"], worktree).slice(0, 12);
    await core.resolvedByHand("ship", itemId, owner);

    const after = await stopped(workItemId);
    expect(after.handResolution).toMatchObject({ state: "failed" });
    const item = await core.getQueueItem("ship", after.itemId!);
    expect(item).toMatchObject({ status: "pending", tier: 2 });
    expect(reasonsOf(item)).toHaveLength(1);
    expect(reasonsOf(item)![0]).toMatchObject({ code: "hand-resolution-failed" });
    expect(reasonsOf(item)![0]!.text).toContain(`the branch resolved by hand was not adopted: 1 of 1 setup or check command(s) failed on ${tip}: \`npm test\``);
  }, 30_000);

  it("a dependency and an unpassed review: both reasons, the dependency first", async () => {
    files = { ...files, "docs/package.json": dependency };
    tamper = (change) => {
      change.reviews[change.reviews.length - 1]!.headCommit = "0".repeat(40);
    };
    const { item } = await built();
    expect(item).toMatchObject({ status: "pending", tier: 2 });
    expect(reasonsOf(item)!.map((reason) => reason.code)).toEqual(["dependency", "not-reviewed"]);
  });

  it("a revision that drops the dependency, and a review that then passes, leave no reason on the next item", async () => {
    files = { ...files, "docs/package.json": dependency };
    reviewOf = (round) => (round === 1 ? fail : pass);
    revised = { "docs/package.json": "" };
    const { change, item } = await built();
    expect(change.reviews).toHaveLength(2);
    expect(item).toMatchObject({ status: "accepted", tier: 1 });
    expect(change.tierReasons).toBeUndefined();
    expect(reasonsOf(item)).toBeUndefined();
  });

  it("a change with a file above tier 1 records no reason", async () => {
    const policy = await core.propose(
      "ship",
      { kind: "tier", title: "lib tier", body: "", payload: { target: { type: "code", areaId: "lib" }, from: 1, to: 2 } },
      agent,
    );
    if (policy.status === "pending") await core.decideQueueItem("ship", policy.id, { decision: "accept" }, owner);
    files = { ...files, "lib/extra.md": "extra\n", "docs/package.json": dependency };
    const { item } = await built();
    expect(item).toMatchObject({ status: "pending", tier: 2 });
    expect(reasonsOf(item)).toBeUndefined();
  });
});

describe("files in no area", () => {
  function git(...args: string[]): string {
    return execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@localhost", "-c", "commit.gpgsign=false", ...args], {
      cwd: repoPath,
      stdio: ["ignore", "pipe", "pipe"],
    }).toString();
  }

  function write(file: string, text = "x\n"): void {
    fs.mkdirSync(path.dirname(path.join(repoPath, file)), { recursive: true });
    fs.writeFileSync(path.join(repoPath, file), text);
  }

  async function addArea(id: string, paths: string[]): Promise<void> {
    const item = await core.propose("demo", { kind: "area", title: id, body: "b", payload: { id, name: id, paths, description: id } }, system);
    await core.decideQueueItem("demo", item.id, { decision: "accept" }, owner);
  }

  const policyFile = () => fs.readFileSync(path.join(yardPath, "projects/demo/policy.yaml"));

  beforeEach(async () => {
    git("init", "-q", "-b", "main");
    for (const file of ["package.json", "README.md", ".gitignore", "src/server/app.ts", "src/server/main.ts", "src/server/schemas.ts"]) write(file);
    for (const file of ["docs/a.md", "docs/sub/b.md", "lib/one.md", "lib/two.md", "lib/x.ts", "lib/new.ts", "mix/a.ts", "mix/b.ts", "mix/z.ts", "other/orphan.ts"]) write(file);
    write(".gitignore", "*.log\n");
    git("add", "-A");
    git("commit", "-q", "-m", "seed");
    write("untracked.ts");
    write("build.log");
    write("other/ignored.log");
    await makeProject();
    // "server" is listed before "docs", and sorts after it, so a tie shows the policy's order.
    await addArea("server", ["package.json", "src/server/app.ts", "src/server/main.ts", "lib/x.ts", "mix/a.ts"]);
    await addArea("docs", ["docs/**", "lib/*.md", "mix/b.ts"]);
  });

  it("returns exactly the tracked files in no area, sorted, with the area most common in each folder", async () => {
    const before = { policy: policyFile(), status: git("status", "--porcelain", "--ignored"), activity: activityCount(), commits: commitCount() };
    expect(await core.unmappedFiles("demo")).toEqual({
      files: [
        { path: ".gitignore", suggestedAreaId: "server" },
        { path: "README.md", suggestedAreaId: "server" },
        // Two docs files against one server file.
        { path: "lib/new.ts", suggestedAreaId: "docs" },
        // One each: the area listed first wins.
        { path: "mix/z.ts", suggestedAreaId: "server" },
        // No mapped file in the folder.
        { path: "other/orphan.ts" },
        { path: "src/server/schemas.ts", suggestedAreaId: "server" },
      ],
      total: 6,
    });
    expect(policyFile().equals(before.policy)).toBe(true);
    expect(git("status", "--porcelain", "--ignored")).toBe(before.status);
    expect(activityCount()).toBe(before.activity);
    expect(commitCount()).toBe(before.commits);
  });

  it("returns at most 500 files and the full total", async () => {
    for (let i = 0; i < 501; i++) write(`bulk/f${String(i).padStart(3, "0")}.txt`);
    git("add", "bulk");
    git("commit", "-q", "-m", "bulk");
    const before = { policy: policyFile(), status: git("status", "--porcelain", "--ignored") };
    const result = await core.unmappedFiles("demo");
    expect(result.files).toHaveLength(500);
    expect(result.total).toBe(507);
    expect(result.files[0]!.path).toBe(".gitignore");
    expect(result.files.at(-1)!.path).toBe("bulk/f497.txt");
    expect(policyFile().equals(before.policy)).toBe(true);
    expect(git("status", "--porcelain", "--ignored")).toBe(before.status);
  });

  it("is not_found for an unknown project and empty with a reason without a checkout", async () => {
    await expectCode(core.unmappedFiles("ghost"), "not_found");
    await core.createProject({ id: "bare", name: "Bare", owner: { name: "Ada" }, entry: "shape" }, owner);
    const result = await core.unmappedFiles("bare");
    expect(result).toMatchObject({ files: [], total: 0 });
    expect(result.reason).toContain("checkout");
  });

  it("gives a change to an added file and its area's other files the area's tier", async () => {
    await core.setAreaTier("demo", "server", 2, undefined, owner);
    const change = [
      { path: "src/server/schemas.ts", status: "modified" as const },
      { path: "src/server/app.ts", status: "modified" as const },
    ];
    expect(classifyPaths(await core.getPolicy("demo"), change).map((file) => file.tier)).toEqual([3, 2]);
    const server = (await core.getPolicy("demo")).codeAreas.find((area) => area.id === "server")!;
    await core.setAreaPaths("demo", "server", [...server.paths, "src/server/schemas.ts"], owner);
    expect(classifyPaths(await core.getPolicy("demo"), change)).toEqual([
      { path: "src/server/schemas.ts", status: "modified", areaId: "server", tier: 2 },
      { path: "src/server/app.ts", status: "modified", areaId: "server", tier: 2 },
    ]);
    expect((await core.unmappedFiles("demo")).files.map((file) => file.path)).not.toContain("src/server/schemas.ts");
  });
});

describe("managing code areas by hand", () => {
  function git(...args: string[]): string {
    return execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@localhost", "-c", "commit.gpgsign=false", ...args], {
      cwd: repoPath,
      stdio: ["ignore", "pipe", "pipe"],
    }).toString();
  }

  const policyFile = () => fs.readFileSync(path.join(yardPath, "projects/demo/policy.yaml"));
  const areaOf = async (id: string) => (await core.getPolicy("demo")).codeAreas.find((area) => area.id === id);
  const lastActivity = async () => (await core.listActivity({ projectId: "demo", limit: 1 }))[0]!;

  beforeEach(async () => {
    git("init", "-q", "-b", "main");
    for (const file of ["README.md", "src/a.ts", "src/b.ts", "src/sub/c.ts", "docs/x.md"]) {
      fs.mkdirSync(path.dirname(path.join(repoPath, file)), { recursive: true });
      fs.writeFileSync(path.join(repoPath, file), "x\n");
    }
    git("add", "-A");
    git("commit", "-q", "-m", "seed");
    await makeProject();
    for (const [id, paths] of [["app", ["src/a.ts", "src/b.ts", "src/sub/**"]], ["docs", ["docs/**"]]] as const) {
      const item = await core.propose("demo", { kind: "area", title: id, body: "b", payload: { id, name: id, paths: [...paths], description: id } }, system);
      await core.decideQueueItem("demo", item.id, { decision: "accept" }, owner);
    }
    await core.setAreaTier("demo", "app", 2, undefined, owner);
    await core.setAreaTier("demo", "docs", 1, undefined, owner);
  });

  it("previews the files that change area or tier, with the direction, and writes nothing", async () => {
    const before = { policy: policyFile(), activity: activityCount(), commits: commitCount() };
    // A more specific pattern than app's src/sub/** is fine, and shows in the preview.
    expect(await core.previewAreaChange("demo", { action: "create", id: "core", name: "Core", paths: ["src/sub/c.ts"], tier: 3 })).toEqual({
      files: [{ path: "src/sub/c.ts", from: { areaId: "app", tier: 2 }, to: { areaId: "core", tier: 3 }, direction: "tighter" }],
      total: 1,
      tierChanges: 1,
      looser: 0,
    });
    expect(await core.previewAreaChange("demo", { action: "edit", id: "docs", paths: ["docs/**", "README.md"] })).toEqual({
      files: [{ path: "README.md", from: { areaId: null, tier: 3 }, to: { areaId: "docs", tier: 1 }, direction: "looser" }],
      total: 1,
      tierChanges: 1,
      looser: 1,
    });
    // A split changes the area but not the tier.
    expect(await core.previewAreaChange("demo", { action: "split", fromAreaId: "app", id: "lib", name: "Lib", paths: ["src/a.ts"] })).toEqual({
      files: [{ path: "src/a.ts", from: { areaId: "app", tier: 2 }, to: { areaId: "lib", tier: 2 } }],
      total: 1,
      tierChanges: 0,
      looser: 0,
    });
    expect(policyFile().equals(before.policy)).toBe(true);
    expect(activityCount()).toBe(before.activity);
    expect(commitCount()).toBe(before.commits);
  });

  it("refuses a path another area lists exactly, naming that area", async () => {
    const before = policyFile();
    for (const attempt of [
      core.createArea("demo", { id: "more", name: "More", paths: ["src/sub/**"] }, 1, owner),
      core.previewAreaChange("demo", { action: "create", id: "more", name: "More", paths: ["./docs/**/"] }),
      core.editArea("demo", "app", { paths: ["src/a.ts", "docs/**"] }, owner),
    ]) {
      const error = await attempt.then(() => undefined, (caught: unknown) => caught);
      expect(error).toBeInstanceOf(ShipyardError);
      expect((error as ShipyardError).message).toMatch(/already listed in the code area "(app|docs)" \((app|docs)\)/);
    }
    expect(policyFile().equals(before)).toBe(true);
  });

  it("creates an area at the chosen tier, records the tier as accepted, and logs the files that change tier", async () => {
    await core.createArea("demo", { id: "core", name: "Core", paths: ["src/sub/c.ts"], description: "The core" }, 3, owner);
    expect(await areaOf("core")).toEqual({ id: "core", name: "Core", paths: ["src/sub/c.ts"], description: "The core", tierInEffect: 3 });
    const tierItems = await core.listQueue({ projectId: "demo", kind: "tier", status: "accepted" });
    expect(tierItems.find((item) => item.areaId === "core")).toMatchObject({ payload: { target: { type: "code", areaId: "core" }, to: 3 }, decision: { by: owner } });
    expect(await lastActivity()).toMatchObject({ actor: owner, action: "policy.area-added", subject: "core" });
    expect((await lastActivity()).detail).toContain("src/sub/c.ts (tier 2 to 3, tighter)");
    expect(lastCommit()).toMatch(/policy\.area-added demo\/core by/);
    // Chosen at 0, it does not count as a starting tier.
    await core.createArea("demo", { id: "watch", name: "Watch", paths: ["README.md"] }, 0, owner);
    expect(startingTierAreaIds(await core.getPolicy("demo"), await core.listQueue({ projectId: "demo" }))).not.toContain("watch");
  });

  it("edits an area's name, description and paths, but never its id", async () => {
    await core.editArea("demo", "docs", { name: "Documentation", paths: ["docs/**", "README.md"] }, owner);
    expect(await areaOf("docs")).toMatchObject({ id: "docs", name: "Documentation", description: "docs", paths: ["docs/**", "README.md"], tierInEffect: 1 });
    expect(await lastActivity()).toMatchObject({ action: "policy.area-updated", subject: "docs" });
    expect((await lastActivity()).detail).toContain("README.md (tier 3 to 1, looser)");
    await expectCode(core.editArea("demo", "docs", { id: "documents" } as never, owner), "invalid");
    await expectCode(core.editArea("demo", "ghost", { name: "x" }, owner), "invalid");
    expect(await areaOf("documents")).toBeUndefined();
    // Nothing to change: nothing is written.
    const commits = commitCount();
    await core.editArea("demo", "docs", { name: "Documentation" }, owner);
    expect(commitCount()).toBe(commits);
  });

  it("splits paths into a new area that keeps the source tier", async () => {
    await core.splitArea("demo", "app", { id: "lib", name: "Lib", paths: ["src/a.ts"] }, owner);
    expect(await areaOf("lib")).toMatchObject({ paths: ["src/a.ts"], tierInEffect: 2 });
    expect(await areaOf("app")).toMatchObject({ paths: ["src/b.ts", "src/sub/**"], tierInEffect: 2 });
    expect(await lastActivity()).toMatchObject({ action: "policy.area-added", subject: "lib" });
    expect((await lastActivity()).detail).toContain("split from app");
    expect((await lastActivity()).detail).toContain("no file changes tier");
    await expectCode(core.splitArea("demo", "app", { id: "x", name: "X", paths: ["src/zzz.ts"] }, owner), "invalid");
    await expectCode(core.splitArea("demo", "app", { id: "x", name: "X", paths: ["src/b.ts", "src/sub/**"] }, owner), "invalid");
    await expectCode(core.splitArea("demo", "app", { id: "docs", name: "X", paths: ["src/b.ts"] }, owner), "conflict");
  });

  it("splits paths into a new area at a chosen tier, records it as accepted, and refuses a bad tier", async () => {
    const tiersBefore = (await core.listQueue({ projectId: "demo", kind: "tier", status: "accepted" })).length;
    await core.splitArea("demo", "app", { id: "lib", name: "Lib", paths: ["src/a.ts"] }, owner);
    // Without a tier, no tier item is recorded.
    expect((await core.listQueue({ projectId: "demo", kind: "tier", status: "accepted" })).length).toBe(tiersBefore);

    const preview = await core.previewAreaChange("demo", { action: "split", fromAreaId: "app", id: "loose", name: "Loose", paths: ["src/b.ts"], tier: 1 });
    expect(preview).toMatchObject({ total: 1, tierChanges: 1, looser: 1 });
    expect(preview.files[0]).toMatchObject({ path: "src/b.ts", from: { areaId: "app", tier: 2 }, to: { areaId: "loose", tier: 1 }, direction: "looser" });

    await core.splitArea("demo", "app", { id: "loose", name: "Loose", paths: ["src/b.ts"], tier: 1 }, owner);
    expect(await areaOf("loose")).toMatchObject({ paths: ["src/b.ts"], tierInEffect: 1 });
    expect(await areaOf("app")).toMatchObject({ paths: ["src/sub/**"], tierInEffect: 2 });
    const tierItems = await core.listQueue({ projectId: "demo", kind: "tier", status: "accepted" });
    expect(tierItems.find((item) => item.areaId === "loose")).toMatchObject({ payload: { target: { type: "code", areaId: "loose" }, to: 1 }, decision: { by: owner } });
    expect((await lastActivity()).detail).toContain("split from app, tier 1");

    const before = policyFile();
    await expectCode(core.splitArea("demo", "lib", { id: "x", name: "X", paths: ["src/a.ts"], tier: 5 as never }, owner), "invalid");
    await expectCode(core.previewAreaChange("demo", { action: "split", fromAreaId: "loose", id: "x", name: "X", paths: ["src/b.ts"], tier: -1 as never }), "invalid");
    expect(policyFile().equals(before)).toBe(true);
  });

  it("deletes an area, leaving its files governed as tier 3", async () => {
    await core.deleteArea("demo", "docs", owner);
    const policy = await core.getPolicy("demo");
    expect(policy.codeAreas.map((area) => area.id)).toEqual(["app"]);
    expect(classifyPaths(policy, [{ path: "docs/x.md", status: "modified" }])[0]).toMatchObject({ areaId: null, tier: 3 });
    expect(await lastActivity()).toMatchObject({ actor: owner, action: "policy.area-removed", subject: "docs" });
    expect((await lastActivity()).detail).toContain("docs/x.md (tier 1 to 3, tighter)");
    expect(lastCommit()).toMatch(/policy\.area-removed demo\/docs by/);
  });

  it("refuses a change while a build works on a spec naming an area whose files would move", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    await shutdownCore(core);
    core = await createCore({ yardPath, worker: fakeWorker, handlers: [{ type: "build", run: async () => (await gate, { summary: "held" }) }] });
    await core.updateProject("demo", { mode: { access: "act" } }, owner);
    const work = await core.createWorkItem("demo", { title: "Docs", intent: "x" }, owner);
    const spec = await core.propose("demo", { kind: "spec", title: "Spec", body: "b", payload: specPayload(work.id, { areaIds: ["docs"], openQuestions: [] }) }, agent);
    await core.decideQueueItem("demo", spec.id, { decision: "accept" }, owner);
    const job = await core.startJob({ projectId: "demo", type: "build", budgetUsd: 5, params: { workItemId: work.id } }, owner);
    const before = policyFile();
    const error = await core.deleteArea("demo", "docs", owner).then(() => undefined, (caught: unknown) => caught);
    expect(error).toBeInstanceOf(ShipyardError);
    expect((error as ShipyardError).code).toBe("conflict");
    expect((error as ShipyardError).message).toContain(job.id);
    expect(policyFile().equals(before)).toBe(true);
    // Another area's files are free.
    await core.splitArea("demo", "app", { id: "lib", name: "Lib", paths: ["src/a.ts"] }, owner);
    release();
    await waitForJob(job.id);
    await slotFree(core, "demo");
    await core.deleteArea("demo", "docs", owner);
    expect(await areaOf("docs")).toBeUndefined();
  });

  it("is owner-only, and checks ids", async () => {
    for (const actor of [agent, system]) {
      await expectCode(core.createArea("demo", { id: "x", name: "X", paths: ["x"] }, 1, actor), "forbidden");
      await expectCode(core.editArea("demo", "docs", { name: "X" }, actor), "forbidden");
      await expectCode(core.splitArea("demo", "app", { id: "x", name: "X", paths: ["src/a.ts"] }, actor), "forbidden");
      await expectCode(core.deleteArea("demo", "docs", actor), "forbidden");
    }
    await expectCode(core.createArea("demo", { id: "Bad Id", name: "X", paths: ["x"] }, 1, owner), "invalid");
    await expectCode(core.createArea("demo", { id: "x", name: "X", paths: ["../out"] }, 1, owner), "invalid");
    await expectCode(core.createArea("demo", { id: "x", name: "X", paths: ["x"] }, 5 as never, owner), "invalid");
  });

  it("applies an accepted area proposal through the same checks; agents cannot accept it", async () => {
    const proposal = (payload: Record<string, unknown>) => core.propose("demo", { kind: "area", title: "t", body: "", payload }, agent);
    const create = await proposal({ action: "create", id: "core", name: "Core", paths: ["src/sub/c.ts"], description: "", tier: 1 });
    expect(create).toMatchObject({ status: "pending", tier: 3 });
    expect(await areaOf("core")).toBeUndefined();
    await expectCode(core.decideQueueItem("demo", create.id, { decision: "accept" }, agent), "forbidden");
    await core.decideQueueItem("demo", create.id, { decision: "accept" }, owner);
    expect(await areaOf("core")).toMatchObject({ tierInEffect: 1 });
    expect(await lastActivity()).toMatchObject({ actor: owner, action: "policy.area-added", subject: "core" });
    expect((await lastActivity()).detail).toContain("src/sub/c.ts (tier 2 to 1, looser)");

    // A tie that appears after proposing is refused at acceptance; the item stays pending.
    const late = await proposal({ action: "create", id: "late", name: "Late", paths: ["README.md"], description: "" });
    await core.editArea("demo", "docs", { paths: ["docs/**", "README.md"] }, owner);
    await expectCode(core.decideQueueItem("demo", late.id, { decision: "accept" }, owner), "conflict");
    expect((await core.getQueueItem("demo", late.id)).status).toBe("pending");

    const remove = await proposal({ action: "delete", id: "docs", name: "docs", paths: ["docs/**"], description: "" });
    await core.decideQueueItem("demo", remove.id, { decision: "accept" }, owner);
    expect(await areaOf("docs")).toBeUndefined();
    await expectCode(proposal({ action: "split", id: "x", name: "X", paths: ["x"], description: "" }), "invalid");
  });
});

describe("the project's chat", () => {
  /** Sends a message as the owner and resolves with the events it heard once the turn has ended. */
  async function chat(message: string, conversationId?: string): Promise<{ turn: ChatTurn; events: ChatEvent[] }> {
    const events: ChatEvent[] = [];
    const done = new Promise<ChatTurn>((resolve) => {
      void core.sendChat(
        "demo",
        message,
        owner,
        (event) => {
          events.push(event);
          if (event.type === "done") resolve(event.turn);
        },
        conversationId,
      );
    });
    return { turn: await done, events };
  }

  /** A worker whose chat turns wait until `release` is called (or the turn is cancelled). */
  function heldWorker(costOnCancel = 0.07) {
    const tasks: WorkerTask[] = [];
    let release = () => {};
    const worker = createFakeWorker(async (task) => {
      tasks.push(task);
      task.onText?.("Part");
      await new Promise<void>((resolve, reject) => {
        release = resolve;
        task.signal?.addEventListener("abort", () => reject(new WorkerError("The worker was cancelled.", costOnCancel)));
      });
      return { output: "Done.", costUsd: 0.03, sessionId: "session-1" };
    });
    return { worker, tasks, release: () => release() };
  }

  async function reopen(worker: Worker): Promise<void> {
    await shutdownCore(core);
    core = await createCore({ yardPath, worker, handlers: [handler, shapeHandler, policyHandler, intakeHandler] });
  }

  it("answers at once while a project with concurrency 1 runs a job, and a waiting job keeps its place", async () => {
    await reopen(createFakeWorker());
    await makeProject();
    await core.updateProject("demo", { concurrency: 1, automation: { shapeOnArrival: { enabled: true, budgetUsd: 1 } } }, owner);
    let releaseMap!: () => void;
    const mapHeld = new Promise<void>((resolve) => (releaseMap = resolve));
    run = async (ctx) => {
      if (ctx.job.type === "relearn-map") await mapHeld;
      return { summary: "done" };
    };
    const map = await core.startJob({ projectId: "demo", type: "relearn-map", budgetUsd: 1 }, owner);
    const waiting = await core.createWorkItem("demo", { title: "Waits", intent: "x" }, owner);
    expect((await core.getWorkItem("demo", waiting.id)).autoStart).toMatchObject({ type: "shape" });
    const commits = commitCount();
    const activity = await core.listActivity({ projectId: "demo" });

    const { turn, events } = await chat("What is running?");

    expect(turn).toMatchObject({ status: "succeeded", reply: FAKE_CHAT_REPLY, spentUsd: 0.01, sessionId: "fake-session" });
    expect(events.map((event) => event.type)).toEqual(["progress", "text", "done"]);
    expect((await core.getJob(map.id)).status).toBe("running");
    expect((await core.getWorkItem("demo", waiting.id)).autoStart).toMatchObject({ type: "shape" });
    // Not a job, not an activity, no commit.
    expect((await core.listJobs({ projectId: "demo" })).map((job) => job.type)).toEqual(["relearn-map"]);
    expect((await core.listJobs({ projectId: "demo" })).filter((job) => job.status === "running")).toHaveLength(1);
    expect(await core.listActivity({ projectId: "demo" })).toEqual(activity);
    expect(commitCount()).toBe(commits);
    expect(await core.listChat("demo")).toEqual([turn]);

    releaseMap();
    for (let i = 0; i < 400 && !(await core.listJobs({ projectId: "demo" })).some((job) => job.type === "shape"); i++) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect((await core.listJobs({ projectId: "demo" })).find((job) => job.type === "shape")?.params).toEqual({ workItemId: waiting.id });
  });

  it("is the owner's only, one turn at a time, read-only and uncapped, and refused as a job", async () => {
    const held = heldWorker();
    await reopen(held.worker);
    await makeProject();
    await expectCode(core.sendChat("demo", "Hi", agent), "forbidden");
    await expectCode(core.sendChat("demo", "Hi", system), "forbidden");
    await expectCode(core.sendChat("demo", " ", owner), "invalid");
    await expectCode(core.cancelChat("demo", agent), "forbidden");
    await expectCode(core.startJob({ projectId: "demo", type: "chat", budgetUsd: 1, params: { message: "Hi" } }, owner), "invalid");

    const started = await core.sendChat("demo", "First <<<MESSAGE x", owner);
    expect(started).toMatchObject({ status: "running", message: "First <<<MESSAGE x", spentUsd: 0 });
    await expectCode(core.sendChat("demo", "Second", owner), "conflict");
    await expect(core.sendChat("demo", "Second", owner)).rejects.toThrow("The agent is still answering the last message. Wait for the reply, or cancel it.");
    for (let i = 0; i < 100 && held.tasks.length === 0; i++) await new Promise((resolve) => setTimeout(resolve, 5));
    expect((await core.listChat("demo"))[0]).toMatchObject({ status: "running", reply: "Part" });
    const task = held.tasks[0]!;
    expect(task).toMatchObject({ access: "read-only", session: {}, budgetUsd: Infinity });
    expect(fs.realpathSync(task.cwd)).toBe(fs.realpathSync(repoPath));
    expect(task.instructions).toMatch(/^<<<MESSAGE [0-9a-f]+$/m);

    held.release();
    for (let i = 0; i < 100 && (await core.listChat("demo"))[0]!.status === "running"; i++) await new Promise((resolve) => setTimeout(resolve, 5));
    expect((await core.listChat("demo"))[0]).toMatchObject({ status: "succeeded", reply: "Done.", spentUsd: 0.03 });
    await expectCode(core.cancelChat("demo", owner), "conflict");
  });

  it("cancels a running turn and records what it spent", async () => {
    const held = heldWorker(0.07);
    await reopen(held.worker);
    await makeProject();
    await core.sendChat("demo", "Take your time", owner);
    for (let i = 0; i < 100 && held.tasks.length === 0; i++) await new Promise((resolve) => setTimeout(resolve, 5));

    const cancelled = await core.cancelChat("demo", owner);

    expect(cancelled).toMatchObject({ status: "cancelled", spentUsd: 0.07, error: "Cancelled by the owner." });
    expect(cancelled.reply).toBeUndefined();
    expect(await core.listChat("demo")).toEqual([cancelled]);
    // The chat is free again at once.
    expect((await core.sendChat("demo", "Again", owner)).status).toBe("running");
    await core.cancelChat("demo", owner);
  });

  it("fails a turn the server stopped during, and takes a new message at once", async () => {
    const held = heldWorker();
    await reopen(held.worker);
    await makeProject();
    const started = await core.sendChat("demo", "Still there?", owner);

    // The stopped core still holds its turn, so it is shut down only once the turn is let go.
    const stopped = core;
    core = await createCore({ yardPath, worker: createFakeWorker(), handlers: [handler, shapeHandler, policyHandler, intakeHandler] });
    try {
      expect(await core.listChat("demo")).toEqual([
        expect.objectContaining({ id: started.id, status: "failed", error: "The server restarted", finishedAt: expect.any(String) }),
      ]);
      expect((await chat("Hello again")).turn.status).toBe("succeeded");
    } finally {
      held.release();
      await shutdownCore(stopped);
    }
  });

  it("is shut down only once its running jobs, its chat turns and the yard's queued writes have settled", async () => {
    const held = heldWorker();
    await reopen(held.worker);
    await makeProject();
    /** Starts a shutdown, checks it is still waiting, lets the held work go and waits for the shutdown. */
    const shutsDownAfter = async (release: () => void) => {
      let settled = false;
      const shutdown = shutdownCore(core).then(() => (settled = true));
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(settled).toBe(false);
      release();
      await shutdown;
    };

    let releaseMap!: () => void;
    const mapHeld = new Promise<void>((resolve) => (releaseMap = resolve));
    run = async (ctx) => {
      if (ctx.job.type === "relearn-map") await mapHeld;
      return { summary: "done" };
    };
    const map = await core.startJob({ projectId: "demo", type: "relearn-map", budgetUsd: 1 }, owner);
    await shutsDownAfter(releaseMap);
    expect((await core.getJob(map.id)).status).toBe("succeeded");

    const turn = await core.sendChat("demo", "Still there?", owner);
    for (let i = 0; i < 100 && held.tasks.length === 0; i++) await new Promise((resolve) => setTimeout(resolve, 5));
    await shutsDownAfter(held.release);
    expect((await core.listChat("demo")).find((stored) => stored.id === turn.id)).toMatchObject({ status: "succeeded" });

    let releaseWrite!: () => void;
    const writeHeld = new Promise<void>((resolve) => (releaseWrite = resolve));
    let written = false;
    void (core as unknown as { yard: Yard }).yard.exclusive(async () => {
      await writeHeld;
      written = true;
    });
    await shutsDownAfter(releaseWrite);
    expect(written).toBe(true);
  });

  it("lists old chat jobs with the turns, oldest first, and resumes the newest session any of them was kept in", async () => {
    const tasks: WorkerTask[] = [];
    let n = 0;
    await reopen(createFakeWorker((task) => (tasks.push(task), { output: `Reply ${++n}`, sessionId: n === 1 ? (task.session?.resume ?? "none") : "session-2" })));
    await makeProject();
    const old = (id: string, createdAt: string, sessionId: string) => {
      const job = { id, projectId: "demo", type: "chat", status: "succeeded", budgetUsd: 0, spentUsd: 0.2, params: { message: `Old ${id}` }, worker: "claude", startedBy: owner, createdAt, itemIds: [], log: [], chat: { reply: `Old reply ${id}`, sessionId } };
      fs.writeFileSync(path.join(yardPath, ".state", "jobs", `${id}.json`), JSON.stringify(job));
    };
    old("job-20200101-bbbbbb", "2020-01-02T00:00:00.000Z", "old-session-2");
    old("job-20200101-aaaaaa", "2020-01-01T00:00:00.000Z", "old-session-1");

    // The old chat jobs are the first conversation, named after the oldest of them.
    const first = (await chat("New", "job-20200101-aaaaaa")).turn;
    const second = (await chat("Newer", "job-20200101-aaaaaa")).turn;

    expect(tasks.map((task) => task.session)).toEqual([{ resume: "old-session-2" }, { resume: "old-session-2" }]);
    expect([first.conversationId, second.conversationId]).toEqual(["job-20200101-aaaaaa", "job-20200101-aaaaaa"]);
    expect(first.sessionId).toBe("old-session-2");
    expect((await core.listChat("demo")).map((turn) => [turn.id, turn.message, turn.reply])).toEqual([
      ["job-20200101-aaaaaa", "Old job-20200101-aaaaaa", "Old reply job-20200101-aaaaaa"],
      ["job-20200101-bbbbbb", "Old job-20200101-bbbbbb", "Old reply job-20200101-bbbbbb"],
      [first.id, "New", "Reply 1"],
      [second.id, "Newer", "Reply 2"],
    ]);
    // Each change of a turn is one line of JSON under .state, outside the yard's history.
    const lines = fs.readFileSync(path.join(yardPath, ".state", "chat", "demo.jsonl"), "utf8").trim().split("\n");
    expect(lines.map((line) => JSON.parse(line).status)).toEqual(["running", "succeeded", "running", "succeeded"]);
    await expectCode(core.listChat("ghost"), "not_found");
  });

  it("lists turns with the same createdAt in the order they were written, whatever their ids, and resumes the last one's session", async () => {
    const tasks: WorkerTask[] = [];
    await shutdownCore(core);
    const createdAt = "2026-12-27T10:00:00.000Z";
    core = await createCore({ yardPath, worker: createFakeWorker((task) => (tasks.push(task), { output: "Reply" })), handlers: [handler, shapeHandler, policyHandler, intakeHandler], now: () => new Date(createdAt) });
    await makeProject();
    const stored = (id: string, sessionId: string) => ({ id, projectId: "demo", message: `Message ${id}`, reply: "Hi", status: "succeeded", spentUsd: 0, createdAt, finishedAt: createdAt, sessionId });
    fs.mkdirSync(path.join(yardPath, ".state", "chat"), { recursive: true });
    // The second turn's id sorts before the first's.
    const lines = [stored("chat-20261227-zzzzzz", "session-first"), stored("chat-20261227-aaaaaa", "session-second")];
    fs.writeFileSync(path.join(yardPath, ".state", "chat", "demo.jsonl"), lines.map((line) => `${JSON.stringify(line)}\n`).join(""));

    expect((await core.listChat("demo")).map((turn) => turn.id)).toEqual(["chat-20261227-zzzzzz", "chat-20261227-aaaaaa"]);

    const next = (await chat("Next", "chat-20261227-zzzzzz")).turn;

    expect(next.createdAt).toBe(createdAt);
    expect(tasks.map((task) => task.session)).toEqual([{ resume: "session-second" }]);
    expect((await core.listChat("demo")).map((turn) => turn.id)).toEqual(["chat-20261227-zzzzzz", "chat-20261227-aaaaaa", next.id]);
  });
  it("starts a new conversation with a new session when no conversation is given", async () => {
    const tasks: WorkerTask[] = [];
    let n = 0;
    await reopen(createFakeWorker((task) => (tasks.push(task), { output: `Reply ${++n}`, sessionId: `session-${n}` })));
    await makeProject();

    const first = (await chat("First topic")).turn;
    const second = (await chat("Another topic")).turn;

    expect(tasks.map((task) => task.session)).toEqual([{}, {}]);
    expect(first.conversationId).toBe(first.id);
    expect(second.conversationId).toBe(second.id);
    expect((await core.listChat("demo")).map((turn) => turn.conversationId)).toEqual([first.id, second.id]);
  });

  it("continues an older conversation in that conversation's newest session, not the project's newest", async () => {
    const tasks: WorkerTask[] = [];
    let n = 0;
    await reopen(createFakeWorker((task) => (tasks.push(task), { output: `Reply ${++n}`, sessionId: task.session?.resume ?? `session-${n}` })));
    await makeProject();
    const older = (await chat("Older topic")).turn;
    const olderAgain = (await chat("More on it", older.id)).turn;
    const newer = (await chat("Newer topic")).turn;

    const resumed = (await chat("Back to the older topic", older.id)).turn;

    expect(tasks.map((task) => task.session)).toEqual([{}, { resume: "session-1" }, {}, { resume: "session-1" }]);
    expect(newer.sessionId).toBe("session-3");
    expect([olderAgain.conversationId, resumed.conversationId]).toEqual([older.id, older.id]);
  });

  it("lists turns stored without a conversation and old chat jobs as one conversation, rewriting no line", async () => {
    const tasks: WorkerTask[] = [];
    await reopen(createFakeWorker((task) => (tasks.push(task), { output: "Reply", sessionId: "session-new" })));
    await makeProject();
    const job = { id: "job-20200101-aaaaaa", projectId: "demo", type: "chat", status: "succeeded", budgetUsd: 0, spentUsd: 0.2, params: { message: "Old job" }, worker: "claude", startedBy: owner, createdAt: "2020-01-01T00:00:00.000Z", itemIds: [], log: [], chat: { reply: "Old reply", sessionId: "job-session" } };
    fs.writeFileSync(path.join(yardPath, ".state", "jobs", `${job.id}.json`), JSON.stringify(job));
    const stored = { id: "chat-20201227-aaaaaa", projectId: "demo", message: "Old turn", reply: "Hi", status: "succeeded", spentUsd: 0.1, createdAt: "2020-02-01T00:00:00.000Z", finishedAt: "2020-02-01T00:00:00.000Z", sessionId: "turn-session" };
    fs.mkdirSync(path.join(yardPath, ".state", "chat"), { recursive: true });
    const file = path.join(yardPath, ".state", "chat", "demo.jsonl");
    fs.writeFileSync(file, `${JSON.stringify(stored)}\n`);

    const listed = await core.listChat("demo");

    expect(listed).toEqual([
      expect.objectContaining({ id: job.id, message: "Old job", reply: "Old reply", spentUsd: 0.2, sessionId: "job-session", conversationId: job.id }),
      { ...stored, conversationId: job.id },
    ]);
    expect(fs.readFileSync(file, "utf8")).toBe(`${JSON.stringify(stored)}\n`);
    // Continuing it resumes its newest session; the old line is still there as it was.
    const next = (await chat("Continue", job.id)).turn;
    expect(tasks.map((task) => task.session)).toEqual([{ resume: "turn-session" }]);
    expect(next.conversationId).toBe(job.id);
    expect(fs.readFileSync(file, "utf8").split("\n")[0]).toBe(JSON.stringify(stored));
  });

  it("refuses a turn in another conversation while one runs, and an unknown conversation", async () => {
    const held = heldWorker();
    await reopen(held.worker);
    await makeProject();
    await expectCode(core.sendChat("demo", "Hi", owner, undefined, "chat-20200101-nobody"), "not_found");
    const first = await core.sendChat("demo", "First", owner);
    await expectCode(core.sendChat("demo", "Elsewhere", owner), "conflict");
    await expectCode(core.sendChat("demo", "Same place", owner, undefined, first.id), "conflict");
    held.release();
    for (let i = 0; i < 100 && (await core.listChat("demo"))[0]!.status === "running"; i++) await new Promise((resolve) => setTimeout(resolve, 5));
    await expectCode(core.sendChat("demo", "Hi", owner, undefined, "chat-20200101-nobody"), "not_found");
    expect(await core.listChat("demo")).toHaveLength(1);
  });
});

describe("the project's chat acting through its tools", () => {
  type Call = { name: string; arguments: Record<string, unknown> };
  type Outcome = { isError: boolean; data: any };

  /** A worker whose chat turn calls `calls` on the turn's tool server, in order, and keeps what each returned. */
  function toolWorker(calls: Call[]) {
    const outcomes: Outcome[] = [];
    const tasks: WorkerTask[] = [];
    const worker = createFakeWorker(async (task) => {
      tasks.push(task);
      if (!task.tools) return { output: "No tools." };
      const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
      await task.tools.instance.connect(serverSide);
      const client = new Client({ name: "chat-test", version: "0.0.0" });
      await client.connect(clientSide);
      try {
        for (const call of calls) {
          const result = await client.callTool(call);
          const text = (result.content as { text?: string }[]).map((part) => part.text ?? "").join("");
          outcomes.push({ isError: result.isError === true, data: JSON.parse(text) });
        }
      } finally {
        await client.close();
      }
      return { output: "Done." };
    });
    return { worker, outcomes, tasks };
  }

  const issues: { repo: string; title: string; body: string }[] = [];
  const issueHost = { createIssue: async (repo: string, input: { title: string; body: string }) => (issues.push({ repo, ...input }), { number: 7, url: `https://github.com/${repo}/issues/7` }) } as unknown as ChangeHost;

  async function reopen(worker: Worker, changeHost?: ChangeHost): Promise<void> {
    await shutdownCore(core);
    core = await createCore({
      yardPath,
      worker,
      handlers: [handler, shapeHandler, policyHandler, intakeHandler],
      chatTools: (shipyard, projectId) => buildMcpServer(shipyard, { id: "chat", manage: true, projects: [projectId] }, { githubIssues: true }),
      ...(changeHost ? { changeHost } : {}),
    });
  }

  async function chat(message: string): Promise<ChatTurn> {
    return new Promise<ChatTurn>((resolve) => {
      void core.sendChat("demo", message, owner, (event) => {
        if (event.type === "done") resolve(event.turn);
      });
    });
  }

  const chatActor = { kind: "agent", id: "chat", via: "mcp" };

  it("creates a work item in its own project as agent chat via mcp, and the turn itself writes no activity", async () => {
    const { worker, outcomes, tasks } = toolWorker([{ name: "create_work_item", arguments: { projectId: "demo", title: "Fill the list", intent: "From the chat." } }]);
    await reopen(worker);
    await makeProject();
    const before = activityCount();

    const turn = await chat("Add a work item for the list.");

    expect(turn).toMatchObject({ status: "succeeded", reply: "Done." });
    expect(tasks[0]!.tools?.name).toBe("project");
    expect(outcomes[0]!.isError).toBe(false);
    const item = (await core.listWorkItems("demo")).find((work) => work.title === "Fill the list");
    expect(item).toMatchObject({ intent: "From the chat.", createdBy: chatActor });
    const activity = await core.listActivity({ projectId: "demo" });
    expect(activityCount()).toBe(before + 1);
    expect(activity[0]).toMatchObject({ action: "work.created", actor: chatActor, subject: item!.id });
    expect(activity.some((entry) => entry.action === "chat" || entry.action.startsWith("job.") || entry.action.startsWith("chat"))).toBe(false);
    expect(await core.listJobs({ projectId: "demo" })).toEqual([]);
  });

  it("answers a call naming another project as if the project did not exist, and changes nothing", async () => {
    const { worker, outcomes } = toolWorker([
      { name: "create_work_item", arguments: { projectId: "other", title: "Sneak", intent: "x" } },
      { name: "create_work_item", arguments: { projectId: "ghost", title: "Sneak", intent: "x" } },
      { name: "get_project", arguments: { projectId: "other" } },
    ]);
    await reopen(worker);
    await makeProject();
    await makeProject("other");
    const before = activityCount();

    await chat("Add it to the other project.");

    expect(outcomes.map((outcome) => outcome.isError)).toEqual([true, true, true]);
    expect(outcomes[0]!.data).toEqual({ error: { code: "not_found", message: 'Project "other" not found.' } });
    // The same answer a project that does not exist gives.
    expect(outcomes[1]!.data).toEqual({ error: { code: "not_found", message: 'Project "ghost" not found.' } });
    expect(await core.listWorkItems("other")).toEqual([]);
    expect(activityCount()).toBe(before);
  });

  it("is refused a tier 3 item, as any MCP agent is", async () => {
    await reopen(createFakeWorker());
    await makeProject();
    const item = await core.propose("demo", { kind: "area", title: "Billing", body: "b", payload: { id: "billing", name: "Billing", paths: ["src/billing"], description: "" } }, system);
    expect(item.tier).toBe(3);
    const { worker, outcomes } = toolWorker([{ name: "decide_queue_item", arguments: { projectId: "demo", itemId: item.id, decision: "accept" } }]);
    await reopen(worker);

    await chat("Accept the billing area.");

    expect(outcomes[0]!.isError).toBe(true);
    expect(outcomes[0]!.data.error.code).toBe("forbidden");
    expect((await core.getQueueItem("demo", item.id)).status).toBe("pending");
  });

  it("opens a GitHub issue in the project's repository through the host, and records issue.created", async () => {
    issues.length = 0;
    const { worker, outcomes } = toolWorker([{ name: "create_github_issue", arguments: { projectId: "demo", title: "Fill the list", body: "Details." } }]);
    await reopen(worker, issueHost);
    await makeProject();
    await core.updateProject("demo", { repo: { path: repoPath, remote: "https://github.com/acme/demo" }, mode: { access: "act" } }, owner);

    await chat("Open an issue for it.");

    expect(outcomes[0]).toEqual({ isError: false, data: { issue: { number: 7, url: "https://github.com/acme/demo/issues/7" } } });
    expect(issues).toEqual([{ repo: "acme/demo", title: "Fill the list", body: "Details." }]);
    expect((await core.listActivity({ projectId: "demo" }))[0]).toMatchObject({ action: "issue.created", actor: chatActor, subject: "acme/demo#7", detail: "Fill the list (https://github.com/acme/demo/issues/7)" });
  });

  it("passes trimmed, deduplicated labels to the host and names them in issue.created", async () => {
    issues.length = 0;
    await reopen(fakeWorker, issueHost);
    await makeProject();
    await core.updateProject("demo", { repo: { path: repoPath, remote: "https://github.com/acme/demo" }, mode: { access: "act" } }, owner);

    await core.createGithubIssue("demo", { title: "Plan", body: "B", labels: [" human-needed ", "planning", "human-needed"] }, agent);
    await core.createGithubIssue("demo", { title: "No labels", body: "B", labels: [] }, agent);

    expect(issues).toEqual([
      { repo: "acme/demo", title: "Plan", body: "B", labels: ["human-needed", "planning"] },
      { repo: "acme/demo", title: "No labels", body: "B" },
    ]);
    const created = (await core.listActivity({ projectId: "demo" })).filter((entry) => entry.action === "issue.created").map((entry) => entry.detail);
    expect(created).toContain("Plan (https://github.com/acme/demo/issues/7); labels: human-needed, planning");
    expect(created).toContain("No labels (https://github.com/acme/demo/issues/7)");
  });

  it("refuses invalid labels with invalid before calling the host", async () => {
    issues.length = 0;
    await reopen(fakeWorker, issueHost);
    await makeProject();
    await core.updateProject("demo", { repo: { path: repoPath, remote: "https://github.com/acme/demo" }, mode: { access: "act" } }, owner);
    const bad: unknown[] = [[" "], ["x".repeat(51)], ["a,b"], ["a\nb"], [7], Array.from({ length: 11 }, (_, i) => `l${i}`), "human-needed"];
    for (const labels of bad) await expectCode(core.createGithubIssue("demo", { title: "T", body: "B", labels: labels as string[] }, agent), "invalid");
    expect(issues).toEqual([]);
  });

  it("opens no issue without a host, a GitHub remote or act access", async () => {
    issues.length = 0;
    await makeProject();
    const input = { title: "T", body: "B" };
    await expectCode(core.createGithubIssue("demo", input, agent), "conflict");
    await reopen(fakeWorker, issueHost);
    await expectCode(core.createGithubIssue("demo", input, agent), "conflict");
    await core.updateProject("demo", { repo: { path: repoPath, remote: "https://gitlab.com/acme/demo" }, mode: { access: "act" } }, owner);
    await expectCode(core.createGithubIssue("demo", input, agent), "conflict");
    await core.updateProject("demo", { repo: { path: repoPath, remote: "https://github.com/acme/demo" }, mode: { access: "observe" } }, owner);
    await expectCode(core.createGithubIssue("demo", input, agent), "forbidden");
    await core.updateProject("demo", { mode: { access: "act" } }, owner);
    await expectCode(core.createGithubIssue("demo", { title: " ", body: "" }, agent), "invalid");
    expect(issues).toEqual([]);
    expect((await core.listActivity({ projectId: "demo" })).some((entry) => entry.action === "issue.created")).toBe(false);
  });

  it("is not offered create_github_issue to agents connecting over MCP", async () => {
    const client = new Client({ name: "t", version: "0" });
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    await buildMcpServer(core, { id: "local-agent", manage: true, projects: "*" }).connect(serverSide);
    await client.connect(clientSide);
    expect((await client.listTools()).tools.map((tool) => tool.name)).not.toContain("create_github_issue");
    await client.close();
  });
});

describe("changing an existing GitHub issue from the chat", () => {
  const SECRET = "s3cret-value-123456";
  let writes: { method: string; args: unknown[] }[];
  let kind: { pullRequest: boolean; labels: string[]; state: "open" | "closed" };
  const write =
    (method: string) =>
    async (...args: unknown[]) => {
      writes.push({ method, args });
    };
  const host = {
    issueKind: async () => kind,
    commentOnIssue: write("commentOnIssue"),
    editIssue: write("editIssue"),
    labelIssue: write("labelIssue"),
    closeIssue: write("closeIssue"),
    reopenIssue: write("reopenIssue"),
  } as unknown as ChangeHost;

  const calls = (n: number) =>
    [
      () => core.commentGithubIssue("demo", { number: n, body: "Status." }, agent),
      () => core.editGithubIssue("demo", { number: n, body: "New text." }, agent),
      () => core.labelGithubIssue("demo", { number: n, add: ["planning"] }, agent),
      () => core.closeGithubIssue("demo", { number: n, reason: "completed" }, agent),
      () => core.reopenGithubIssue("demo", { number: n }, agent),
    ] as const;

  async function useHost(changeHost?: ChangeHost): Promise<void> {
    await shutdownCore(core);
    core = await createCore({ yardPath, worker: fakeWorker, handlers: [], ...(changeHost ? { changeHost } : {}) });
  }

  beforeEach(async () => {
    writes = [];
    kind = { pullRequest: false, labels: [], state: "open" };
    await useHost(host);
    await makeProject();
    await core.updateProject("demo", { repo: { path: repoPath, remote: "https://github.com/acme/demo" }, mode: { access: "act" } }, owner);
  });

  const issueEntries = async () => (await core.listActivity({ projectId: "demo" })).filter((entry) => entry.action.startsWith("issue."));

  it("comments, edits, labels, closes and reopens an issue of the project's repository, and records each with subject repo#n", async () => {
    expect(await core.commentGithubIssue("demo", { number: 5, body: "Plan updated." }, agent)).toEqual({ repo: "acme/demo", number: 5 });
    await core.editGithubIssue("demo", { number: 5, title: " New title ", body: "New body." }, agent);
    await core.labelGithubIssue("demo", { number: 5, add: ["planning", "human-needed"], remove: ["stale"] }, agent);
    await core.closeGithubIssue("demo", { number: 5, reason: "not planned", comment: "Not doing it." }, agent);
    kind.state = "closed";
    await core.reopenGithubIssue("demo", { number: 5, comment: "Back on." }, agent);
    expect(writes).toEqual([
      { method: "commentOnIssue", args: ["acme/demo", 5, "Plan updated."] },
      { method: "editIssue", args: ["acme/demo", 5, { title: "New title", body: "New body." }] },
      { method: "labelIssue", args: ["acme/demo", 5, { add: ["planning", "human-needed"], remove: ["stale"] }] },
      { method: "closeIssue", args: ["acme/demo", 5, "Not doing it.", "not planned"] },
      { method: "reopenIssue", args: ["acme/demo", 5, "Back on."] },
    ]);
    const entries = (await issueEntries()).reverse();
    expect(entries.map(({ action, subject, detail, actor }) => ({ action, subject, detail, actor }))).toEqual([
      { action: "issue.commented", subject: "acme/demo#5", detail: "comment: Plan updated.", actor: agent },
      { action: "issue.edited", subject: "acme/demo#5", detail: 'title set to "New title"; body changed', actor: agent },
      { action: "issue.labelled", subject: "acme/demo#5", detail: "added: planning, human-needed; removed: stale", actor: agent },
      { action: "issue.closed", subject: "acme/demo#5", detail: "closed as not planned, with a comment: Not doing it.", actor: agent },
      { action: "issue.reopened", subject: "acme/demo#5", detail: "reopened, with a comment: Back on.", actor: agent },
    ]);
  });

  it("refuses a pull request's number with invalid, and writes nothing", async () => {
    kind.pullRequest = true;
    for (const call of calls(7)) await expectCode(call(), "invalid");
    expect(writes).toEqual([]);
    expect(await issueEntries()).toEqual([]);
  });

  it("refuses removing an excluded label, in any case, with forbidden; adding one succeeds", async () => {
    await expectCode(core.labelGithubIssue("demo", { number: 5, remove: ["Human-Needed"] }, agent), "forbidden");
    await expect(core.labelGithubIssue("demo", { number: 5, add: ["planning"], remove: ["human-needed"] }, agent)).rejects.toThrow(/owner removes the label .* on GitHub/);
    await core.updateProject("demo", { signals: [{ kind: "github", ref: "acme/demo", excludeLabels: ["later"] }] }, owner);
    await expectCode(core.labelGithubIssue("demo", { number: 5, remove: [" LATER "] }, agent), "forbidden");
    expect(writes).toEqual([]);
    expect(await issueEntries()).toEqual([]);
    await core.labelGithubIssue("demo", { number: 5, add: ["later"], remove: ["human-needed"] }, agent);
    expect(writes).toEqual([{ method: "labelIssue", args: ["acme/demo", 5, { add: ["later"], remove: ["human-needed"] }] }]);
  });

  it("notes the work item made from an edited issue, with its id and status", async () => {
    const item = await core.createWorkItem(
      "demo",
      { title: "From GitHub", intent: "x", source: { type: "github-issue", repo: "Acme/Demo", number: 5, url: "https://github.com/acme/demo/issues/5", labels: [] } },
      system,
    );
    const edited = await core.editGithubIssue("demo", { number: 5, body: "Changed." }, agent);
    expect(edited.note).toContain(`work item ${item.id}, which is ${item.status}`);
    expect((await core.editGithubIssue("demo", { number: 6, body: "Changed." }, agent)).note).toBeUndefined();
  });

  it("is refused with forbidden in observe mode and conflict without a writing host, as create_github_issue is", async () => {
    await core.updateProject("demo", { mode: { access: "observe" } }, owner);
    for (const call of calls(5)) await expectCode(call(), "forbidden");
    await useHost();
    await core.updateProject("demo", { mode: { access: "act" } }, owner);
    for (const call of calls(5)) await expectCode(call(), "conflict");
    expect(writes).toEqual([]);
    expect(await issueEntries()).toEqual([]);
  });

  it("hides a project secret in comments and bodies before they reach the host", async () => {
    await core.updateProject("demo", { sandbox: { enabled: true, allowedDomains: [] } }, owner);
    await core.setSecret("demo", { name: "API_KEY", value: SECRET }, owner);
    await core.commentGithubIssue("demo", { number: 5, body: `token=${SECRET}` }, agent);
    await core.editGithubIssue("demo", { number: 5, title: `T ${SECRET}`, body: `body ${SECRET}` }, agent);
    await core.closeGithubIssue("demo", { number: 5, reason: "completed", comment: SECRET }, agent);
    expect(JSON.stringify(writes)).not.toContain(SECRET);
    expect(JSON.stringify(await issueEntries())).not.toContain(SECRET);
    expect(writes).toHaveLength(3);
  });

  it("refuses bad input with invalid, and an issue already in the asked state with conflict", async () => {
    await expectCode(core.commentGithubIssue("demo", { number: 5, body: " " }, agent), "invalid");
    await expectCode(core.commentGithubIssue("demo", { number: 0, body: "x" }, agent), "invalid");
    await expectCode(core.editGithubIssue("demo", { number: 5 }, agent), "invalid");
    await expectCode(core.labelGithubIssue("demo", { number: 5 }, agent), "invalid");
    await expectCode(core.labelGithubIssue("demo", { number: 5, add: ["a"], remove: ["A"] }, agent), "invalid");
    await expectCode(core.labelGithubIssue("demo", { number: 5, add: ["a,b"] }, agent), "invalid");
    await expectCode(core.closeGithubIssue("demo", { number: 5, reason: "wontfix" as "completed" }, agent), "invalid");
    await expectCode(core.reopenGithubIssue("demo", { number: 5 }, agent), "conflict");
    kind.state = "closed";
    await expectCode(core.closeGithubIssue("demo", { number: 5, reason: "completed" }, agent), "conflict");
    expect(writes).toEqual([]);
  });
});

describe("closing the issue of a dropped work item", () => {
  let closes: unknown[][];
  let failClose: boolean;
  const host = {
    closeIssue: async (...args: unknown[]) => {
      closes.push(args);
      if (failClose) throw new Error("gh: HTTP 502");
    },
  } as unknown as ChangeHost;
  const source: WorkSource = { type: "github-issue", repo: "acme/demo", number: 12, url: "https://github.com/acme/demo/issues/12", labels: [] };

  async function useHost(changeHost?: ChangeHost): Promise<void> {
    await shutdownCore(core);
    core = await createCore({ yardPath, worker: fakeWorker, handlers: [], ...(changeHost ? { changeHost } : {}) });
  }
  const entry = async (action: string) => (await core.listActivity({ projectId: "demo" })).find((a) => a.action === action);

  beforeEach(async () => {
    closes = [];
    failClose = false;
    await useHost(host);
    await makeProject();
  });

  it("closes the linked issue as not planned, with the reason, when asked", async () => {
    const work = await core.createWorkItem("demo", { title: "Fix", intent: "x", source }, owner);
    const dropped = await core.dropWorkItem("demo", work.id, { reason: "Not needed", closeIssue: true }, owner);
    expect(dropped.status).toBe("dropped");
    expect(closes).toEqual([["acme/demo", 12, "The work item was dropped in the Software Shipyard: Not needed", "not planned"]]);
    expect(await entry("work.issue-closed")).toMatchObject({ actor: owner, subject: work.id, detail: "acme/demo#12", ref: { type: "work", id: work.id } });
  });

  it("leaves the issue alone without the flag or with false", async () => {
    const one = await core.createWorkItem("demo", { title: "One", intent: "x", source }, owner);
    await core.dropWorkItem("demo", one.id, { reason: "No" }, owner);
    const two = await core.createWorkItem("demo", { title: "Two", intent: "x", source: { ...source, number: 13, url: "https://github.com/acme/demo/issues/13" } }, owner);
    await core.dropWorkItem("demo", two.id, { reason: "No", closeIssue: false }, owner);
    expect(closes).toEqual([]);
    expect(await entry("work.issue-closed")).toBeUndefined();
    expect(await entry("work.issue-left-open")).toBeUndefined();
  });

  it("still drops, and logs work.issue-left-open, when closing fails or there is no GitHub access", async () => {
    failClose = true;
    const work = await core.createWorkItem("demo", { title: "Fix", intent: "x", source }, owner);
    expect((await core.dropWorkItem("demo", work.id, { reason: "No", closeIssue: true }, owner)).status).toBe("dropped");
    expect((await core.getWorkItem("demo", work.id)).item.status).toBe("dropped");
    expect((await entry("work.issue-left-open"))?.detail).toBe("acme/demo#12: gh: HTTP 502");

    await useHost(undefined);
    const other = await core.createWorkItem("demo", { title: "Other", intent: "x", source: { ...source, number: 14, url: "https://github.com/acme/demo/issues/14" } }, owner);
    expect((await core.dropWorkItem("demo", other.id, { reason: "No", closeIssue: true }, owner)).status).toBe("dropped");
    expect((await entry("work.issue-left-open"))?.detail).toBe("acme/demo#14: the shipyard has no GitHub access to close it");
  });

  it("does nothing for an item with no linked issue", async () => {
    const work = await core.createWorkItem("demo", { title: "Plain", intent: "x" }, owner);
    await core.dropWorkItem("demo", work.id, { reason: "No", closeIssue: true }, owner);
    expect(closes).toEqual([]);
    expect(await entry("work.issue-left-open")).toBeUndefined();
  });
});

describe("reading the project's GitHub repository for the chat", () => {
  const SECRET = "s3cret-value-123456";
  const run = (failedLog: string): GithubRunDetail => ({
    id: "42",
    workflow: "CI",
    title: "Fix it",
    branch: "main",
    event: "push",
    status: "completed",
    conclusion: "failure",
    commit: "a".repeat(40),
    createdAt: "2026-12-01T00:00:00Z",
    url: "https://github.com/acme/demo/actions/runs/42",
    jobs: [],
    failedLog,
  });
  const commit = (n: number) => ({ sha: String(n).padStart(40, "0"), message: `Commit ${n}`, author: "ada", date: "2026-12-01T00:00:00Z", url: "" });
  let log: string;
  const asked: { repo: string; limit?: number }[] = [];
  const reader: GithubReader = {
    listPullRequests: async () => [],
    getPullRequest: async () => {
      throw new Error("unused");
    },
    listRuns: async () => [],
    getRun: async () => run(log),
    listIssues: async () => [],
    // GitHub gives as many as asked for, out of 80.
    listCommits: async (repo, input) => (asked.push({ repo, limit: input.limit }), Array.from({ length: Math.min(input.limit, 80) }, (_, i) => commit(i))),
  };

  beforeEach(async () => {
    log = "";
    asked.length = 0;
    await shutdownCore(core);
    core = await createCore({ yardPath, worker: fakeWorker, handlers: [], githubReader: reader });
    await makeProject();
  });

  it("refuses a project whose repo.remote is not on GitHub, through every chat tool", async () => {
    await core.updateProject("demo", { repo: { path: repoPath, remote: "https://gitlab.com/acme/demo" } }, owner);
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    await buildMcpServer(core, { id: "chat", manage: true, projects: ["demo"] }, { githubIssues: true }).connect(serverSide);
    const client = new Client({ name: "t", version: "0" });
    await client.connect(clientSide);
    try {
      for (const [name, args] of [
        ["list_pull_requests", {}],
        ["get_pull_request", { number: 1 }],
        ["list_ci_runs", {}],
        ["get_ci_run", { runId: "42" }],
        ["list_issues", {}],
        ["list_commits", {}],
      ] as const) {
        const result = await client.callTool({ name, arguments: { projectId: "demo", ...args } });
        expect(result.isError, name).toBe(true);
        expect((result.content as { text: string }[])[0]!.text, name).toMatch(/has no GitHub repository/);
      }
    } finally {
      await client.close();
    }
  });

  it("works in observe mode, says what it is, and records no activity and no yard commit", async () => {
    await core.updateProject("demo", { repo: { path: repoPath, remote: "https://github.com/acme/demo" } }, owner);
    expect((await core.getProject("demo")).mode.access).toBe("observe");
    const [activity, commits] = [activityCount(), commitCount()];
    const result = await core.readGithub("demo", { tool: "list_commits", limit: 2 }, agent);
    expect(result.source).toMatch(/^GitHub, read at \d{4}-\d\d-\d\dT[^;]+; not shipyard memory$/);
    expect(asked).toEqual([{ repo: "acme/demo", limit: 3 }]);
    expect(activityCount()).toBe(activity);
    expect(commitCount()).toBe(commits);
  });

  it("hides a project secret in a failed CI log", async () => {
    await core.updateProject("demo", { repo: { path: repoPath, remote: "https://github.com/acme/demo" } }, owner);
    await core.updateProject("demo", { sandbox: { enabled: true, allowedDomains: [] } }, owner);
    await core.setSecret("demo", { name: "API_KEY", value: SECRET }, owner);
    log = `step 3 failed: token=${SECRET} rejected`;
    const result = await core.readGithub("demo", { tool: "get_ci_run", runId: "42" }, agent);
    expect((result.data as GithubRunDetail).failedLog).toBe("step 3 failed: token=[secret API_KEY] rejected");
    expect(JSON.stringify(result)).not.toContain(SECRET);
  });

  it("cuts a list longer than its maximum and a log longer than 4000 characters, and names what it cut", async () => {
    await core.updateProject("demo", { repo: { path: repoPath, remote: "https://github.com/acme/demo" } }, owner);
    const commits = await core.readGithub("demo", { tool: "list_commits", limit: 50 }, agent);
    expect(commits.data).toHaveLength(50);
    expect(commits.truncated).toEqual(["commits"]);
    const few = await core.readGithub("demo", { tool: "list_commits" }, agent);
    expect(few.data).toHaveLength(20);
    await expectCode(core.readGithub("demo", { tool: "list_commits", limit: 51 }, agent), "invalid");

    await core.updateProject("demo", { sandbox: { enabled: true, allowedDomains: [] } }, owner);
    await core.setSecret("demo", { name: "API_KEY", value: SECRET }, owner);
    // The secret straddles the cut: it is hidden before cutting, so no part of it is left.
    log = `${"x".repeat(5000)}${SECRET}${"y".repeat(3990)}`;
    const result = await core.readGithub("demo", { tool: "get_ci_run", runId: "42" }, agent);
    const failedLog = (result.data as GithubRunDetail).failedLog!;
    expect(failedLog).toHaveLength(4000);
    expect(failedLog.endsWith("y".repeat(3990))).toBe(true);
    expect(failedLog).not.toContain(SECRET.slice(-8));
    expect(result.truncated).toEqual(["failedLog"]);
    const short = await core.readGithub("demo", { tool: "list_ci_runs" }, agent);
    expect(short.truncated).toEqual([]);
  });
});

describe("areas at their starting tier 0", () => {
  const policy = {
    codeAreas: [
      { id: "core", name: "Core", paths: ["src/core"], description: "", tierInEffect: 0 },
      { id: "vault", name: "Vault", paths: ["secrets"], description: "", tierInEffect: 0 },
      { id: "web", name: "Web", paths: ["web"], description: "", tierInEffect: 1 },
    ],
  } as unknown as Policy;
  const tierItem = (areaId: string, status: QueueItem["status"]) =>
    ({ kind: "tier", status, payload: { target: { type: "code", areaId }, from: 0, to: 0 } }) as unknown as QueueItem;

  it("are the tier 0 areas with no accepted tier item targeting them", () => {
    expect(startingTierAreaIds(policy, [])).toEqual(["core", "vault"]);
    expect(startingTierAreaIds(policy, [tierItem("vault", "accepted"), tierItem("core", "pending"), tierItem("core", "rejected")])).toEqual(["core"]);
  });

  it("a write refusal names the area, and points to the policy pass only for a starting area", () => {
    expect(writeRefusal(policy, "web/a.ts", ["core"])).toBeUndefined();
    expect(writeRefusal(policy, "nowhere.ts", ["core"])).toBeUndefined();
    const starting = writeRefusal(policy, "src/core/x.ts", ["core"]);
    expect(starting).toContain('the area "Core" (core), which is tier 0');
    expect(starting).toContain("policy pass");
    const chosen = writeRefusal(policy, "secrets/k.txt", ["core"]);
    expect(chosen).toContain('"Vault" (vault)');
    expect(chosen).not.toContain("policy pass");
  });

  it("a refused change lists each area with its paths", () => {
    const text = tierZeroDetail(
      policy,
      [
        { path: "src/core/a.ts", areaId: "core" },
        { path: "secrets/k.txt", areaId: "vault" },
        { path: "src/core/b.ts", areaId: "core" },
      ],
      ["core"],
    );
    expect(text).toMatch(/^"Core" \(core\): src\/core\/a\.ts, src\/core\/b\.ts; "Vault" \(vault\): secrets\/k\.txt\. "Core" is still at the starting tier 0/);
    expect(text).toContain("policy pass");
  });
});

describe("the no-code rule", () => {
  it("matches only root README, licence and copying files, git's own files, and .git/", () => {
    for (const file of ["README.md", "README", "LICENSE", "LICENCE.txt", "COPYING", ".gitignore", ".gitattributes", ".git/config"]) {
      expect(isNoCodePath(file), file).toBe(true);
    }
    for (const file of ["src/README.md", "readme.md", "index.js", "docs/LICENSE", "package.json", ".github/workflows/ci.yml"]) {
      expect(isNoCodePath(file), file).toBe(false);
    }
  });
});

describe("the policy pass following the map pass", () => {
  const areaInput = (id: string) => ({ kind: "area" as const, title: id, body: "b", payload: { id, name: id, paths: [`src/${id}`], description: "" } });
  let policyRuns: JobContext[];

  beforeEach(async () => {
    await makeProject();
    policyRuns = [];
    run = async (ctx) => {
      if (ctx.job.type === "relearn-map") {
        await ctx.propose(areaInput("billing"));
        await ctx.propose(areaInput("auth"));
        await ctx.propose({ kind: "system-map", title: "Backend", body: "b" });
        return { summary: "mapped" };
      }
      if (ctx.job.type === "relearn-policy") policyRuns.push(ctx);
      return { summary: "done" };
    };
  });

  async function mapPass(params?: Record<string, unknown>): Promise<{ job: Job; areas: QueueItem[] }> {
    const job = await waitForJob((await core.startJob({ projectId: "demo", type: "relearn-map", budgetUsd: 1, ...(params ? { params } : {}) }, owner)).id);
    const items = await Promise.all(job.itemIds.map((id) => core.getQueueItem("demo", id)));
    return { job, areas: items.filter((item) => item.kind === "area") };
  }

  async function policyJobs(): Promise<Job[]> {
    return (await core.listJobs({ projectId: "demo" })).filter((job) => job.type === "relearn-policy");
  }

  async function settle(): Promise<Job[]> {
    for (let i = 0; i < 50; i++) await new Promise((resolve) => setTimeout(resolve, 10));
    const jobs = await policyJobs();
    for (const job of jobs) await waitForJob(job.id);
    return policyJobs();
  }

  it("starts one policy pass with the stored budget once the last area is decided, by automation, naming the map pass", async () => {
    const { job, areas } = await mapPass({ thenPolicy: { budgetUsd: 3 } });
    expect(job.params).toBeUndefined();
    expect(job.chain).toEqual({ budgetUsd: 3, state: "pending" });
    await core.decideQueueItem("demo", areas[0]!.id, { decision: "accept" }, owner);
    expect(await settle()).toHaveLength(0);
    await core.decideQueueItem("demo", areas[1]!.id, { decision: "reject" }, owner);
    const [started, ...more] = await settle();
    expect(more).toHaveLength(0);
    expect(started).toMatchObject({ budgetUsd: 3, startedBy: { kind: "system", id: "automation", via: "job" }, params: { followsJobId: job.id } });
    expect(policyRuns).toHaveLength(1);
    expect((await core.getJob(job.id)).chain).toEqual({ budgetUsd: 3, state: "started", policyJobId: started!.id });
    const entry = (await core.listActivity({ projectId: "demo" })).find((one) => one.action === "job.started" && one.subject === started!.id);
    expect(entry?.detail).toContain(job.id);
    expect(entry?.actor).toEqual({ kind: "system", id: "automation", via: "job" });

    // Later decisions start nothing more.
    const again = await core.propose("demo", { ...areaInput("search"), jobId: job.id }, system);
    await core.decideQueueItem("demo", again.id, { decision: "accept" }, owner);
    expect(await settle()).toHaveLength(1);
  });

  it("starts nothing for a map pass without thenPolicy", async () => {
    const { job, areas } = await mapPass();
    expect(job.chain).toBeUndefined();
    for (const area of areas) await core.decideQueueItem("demo", area.id, { decision: "accept" }, owner);
    expect(await settle()).toHaveLength(0);
  });

  it("starts nothing when every area was rejected and the policy has no area, and says why", async () => {
    const { job, areas } = await mapPass({ thenPolicy: { budgetUsd: 2 } });
    for (const area of areas) await core.decideQueueItem("demo", area.id, { decision: "reject" }, owner);
    expect(await settle()).toHaveLength(0);
    expect((await core.getJob(job.id)).chain).toMatchObject({ state: "skipped", reason: expect.stringContaining("no confirmed code area") });
    const skipped = (await core.listActivity({ projectId: "demo" })).find((one) => one.action === "automation.skipped");
    expect(skipped).toMatchObject({ subject: job.id, detail: expect.stringContaining("no confirmed code area") });
  });

  it("never chains after a failed map pass, or one that proposed no area", async () => {
    run = async () => {
      throw new Error("boom");
    };
    const failed = await mapPass({ thenPolicy: { budgetUsd: 2 } });
    expect(failed.job.chain).toMatchObject({ state: "skipped", reason: "the map pass failed" });
    run = async () => ({ summary: "nothing" });
    const empty = await mapPass({ thenPolicy: { budgetUsd: 2 } });
    expect(empty.job.chain).toMatchObject({ state: "skipped", reason: "the map pass proposed no code area" });
    expect(await settle()).toHaveLength(0);
  });

  it("refuses thenPolicy from an agent through MCP, on other job types and with a bad budget", async () => {
    await expectCode(core.startJob({ projectId: "demo", type: "relearn-map", budgetUsd: 1, params: { thenPolicy: { budgetUsd: 2 } } }, agent), "forbidden");
    await expectCode(core.startJob({ projectId: "demo", type: "relearn-policy", budgetUsd: 1, params: { thenPolicy: { budgetUsd: 2 } } }, owner), "invalid");
    for (const budgetUsd of [0, -1, "2", Number.NaN]) {
      await expectCode(core.startJob({ projectId: "demo", type: "relearn-map", budgetUsd: 1, params: { thenPolicy: { budgetUsd } } }, owner), "invalid");
    }
    expect(await core.listJobs({ projectId: "demo" })).toHaveLength(0);
    expect(fs.existsSync(path.join(yardPath, ".state/chains/demo.json"))).toBe(false);
  });

  it("starts nothing after the owner cancels the chain, and shows it cancelled", async () => {
    const { job, areas } = await mapPass({ thenPolicy: { budgetUsd: 2 } });
    await expectCode(core.cancelChain(job.id, agent), "forbidden");
    expect((await core.cancelChain(job.id, owner)).chain).toEqual({ budgetUsd: 2, state: "cancelled" });
    for (const area of areas) await core.decideQueueItem("demo", area.id, { decision: "accept" }, owner);
    expect(await settle()).toHaveLength(0);
    expect((await core.getJob(job.id)).chain).toEqual({ budgetUsd: 2, state: "cancelled" });
    await expectCode(core.cancelChain(job.id, owner), "conflict");
    expect((await core.listActivity({ projectId: "demo" })).some((one) => one.action === "automation.cancelled" && one.subject === job.id)).toBe(true);
  });

  it("skips the chain when a policy pass is already running", async () => {
    const { job, areas } = await mapPass({ thenPolicy: { budgetUsd: 2 } });
    await core.decideQueueItem("demo", areas[0]!.id, { decision: "accept" }, owner);
    await core.updateProject("demo", { concurrency: 2 }, owner);
    let release!: () => void;
    run = async () => {
      await new Promise<void>((resolve) => (release = resolve));
      return { summary: "done" };
    };
    const running = await core.startJob({ projectId: "demo", type: "relearn-policy", budgetUsd: 1 }, owner);
    await core.decideQueueItem("demo", areas[1]!.id, { decision: "accept" }, owner);
    expect((await core.getJob(job.id)).chain).toMatchObject({ state: "skipped", reason: expect.stringContaining(running.id) });
    while (!release) await new Promise((resolve) => setTimeout(resolve, 5));
    release();
    expect(await settle()).toHaveLength(1);
  });

  it("waits for a free slot at the job limit, and starts once after a new core loads the yard", async () => {
    const { job, areas } = await mapPass({ thenPolicy: { budgetUsd: 2 } });
    await core.decideQueueItem("demo", areas[0]!.id, { decision: "accept" }, owner);
    let release!: () => void;
    const mapRun = run;
    run = async (ctx) => {
      if (ctx.job.type !== "intake") return mapRun(ctx);
      await new Promise<void>((resolve) => (release = resolve));
      return { summary: "done" };
    };
    await core.startJob({ projectId: "demo", type: "intake" }, owner);
    await core.decideQueueItem("demo", areas[1]!.id, { decision: "accept" }, owner);
    expect(await settle()).toHaveLength(0);
    expect((await core.getJob(job.id)).chain).toEqual({ budgetUsd: 2, state: "due" });
    expect((await core.listActivity({ projectId: "demo" })).some((one) => one.action === "automation.waiting" && one.subject === job.id)).toBe(true);

    // A new core over the same yard: the blocked job counts as interrupted, the slot is free and the chain fires.
    const first = core;
    core = await open();
    const [started, ...more] = await settle();
    expect(more).toHaveLength(0);
    expect(started).toMatchObject({ status: "succeeded", budgetUsd: 2, params: { followsJobId: job.id } });
    while (!release) await new Promise((resolve) => setTimeout(resolve, 5));
    release();
    await shutdownCore(first);
    expect(await policyJobs()).toHaveLength(1);
  });

  it("starts the waiting policy pass when the slot frees", async () => {
    const { job, areas } = await mapPass({ thenPolicy: { budgetUsd: 2 } });
    let release!: () => void;
    const mapRun = run;
    run = async (ctx) => {
      if (ctx.job.type !== "intake") return mapRun(ctx);
      await new Promise<void>((resolve) => (release = resolve));
      return { summary: "done" };
    };
    await core.startJob({ projectId: "demo", type: "intake" }, owner);
    for (const area of areas) await core.decideQueueItem("demo", area.id, { decision: "accept" }, owner);
    expect(await settle()).toHaveLength(0);
    while (!release) await new Promise((resolve) => setTimeout(resolve, 5));
    release();
    const [started, ...more] = await settle();
    expect(more).toHaveLength(0);
    expect(started).toMatchObject({ status: "succeeded", params: { followsJobId: job.id } });
  });
});

describe("the scheduled default-branch watch", () => {
  const MINUTE = 60_000;
  const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
  let clock: number;
  let listed: GithubRun[];
  let details: Map<string, GithubRunDetail>;
  let reads: string[];
  const reader: GithubReader = {
    listRuns: async (_repo, input) => (reads.push(`list ${input.branch}`), structuredClone(listed)),
    getRun: async (_repo, runId) => (reads.push(`get ${runId}`), structuredClone(details.get(runId)!)),
    listPullRequests: async () => {
      throw new Error("not read by the watch");
    },
    getPullRequest: async () => {
      throw new Error("not read by the watch");
    },
    listIssues: async () => {
      throw new Error("not read by the watch");
    },
    listCommits: async () => {
      throw new Error("not read by the watch");
    },
  };
  const timeoutLog = (test: string) => `check (Node 26)\tRun the tests\t FAIL  ${test.replace(/:\d+$/, "")} > slow\nTestTimeoutError: Test timed out in 5000ms.\n ❯ ${test}:3`;
  const commitOf = (n: number) => n.toString(16).padStart(40, "c");

  /** A finished run of `commit` on main, now; `failed` names the matrix jobs that failed. Returns its address. */
  function finish(id: string, commit: string, failed: ("22" | "26")[], log = ""): string {
    const url = `https://github.com/acme/demo/actions/runs/${id}`;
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
    listed = [...listed.filter((entry) => entry.id !== id), run];
    const jobs = (["22", "26"] as const).map((node) => ({
      name: `check (Node ${node})`,
      status: "completed",
      conclusion: failed.includes(node) ? "failure" : "success",
      startedAt: run.createdAt,
      completedAt: run.createdAt,
      url: `${url}/job/${node}`,
      steps: [],
    }));
    details.set(id, { ...run, jobs, ...(failed.length ? { failedLog: log } : {}) });
    return url;
  }

  async function onGithub(id: string, automation: { watchDefaultBranch: boolean; flakyRepeats?: number }): Promise<void> {
    if (!(await core.listProjects()).some((project) => project.id === id)) await makeProject(id);
    await core.updateProject(id, { repo: { path: repoPath, remote: `https://github.com/acme/${id}`, defaultBranch: "main" }, automation }, owner);
  }

  const watchOn = (id = "demo", everyMinutes = 5) => core.updateProject(id, { schedule: { watch: { enabled: true, everyMinutes } } }, owner);

  beforeEach(async () => {
    await shutdownCore(core);
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    clock = Date.UTC(2026, 0, 1);
    listed = [];
    details = new Map();
    reads = [];
    core = await createCore({ yardPath, worker: fakeWorker, handlers: [], githubReader: reader, now: () => new Date(clock) });
    await onGithub("demo", { watchDefaultBranch: true });
  });

  afterEach(async () => {
    await shutdownCore(core);
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  /** Moves the clock and the schedule's timer on by `minutes`, one tick a minute: at an interval of 5, exactly one turn falls. */
  async function turn(minutes = 5): Promise<void> {
    for (let i = 0; i < minutes; i++) {
      clock += MINUTE;
      await vi.advanceTimersByTimeAsync(MINUTE);
    }
  }

  async function until(done: () => Promise<boolean> | boolean): Promise<void> {
    for (let i = 0; i < 300 && !(await done()); i++) await sleep(10);
    expect(await done()).toBe(true);
  }

  const activity = async (action: string) => (await core.listActivity({ projectId: "demo", limit: 500 })).filter((entry) => entry.action === action);
  const watches = (id = "demo") => core.listCiWatches(id);
  const yardLog = () => execFileSync("git", ["log", "--format=%s"], { cwd: yardPath }).toString().split("\n");
  /** A watch record written as the after-merge watch would. */
  function seed(watch: Record<string, unknown>): void {
    const file = path.join(yardPath, "projects", "demo", "ci-watch", `${watch.commit as string}.yaml`);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, stringifyYaml({ projectId: "demo", mergedAt: new Date(clock - MINUTE).toISOString(), ...watch }));
  }

  it("only the owner in the web app sets schedule.watch, at a whole number of minutes, at least 5, keeping the intake schedule", async () => {
    const schedule = { watch: { enabled: true, everyMinutes: 30 } };
    for (const actor of [agent, system, { kind: "system", id: "scheduler", via: "job" } as Actor]) {
      await expectCode(core.updateProject("demo", { schedule }, actor), "forbidden");
    }
    for (const everyMinutes of [4, 0, 7.5, "30"]) {
      await expectCode(core.updateProject("demo", { schedule: { watch: { enabled: true, everyMinutes: everyMinutes as never } } }, owner), "invalid");
    }
    await expectCode(core.updateProject("demo", { schedule: { watch: { enabled: true } } as never }, owner), "invalid");
    await expectCode(core.updateProject("demo", { schedule: { recheckAreas: { enabled: false, everyMinutes: 60 } } as never }, owner), "invalid");
    expect((await core.getProject("demo")).schedule).toBeUndefined();
    await core.updateProject("demo", { schedule: { intake: { enabled: true, everyMinutes: 15 } } }, owner);
    expect((await core.updateProject("demo", { schedule }, owner)).schedule).toEqual({ intake: { enabled: true, everyMinutes: 15 }, ...schedule });
  });

  it("with schedule.watch absent or off, a tick reads no CI runs and records nothing", async () => {
    await onGithub("off", { watchDefaultBranch: true });
    await core.updateProject("off", { schedule: { watch: { enabled: false, everyMinutes: 5 } } }, owner);
    finish("1", commitOf(1), ["26"], timeoutLog("test/a.test.ts:1"));
    const commits = commitCount();
    await turn(10);
    await sleep(300);
    expect(reads).toEqual([]);
    expect(await watches()).toEqual([]);
    expect(await watches("off")).toEqual([]);
    expect(commitCount()).toBe(commits);
    expect((await core.listActivity()).filter((entry) => entry.action.startsWith("ci-watch.") || entry.action.startsWith("schedule."))).toEqual([]);
  });

  it("with schedule.watch on but the watch automation off, a tick reads no CI runs", async () => {
    await core.updateProject("demo", { automation: { watchDefaultBranch: false } }, owner);
    await watchOn();
    finish("1", commitOf(1), ["26"], timeoutLog("test/a.test.ts:1"));
    await turn(10);
    await sleep(300);
    expect(reads).toEqual([]);
    expect(await watches()).toEqual([]);
    // The setting is kept.
    expect((await core.getProject("demo")).schedule).toEqual({ watch: { enabled: true, everyMinutes: 5 } });
  });

  it("classifies, stores and logs a red run on a commit the shipyard did not merge, and records a green run too", async () => {
    await core.updateProject("demo", { sandbox: { enabled: true, allowedDomains: [] } }, owner);
    await core.setSecret("demo", { name: "CI_TOKEN", value: "s3cr3t-token-value" }, owner);
    await watchOn();
    const commit = commitOf(1);
    const redAt = new Date(clock).toISOString();
    const url = finish("1", commit, ["26"], `${timeoutLog("test/core.concurrency.test.ts:442")}\ntoken s3cr3t-token-value`);
    finish("2", commitOf(2), []);
    const consistent = ["22", "26"].map((node) => `check (Node ${node})\tRun\tAssertionError: expected 'bye' to be 'hello'\n ❯ test/greet.test.ts:3:5`).join("\n");
    finish("3", commitOf(3), ["22", "26"], consistent);
    await turn();
    await until(() => yardLog().includes("ci-watch demo (schedule.watch)"));
    expect(reads).toEqual(["list main", "get 1", "get 3"]);
    const [red] = (await activity("ci-watch.red")).filter((entry) => entry.subject === commit);
    expect(red).toMatchObject({ actor: { kind: "system", id: "ci-watch" }, subject: commit, ref: { type: "project", id: "demo" } });
    expect(red!.detail).toContain(`likely flaky (TestTimeoutError@5000ms): ${url} on ${commit.slice(0, 12)}`);
    const stored = await watches();
    const record = stored.find((watch) => watch.commit === commit)!;
    expect(record).toMatchObject({ projectId: "demo", commit, mergedAt: redAt, runs: [{ id: "1", url, class: "flaky", failedJobs: ["check (Node 26)"], signature: { key: "TestTimeoutError@5000ms" } }] });
    expect(record.workItemId).toBeUndefined();
    expect(record.finishedAt).toBeDefined();
    expect(record.greenAt).toBeUndefined();
    expect(stored.find((watch) => watch.commit === commitOf(2))!.runs).toMatchObject([{ id: "2", conclusion: "success" }]);
    expect(stored.find((watch) => watch.commit === commitOf(2))!.runs[0]!.class).toBeUndefined();
    // A consistent failure is never "broken" here: no incident is opened.
    expect(stored.find((watch) => watch.commit === commitOf(3))!.runs).toMatchObject([{ id: "3", class: "unknown" }]);
    expect((await core.listWorkItems("demo")).filter((item) => item.source.type === "ci-watch")).toEqual([]);
    expect(JSON.stringify(await core.listActivity({ projectId: "demo", limit: 500 }))).not.toContain("s3cr3t-token-value");
  });

  it("skips a turn with no new finished run, noting it in the server log only", async () => {
    const info = vi.spyOn(console, "info").mockImplementation(() => undefined);
    await watchOn();
    finish("1", commitOf(1), []);
    await turn();
    await until(() => yardLog().includes("ci-watch demo (schedule.watch)"));
    // Still running, or seen already: nothing new.
    listed.push({ ...listed[0]!, id: "3", status: "in_progress", conclusion: "" });
    const [commits, lines] = [commitCount(), activityCount()];
    await turn();
    await until(() => info.mock.calls.length > 0);
    expect(info.mock.calls[0]![0]).toBe("shipyard: the default-branch watch of demo skipped its turn (schedule.watch, every 5 minutes): no new finished run");
    expect(reads).toEqual(["list main", "list main"]);
    expect([commitCount(), activityCount()]).toEqual([commits, lines]);
    expect(await activity("schedule.skipped")).toEqual([]);
  });

  it("skips a turn while a work item the watch created is still new, and logs schedule.skipped naming it", async () => {
    await onGithub("demo", { watchDefaultBranch: true, flakyRepeats: 1 });
    await watchOn();
    finish("1", commitOf(1), ["26"], timeoutLog("test/a.test.ts:1"));
    await turn();
    await until(async () => (await core.listWorkItems("demo")).some((item) => item.source.type === "ci-watch"));
    const [improvement] = (await core.listWorkItems("demo")).filter((item) => item.source.type === "ci-watch");
    expect(improvement).toMatchObject({ status: "new", source: { kind: "flaky" } });
    finish("2", commitOf(2), ["22"], timeoutLog("test/a.test.ts:1"));
    const before = reads.length;
    await turn();
    await until(async () => (await activity("schedule.skipped")).length > 0);
    const [skipped] = await activity("schedule.skipped");
    expect(skipped).toMatchObject({ actor: { kind: "system", id: "scheduler" }, subject: "demo", ref: { type: "project", id: "demo" } });
    expect(skipped!.detail).toBe(`the default-branch watch did not run (schedule.watch, every 5 minutes): proposals from the previous watch are undecided: work item ${improvement!.id}`);
    expect(reads.length).toBe(before);
    expect((await watches()).map((watch) => watch.commit)).toEqual([commitOf(1)]);
  });

  it("skips a turn while the watch's hotspot is pending, and logs schedule.skipped naming it", async () => {
    await onGithub("demo", { watchDefaultBranch: true, flakyRepeats: 1 });
    const area = await core.propose("demo", { kind: "area", title: "Run", body: "", payload: { id: "run", name: "Run loop", paths: ["src/run"], description: "" } }, system);
    await core.decideQueueItem("demo", area.id, { decision: "accept" }, owner);
    await watchOn();
    finish("1", commitOf(1), ["26"], timeoutLog("test/a.test.ts:1"));
    await turn();
    await until(async () => (await core.listQueue({ projectId: "demo" })).some((item) => item.kind === "hotspot"));
    const hotspot = (await core.listQueue({ projectId: "demo" })).find((item) => item.kind === "hotspot")!;
    expect(hotspot).toMatchObject({ status: "pending", areaId: "run" });
    // The improvement work item is decided; the hotspot alone still holds the watch back.
    for (const item of (await core.listWorkItems("demo")).filter((work) => work.source.type === "ci-watch")) {
      await core.dropWorkItem("demo", item.id, { reason: "not now" }, owner);
    }
    finish("2", commitOf(2), ["22"], timeoutLog("test/a.test.ts:1"));
    const before = reads.length;
    await turn();
    await until(async () => (await activity("schedule.skipped")).length > 0);
    expect((await activity("schedule.skipped"))[0]!.detail).toBe(
      `the default-branch watch did not run (schedule.watch, every 5 minutes): proposals from the previous watch are undecided: hotspot ${hotspot.id}`,
    );
    expect(reads.length).toBe(before);
  });

  it("does not record again a run the after-merge watch recorded, nor a run of a commit whose after-merge watch is open", async () => {
    await watchOn();
    const recorded = commitOf(1);
    const red = { id: "1", url: "u1", workflow: "CI", commit: recorded, at: new Date(clock).toISOString(), conclusion: "failure", failedJobs: ["check (Node 26)"], class: "flaky", evidence: [] };
    seed({ workItemId: "w-merged", commit: recorded, runs: [red], finishedAt: new Date(clock).toISOString() });
    finish("1", recorded, ["26"], timeoutLog("test/a.test.ts:1"));
    const open = commitOf(2);
    seed({ workItemId: "w-open", commit: open, runs: [] });
    finish("2", open, ["26"], timeoutLog("test/b.test.ts:1"));
    await turn();
    await until(async () => (await watches()).every((watch) => watch.finishedAt !== undefined));
    await sleep(200);
    expect(reads).not.toContain("get 1");
    // Run 2 is the after-merge watch's alone: recorded once, against its work item.
    expect((await activity("ci-watch.red")).map((entry) => entry.subject)).toEqual(["w-open"]);
    const stored = await watches();
    expect(stored.find((watch) => watch.commit === recorded)!.runs).toEqual([red]);
    expect(stored.find((watch) => watch.commit === open)).toMatchObject({ workItemId: "w-open", runs: [{ id: "2" }] });
  });

  it("a run the scheduled watch recorded is not recorded again by the after-merge watch", async () => {
    await watchOn();
    const commit = commitOf(1);
    finish("1", commit, ["26"], timeoutLog("test/a.test.ts:1"));
    await turn();
    await until(async () => (await activity("ci-watch.red")).length === 1);
    // A merge's watch opens: the after-merge watch now reads every tick, and run 1 is still listed.
    seed({ workItemId: "w-open", commit: commitOf(2), runs: [] });
    finish("2", commitOf(2), []);
    await turn();
    await until(async () => (await watches()).every((watch) => watch.finishedAt !== undefined));
    await sleep(200);
    expect(reads.filter((read) => read === "get 1")).toHaveLength(1);
    expect((await activity("ci-watch.red")).map((entry) => entry.subject)).toEqual([commit]);
    expect((await watches()).find((watch) => watch.commit === commit)!.runs.map((run) => run.id)).toEqual(["1"]);
  });
});

describe("the scheduled area recheck", () => {
  const MINUTE = 60_000;
  const DAY = 1440 * MINUTE;
  const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
  let clock: number;
  let workerCalls: number;
  const recheckWorker = createFakeWorker(() => {
    workerCalls++;
    return { output: { changes: [{ action: "edit", id: "chat", paths: ["src/jobs/chat.ts", "test/jobs.chat.test.ts"], reason: "The chat job.", evidence: [] }] } };
  });

  /** One tick a day later: with an interval of one day, exactly one turn falls in it. */
  async function nextDay(): Promise<void> {
    clock += DAY;
    await vi.advanceTimersByTimeAsync(MINUTE);
  }

  async function until(done: () => Promise<boolean> | boolean): Promise<void> {
    for (let i = 0; i < 300 && !(await done()); i++) await sleep(10);
    expect(await done()).toBe(true);
  }

  const activity = async (action: string) => (await core.listActivity({ projectId: "demo", limit: 500 })).filter((entry) => entry.action === action);
  const recheckJobs = async () => (await core.listJobs({ projectId: "demo" })).filter((job) => job.type === "recheck-areas");

  beforeEach(async () => {
    await shutdownCore(core);
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    clock = Date.UTC(2026, 0, 1);
    workerCalls = 0;
    for (const file of ["src/jobs/chat.ts", "test/jobs.chat.test.ts"]) {
      fs.mkdirSync(path.dirname(path.join(repoPath, file)), { recursive: true });
      fs.writeFileSync(path.join(repoPath, file), "x\n");
    }
    const git = (...args: string[]) => execFileSync("git", ["-C", repoPath, "-c", "user.name=t", "-c", "user.email=t@localhost", ...args]);
    git("init", "-q");
    git("add", ".");
    git("commit", "-q", "-m", "first");
    core = await createCore({ yardPath, worker: recheckWorker, handlers: [recheckAreasHandler], now: () => new Date(clock) });
    await makeProject();
    for (const [id, paths] of [["jobs", ["src/jobs/**"]], ["chat", ["test/jobs.chat.test.ts"]]] as const) {
      const item = await core.propose("demo", { kind: "area", title: id, body: "", payload: { id, name: id, paths: [...paths], description: "" } }, system);
      await core.decideQueueItem("demo", item.id, { decision: "accept" }, owner);
    }
  });

  afterEach(async () => {
    await shutdownCore(core);
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("only the owner in the web app sets schedule.recheckAreas, in whole days with a budget", async () => {
    const recheckAreas = { enabled: true, everyDays: 7, budgetUsd: 5 };
    for (const actor of [agent, system, { kind: "system", id: "scheduler", via: "job" } as Actor]) {
      await expectCode(core.updateProject("demo", { schedule: { recheckAreas } }, actor), "forbidden");
    }
    for (const bad of [
      { enabled: true, everyDays: 0, budgetUsd: 5 },
      { enabled: true, everyDays: 1.5, budgetUsd: 5 },
      { enabled: true, everyDays: 7, budgetUsd: 0 },
      { enabled: true, everyDays: 7 },
      { enabled: "yes", everyDays: 7, budgetUsd: 5 },
      { enabled: true, everyDays: 7, budgetUsd: 5, everyMinutes: 5 },
    ]) {
      await expectCode(core.updateProject("demo", { schedule: { recheckAreas: bad as never } }, owner), "invalid");
    }
    expect((await core.getProject("demo")).schedule).toBeUndefined();
    expect((await core.updateProject("demo", { schedule: { recheckAreas } }, owner)).schedule).toEqual({ recheckAreas });
  });

  it("skips a turn while the previous run's area items are pending, naming them, and a turn with no new commit in the server log only", async () => {
    const info = vi.spyOn(console, "info").mockImplementation(() => undefined);
    await core.updateProject("demo", { schedule: { recheckAreas: { enabled: true, everyDays: 1, budgetUsd: 1 } } }, owner);
    await nextDay();
    await until(async () => (await recheckJobs())[0]?.status === "succeeded");
    await slotFree(core, "demo");
    const [first] = await recheckJobs();
    expect(first).toMatchObject({ status: "succeeded", budgetUsd: 1, startedBy: { kind: "system", id: "scheduler" } });
    const pending = (await core.listQueue({ projectId: "demo", status: "pending" })).filter((item) => item.kind === "area");
    expect(pending.map((item) => item.jobId)).toEqual([first!.id]);

    await nextDay();
    await until(async () => (await activity("schedule.skipped")).length > 0);
    const [skipped] = await activity("schedule.skipped");
    expect(skipped).toMatchObject({ actor: { kind: "system", id: "scheduler" }, subject: "demo", ref: { type: "project", id: "demo" } });
    expect(skipped!.detail).toBe(
      `recheck-areas was not started (schedule.recheckAreas, every 1 day): proposals from the previous run are undecided: area item ${pending[0]!.id}`,
    );
    expect(await recheckJobs()).toHaveLength(1);
    expect(workerCalls).toBe(1);

    // Decided, and no commit since the last run: skipped in the server log only.
    await core.decideQueueItem("demo", pending[0]!.id, { decision: "reject", note: "not now" }, owner);
    const lines = (await core.listActivity({ projectId: "demo", limit: 500 })).length;
    await nextDay();
    await until(() => info.mock.calls.length > 0);
    expect(info.mock.calls[0]![0]).toMatch(/^shipyard: the area recheck of demo skipped its turn \(schedule\.recheckAreas, every 1 day\): no new commit since [0-9a-f]{12}$/);
    expect(await recheckJobs()).toHaveLength(1);
    expect((await core.listActivity({ projectId: "demo", limit: 500 })).length).toBe(lines);
  });
});

describe("status labels on a work item's issue", () => {
  const source: WorkSource = { type: "github-issue", repo: "acme/demo", number: 7, url: "https://github.com/acme/demo/issues/7", labels: [] };
  let labelled: { repo: string; issue: number; add: string[]; remove: string[] }[];
  let labelError: Error | undefined;
  const host = {
    labelIssue: async (repo: string, issue: number, input: { add: string[]; remove: string[] }) => {
      if (labelError) throw labelError;
      labelled.push({ repo, issue, ...input });
    },
  } as unknown as ChangeHost;

  beforeEach(async () => {
    labelled = [];
    labelError = undefined;
    await shutdownCore(core);
    core = await createCore({ yardPath, worker: fakeWorker, handlers: [shapeHandler], changeHost: host });
    await makeProject();
    await core.updateProject("demo", { repo: { path: repoPath, remote: "https://github.com/acme/demo" }, mode: { access: "act" } }, owner);
  });

  /** Runs a shape job that moves the item new -> shaping -> spec-review. */
  const shape = async (id: string): Promise<Job> => {
    run = async (ctx) => {
      await ctx.setWorkStatus(id, "shaping");
      await ctx.propose({ kind: "spec", title: "Spec", body: "b", payload: specPayload(id) });
      return { summary: "shaped" };
    };
    return waitForJob((await core.startJob({ projectId: "demo", type: "shape", budgetUsd: 1, params: { workItemId: id } }, owner)).id);
  };
  const settle = () => new Promise((resolve) => setTimeout(resolve, 30));

  it("swaps shipyard:shaping for shipyard:spec-review when a github-issue item moves from shaping to spec-review", async () => {
    const work = await core.createWorkItem("demo", { title: "Crash", intent: "x", source }, system);
    await shape(work.id);
    expect((await core.getWorkItem("demo", work.id)).item.status).toBe("spec-review");
    await vi.waitFor(() =>
      expect(labelled).toEqual([
        { repo: "acme/demo", issue: 7, add: ["shipyard:shaping"], remove: [] },
        { repo: "acme/demo", issue: 7, add: ["shipyard:spec-review"], remove: ["shipyard:shaping"] },
      ]),
    );
  });

  it("only removes the previous status label when the item is dropped or done", async () => {
    const dropped = await core.createWorkItem("demo", { title: "Crash", intent: "x", source }, system);
    await shape(dropped.id);
    await core.dropWorkItem("demo", dropped.id, { reason: "Not needed." }, owner);
    await vi.waitFor(() => expect(labelled.at(-1)).toEqual({ repo: "acme/demo", issue: 7, add: [], remove: ["shipyard:spec-review"] }));
    expect(labelled).toHaveLength(3);

    const done = await core.createWorkItem("demo", { title: "Other", intent: "x", source: { ...source, number: 8, url: "https://github.com/acme/demo/issues/8" } }, system);
    await shape(done.id);
    const { item } = await core.getWorkItem("demo", done.id);
    (core as unknown as { moveWork(item: WorkItem, status: string, actor: Actor): void }).moveWork(item, "done", owner);
    await vi.waitFor(() => expect(labelled.at(-1)).toEqual({ repo: "acme/demo", issue: 8, add: [], remove: ["shipyard:spec-review"] }));
    expect(labelled).toHaveLength(6);
  });

  it("makes no labelIssue call in observe mode or for an item with no linked issue", async () => {
    const plain = await core.createWorkItem("demo", { title: "Plain", intent: "x" }, owner);
    await shape(plain.id);
    await core.updateProject("demo", { mode: { access: "observe" } }, owner);
    const observed = await core.createWorkItem("demo", { title: "Crash", intent: "x", source }, system);
    await shape(observed.id);
    expect((await core.getWorkItem("demo", observed.id)).item.status).toBe("spec-review");
    await settle();
    expect(labelled).toEqual([]);
  });

  it("still saves the status change when labelIssue rejects, with only a warning", async () => {
    labelError = new Error("HTTP 403");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const work = await core.createWorkItem("demo", { title: "Crash", intent: "x", source }, system);
      expect(await shape(work.id)).toMatchObject({ status: "succeeded" });
      expect((await core.getWorkItem("demo", work.id)).item.status).toBe("spec-review");
      await vi.waitFor(() => expect(warn).toHaveBeenCalledTimes(2));
      expect(String(warn.mock.calls[0]![0])).toContain("https://github.com/acme/demo/issues/7: HTTP 403");
      expect(labelled).toEqual([]);
    } finally {
      warn.mockRestore();
    }
  });

  it("maps building, in-review and change-review to shipyard:building, shipyard:reviewing and shipyard:awaiting-review", () => {
    expect(STATUS_LABELS.building).toBe("shipyard:building");
    expect(STATUS_LABELS["in-review"]).toBe("shipyard:reviewing");
    expect(STATUS_LABELS["change-review"]).toBe("shipyard:awaiting-review");
    for (const status of ["new", "incident-review", "done", "dropped"] as const) expect(STATUS_LABELS[status]).toBeUndefined();
  });
});
