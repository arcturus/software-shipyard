import { describe, expect, it } from "vitest";
import type { CodeArea, Job, Policy, Project, QueueItem } from "../../../src/core/types";
import { gettingStartedSteps, hasNoCode, type StepKey, type StepState } from "./getting-started";

const project = (patch: Partial<Project> = {}) =>
  ({ id: "p", signals: [], mode: { storage: "overlay", access: "observe" }, ...patch }) as Project;
const area = (id: string, tierInEffect: CodeArea["tierInEffect"]) => ({ id, name: id, paths: [id], description: "", tierInEffect }) as CodeArea;
const policy = (...codeAreas: CodeArea[]) => ({ codeAreas, knowledgeAreas: [] }) as unknown as Policy;
const job = (type: Job["type"], status: Job["status"], finishedAt?: string) => ({ id: `${type}-${status}`, type, status, finishedAt }) as Job;
const areaItem = (status: QueueItem["status"]) => ({ kind: "area", status }) as QueueItem;
const tierItem = (areaId: string, status: QueueItem["status"]) =>
  ({ kind: "tier", status, payload: { target: { type: "code", areaId }, from: 0, to: 2 } }) as unknown as QueueItem;

function states(input: Partial<Parameters<typeof gettingStartedSteps>[0]>): Partial<Record<StepKey, StepState>> {
  const steps = gettingStartedSteps({ project: project(), policy: policy(), jobs: [], items: [], noCode: false, ...input });
  return Object.fromEntries(steps.map((step) => [step.key, step.state]));
}

