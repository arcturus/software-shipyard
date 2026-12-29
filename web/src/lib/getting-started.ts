import { AUTOMATION_SETTINGS, isNoCodePath, startingTierAreaIds, type IntakeState, type Job, type Policy, type Project, type QueueItem, type TierPayload, type UnmappedFiles } from "../../../src/core/types";
import type { ListedJob } from "../api";
import { isJobActive, issuesLastReadAt } from "./model";

/** The steps of the project page's Getting started list, in order. */
export type StepKey = "map" | "review-areas" | "propose-tiers" | "review-tiers" | "act" | "checks" | "issues" | "automation";
export type StepState = "todo" | "running" | "waiting" | "done";

export interface GettingStartedStep {
  key: StepKey;
  state: StepState;
  /** review-areas and review-tiers: the items waiting for the owner. */
  count?: number;
  /** map only: the checkout has no code (see `hasNoCode`), so there is nothing to map yet. */
  nothingToMap?: boolean;
  /** automation only: not reachable until the project is in act mode and every confirmed area has an accepted tier. */
  notYet?: true;
}

export const STEP_STATE_LABEL: Record<StepState, string> = {
  todo: "To do",
  running: "Running",
  waiting: "Waiting for you",
  done: "Done",
};

/**
 * True when the checkout could be read and every tracked file (if any) matches the no-code rule
 * (`isNoCodePath`). Given the files in no area, which with no code area are all the tracked files.
 */
export function hasNoCode(unmapped: UnmappedFiles | undefined): boolean {
  if (!unmapped || unmapped.reason !== undefined || unmapped.total !== unmapped.files.length) return false;
  return unmapped.files.every((file) => isNoCodePath(file.path));
}

/** The code area a `tier` item targets, if it targets one. */
function tierAreaOf(item: QueueItem): string | undefined {
  const target = (item.payload as Partial<TierPayload> | undefined)?.target;
  return item.kind === "tier" && target?.type === "code" ? target.areaId : undefined;
}

/**
 * Each step's state, worked out from what the project already has. Nothing here starts a job.
 * `items` must hold the project's `tier` items (any status) and its pending `area` items.
 * Once there are confirmed areas and none is still at its starting tier 0, steps 1 to 4 are done,
 * whatever later map or policy passes propose.
 */
export function gettingStartedSteps(input: {
  project: Project;
  policy: Policy;
  jobs: readonly ListedJob[];
  items: readonly QueueItem[];
  noCode: boolean;
  /** When the issues were last read, also by scheduled runs that left no job record. */
  intakeState?: IntakeState | null;
}): GettingStartedStep[] {
  const { project, policy, jobs, items } = input;
  const running = (type: Job["type"]) => jobs.some((job) => job.type === type && isJobActive(job.status));
  const areas = policy.codeAreas.length;
  const starting = startingTierAreaIds(policy, items);
  const mapped = areas > 0 && starting.length === 0;
  const noCode = input.noCode && areas === 0;
  const pendingAreas = items.filter((item) => item.kind === "area" && item.status === "pending").length;
  // Only proposals for areas still at their starting tier: a later proposal does not reopen the list.
  const pendingTiers = items.filter((item) => item.status === "pending" && starting.includes(tierAreaOf(item) ?? ""));
  const proposedFor = new Set(pendingTiers.map(tierAreaOf));
  const everyStartingProposed = starting.every((id) => proposedFor.has(id));

  const steps: GettingStartedStep[] = [
    noCode
      ? { key: "map", state: "done", nothingToMap: true }
      : {
          key: "map",
          state: areas > 0 ? "done" : running("relearn-map") ? "running" : pendingAreas > 0 ? "done" : "todo",
        },
    {
      key: "review-areas",
      state: mapped || noCode ? "done" : pendingAreas > 0 ? "waiting" : areas > 0 ? "done" : "todo",
      count: pendingAreas,
    },
    {
      key: "propose-tiers",
      state: mapped ? "done" : running("relearn-policy") ? "running" : areas > 0 && everyStartingProposed ? "done" : "todo",
    },
    {
      key: "review-tiers",
      state: mapped ? "done" : pendingTiers.length > 0 ? "waiting" : "todo",
      count: pendingTiers.length,
    },
    { key: "act", state: project.mode.access === "act" ? "done" : "todo" },
    { key: "checks", state: (project.build?.checks.length ?? 0) > 0 ? "done" : "todo" },
  ];
  if (project.signals.some((signal) => signal.kind === "github")) {
    steps.push({
      key: "issues",
      state: project.schedule?.intake?.enabled || issuesLastReadAt(jobs, input.intakeState) ? "done" : running("intake") ? "running" : "todo",
    });
  }
  const automationOn = AUTOMATION_SETTINGS.some((key) => project.automation?.[key]?.enabled);
  steps.push({
    key: "automation",
    state: automationOn ? "done" : "todo",
    ...(project.mode.access === "act" && mapped ? {} : { notYet: true as const }),
  });
  return steps;
}
