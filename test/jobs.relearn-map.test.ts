import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  BudgetStop,
  DEFAULT_KNOWLEDGE_AREAS,
  WorkerError,
  type Actor,
  type AreaPayload,
  type BuildSettingsProposal,
  type Job,
  type JobContext,
  type MemoryEntry,
  type Policy,
  type Project,
  type ProposeInput,
  type QueueItem,
  type Worker,
} from "../src/core/types.js";
import { handlers } from "../src/jobs/index.js";
import { buildInstructions, relearnMapHandler, relearnMapJsonSchema } from "../src/jobs/relearn-map.js";
import { FAKE_RELEARN_MAP_OUTPUT, createFakeWorker } from "../src/worker/fake.js";

const actor: Actor = { kind: "system", id: "relearn-map", via: "job", jobId: "job-1" };
let repo: string;
let head: string;

beforeAll(() => {
  repo = mkdtempSync(path.join(tmpdir(), "shipyard-relearn-"));
  writeFileSync(path.join(repo, "README.md"), "# Demo\n");
  const git = (...args: string[]) =>
    execFileSync("git", ["-C", repo, "-c", "user.name=test", "-c", "user.email=test@localhost", ...args]);
  git("init", "-q");
  git("add", ".");
  git("commit", "-q", "-m", "first");
  head = execFileSync("git", ["-C", repo, "rev-parse", "HEAD"]).toString().trim();
});

afterAll(() => rmSync(repo, { recursive: true, force: true }));

function stubContext(worker: Worker, overrides: { policy?: Partial<Policy>; memory?: MemoryEntry[]; queue?: Partial<QueueItem>[]; budget?: number; repoPath?: string } = {}) {
  const project: Project = {
    id: "demo",
    name: "Demo",
    owner: { name: "Owner" },
    people: [],
    repo: { path: overrides.repoPath ?? repo },
    signals: [],
    mode: { storage: "overlay", access: "observe" },
    entry: "relearn",
    createdAt: "2026-12-05T00:00:00.000Z",
    createdBy: { kind: "human", id: "owner", via: "web" },
  };
  const policy: Policy = {
    projectId: "demo",
    codeAreas: [],
    knowledgeAreas: DEFAULT_KNOWLEDGE_AREAS,
    updatedAt: "2026-12-05T00:00:00.000Z",
    ...overrides.policy,
  };
  const job: Job = {
    id: "job-1",
    projectId: "demo",
    type: "relearn-map",
    status: "running",
    budgetUsd: overrides.budget ?? 2,
    spentUsd: 0,
    worker: worker.name,
    startedBy: { kind: "human", id: "owner", via: "web" },
    createdAt: "2026-12-05T00:00:00.000Z",
    itemIds: [],
    log: [],
  };
  const proposed: ProposeInput[] = [];
  const logs: string[] = [];
  const transcript: unknown[] = [];
  const ctx: JobContext = {
    job,
    project,
    policy,
    worker,
    actor,
    remainingBudgetUsd: () => job.budgetUsd - job.spentUsd,
    addSpend: (usd) => {
      job.spentUsd += usd;
    },
    log: (message) => logs.push(message),
    transcript: {
      startTask: (name) => transcript.push({ task: name }),
      append: (message) => transcript.push(message),
    },
    propose: async (input) => {
      proposed.push(input);
      return { id: `q-${proposed.length}`, projectId: "demo", status: "pending", ...input } as unknown as QueueItem;
    },
    listMemory: async (filter) =>
      (overrides.memory ?? []).filter((entry) => (!filter?.kind || entry.kind === filter.kind) && (!filter?.areaId || entry.areaId === filter.areaId)),
    listQueue: async (filter) =>
      ((overrides.queue ?? []) as QueueItem[]).filter(
        (item) => (!filter?.status || item.status === filter.status) && (!filter?.kind || item.kind === filter.kind),
      ),
    // The map pass does not use work items or proposed tiers.
    listWorkItems: async () => [],
    getWorkItem: async () => {
      throw new Error("not used by the map pass");
    },
    createWorkItem: async () => {
      throw new Error("not used by the map pass");
    },
    setWorkStatus: async () => {
      throw new Error("not used by the map pass");
    },
    setProposedTier: async () => {},
    openWorkspace: async () => {
      throw new Error("not used by the map pass");
    },
    commitWorkspace: async () => {
      throw new Error("not used by the map pass");
    },
    getWorkspace: async () => {
      throw new Error("not used by the map pass");
    },
    submitChange: async () => {
      throw new Error("not used by the map pass");
    },
    getChange: async () => {
      throw new Error("not used by the map pass");
    },
    getChangeDiff: async () => {
      throw new Error("not used by the map pass");
    },
    openPullRequest: async () => {
      throw new Error("not used by the map pass");
    },
    recordReview: async () => {
      throw new Error("not used by the map pass");
    },
    finalizeChange: async () => {
      throw new Error("not used by the map pass");
    },
    checkHandResolution: async () => {
      throw new Error("not used by the map pass");
    },
    syncPullRequests: async () => ({ merged: [], closed: [] }),
    signal: new AbortController().signal,
  };
  return { ctx, proposed, logs, job, transcript };
}

