import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { CodeArea, MemoryChangePayload, Worker } from "../src/core/types.js";
import { handlers } from "../src/jobs/index.js";
import { findChangedEntries, recheckMemoryHandler, recheckMemoryJsonSchema } from "../src/jobs/recheck-memory.js";
import { createFakeWorker } from "../src/worker/fake.js";
import { memoryEntry, stubContext } from "./jobs.stub.js";

const areaOf = (id: string, paths: string[]): CodeArea => ({ id, name: id, paths, description: `The ${id} area.`, tierInEffect: 2 });

const AREAS: CodeArea[] = [
  areaOf("worker", ["src/worker/**", "test/worker.test.ts"]),
  // Synthetic: the budgets decision has no area in the live yard.
  areaOf("web-app", ["web/src/**"]),
  areaOf("docs", ["docs/**"]),
];

const WORKER_BEFORE = 'export interface Task {\n  access: "read-only";\n}\n';
const WORKER_AFTER = 'export interface Task {\n  access: "read-only" | "write";\n  sandbox?: { shell: true };\n}\n';
const BUDGETS_BEFORE = "export const DEFAULT_AUTOMATION_BUDGET = { shapeOnArrival: 5, buildOnSpecAccepted: 100, learnAfterMerge: 5 };\n";
const BUDGETS_AFTER = "export const DEFAULT_AUTOMATION_BUDGET = { shapeOnArrival: 200, buildOnSpecAccepted: 500, learnAfterMerge: 100 };\n";

const noWorker: Worker = {
  name: "never",
  run: async () => {
    throw new Error("the worker must not be called");
  },
};

/** A git checkout with two commits: `first`, then `second` changing the worker and the budgets. */
function checkout(): { dir: string; first: string; second: string } {
  const dir = mkdtempSync(path.join(tmpdir(), "shipyard-recheck-memory-"));
  const write = (file: string, text: string) => {
    mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    writeFileSync(path.join(dir, file), text);
  };
  const git = (...args: string[]) => execFileSync("git", ["-C", dir, "-c", "user.name=test", "-c", "user.email=test@localhost", ...args]).toString().trim();
  write("src/worker/claude.ts", WORKER_BEFORE);
  write("web/src/lib/automation.ts", BUDGETS_BEFORE);
  write("docs/contract.md", "# Contract\n");
  git("init", "-q");
  git("add", ".");
  git("commit", "-q", "-m", "first");
  const first = git("rev-parse", "HEAD");
  write("src/worker/claude.ts", WORKER_AFTER);
  write("web/src/lib/automation.ts", BUDGETS_AFTER);
  git("commit", "-q", "-am", "second");
  return { dir, first, second: git("rev-parse", "HEAD") };
}

