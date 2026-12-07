import { mkdtempSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import nodePath from "node:path";
import { classifyPaths } from "../src/core/paths.js";
import {
  DEFAULT_KNOWLEDGE_AREAS,
  ShipyardError,
  type Actor,
  type CodeArea,
  type CreateWorkItemInput,
  type Job,
  type JobContext,
  type JobType,
  type MemoryEntry,
  type Policy,
  type Project,
  type ProposeInput,
  type QueueItem,
  type Tier,
  type Worker,
  type WorkItem,
  type WorkSpec,
  type WorkspaceChange,
} from "../src/core/types.js";

/** Not a test file: an in-memory JobContext for the job handler tests. */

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
  const logs: string[] = [];
  const workItems: WorkItem[] = [...(options.workItems ?? [])];
  const statusMoves: string[] = [];
  const proposedTiers: { areaId: string; tier: Tier; evidence: string[] }[] = [];
  const commits: string[] = [];
  let workspacePath: string | undefined;

  const find = (id: string) => {
    const item = workItems.find((candidate) => candidate.id === id);
    if (!item) throw new ShipyardError("not_found", `No work item ${id}`);
    return item;
  };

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
    log: (message) => {
      logs.push(message);
    },
    propose: async (input) => {
      proposed.push(input);
      return { id: `q-${proposed.length}`, projectId: "demo", status: "pending", ...input } as unknown as QueueItem;
    },
    listMemory: async (filter) =>
      (options.memory ?? []).filter(
        (entry) => (!filter?.kind || entry.kind === filter.kind) && (!filter?.areaId || entry.areaId === filter.areaId),
      ),
    listQueue: async (filter) =>
      ((options.queue ?? []) as QueueItem[]).filter(
        (item) => (!filter?.status || item.status === filter.status) && (!filter?.kind || item.kind === filter.kind),
      ),
    listWorkItems: async (filter) => workItems.filter((item) => !filter?.status || item.status === filter.status),
    getWorkItem: async (id) => ({ item: find(id), ...(options.specs?.[id] ? { spec: options.specs[id] } : {}) }),
    createWorkItem: async (input: CreateWorkItemInput) => {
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
      return options.onCommit ? options.onCommit(change, commits.length) : change;
    },
    signal: new AbortController().signal,
  };
  return { ctx, proposed, logs, job, project, policy, workItems, statusMoves, proposedTiers, commits, workspace: () => workspacePath };
}