describe("gettingStartedSteps", () => {
  it("a new project has every step to do, and no issues step without a GitHub signal", () => {
    expect(states({})).toEqual({ map: "todo", "review-areas": "todo", "propose-tiers": "todo", "review-tiers": "todo", act: "todo", checks: "todo", automation: "todo" });
  });

  it("follows the map pass: running, then areas waiting, then confirmed", () => {
    expect(states({ jobs: [job("relearn-map", "running")], items: [areaItem("pending")] })).toMatchObject({ map: "running", "review-areas": "waiting" });
    const waiting = gettingStartedSteps({ project: project(), policy: policy(), jobs: [job("relearn-map", "succeeded")], items: [areaItem("pending"), areaItem("pending")], noCode: false });
    expect(waiting.slice(0, 2)).toEqual([
      { key: "map", state: "done" },
      { key: "review-areas", state: "waiting", count: 2 },
    ]);
    expect(states({ policy: policy(area("core", 0)) })).toMatchObject({ map: "done", "review-areas": "done", "propose-tiers": "todo", "review-tiers": "todo" });
  });

  it("follows the policy pass: running, then tiers waiting, then accepted", () => {
    const p = policy(area("core", 0), area("web", 0));
    expect(states({ policy: p, jobs: [job("relearn-policy", "queued")] })).toMatchObject({ "propose-tiers": "running" });
    expect(states({ policy: p, items: [tierItem("core", "pending")] })).toMatchObject({ "propose-tiers": "todo", "review-tiers": "waiting" });
    expect(states({ policy: p, items: [tierItem("core", "pending"), tierItem("web", "pending")] })).toMatchObject({
      "propose-tiers": "done",
      "review-tiers": "waiting",
    });
    expect(states({ policy: policy(area("core", 2), area("web", 0)), items: [tierItem("core", "accepted"), tierItem("web", "accepted")] })).toMatchObject({
      map: "done",
      "review-areas": "done",
      "propose-tiers": "done",
      "review-tiers": "done",
    });
  });

  it("act mode and the issues step", () => {
    expect(states({ project: project({ mode: { storage: "overlay", access: "act" } }) }).act).toBe("done");
    const github = { signals: [{ kind: "github" as const, ref: "o/r" }] };
    expect(states({ project: project(github) }).issues).toBe("todo");
    expect(states({ project: project(github), jobs: [job("intake", "running")] }).issues).toBe("running");
    expect(states({ project: project(github), jobs: [job("intake", "succeeded", "2026-12-01T00:00:00Z")] }).issues).toBe("done");
    expect(states({ project: project({ ...github, schedule: { intake: { enabled: true, everyMinutes: 5 } } }) }).issues).toBe("done");
    // Scheduled runs that found nothing leave no job record, only the intake state.
    expect(states({ project: project(github), intakeState: { at: "2026-12-01T00:00:00Z", status: "succeeded" } }).issues).toBe("done");
    expect(states({ project: project(github), intakeState: { at: "2026-12-01T00:00:00Z", status: "failed", summary: "no access" } }).issues).toBe("todo");
    expect(states({ project: project(github), intakeState: null }).issues).toBe("todo");
  });

  it("the checks step stays open until the project has a check command", () => {
    expect(states({}).checks).toBe("todo");
    expect(states({ project: project({ build: { setup: ["npm ci"], checks: [] } }) }).checks).toBe("todo");
    expect(states({ project: project({ build: { setup: [], checks: ["npm test"] } }) }).checks).toBe("done");
  });

  it("a project whose areas all have an accepted or owner-set tier shows nothing unfinished, whatever is proposed later", () => {
    const steps = gettingStartedSteps({
      project: project({
        mode: { storage: "overlay", access: "act" },
        build: { setup: [], checks: ["npm test"] },
        automation: { shapeOnArrival: { enabled: true, budgetUsd: 5 } },
      }),
      policy: policy(area("core", 3), area("locked", 0)),
      jobs: [job("relearn-map", "running")],
      // locked was kept at tier 0 by the owner: an accepted tier item from 0 to 0.
      items: [tierItem("core", "accepted"), tierItem("locked", "accepted"), tierItem("core", "pending"), areaItem("pending")],
      noCode: false,
    });
    expect(steps.every((step) => step.state === "done")).toBe(true);
  });

  it("a checkout with no code has nothing to map, and the list goes on", () => {
    const steps = gettingStartedSteps({ project: project(), policy: policy(), jobs: [], items: [], noCode: true });
    expect(steps[0]).toEqual({ key: "map", state: "done", nothingToMap: true });
    expect(steps[1]!.state).toBe("done");
    expect(steps.slice(2).map((step) => step.state)).toEqual(["todo", "todo", "todo", "todo", "todo"]);
  });

  describe("the automation step", () => {
    const act = { storage: "overlay" as const, access: "act" as const };
    const accepted = policy(area("core", 2));
    const acceptedItems = [tierItem("core", "accepted")];
    const automationStep = (input: Partial<Parameters<typeof gettingStartedSteps>[0]>) => {
      const steps = gettingStartedSteps({ project: project(), policy: policy(), jobs: [], items: [], noCode: false, ...input });
      expect(steps.at(-1)!.key).toBe("automation");
      return steps.at(-1)!;
    };

    it("is last and not yet reachable in observe mode, with no confirmed area, or with an area at its starting tier", () => {
      expect(automationStep({ policy: accepted, items: acceptedItems })).toEqual({ key: "automation", state: "todo", notYet: true });
      expect(automationStep({ project: project({ mode: act }) })).toMatchObject({ notYet: true });
      expect(automationStep({ project: project({ mode: act }), policy: policy(area("core", 2), area("web", 0)), items: acceptedItems })).toMatchObject({
        notYet: true,
      });
      const github = project({ mode: act, signals: [{ kind: "github", ref: "o/r" }] });
      expect(automationStep({ project: github, policy: accepted, items: acceptedItems })).toEqual({ key: "automation", state: "todo" });
    });

    it("is open with act mode, accepted tiers and every switch off, and done once one switch is on", () => {
      const off = { shapeOnArrival: { enabled: false, budgetUsd: 0 }, buildOnSpecAccepted: { enabled: false, budgetUsd: 0 } };
      expect(automationStep({ project: project({ mode: act }), policy: accepted, items: acceptedItems })).toEqual({ key: "automation", state: "todo" });
      expect(automationStep({ project: project({ mode: act, automation: off }), policy: accepted, items: acceptedItems })).toEqual({
        key: "automation",
        state: "todo",
      });
      const on = { ...off, learnAfterMerge: { enabled: true, budgetUsd: 5 } };
      expect(automationStep({ project: project({ mode: act, automation: on }), policy: accepted, items: acceptedItems })).toEqual({
        key: "automation",
        state: "done",
      });
    });

    it("changes no setting of the project", () => {
      const automation = { shapeOnArrival: { enabled: false, budgetUsd: 0 } };
      const mode = { storage: "overlay" as const, access: "observe" as const };
      const p = project({ mode, automation });
      const before = structuredClone({ automation, mode });
      gettingStartedSteps({ project: p, policy: accepted, jobs: [], items: acceptedItems, noCode: false });
      expect({ automation: p.automation, mode: p.mode }).toEqual(before);
    });
  });
});

describe("hasNoCode", () => {
  it("is true only when every tracked file matches the rule", () => {
    expect(hasNoCode({ files: [{ path: "README.md" }, { path: "LICENSE" }, { path: ".gitignore" }], total: 3 })).toBe(true);
    expect(hasNoCode({ files: [], total: 0 })).toBe(true);
    expect(hasNoCode({ files: [{ path: "README.md" }, { path: "index.js" }], total: 2 })).toBe(false);
    expect(hasNoCode({ files: [{ path: "README.md" }], total: 600 })).toBe(false);
    expect(hasNoCode({ files: [], total: 0, reason: "No checkout." })).toBe(false);
    expect(hasNoCode(undefined)).toBe(false);
  });
});
