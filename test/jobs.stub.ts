import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import nodePath from "node:path";
import { classifyPaths } from "../src/core/paths.js";
import {
  DEFAULT_KNOWLEDGE_AREAS,
  MAX_REVIEW_ROUNDS,
  ShipyardError,
  TooLongError,
  changeTier,
  reviewPassed,
  type Actor,
  type CodeArea,
  type CreateWorkItemInput,
  type Job,
  type JobContext,
  type JobType,
  type LengthOverrun,
  type MemoryEntry,
  type Policy,
  type Project,
  type ProposeInput,
  type QueueItem,
  type ReviewInput,
  type SkillRole,
  type Tier,
  type WorkChange,
  type Worker,
  type WorkItem,
  type WorkSpec,
  type WorkspaceChange,
} from "../src/core/types.js";

/** Not a test file: an in-memory JobContext for the job handler tests. */

/** The first bytes of a PNG file: enough for the type check. */
export const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);

export const OWNER: Actor = { kind: "human", id: "owner", via: "web" };

export function area(id: string, tierInEffect: Tier = 0, extra: Partial<CodeArea> = {}): CodeArea {
  return { id, name: id.toUpperCase(), paths: [`src/${id}/**`], description: `The ${id} part.`, tierInEffect, ...extra };
}

export function memoryEntry(kind: MemoryEntry["kind"], id: string, body: string, extra: Partial<MemoryEntry> = {}): MemoryEntry {
  return {
    id,
    projectId: "demo",
    kind,
    title: `Title of ${id}`,
    body,
    anchor: { date: "2026-12-05" },
    evidence: [],
    acceptance: { by: OWNER, at: "2026-12-05T00:00:00.000Z", mode: "human-web", edited: false },
    source: { proposedBy: OWNER },
    createdAt: "2026-12-05T00:00:00.000Z",
    updatedAt: "2026-12-05T00:00:00.000Z",
    ...extra,
  };
}

export function workItem(id: string, extra: Partial<WorkItem> = {}): WorkItem {
  return {
    id,
    projectId: "demo",
    title: `Work ${id}`,
    intent: "Please make it better.",
    source: { type: "manual" },
    status: "new",
    createdAt: "2026-12-05T00:00:00.000Z",
    createdBy: OWNER,
    updatedAt: "2026-12-05T00:00:00.000Z",
    ...extra,
  };
}

export interface StubOptions {
  type?: JobType;
  repoPath?: string;
  project?: Partial<Project>;
  codeAreas?: CodeArea[];
  memory?: MemoryEntry[];
  queue?: Partial<QueueItem>[];
  workItems?: WorkItem[];
  params?: Record<string, unknown>;
  budget?: number;
  /** Makes createWorkItem fail for these issue numbers, as the core does for a duplicate. */
  conflictOn?: number[];
  /** Accepted specs by work item id, returned by getWorkItem. */
  specs?: Record<string, WorkSpec>;
  /** Makes openWorkspace fail, as the core does outside act mode. */
  openWorkspaceError?: Error;
  /** Changes what commitWorkspace returns; `n` counts the calls from 1. */
  onCommit?: (change: WorkspaceChange, n: number) => WorkspaceChange;
  /** A change that is already built, for the review, revise, open-pr and merge jobs. */
  change?: WorkChange;
  /** What the first submitChange sets as next. Default "review". */
  nextAfterBuild?: WorkChange["next"];
  diff?: { diff: string; truncated: boolean; available: boolean };
  /** What finalizeChange answers. Default: not merged, waiting for a person. */
  finalize?: { merged: boolean; mergeCommit?: string; held?: string };
  /** What syncPullRequests answers, or the error it throws. */
  synced?: { merged: string[]; closed: string[] } | Error;
  /** Makes submitChange fail, as the core does for a tier 0 file. */
  submitError?: Error;
  /**
   * Called with each submitChange input (`n` counts from 1) before it is recorded; may throw, as the
   * core does for text over a limit. As in the core, a `TooLongError` with `acceptOverLimit` set
   * records the change with `lengthOverruns` instead.
   */
  submitCheck?: (input: SubmitInput, n: number) => void;
  /** Called with each propose input (`n` counts from 1) before it is recorded; may throw, with the same exception as `submitCheck`. */
  proposeCheck?: (input: ProposeInput, n: number) => void;
  /** Image links by work item id: stageImages writes one PNG per link into a temp folder, as the core does. */
  images?: Record<string, string[]>;
  /** The project's directory in the yard, as the core sets it on every job. */
  projectYardDir?: string;
  /** The shipyard's hosts; the stub puts them before the project's own, as the core does. */
  shipyardHosts?: string[];
  /** Skill names per role: stageSkills answers with them, at a made-up folder, and records each role asked for. */
  skills?: Partial<Record<SkillRole, string[]>>;
}

