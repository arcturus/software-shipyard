import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { BudgetStop, WorkerError, type QueueItem, type TierPayload, type WorkerTask } from "../src/core/types.js";
import { handlers } from "../src/jobs/index.js";
import {
  buildInstructions,
  describeFacts,
  gatherFacts,
  relearnPolicyHandler,
  relearnPolicyJsonSchema,
} from "../src/jobs/relearn-policy.js";
import { createFakeWorker } from "../src/worker/fake.js";
import { area, stubContext } from "./jobs.stub.js";

let repo: string;
let plain: string;
let head: string;

beforeAll(() => {
  repo = mkdtempSync(path.join(tmpdir(), "shipyard-policy-"));
  const git = (...args: string[]) =>
    execFileSync("git", ["-C", repo, "-c", "user.name=test", "-c", "user.email=test@localhost", ...args]);
  const write = (file: string, text: string) => {
    mkdirSync(path.dirname(path.join(repo, file)), { recursive: true });
    writeFileSync(path.join(repo, file), text);
  };
  git("init", "-q");
  write("src/billing/charge.ts", "export const charge = 1;\n");
  write("src/billing/charge.test.ts", "// test\n");
  write("docs/guide.md", "# Guide\n");
  git("add", ".");
  git("commit", "-q", "-m", "Add billing and docs");
  write("src/billing/charge.ts", "export const charge = 2;\n");
  git("add", ".");
  git("commit", "-q", "-m", "Fix rounding in charge");
  write("test/billing.test.ts", "// outside test\n");
  write("src/api/server.ts", "export {};\n");
  git("add", ".");
  git("commit", "-q", "-m", "Add api and an outside billing test");
  head = execFileSync("git", ["-C", repo, "rev-parse", "HEAD"]).toString().trim();

  plain = mkdtempSync(path.join(tmpdir(), "shipyard-policy-plain-"));
});

afterAll(() => {
  rmSync(repo, { recursive: true, force: true });
  rmSync(plain, { recursive: true, force: true });
});

const billing = () => area("billing", 0, { name: "Billing" });
const docs = () => area("docs", 0, { name: "Docs", paths: ["docs/**"] });
const api = () => area("api", 2, { name: "API" });

const assessment = (areaId: string, proposedTier: number, extra: Record<string, unknown> = {}) => ({
  areaId,
  proposedTier,
  evidence: [`\`src/${areaId}\` was read.`],
  reasoning: `Reasoning for ${areaId}.`,
  ...extra,
});

function pendingTier(areaId: string): Partial<QueueItem> {
  return {
    id: `q-${areaId}`,
    kind: "tier",
    status: "pending",
    payload: { target: { type: "code", areaId }, from: 0, to: 3 } satisfies TierPayload,
  };
}

describe("relearn-policy facts", () => {
  it("measures history and tests for an area from git", async () => {
    const allFiles = execFileSync("git", ["-C", repo, "ls-files"]).toString().split("\n").filter(Boolean);
    const facts = await gatherFacts(repo, billing(), allFiles);
    expect(facts).toMatchObject({
      measured: true,
      files: 2,
      commits: 2,
      fixCommits: 1,
      testsInside: ["src/billing/charge.test.ts"],
      testsBeside: ["test/billing.test.ts"],
    });
    expect(facts.lastChange).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    const lines = describeFacts(facts).join("\n");
    expect(lines).toContain("Commits touching them: 2");
    expect(lines).toContain("reads like a fix: 1 (50%)");
    expect(lines).toContain("`test/billing.test.ts`");

    const docFacts = await gatherFacts(repo, docs(), allFiles);
    expect(docFacts).toMatchObject({ files: 1, commits: 1, fixCommits: 0, testsInside: [], testsBeside: [] });
    expect(describeFacts(docFacts).join("\n")).toContain("none found");
  });

  it("says when nothing could be measured", async () => {
    const facts = await gatherFacts(plain, billing(), undefined);
    expect(facts.measured).toBe(false);
    expect(describeFacts(facts).join("\n")).toContain("not a git repository");
  });
});