describe("relearn-map handler", () => {
  it("is registered", () => {
    expect(handlers.map((handler) => handler.type)).toContain("relearn-map");
  });

  it("proposes an area and a system map per area, plus the overview", async () => {
    let seenTask: Parameters<Worker["run"]>[0] | undefined;
    const worker = createFakeWorker((task) => {
      seenTask = task;
      return {};
    });
    const { ctx, proposed, job } = stubContext(worker);

    const { summary } = await relearnMapHandler.run(ctx);

    expect(seenTask?.cwd).toBe(repo);
    expect(seenTask?.access).toBe("read-only");
    expect(seenTask?.budgetUsd).toBe(2);
    expect(seenTask?.outputSchema).toBe(relearnMapJsonSchema);

    const areas = proposed.filter((item) => item.kind === "area");
    const maps = proposed.filter((item) => item.kind === "system-map");
    expect(areas.map((item) => (item.payload as AreaPayload).id)).toEqual(["api", "web"]);
    expect(areas[0]?.payload).toEqual({
      id: "api",
      name: "API",
      paths: ["src/api/**"],
      description: "The HTTP API that owns the data and the business rules.",
    });
    expect(maps).toHaveLength(3);
    expect(maps.map((item) => item.areaId)).toEqual([undefined, "api", "web"]);
    expect(maps[0]?.title).toContain("overview");
    // Reviewed in this order: the overview, then each area followed by its system map.
    expect(proposed.map((item) => `${item.kind}:${item.areaId ?? ""}`)).toEqual([
      "system-map:",
      "area:api",
      "system-map:api",
      "area:web",
      "system-map:web",
    ]);

    for (const item of proposed) {
      expect(item.anchor?.commit).toBe(head);
      expect(item.anchor?.date).toMatch(/^\d{4}-\d{2}-\d{2}$/);
      expect(item.jobId).toBe("job-1");
    }
    expect(areas[0]?.evidence).toEqual(["src/api/server.ts"]);
    expect(job.spentUsd).toBeCloseTo(0.01);
    expect(summary).toContain("Mapped 2 areas");
  });

  it("marks its task in the transcript and passes every worker message to it", async () => {
    const { ctx, transcript } = stubContext(createFakeWorker());
    await relearnMapHandler.run(ctx);
    expect(transcript[0]).toEqual({ task: "a map" });
    expect(transcript.slice(1).map((message) => (message as { type: string }).type)).toEqual([
      "assistant",
      "assistant",
      "user",
      "result",
    ]);
  });

  it("normalises ids and drops repeated areas", async () => {
    const area = { name: "Billing & Payments", paths: ["src/billing"], description: "Money.", systemMap: "Stripe.", evidence: [] };
    const worker = createFakeWorker(() => ({
      output: { overview: "One system.", areas: [{ id: "Billing & Payments", ...area }, { id: "billing-payments", ...area }] },
    }));
    const { ctx, proposed } = stubContext(worker);

    await relearnMapHandler.run(ctx);

    const areas = proposed.filter((item) => item.kind === "area");
    expect(areas).toHaveLength(1);
    expect((areas[0]?.payload as AreaPayload).id).toBe("billing-payments");
  });

  it("skips areas already in the policy and maps already in the memory", async () => {
    const entry = (areaId?: string): MemoryEntry => ({
      id: areaId ?? "overview",
      projectId: "demo",
      kind: "system-map",
      title: areaId ?? "Overview",
      body: "",
      ...(areaId ? { areaId } : {}),
      anchor: { date: "2026-12-01" },
      evidence: [],
      acceptance: { by: { kind: "human", id: "owner", via: "web" }, at: "", mode: "human-web", edited: false },
      source: { proposedBy: actor },
      createdAt: "",
      updatedAt: "",
    });
    const { ctx, proposed } = stubContext(createFakeWorker(), {
      policy: { codeAreas: [{ id: "api", name: "API", paths: ["src/api/**"], description: "", tierInEffect: 0 }] },
      memory: [entry("api"), entry()],
    });

    await relearnMapHandler.run(ctx);

    expect(proposed.map((item) => `${item.kind}:${item.areaId}`)).toEqual(["area:web", "system-map:web"]);
    expect(buildInstructions(ctx.project, ctx.policy)).toContain("`api` (API)");
  });

  it("does not repeat what an earlier run left pending or had accepted", async () => {
    const { ctx, proposed, logs } = stubContext(createFakeWorker(), {
      queue: [
        { kind: "area", status: "pending", areaId: "api", payload: { id: "api", name: "API", paths: [], description: "" } },
        { kind: "system-map", status: "pending", areaId: "api" },
        { kind: "area", status: "accepted", payload: { id: "web", name: "Web", paths: [], description: "" } },
        { kind: "system-map", status: "pending" },
        { kind: "system-map", status: "rejected", areaId: "web" },
      ],
    });

    await relearnMapHandler.run(ctx);

    // Only the web system map is new: its earlier proposal was rejected, so it may be proposed again.
    expect(proposed.map((item) => `${item.kind}:${item.areaId ?? ""}`)).toEqual(["system-map:web"]);
    expect(logs.at(-1)).toContain("left out 2 already proposed");
  });

  it("proposes an area again after its earlier proposal was rejected", async () => {
    const { ctx, proposed } = stubContext(createFakeWorker(), {
      queue: [{ kind: "area", status: "rejected", areaId: "api", payload: { id: "api", name: "API", paths: [], description: "" } }],
    });
    await relearnMapHandler.run(ctx);
    expect(proposed.filter((item) => item.kind === "area").map((item) => item.areaId)).toEqual(["api", "web"]);
  });

  it("records what a failed worker run cost before failing", async () => {
    const worker = createFakeWorker(() => {
      throw new WorkerError("The worker stopped (error_max_turns)", 2.4);
    });
    const { ctx, proposed, job } = stubContext(worker, { budget: 5 });

    await expect(relearnMapHandler.run(ctx)).rejects.toBeInstanceOf(WorkerError);
    expect(job.spentUsd).toBeCloseTo(2.4);
    expect(proposed).toHaveLength(0);
  });

  it("rejects output that does not match the format, and still records the spend", async () => {
    const worker = createFakeWorker(() => ({ output: { areas: [{ id: "x" }] }, costUsd: 0.2 }));
    const { ctx, proposed, job } = stubContext(worker);

    await expect(relearnMapHandler.run(ctx)).rejects.toThrow(/did not match the expected format/);
    expect(proposed).toHaveLength(0);
    expect(job.spentUsd).toBeCloseTo(0.2);
  });

  it("stops for budget when the worker ran out before returning a map", async () => {
    const worker = createFakeWorker(() => ({ stoppedForBudget: true, costUsd: 2 }));
    const { ctx, proposed, job } = stubContext(worker);

    await expect(relearnMapHandler.run(ctx)).rejects.toBeInstanceOf(BudgetStop);
    expect(proposed).toHaveLength(0);
    expect(job.spentUsd).toBe(2);
  });

  it("stops for budget before calling the worker when nothing is left", async () => {
    let called = false;
    const worker = createFakeWorker(() => {
      called = true;
      return {};
    });
    const { ctx } = stubContext(worker, { budget: 0 });

    await expect(relearnMapHandler.run(ctx)).rejects.toBeInstanceOf(BudgetStop);
    expect(called).toBe(false);
  });

  it("needs a local checkout", async () => {
    const { ctx } = stubContext(createFakeWorker(), { repoPath: path.join(repo, "missing") });
    await expect(relearnMapHandler.run(ctx)).rejects.toMatchObject({ code: "invalid" });
  });

  it("produces a JSON Schema the worker can use", () => {
    expect(relearnMapJsonSchema["type"]).toBe("object");
    expect(relearnMapJsonSchema["$schema"]).toBeUndefined();
    expect(Object.keys(relearnMapJsonSchema["properties"] as object).sort()).toEqual(["areas", "buildSettings", "overview"]);
    expect(relearnMapJsonSchema["required"]).not.toContain("buildSettings");
  });

  it("hands a build settings proposal, with its evidence, to the core", async () => {
    const worker = createFakeWorker(() => ({
      output: {
        ...FAKE_RELEARN_MAP_OUTPUT,
        buildSettings: {
          image: { value: "docker.io/library/node:26-slim", evidence: "`.nvmrc` says 26." },
          checks: { commands: ["npm test"], evidence: "`package.json` has a test script." },
        },
      },
    }));
    const { ctx, proposed } = stubContext(worker);
    const received: BuildSettingsProposal[] = [];
    ctx.proposeBuildSettings = async (proposal) => {
      received.push(proposal);
      return true;
    };

    const { summary } = await relearnMapHandler.run(ctx);

    expect(received).toEqual([
      {
        image: "docker.io/library/node:26-slim",
        checks: ["npm test"],
        evidence: { image: "`.nvmrc` says 26.", setup: undefined, checks: "`package.json` has a test script." },
      },
    ]);
    // It is not a review item the job proposes: the core creates it after pulling the image.
    expect(proposed.some((item) => item.kind === "build-settings")).toBe(false);
    expect(summary).toContain("proposed build settings");
  });

  it("proposes no build settings when the worker found none", async () => {
    const { ctx } = stubContext(createFakeWorker());
    let called = false;
    ctx.proposeBuildSettings = async () => {
      called = true;
      return true;
    };
    await relearnMapHandler.run(ctx);
    expect(called).toBe(false);
  });
});
