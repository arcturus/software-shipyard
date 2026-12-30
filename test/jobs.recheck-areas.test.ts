import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { AreaPayload, CodeArea, Worker } from "../src/core/types.js";
import { handlers } from "../src/jobs/index.js";
import { findAreaDrift, recheckAreasHandler, recheckAreasJsonSchema } from "../src/jobs/recheck-areas.js";
import { createFakeWorker } from "../src/worker/fake.js";
import { stubContext } from "./jobs.stub.js";

const areaOf = (id: string, paths: string[]): CodeArea => ({ id, name: id, paths, description: `The ${id} area.`, tierInEffect: 2 });

/** Shaped like the shipyard's own policy when the issue was written. */
const SHIPYARD_AREAS: CodeArea[] = [
  areaOf("core-policy", ["src/core/core.ts", "src/core/types.ts", "test/core.test.ts"]),
  areaOf("incident", ["src/core/incident.ts", "test/jobs.incident.test.ts"]),
  areaOf("jobs-relearn", ["src/jobs/**", "test/jobs.relearn-map.test.ts"]),
  areaOf("planning-jobs", ["src/jobs/intake.ts", "src/jobs/common.ts", "src/jobs/index.ts", "test/jobs.intake.test.ts"]),
  areaOf("worker", ["src/worker/**", "test/worker.test.ts"]),
  areaOf("chat", ["test/jobs.chat.test.ts"]),
];
const SHIPYARD_FILES = [
  "src/core/core.ts",
  "src/core/types.ts",
  "test/core.test.ts",
  "src/core/incident.ts",
  "test/jobs.incident.test.ts",
  "src/jobs/chat.ts",
  "src/jobs/incident.ts",
  "src/jobs/relearn-map.ts",
  "test/jobs.relearn-map.test.ts",
  "src/jobs/intake.ts",
  "src/jobs/common.ts",
  "src/jobs/index.ts",
  "test/jobs.intake.test.ts",
  "src/worker/claude.ts",
  "test/worker.test.ts",
  "test/jobs.chat.test.ts",
];

const noWorker: Worker = {
  name: "never",
  run: async () => {
    throw new Error("the worker must not be called");
  },
};

/** A git checkout holding `files`, each with a line of text. */
function checkout(files: string[]): string {
  const dir = mkdtempSync(path.join(tmpdir(), "shipyard-recheck-"));
  for (const file of files) {
    mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    writeFileSync(path.join(dir, file), `${file}\n`);
  }
  const git = (...args: string[]) => execFileSync("git", ["-C", dir, "-c", "user.name=test", "-c", "user.email=test@localhost", ...args]);
  git("init", "-q");
  git("add", ".");
  git("commit", "-q", "-m", "first");
  return dir;
}

describe("the free check of recheck-areas", () => {
  it("finds src/jobs/chat.ts for chat and src/jobs/incident.ts for incident in a policy shaped like the shipyard's", () => {
    const drift = findAreaDrift(SHIPYARD_AREAS, SHIPYARD_FILES);
    expect(drift.misplaced).toEqual([
      { path: "src/jobs/chat.ts", inAreaId: "jobs-relearn", pattern: "src/jobs/**", namedAreaId: "chat" },
      { path: "src/jobs/incident.ts", inAreaId: "jobs-relearn", pattern: "src/jobs/**", namedAreaId: "incident" },
    ]);
    expect(drift.testOnlyAreas).toEqual([{ areaId: "chat", files: ["test/jobs.chat.test.ts"] }]);
    expect(drift.emptyPatterns).toEqual([]);
    expect(drift.unmapped).toEqual([]);
  });

  it("matches a file by an area's exact test path when the id differs", () => {
    const areas = [areaOf("jobs", ["src/jobs/**"]), areaOf("talk", ["test/jobs.chat.test.ts"])];
    expect(findAreaDrift(areas, ["src/jobs/chat.ts", "test/jobs.chat.test.ts"]).misplaced).toMatchObject([{ path: "src/jobs/chat.ts", namedAreaId: "talk" }]);
  });

  it("reports patterns that match no file and unmapped files", () => {
    const areas = [areaOf("api", ["src/api/**", "src/gone.ts"])];
    expect(findAreaDrift(areas, ["src/api/a.ts", "README.md"])).toEqual({
      emptyPatterns: [{ areaId: "api", pattern: "src/gone.ts" }],
      testOnlyAreas: [],
      misplaced: [],
      unmapped: ["README.md"],
    });
  });

  it("leaves out the areas named by a pending area item, and the unmapped files one covers", () => {
    const pendingAreas = [areaOf("readme", ["README.md"])];
    const drift = findAreaDrift(SHIPYARD_AREAS, [...SHIPYARD_FILES, "README.md"], { areaIds: new Set(["chat", "readme"]), pendingAreas });
    expect(drift.misplaced.map((entry) => entry.namedAreaId)).toEqual(["incident"]);
    expect(drift.testOnlyAreas).toEqual([]);
    expect(drift.unmapped).toEqual([]);
  });
});