describe("relearn-policy handler", () => {
  it("is registered", () => {
    expect(handlers.map((handler) => handler.type)).toContain("relearn-policy");
  });

  it("records a proposed tier and proposes a tier item per area", async () => {
    let task: WorkerTask | undefined;
    const worker = createFakeWorker((seen) => {
      task = seen;
      return { output: { assessments: [assessment("billing", 3), assessment("docs", 1)] }, costUsd: 0.5 };
    });
    const { ctx, proposed, proposedTiers, job } = stubContext(worker, {
      type: "relearn-policy",
      repoPath: repo,
      codeAreas: [billing(), docs()],
    });

    const { summary } = await relearnPolicyHandler.run(ctx);

    expect(task?.cwd).toBe(repo);
    expect(task?.access).toBe("read-only");
    expect(task?.outputSchema).toBe(relearnPolicyJsonSchema);
    expect(task?.instructions).toContain("### Area `billing`: Billing");
    expect(task?.instructions).toContain("reads like a fix: 1 (50%)");
    expect(task?.instructions).toContain("### Area `docs`: Docs");

    expect(proposedTiers).toEqual([
      { areaId: "billing", tier: 3, evidence: ["`src/billing` was read."] },
      { areaId: "docs", tier: 1, evidence: ["`src/docs` was read."] },
    ]);
    expect(proposed.map((item) => item.kind)).toEqual(["tier", "tier"]);
    const first = proposed[0]!;
    expect(first.payload).toEqual({ target: { type: "code", areaId: "billing" }, from: 0, to: 3 });
    expect(first.areaId).toBe("billing");
    expect(first.title).toBe("Tier for Billing: 0 (observe) to 3 (human-led)");
    expect(first.body).toContain("Reasoning for billing.");
    expect(first.body).toContain("Commits touching them: 2");
    expect(first.body).toContain("observe mode");
    expect(first.evidence).toEqual(["`src/billing` was read."]);
    expect(first.anchor?.commit).toBe(head);
    expect(first.jobId).toBe("job-1");
    expect(job.spentUsd).toBeCloseTo(0.5);
    expect(summary).toContain("Assessed 2 areas, proposed 2 tier changes");
  });

  it("skips areas with a pending tier item and areas whose tier would not change", async () => {
    let task: WorkerTask | undefined;
    const worker = createFakeWorker((seen) => {
      task = seen;
      return { output: { assessments: [assessment("api", 2), assessment("docs", 1), assessment("billing", 3)] } };
    });
    const { ctx, proposed, proposedTiers, logs } = stubContext(worker, {
      type: "relearn-policy",
      repoPath: repo,
      codeAreas: [billing(), docs(), api()],
      queue: [
        pendingTier("billing"),
        { ...pendingTier("docs"), status: "rejected" },
        { id: "q-k", kind: "tier", status: "pending", payload: { target: { type: "knowledge", kind: "drift" }, from: 2, to: 1 } },
      ],
    });

    const { summary } = await relearnPolicyHandler.run(ctx);

    // billing is waiting for the owner, so the worker is not asked about it and its answer is ignored.
    expect(task?.instructions).not.toContain("### Area `billing`");
    expect(task?.instructions).toContain("### Area `docs`");
    expect(task?.instructions).toContain("### Area `api`");
    expect(proposed.map((item) => item.areaId)).toEqual(["docs"]);
    // api's proposal is recorded, but 2 is already in effect, so there is nothing to review.
    expect(proposedTiers.map((entry) => `${entry.areaId}:${entry.tier}`)).toEqual(["api:2", "docs:1"]);
    expect(logs.some((line) => line.includes('"billing"') && line.includes("not one of the areas"))).toBe(true);
    expect(summary).toContain("proposed 1 tier change");
    expect(summary).toContain("1 already at the proposed tier");
    expect(summary).toContain("1 left out because a proposal is already waiting");
  });

  it("ignores repeated assessments and reports areas the worker left out", async () => {
    const worker = createFakeWorker(() => ({
      output: { assessments: [assessment("billing", 3), assessment("billing", 1)] },
    }));
    const { ctx, proposed, logs } = stubContext(worker, {
      type: "relearn-policy",
      repoPath: repo,
      codeAreas: [billing(), docs()],
    });
    const { summary } = await relearnPolicyHandler.run(ctx);
    expect(proposed).toHaveLength(1);
    expect((proposed[0]!.payload as TierPayload).to).toBe(3);
    expect(logs.some((line) => line.includes('no assessment for "Docs"'))).toBe(true);
    expect(summary).toContain("1 not assessed by the worker");
  });

  it("ends without calling the worker when there is nothing to assess", async () => {
    let calls = 0;
    const worker = createFakeWorker(() => {
      calls++;
      return {};
    });
    const none = stubContext(worker, { type: "relearn-policy", repoPath: repo });
    expect((await relearnPolicyHandler.run(none.ctx)).summary).toMatch(/map pass first/);

    const waiting = stubContext(worker, {
      type: "relearn-policy",
      repoPath: repo,
      codeAreas: [billing()],
      queue: [pendingTier("billing")],
    });
    expect((await relearnPolicyHandler.run(waiting.ctx)).summary).toMatch(/already has a tier proposal waiting/);
    expect(calls).toBe(0);
    expect(none.job.spentUsd + waiting.job.spentUsd).toBe(0);
  });

  it("rejects a tier outside 1 to 3, keeps the cost of a failed run, and stops for budget", async () => {
    const bad = stubContext(
      createFakeWorker(() => ({ output: { assessments: [assessment("billing", 0)] }, costUsd: 0.3 })),
      { type: "relearn-policy", repoPath: repo, codeAreas: [billing()] },
    );
    await expect(relearnPolicyHandler.run(bad.ctx)).rejects.toThrow(/expected format/);
    expect(bad.proposed).toEqual([]);
    expect(bad.proposedTiers).toEqual([]);
    expect(bad.job.spentUsd).toBeCloseTo(0.3);

    const failed = stubContext(
      createFakeWorker(() => {
        throw new WorkerError("The run failed.", 1.1);
      }),
      { type: "relearn-policy", repoPath: repo, codeAreas: [billing()] },
    );
    await expect(relearnPolicyHandler.run(failed.ctx)).rejects.toThrow(WorkerError);
    expect(failed.job.spentUsd).toBeCloseTo(1.1);

    const stopped = stubContext(createFakeWorker(() => ({ stoppedForBudget: true, costUsd: 2 })), {
      type: "relearn-policy",
      repoPath: repo,
      codeAreas: [billing()],
    });
    await expect(relearnPolicyHandler.run(stopped.ctx)).rejects.toThrow(BudgetStop);

    const noRepo = stubContext(createFakeWorker(), {
      type: "relearn-policy",
      repoPath: path.join(repo, "missing"),
      codeAreas: [billing()],
    });
    await expect(relearnPolicyHandler.run(noRepo.ctx)).rejects.toMatchObject({ code: "invalid" });
  });

  it("works with the fake worker's own policy output, and in a checkout that is not a git repository", async () => {
    const { ctx, proposed, proposedTiers } = stubContext(createFakeWorker(), {
      type: "relearn-policy",
      repoPath: plain,
      codeAreas: [billing(), docs()],
    });
    await relearnPolicyHandler.run(ctx);
    expect(proposedTiers.map((entry) => `${entry.areaId}:${entry.tier}`)).toEqual(["billing:3", "docs:2"]);
    expect(proposed).toHaveLength(2);
    expect(proposed[0]?.anchor?.commit).toBeUndefined();
    expect(proposed[0]?.body).toContain("not a git repository");
  });
});

describe("relearn-policy prompt", () => {
  it("states the tier rules that are not negotiable", () => {
    const project = stubContext(createFakeWorker()).project;
    const prompt = buildInstructions(project, [
      { area: billing(), facts: { measured: false, files: 0, commits: 0, fixCommits: 0, testsInside: [], testsBeside: [] } },
    ]);
    expect(prompt).toContain("Anything touching money, authentication or personal data is tier 3.");
    expect(prompt).toContain("The rules that govern agents themselves");
    expect(prompt).toContain("An agent must never be able to loosen its own limits.");
    expect(prompt).toContain("propose the more restrictive one");
    expect(prompt).toContain("- Tier in effect now: 0");
  });
});