export type SubmitInput = Parameters<JobContext["submitChange"]>[1];
export type SubmitOptions = Parameters<JobContext["submitChange"]>[2];

/** Runs a stub check as the core runs its limits: a `TooLongError` with `accept` set gives the overruns to record. */
function overLimit(check: () => void, accept: boolean): LengthOverrun[] {
  try {
    check();
    return [];
  } catch (error) {
    if (accept && error instanceof TooLongError) return error.overruns;
    throw error;
  }
}

/** A built change waiting for its next task. */
export function workChange(workItemId: string, extra: Partial<WorkChange> = {}): WorkChange {
  return {
    workItemId,
    branch: `shipyard/${workItemId}`,
    baseCommit: "base000000000000",
    headCommit: "head000000000000",
    files: [{ path: "src/api/jobs.ts", status: "modified", areaId: "api", tier: 2 }],
    tier: 2,
    checks: [{ command: "npm test", ok: true, exitCode: 0, durationMs: 10, outputTail: "ok\n" }],
    outsideSpec: [],
    reviews: [],
    account: "BUILDER-ACCOUNT: I changed `src/api/jobs.ts`.",
    next: "review",
    budgetUsd: 5,
    spentUsd: 1,
    updatedAt: "2026-12-05T00:00:00.000Z",
    ...extra,
  };
}

/** Every file under `dir`, relative, with forward slashes. `.git` is left out. */
function filesUnder(dir: string, prefix = ""): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    if (entry.name === ".git") return [];
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    return entry.isDirectory() ? filesUnder(nodePath.join(dir, entry.name), rel) : [rel];
  });
}