describe("recheck-areas handler", () => {
  let clean: string;
  let drifted: string;
  beforeAll(() => {
    clean = checkout(["src/api/a.ts", "test/api.test.ts"]);
    drifted = checkout(SHIPYARD_FILES);
  });
  afterAll(() => {
    rmSync(clean, { recursive: true, force: true });
    rmSync(drifted, { recursive: true, force: true });
  });

  it("is registered", () => {
    expect(handlers.map((handler) => handler.type)).toContain("recheck-areas");
  });

  it("with no drift ends at $0 without calling the worker", async () => {
    const { ctx, proposed, job } = stubContext(noWorker, { type: "recheck-areas", repoPath: clean, codeAreas: [areaOf("api", ["src/api/**", "test/api.test.ts"])] });
    const result = await recheckAreasHandler.run(ctx);
    expect(result.foundNothing).toBe(true);
    expect(result.summary).toContain("no drift found");
    expect(result.checkedCommit).toMatch(/^[0-9a-f]{40}$/);
    expect(job.spentUsd).toBe(0);
    expect(proposed).toEqual([]);
  });

  it("asks the agent only about the findings and proposes the changes that pass planAreaChange, with the job's id", async () => {
    let instructions = "";
    const worker = createFakeWorker((task) => {
      instructions = task.instructions;
      expect(task.access).toBe("read-only");
      expect(task.outputSchema).toBe(recheckAreasJsonSchema);
      return {
        output: {
          changes: [
            { action: "edit", id: "chat", paths: ["src/jobs/chat.ts", "test/jobs.chat.test.ts"], reason: "The chat job lives here.", evidence: ["src/jobs/chat.ts"] },
            { action: "edit", id: "incident", paths: ["src/core/incident.ts", "src/jobs/incident.ts", "test/jobs.incident.test.ts"], reason: "The incident job.", evidence: [] },
            // Fails planAreaChange: no such area.
            { action: "delete", id: "nowhere", reason: "Gone.", evidence: [] },
            // Fails planAreaChange: the path is listed exactly by core-policy.
            { action: "split", fromAreaId: "worker", id: "claude", name: "Claude", paths: ["src/core/core.ts"], reason: "Wrong.", evidence: [] },
            // Not for unmapped files: refused.
            { action: "create", id: "jobs-two", name: "Jobs", paths: ["src/jobs/chat.ts"], reason: "Wrong.", evidence: [] },
          ],
        },
      };
    });
    const { ctx, proposed, logs, job } = stubContext(worker, { type: "recheck-areas", repoPath: drifted, codeAreas: SHIPYARD_AREAS });
    const result = await recheckAreasHandler.run(ctx);

    expect(instructions).toContain("`src/jobs/chat.ts` is in `jobs-relearn`");
    expect(instructions).toContain("`src/jobs/incident.ts` is in `jobs-relearn`");
    expect(instructions).not.toContain("src/worker/claude.ts");
    expect(proposed.map((item) => item.kind)).toEqual(["area", "area"]);
    for (const item of proposed) expect(item.jobId).toBe("job-1");
    expect(proposed[0]!.payload as AreaPayload).toEqual({
      id: "chat",
      name: "chat",
      paths: ["src/jobs/chat.ts", "test/jobs.chat.test.ts"],
      description: "The chat area.",
      action: "edit",
    });
    expect(logs.filter((line) => line.startsWith("Dropped a proposed change"))).toHaveLength(3);
    expect(result.foundNothing).toBeUndefined();
    expect(result.summary).toContain("proposed 2 area changes");
    expect(result.summary).toContain("src/jobs/chat.ts");
    expect(job.spentUsd).toBeCloseTo(0.01);
  });

  it("proposes nothing for areas a pending area item already names", async () => {
    const asked: string[] = [];
    const worker = createFakeWorker((task) => {
      asked.push(task.instructions);
      return {
        output: {
          changes: [
            { action: "edit", id: "chat", paths: ["src/jobs/chat.ts", "test/jobs.chat.test.ts"], reason: "Again.", evidence: [] },
            { action: "split", fromAreaId: "jobs-relearn", id: "jobs-incident", name: "Incident job", paths: ["src/jobs/**"], reason: "From a named area.", evidence: [] },
          ],
        },
      };
    });
    const queue = [
      { id: "q-1", kind: "area" as const, status: "pending" as const, jobId: "job-0", payload: { id: "chat", name: "chat", paths: ["test/jobs.chat.test.ts"], description: "", action: "edit" } },
      { id: "q-2", kind: "area" as const, status: "pending" as const, jobId: "job-0", payload: { id: "incident", name: "incident", paths: ["src/core/incident.ts"], description: "", action: "edit" } },
    ];
    const { ctx, proposed } = stubContext(worker, { type: "recheck-areas", repoPath: drifted, codeAreas: SHIPYARD_AREAS, queue });
    const result = await recheckAreasHandler.run(ctx);
    // Every finding names chat or incident, so nothing is left to ask about.
    expect(asked).toEqual([]);
    expect(result.foundNothing).toBe(true);
    expect(result.summary).toContain("Left out 2 areas named by a pending area item: chat, incident.");
    expect(proposed).toEqual([]);

    // With another finding left, the agent is asked, but a change for chat is still dropped.
    const more = stubContext(worker, { type: "recheck-areas", repoPath: drifted, codeAreas: [...SHIPYARD_AREAS, areaOf("stale", ["src/stale.ts"])], queue });
    await recheckAreasHandler.run(more.ctx);
    expect(asked).toHaveLength(1);
    expect(asked[0]).not.toContain("`chat`");
    expect(more.proposed.map((item) => (item.payload as AreaPayload).id)).toEqual(["jobs-incident"]);
  });
});