describe("recheck-memory", () => {
  let repo: { dir: string; first: string; second: string };
  let workerMap: ReturnType<typeof memoryEntry>;
  let budgets: ReturnType<typeof memoryEntry>;
  let docsMap: ReturnType<typeof memoryEntry>;
  const fixtures = () => {
    // The Worker system map entry, as in the live yard.
    workerMap = memoryEntry(
      "system-map",
      "worker",
      "This area starts an agent for one task and returns its structured output and cost. The real worker uses the Claude Agent SDK and is restricted to read-only access inside the checkout.",
      { areaId: "worker", anchor: { commit: repo.first, date: "2026-12-05" }, evidence: ["src/worker/claude.ts"] },
    );
    // The budgets decision, given an area for the test.
    budgets = memoryEntry(
      "decision",
      "default-budgets-for-automatic-job-starts-shape-5-build-100-l",
      "The owner set the default budget for each automation switch: shape $5, build $100, learn $5.",
      { areaId: "web-app", anchor: { commit: repo.first, date: "2026-12-05" }, evidence: ["web/src/lib/automation.ts"] },
    );
    // Its area did not change.
    docsMap = memoryEntry("system-map", "docs", "The spec and the contract.", { areaId: "docs", anchor: { commit: repo.first, date: "2026-12-05" } });
  };
  beforeAll(() => {
    repo = checkout();
  });
  afterAll(() => {
    rmSync(repo.dir, { recursive: true, force: true });
  });

  it("is registered", () => {
    expect(handlers.map((handler) => handler.type)).toContain("recheck-memory");
  });

  describe("the free check", () => {
    it("keeps entries with an anchor commit and something to diff, not superseded or pending, and diffs from the checked commit", async () => {
      fixtures();
      const asked: { base: string; pathspecs: string[] }[] = [];
      const entries = [
        workerMap,
        docsMap,
        memoryEntry("system-map", "no-anchor", "b", { areaId: "worker" }),
        memoryEntry("decision", "old", "b", { areaId: "worker", anchor: { commit: "c0", date: "2026-12-05" }, supersededBy: "new" }),
        memoryEntry("hotspot", "pending", "b", { areaId: "worker", anchor: { commit: "c0", date: "2026-12-05" } }),
        memoryEntry("decision", "no-area", "b", { anchor: { commit: "c1", date: "2026-12-05" }, evidence: ["web/src/lib/automation.ts", "The owner said so."] }),
        memoryEntry("system-map", "checked", "b", { areaId: "docs", anchor: { commit: "c0", date: "2026-12-05" }, checked: { commit: "c9", at: "2026-12-06", jobId: "j" } }),
        memoryEntry("system-map", "gone", "b", { areaId: "worker", anchor: { commit: "missing", date: "2026-12-05" } }),
      ];
      const check = await findChangedEntries(entries, AREAS, new Set(["hotspot/pending"]), async (base, pathspecs) => {
        asked.push({ base, pathspecs });
        if (base === "missing") return undefined;
        return pathspecs.some((spec) => spec.includes("docs")) ? "" : "+changed\n";
      });
      expect(check.changed.map((one) => one.entry.id)).toEqual(["worker", "no-area"]);
      expect(check.unchanged.map((entry) => entry.id)).toEqual(["docs", "checked"]);
      expect(check.unresolved.map((entry) => entry.id)).toEqual(["gone"]);
      expect(asked).toContainEqual({ base: "c1", pathspecs: [":(literal)web/src/lib/automation.ts"] });
      expect(asked).toContainEqual({ base: "c9", pathspecs: [":(glob)docs/**"] });
    });
  });

  it("with every entry unchanged ends at $0 without calling the worker, and proposes nothing", async () => {
    fixtures();
    const { ctx, proposed, checked, job } = stubContext(noWorker, { type: "recheck-memory", repoPath: repo.dir, codeAreas: AREAS, memory: [docsMap] });
    const result = await recheckMemoryHandler.run(ctx);
    expect(result.foundNothing).toBe(true);
    expect(result.summary).toContain("nothing changed");
    expect(job.spentUsd).toBe(0);
    expect(proposed).toEqual([]);
    expect(checked).toEqual([]);
  });

  it("names entries whose commit is not in the checkout and does not send them to the agent", async () => {
    fixtures();
    const lost = { ...workerMap, anchor: { commit: "0".repeat(40), date: "2026-12-05" } };
    const { ctx, proposed } = stubContext(noWorker, { type: "recheck-memory", repoPath: repo.dir, codeAreas: AREAS, memory: [lost, docsMap] });
    const result = await recheckMemoryHandler.run(ctx);
    expect(result.foundNothing).toBe(true);
    expect(result.summary).toContain("whose commit is not in the checkout: worker");
    expect(proposed).toEqual([]);
  });

  it("proposes an update of the Worker system map with the diff lines as evidence; the unchanged entry gets nothing", async () => {
    fixtures();
    let instructions = "";
    const worker = createFakeWorker((task) => {
      instructions = task.instructions;
      expect(task.access).toBe("read-only");
      expect(task.outputSchema).toBe(recheckMemoryJsonSchema);
      return {
        output: {
          verdicts: [
            {
              entryId: "worker",
              verdict: "update",
              body: "Build agents write in a worktree and may get a sandboxed shell; other agents are read-only.",
              reason: "The task now takes write access and a sandbox.",
              evidence: ["src/worker/claude.ts"],
            },
          ],
        },
      };
    });
    const { ctx, proposed, job } = stubContext(worker, { type: "recheck-memory", repoPath: repo.dir, codeAreas: AREAS, memory: [workerMap, docsMap] });
    const result = await recheckMemoryHandler.run(ctx);

    expect(instructions).toContain("`worker` (system-map)");
    expect(instructions).toContain('+  access: "read-only" | "write";');
    expect(instructions).not.toContain("`docs` (system-map)");
    expect(proposed).toHaveLength(1);
    const [item] = proposed;
    expect(item).toMatchObject({ kind: "system-map", title: workerMap.title, areaId: "worker", jobId: "job-1", anchor: { commit: repo.second } });
    expect(item!.payload as MemoryChangePayload).toEqual({ action: "update", entryId: "worker", reason: "The task now takes write access and a sandbox." });
    expect(item!.evidence).toEqual(expect.arrayContaining(["src/worker/claude.ts", '-  access: "read-only";', '+  access: "read-only" | "write";', "+  sandbox?: { shell: true };"]));
    expect(result.summary).toContain("proposed 1 change");
    expect(job.spentUsd).toBeCloseTo(0.01);
  });

  it("proposes a drift item for the budgets decision with the diff lines as evidence", async () => {
    fixtures();
    const worker = createFakeWorker(() => ({
      output: { verdicts: [{ entryId: budgets.id, verdict: "drift", reason: "The defaults in the code are $200, $500 and $100.", evidence: [] }] },
    }));
    const { ctx, proposed } = stubContext(worker, { type: "recheck-memory", repoPath: repo.dir, codeAreas: AREAS, memory: [budgets] });
    await recheckMemoryHandler.run(ctx);
    expect(proposed).toHaveLength(1);
    expect(proposed[0]).toMatchObject({ kind: "drift", areaId: "web-app", jobId: "job-1", payload: { entryId: budgets.id, entryKind: "decision" } });
    expect(proposed[0]!.body).toContain("shape $5, build $100, learn $5");
    expect(proposed[0]!.evidence).toEqual([BUDGETS_BEFORE.trimEnd().replace(/^/, "-"), BUDGETS_AFTER.trimEnd().replace(/^/, "+")]);
  });

  it("drops a retire verdict for a decision, logs it, and makes no queue item; a decision update supersedes it", async () => {
    fixtures();
    const worker = createFakeWorker(() => ({
      output: {
        verdicts: [
          { entryId: budgets.id, verdict: "retire", reason: "The defaults changed.", evidence: [] },
          { entryId: "worker", verdict: "update", body: "New text.", reason: "Write access.", evidence: [] },
        ],
      },
    }));
    const { ctx, proposed, logs } = stubContext(worker, { type: "recheck-memory", repoPath: repo.dir, codeAreas: AREAS, memory: [budgets, workerMap] });
    const result = await recheckMemoryHandler.run(ctx);
    expect(proposed.map((item) => (item.payload as MemoryChangePayload).entryId)).toEqual(["worker"]);
    expect(proposed.some((item) => (item.payload as Partial<MemoryChangePayload>).action === "retire")).toBe(false);
    expect(logs.filter((line) => line.startsWith(`Dropped a verdict: retire of decision "${budgets.id}"`))).toHaveLength(1);
    expect(result.summary).toContain("1 dropped");

    const update = createFakeWorker(() => ({
      output: { verdicts: [{ entryId: budgets.id, verdict: "update", body: "Shape $200, build $500, learn $100.", reason: "The defaults changed.", evidence: [] }] },
    }));
    const second = stubContext(update, { type: "recheck-memory", repoPath: repo.dir, codeAreas: AREAS, memory: [budgets] });
    await recheckMemoryHandler.run(second.ctx);
    expect(second.proposed).toMatchObject([{ kind: "decision", body: "Shape $200, build $500, learn $100.", payload: { action: "update", entryId: budgets.id } }]);
  });

  it("records still true as the checked commit and leaves acceptance unchanged", async () => {
    fixtures();
    const acceptanceBefore = JSON.stringify(workerMap.acceptance);
    const worker = createFakeWorker(() => ({ output: { verdicts: [{ entryId: "worker", verdict: "still-true", reason: "Only types changed.", evidence: [] }] } }));
    const { ctx, proposed, checked } = stubContext(worker, { type: "recheck-memory", repoPath: repo.dir, codeAreas: AREAS, memory: [workerMap] });
    await recheckMemoryHandler.run(ctx);
    expect(proposed).toEqual([]);
    expect(checked).toEqual([{ kind: "system-map", id: "worker", commit: repo.second }]);
    expect(workerMap.checked).toMatchObject({ commit: repo.second, jobId: "job-1" });
    expect(JSON.stringify(workerMap.acceptance)).toBe(acceptanceBefore);

    // The next run diffs from the checked commit: nothing changed since, so it is free.
    const again = stubContext(noWorker, { type: "recheck-memory", repoPath: repo.dir, codeAreas: AREAS, memory: [workerMap] });
    expect((await recheckMemoryHandler.run(again.ctx)).foundNothing).toBe(true);
  });

  it("skips entries a pending memory item names", async () => {
    fixtures();
    const queue = [{ id: "q-1", kind: "system-map" as const, status: "pending" as const, payload: { action: "update", entryId: "worker" } }];
    const { ctx } = stubContext(noWorker, { type: "recheck-memory", repoPath: repo.dir, codeAreas: AREAS, memory: [workerMap], queue });
    expect((await recheckMemoryHandler.run(ctx)).foundNothing).toBe(true);
  });

  it("checks an entry with no area against its evidence files", async () => {
    fixtures();
    const noArea = { ...budgets, areaId: undefined };
    let asked = "";
    const worker = createFakeWorker((task) => {
      asked = task.instructions;
      return { output: { verdicts: [{ entryId: budgets.id, verdict: "still-true", reason: "x", evidence: [] }] } };
    });
    const { ctx } = stubContext(worker, { type: "recheck-memory", repoPath: repo.dir, codeAreas: AREAS, memory: [noArea] });
    await recheckMemoryHandler.run(ctx);
    expect(asked).toContain("Evidence files: `web/src/lib/automation.ts`");
    expect(asked).toContain("+export const DEFAULT_AUTOMATION_BUDGET = { shapeOnArrival: 200");
  });

  it("proposes a merge as an update of the kept entry and a retire of the other, all with the job's id; never for decisions", async () => {
    fixtures();
    const twin = memoryEntry("system-map", "worker-two", "The worker is read-only.", { areaId: "worker", anchor: { commit: repo.first, date: "2026-12-05" } });
    const workerDecision = memoryEntry("decision", "worker-rule", "Agents are read-only.", { areaId: "worker", anchor: { commit: repo.first, date: "2026-12-05" } });
    const worker = createFakeWorker(() => ({
      output: {
        verdicts: [
          { entryId: "worker", verdict: "still-true", reason: "x", evidence: [] },
          { entryId: "worker-two", verdict: "still-true", reason: "x", evidence: [] },
          { entryId: "worker-rule", verdict: "drift", reason: "Builds write now.", evidence: [] },
        ],
        merges: [
          { keepId: "worker", retireId: "worker-two", body: "Merged text.", reason: "They say the same." },
          { keepId: "worker", retireId: "worker-rule", body: "x", reason: "Not a decision." },
        ],
      },
    }));
    const { ctx, proposed, logs } = stubContext(worker, { type: "recheck-memory", repoPath: repo.dir, codeAreas: AREAS, memory: [workerMap, twin, workerDecision] });
    await recheckMemoryHandler.run(ctx);
    expect(proposed.map((item) => [item.kind, (item.payload as Partial<MemoryChangePayload>).action ?? "-", (item.payload as { entryId: string }).entryId])).toEqual([
      ["drift", "-", "worker-rule"],
      ["system-map", "update", "worker"],
      ["system-map", "retire", "worker-two"],
    ]);
    for (const item of proposed) expect(item.jobId).toBe("job-1");
    expect(logs.some((line) => line.includes('merge of "worker-rule" into "worker"'))).toBe(true);
  });
});