export function stubContext(worker: Worker, options: StubOptions = {}) {
  const type = options.type ?? "relearn-map";
  const actor: Actor = { kind: "system", id: type, via: "job", jobId: "job-1" };
  const project: Project = {
    id: "demo",
    name: "Demo",
    owner: { name: "Owner" },
    people: [],
    repo: options.repoPath ? { path: options.repoPath } : {},
    signals: [],
    mode: { storage: "overlay", access: "observe" },
    entry: "relearn",
    createdAt: "2026-12-05T00:00:00.000Z",
    createdBy: OWNER,
    ...options.project,
  };
  const policy: Policy = {
    projectId: "demo",
    codeAreas: options.codeAreas ?? [],
    knowledgeAreas: DEFAULT_KNOWLEDGE_AREAS,
    updatedAt: "2026-12-05T00:00:00.000Z",
  };
  const job: Job = {
    id: "job-1",
    projectId: "demo",
    type,
    status: "running",
    budgetUsd: options.budget ?? 2,
    spentUsd: 0,
    worker: worker.name,
    startedBy: OWNER,
    createdAt: "2026-12-05T00:00:00.000Z",
    itemIds: [],
    log: [],
    ...(options.params ? { params: options.params } : {}),
  };
  const proposed: ProposeInput[] = [];
  /** Every markMemoryChecked call, in order. */
  const checked: { kind: MemoryEntry["kind"]; id: string; commit: string }[] = [];
  const logs: string[] = [];
  const workItems: WorkItem[] = [...(options.workItems ?? [])];
  const statusMoves: string[] = [];
  const proposedTiers: { areaId: string; tier: Tier; evidence: string[] }[] = [];
  const commits: string[] = [];
  let workspacePath: string | undefined;
  let change: WorkChange | undefined = options.change ? structuredClone(options.change) : undefined;
  const submitted: SubmitInput[] = [];
  /** The options of each call to propose or submitChange, in order, recorded or refused. */
  const submitOptions: SubmitOptions[] = [];
  let submitCalls = 0;
  let proposeCalls = 0;
  const reviews: ReviewInput[] = [];
  const workspaceRequests: { id: string; reset: boolean }[] = [];
  const calls: string[] = [];
  let lastCommit: WorkspaceChange | undefined;
  const stagedDirs: string[] = [];
  /** Every role stageSkills was called with, in order. */
  const skillRoles: SkillRole[] = [];
  /** Every createWorkItem input, in order. */
  const created: CreateWorkItemInput[] = [];

  const requireChange = (): WorkChange => {
    if (!change) throw new ShipyardError("not_found", "This work item has no built change.");
    return change;
  };

  const find = (id: string) => {
    const item = workItems.find((candidate) => candidate.id === id);
    if (!item) throw new ShipyardError("not_found", `No work item ${id}`);
    return item;
  };

  const ctx: JobContext = {
    job,
    project,
    allowedDomains: [...new Set([...(options.shipyardHosts ?? []), ...(project.sandbox?.allowedDomains ?? [])])],
    policy,
    worker,
    actor,
    remainingBudgetUsd: () => job.budgetUsd - job.spentUsd,
    addSpend: (usd) => {
      job.spentUsd += usd;
    },
    log: (message) => {
      logs.push(message);
    },
    // The handler tests do not look at the transcript; the core's tests cover it.
    transcript: { startTask: () => {}, append: () => {} },
    propose: async (input, opts) => {
      submitOptions.push(opts);
      const overruns = overLimit(() => options.proposeCheck?.(input, ++proposeCalls), opts?.acceptOverLimit === true);
      proposed.push(
        overruns.length > 0 ? { ...input, payload: { ...(input.payload as object), lengthOverruns: overruns } as unknown as ProposeInput["payload"] } : input,
      );
      return { id: `q-${proposed.length}`, projectId: "demo", status: "pending", ...input } as unknown as QueueItem;
    },
    listMemory: async (filter) =>
      (options.memory ?? []).filter(
        (entry) => (!filter?.kind || entry.kind === filter.kind) && (!filter?.areaId || entry.areaId === filter.areaId),
      ),
    markMemoryChecked: async (kind, id, commit) => {
      checked.push({ kind, id, commit });
      // As the core: only `checked` changes on the entry.
      const entry = options.memory?.find((one) => one.kind === kind && one.id === id);
      if (entry) entry.checked = { commit, at: "2026-12-06T00:00:00.000Z", jobId: job.id };
    },
    listQueue: async (filter) =>
      ((options.queue ?? []) as QueueItem[]).filter(
        (item) => (!filter?.status || item.status === filter.status) && (!filter?.kind || item.kind === filter.kind),
      ),
    listWorkItems: async (filter) => workItems.filter((item) => !filter?.status || item.status === filter.status),
    getWorkItem: async (id) => ({ item: find(id), ...(options.specs?.[id] ? { spec: options.specs[id] } : {}) }),
    stageImages: async (id) => {
      const links = options.images?.[id] ?? [];
      if (links.length === 0) return [];
      const dir = mkdtempSync(nodePath.join(tmpdir(), "shipyard-images-"));
      stagedDirs.push(dir);
      return links.map((link, i) => {
        const file = nodePath.join(dir, `${i + 1}.png`);
        writeFileSync(file, PNG);
        return { path: file, link };
      });
    },
    stageSkills: async (role) => {
      skillRoles.push(role);
      const names = options.skills?.[role] ?? [];
      if (!names.length) return undefined;
      // As the core: recorded on the job, not loaded yet.
      job.skills = names.map((name) => ({ name, source: "user", hash: "stub", loaded: false }));
      return { path: `/tmp/shipyard-skills-${role}`, names, role };
    },
    markSkillsLoaded: (names) => {
      for (const record of job.skills ?? []) if (names.includes(record.name)) record.loaded = true;
    },
    ...(options.projectYardDir ? { projectYardDir: options.projectYardDir } : {}),
    createWorkItem: async (input: CreateWorkItemInput) => {
      created.push(input);
      const source = input.source ?? { type: "manual" };
      if (source.type === "github-issue" && options.conflictOn?.includes(source.number)) {
        throw new ShipyardError("conflict", "A work item for this issue already exists.");
      }
      const item = workItem(`w-${workItems.length + 1}`, { title: input.title, intent: input.intent, source, createdBy: actor });
      workItems.push(item);
      return item;
    },
    setWorkStatus: async (id, status) => {
      const item = find(id);
      statusMoves.push(`${item.status}->${status}`);
      item.status = status;
      return item;
    },
    setProposedTier: async (areaId, tier, evidence) => {
      proposedTiers.push({ areaId, tier, evidence });
    },
    // A plain temp folder stands in for the worktree; every file in it counts as added.
    openWorkspace: async (id) => {
      if (options.openWorkspaceError) throw options.openWorkspaceError;
      const item = find(id);
      statusMoves.push(`${item.status}->building`);
      item.status = "building";
      workspacePath = mkdtempSync(nodePath.join(tmpdir(), "shipyard-ws-"));
      return { path: workspacePath, branch: `shipyard/${id}`, baseCommit: "base000000000000" };
    },
    commitWorkspace: async (_id, message) => {
      if (!workspacePath) throw new Error("commitWorkspace before openWorkspace");
      commits.push(message);
      const files = classifyPaths(
        policy,
        filesUnder(workspacePath).map((path) => ({ path, status: "added" as const })),
      );
      const change: WorkspaceChange = {
        headCommit: `head${commits.length}`,
        files,
        blocked: files.filter((file) => file.tier === 0),
        ignored: [],
      };
      lastCommit = options.onCommit ? options.onCommit(change, commits.length) : change;
      return lastCommit;
    },
    getWorkspace: async (id, opts) => {
      find(id);
      requireChange();
      workspaceRequests.push({ id, reset: opts?.reset === true });
      workspacePath ??= mkdtempSync(nodePath.join(tmpdir(), "shipyard-ws-"));
      return { path: workspacePath, branch: requireChange().branch, baseCommit: requireChange().baseCommit };
    },
    submitChange: async (id, input, opts) => {
      if (options.submitError) throw options.submitError;
      const item = find(id);
      if (!lastCommit) throw new Error("submitChange before commitWorkspace");
      submitOptions.push(opts);
      const overruns = overLimit(() => options.submitCheck?.(input, ++submitCalls), opts?.acceptOverLimit === true);
      submitted.push(input);
      const files = lastCommit.files;
      const base = {
        files,
        tier: changeTier(files, input.checks),
        checks: input.checks,
        account: input.account,
        headCommit: lastCommit.headCommit,
        updatedAt: "2026-12-06T00:00:00.000Z",
        ...(overruns.length > 0 ? { lengthOverruns: overruns } : {}),
      };
      if (change) {
        change = { ...change, ...base, next: "review" };
      } else {
        statusMoves.push(`${item.status}->in-review`);
        item.status = "in-review";
        change = {
          workItemId: id,
          branch: `shipyard/${id}`,
          baseCommit: "base000000000000",
          outsideSpec: [],
          reviews: [],
          next: options.nextAfterBuild ?? "review",
          budgetUsd: job.budgetUsd,
          spentUsd: 0,
          ...base,
        };
      }
      return change;
    },
    getChange: async (id) => {
      find(id);
      return requireChange();
    },
    getChangeDiff: async (id) => {
      find(id);
      return options.diff ?? { diff: "diff --git a/src/api/jobs.ts b/src/api/jobs.ts\n+DIFF-LINE\n", truncated: false, available: true };
    },
    openPullRequest: async (id) => {
      find(id);
      calls.push("openPullRequest");
      change = {
        ...requireChange(),
        ...(project.repo.remote
          ? { pr: { repo: "acme/demo", number: 7, url: "https://github.com/acme/demo/pull/7" } }
          : {}),
        next: "review",
      };
      return change;
    },
    recordReview: async (id, review) => {
      find(id);
      const current = requireChange();
      reviews.push(review);
      const passed = reviewPassed(review);
      const rounds = [
        ...current.reviews,
        { round: current.reviews.length + 1, jobId: job.id, at: "2026-12-06T00:00:00.000Z", headCommit: current.headCommit, passed, ...review },
      ];
      const exhausted = !passed && rounds.length >= MAX_REVIEW_ROUNDS;
      change = {
        ...current,
        reviews: rounds,
        next: passed || exhausted ? "merge" : "revise",
        ...(exhausted ? { escalated: `The review did not pass after ${rounds.length} rounds.` } : {}),
      };
      return change;
    },
    finalizeChange: async (id) => {
      const item = find(id);
      calls.push("finalizeChange");
      const answer = options.finalize ?? { merged: false };
      if (answer.merged) {
        item.status = "done";
        if (answer.mergeCommit) item.mergeCommit = answer.mergeCommit;
        change = { ...requireChange(), next: null };
      } else {
        item.status = "change-review";
        change = { ...requireChange(), next: "decision", itemId: "q-change", ...(answer.held ? { held: answer.held } : {}) };
      }
      return { merged: answer.merged, change };
    },
    checkHandResolution: async (id) => {
      find(id);
      calls.push("checkHandResolution");
      return requireChange();
    },
    syncPullRequests: async () => {
      calls.push("syncPullRequests");
      if (options.synced instanceof Error) throw options.synced;
      return options.synced ?? { merged: [], closed: [] };
    },
    signal: new AbortController().signal,
  };
  return {
    ctx,
    proposed,
    checked,
    logs,
    job,
    project,
    policy,
    workItems,
    created,
    statusMoves,
    proposedTiers,
    commits,
    submitted,
    submitOptions,
    reviews,
    workspaceRequests,
    calls,
    skillRoles,
    change: () => change,
    workspace: () => workspacePath,
    /** Uses this folder as the worktree of an already built change. */
    useWorkspace: (dir: string) => {
      workspacePath = dir;
    },
    cleanup: () => {
      if (workspacePath) rmSync(workspacePath, { recursive: true, force: true });
      for (const dir of stagedDirs) rmSync(dir, { recursive: true, force: true });
    },
  };
}
