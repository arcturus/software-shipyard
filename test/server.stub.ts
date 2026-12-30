import {
  BUG_SIGNAL_DEFAULTS,
  DEFAULT_KNOWLEDGE_AREAS,
  INCIDENT_LIMITATION,
  OWNER_ONLY_KINDS,
  ShipyardError,
  specAssumptions,
  specQuestions,
  type Activity,
  type IntakeState,
  type Actor,
  type AreaChange,
  type ChatTurn,
  type CreateProjectInput,
  type CreateWorkItemInput,
  type DecideInput,
  type EnabledSkill,
  type Guide,
  type GuidePayload,
  type IncidentReview,
  type Job,
  type MemoryEntry,
  type MemoryKind,
  type Permission,
  type Policy,
  type Project,
  type ProposeInput,
  type QueueItem,
  type ShipyardCore,
  type SpecPayload,
  type StartJobInput,
  type Tier,
  type TranscriptLine,
  type UpdateProjectInput,
  type WorkChange,
  type WorkItem,
  type WorkSpec,
} from "../src/core/types.js";
import type { Tokens } from "../src/server/tokens.js";
import { planAreaChange } from "../src/core/validate.js";

/**
 * An in-memory stand-in for the core, for testing the front ends. It keeps
 * just enough behaviour to exercise the routes, and records every call with
 * the actor it was given.
 */

export const NOW = "2026-12-05T10:00:00.000Z";

export interface StubCore extends ShipyardCore {
  calls: { method: string; args: unknown[] }[];
  projects: Map<string, Project>;
  policies: Map<string, Policy>;
  items: QueueItem[];
  memory: MemoryEntry[];
  jobs: Job[];
  activity: Activity[];
  /** The intake state of each project, by project id. */
  intakeStates: Map<string, IntakeState>;
  work: WorkItem[];
  specs: Map<string, WorkSpec>;
  /** Diffs of change items, by `<projectId>/<itemId>`. A change item with none has lost its commits. */
  diffs: Map<string, string>;
  /** The state of built changes, by `<projectId>/<workItemId>`. */
  changes: Map<string, WorkChange>;
  /** Diffs by work item, `<projectId>/<workItemId>`. */
  workDiffs: Map<string, string>;
  /** Transcript lines by job id. A job with none and `hasTranscript` lost it to retention. */
  transcripts: Map<string, TranscriptLine[]>;
  /** Kept command outputs by file name, for `getJobOutput`. */
  outputs: Map<string, string>;
  /** The yard's guides, and its `guide` items. */
  guides: Guide[];
  guideItems: QueueItem[];
  /** Chat turns, oldest first. A turn sent through `sendChat` reads a file, writes its reply in two pieces and ends. */
  chat: ChatTurn[];
}

const SYSTEM: Actor = { kind: "system", id: "seed", via: "job" };

export function makeProject(id: string): Project {
  return {
    id,
    name: id.toUpperCase(),
    owner: { name: "Owner" },
    people: [],
    repo: {},
    signals: [],
    mode: { storage: "overlay", access: "observe" },
    entry: "relearn",
    createdAt: NOW,
    createdBy: SYSTEM,
  };
}

export function makeItem(projectId: string, id: string, kind: QueueItem["kind"], tier: Tier): QueueItem {
  return {
    id,
    projectId,
    kind,
    title: `${kind} ${id}`,
    body: "Body",
    anchor: { date: "2026-12-05" },
    evidence: [],
    status: "pending",
    tier,
    proposedBy: SYSTEM,
    createdAt: NOW,
  };
}

export function makeEntry(projectId: string, id: string, kind: MemoryKind, areaId?: string): MemoryEntry {
  return {
    id,
    projectId,
    kind,
    title: `Entry ${id}`,
    body: `About ${id}`,
    ...(areaId ? { areaId } : {}),
    anchor: { date: "2026-12-05" },
    evidence: [],
    acceptance: { by: { kind: "human", id: "owner", via: "web" }, at: NOW, mode: "human-web", edited: false },
    source: { proposedBy: SYSTEM },
    createdAt: NOW,
    updatedAt: NOW,
  };
}

export function makeWorkItem(projectId: string, id: string, status: WorkItem["status"] = "new"): WorkItem {
  return {
    id,
    projectId,
    title: `Work ${id}`,
    intent: `Please do ${id}.`,
    source: { type: "manual" },
    status,
    createdAt: NOW,
    createdBy: SYSTEM,
    updatedAt: NOW,
  };
}

export function makeJob(projectId: string, id: string): Job {
  return {
    id,
    projectId,
    type: "relearn-map",
    status: "queued",
    budgetUsd: 2,
    spentUsd: 0,
    worker: "fake",
    startedBy: SYSTEM,
    createdAt: NOW,
    itemIds: [],
    log: [],
  };
}

export function createStubCore(): StubCore {
  const calls: StubCore["calls"] = [];
  const projects = new Map<string, Project>();
  const policies = new Map<string, Policy>();
  const items: QueueItem[] = [];
  const memory: MemoryEntry[] = [];
  const jobs: Job[] = [];
  const activity: Activity[] = [];
  const intakeStates = new Map<string, IntakeState>();
  const work: WorkItem[] = [];
  const specs = new Map<string, WorkSpec>();
  const diffs = new Map<string, string>();
  const changes = new Map<string, WorkChange>();
  const workDiffs = new Map<string, string>();
  const transcripts = new Map<string, TranscriptLine[]>();
  const outputs = new Map<string, string>();
  const guides: Guide[] = [];
  const guideItems: QueueItem[] = [];
  const chat: ChatTurn[] = [];

  const record = (method: string, ...args: unknown[]) => calls.push({ method, args });
  const needGuide = (id: string): Guide => {
    const guide = guides.find((g) => g.id === id);
    if (!guide) throw new ShipyardError("not_found", `No guide "${id}".`);
    return guide;
  };
  const needGuideItem = (id: string): QueueItem => {
    const item = guideItems.find((i) => i.id === id);
    if (!item) throw new ShipyardError("not_found", `No guide item "${id}".`);
    return item;
  };

  const needProject = (id: string): Project => {
    const project = projects.get(id);
    if (!project) throw new ShipyardError("not_found", `Project "${id}" not found.`);
    return project;
  };
  const needItem = (projectId: string, itemId: string): QueueItem => {
    needProject(projectId);
    const item = items.find((i) => i.projectId === projectId && i.id === itemId);
    if (!item) throw new ShipyardError("not_found", `Item "${itemId}" not found.`);
    return item;
  };
  const needWork = (projectId: string, workItemId: string): WorkItem => {
    needProject(projectId);
    const item = work.find((w) => w.projectId === projectId && w.id === workItemId);
    if (!item) throw new ShipyardError("not_found", `Work item "${workItemId}" not found.`);
    return item;
  };
  const stubReview = (projectId: string, workItemId: string, state: IncidentReview["state"]): IncidentReview => ({
    projectId,
    workItemId,
    state,
    summary: "",
    whys: [],
    factors: [],
    actions: [],
    limitation: INCIDENT_LIMITATION,
    startedAt: "2026-12-27T00:00:00.000Z",
    startedBy: { kind: "human", id: "owner", via: "web" },
  });
  const shipyardHosts: string[] = [];
  const shipyardSkills: EnabledSkill[] = [];
  const ownerOnly = (actor: Actor): void => {
    if (!(actor.kind === "human" && actor.via === "web")) {
      throw new ShipyardError("forbidden", "Only the owner, in the web app.");
    }
  };
  const changeAreas = (projectId: string, change: AreaChange): Policy => {
    needProject(projectId);
    const policy = policies.get(projectId);
    if (!policy) throw new ShipyardError("invalid", "The project has no policy.");
    policy.codeAreas = planAreaChange(policy.codeAreas, change).areas;
    return policy;
  };
  const permission = (item: QueueItem, actor: Actor): Permission => {
    if (actor.kind === "system") return { allowed: false, reason: "A system actor can never decide." };
    if (item.tier === 3 && actor.kind !== "human") {
      return { allowed: false, reason: "Tier 3: only the owner, in the web app." };
    }
    return { allowed: true, reason: "Allowed by the policy." };
  };

  return {
    calls,
    projects,
    policies,
    items,
    memory,
    jobs,
    activity,
    intakeStates,
    work,
    specs,
    diffs,
    changes,
    workDiffs,
    transcripts,
    outputs,
    guides,
    guideItems,
    chat,

    async listProjects() {
      record("listProjects");
      return [...projects.values()];
    },
    async getProject(projectId) {
      record("getProject", projectId);
      return needProject(projectId);
    },
    async createProject(input: CreateProjectInput, actor: Actor) {
      record("createProject", input, actor);
      if (!/^[a-z0-9][a-z0-9-]{1,40}$/.test(input.id)) throw new ShipyardError("invalid", "Bad project id.");
      if (projects.has(input.id)) throw new ShipyardError("conflict", `Project "${input.id}" already exists.`);
      const project: Project = {
        ...makeProject(input.id),
        name: input.name,
        owner: input.owner,
        entry: input.entry,
        createdBy: actor,
      };
      // Like the core: `build` is ignored, and only the owner may start a project in act mode.
      const byOwner = actor.kind === "human" && actor.via === "web";
      project.mode = {
        storage: input.mode?.storage ?? "overlay",
        access: byOwner ? (input.mode?.access ?? "observe") : "observe",
      };
      projects.set(project.id, project);
      policies.set(project.id, {
        projectId: project.id,
        codeAreas: [],
        knowledgeAreas: DEFAULT_KNOWLEDGE_AREAS,
        updatedAt: NOW,
      });
      return project;
    },
    async updateProject(projectId, input: UpdateProjectInput, actor: Actor) {
      record("updateProject", projectId, input, actor);
      const project = needProject(projectId);
      ownerOnly(actor);
      const { mode, ...rest } = input;
      Object.assign(project, rest);
      if (mode) project.mode = { ...project.mode, ...mode };
      return project;
    },
    async updateCheckout(projectId, options, actor: Actor) {
      record("updateCheckout", projectId, options, actor);
      needProject(projectId);
      // Like the core: only the owner may discard, and a busy project is refused. The stub reads no git.
      if (options.discardLocal) ownerOnly(actor);
      if (jobs.some((j) => j.projectId === projectId && (j.status === "queued" || j.status === "running"))) {
        throw new ShipyardError("conflict", "A job is queued or running for this project.");
      }
      return { branch: "main", before: "a".repeat(40), after: "b".repeat(40), reset: options.discardLocal === true };
    },

    async getPolicy(projectId) {
      record("getPolicy", projectId);
      needProject(projectId);
      return (
        policies.get(projectId) ?? { projectId, codeAreas: [], knowledgeAreas: DEFAULT_KNOWLEDGE_AREAS, updatedAt: NOW }
      );
    },

    async setAreaTier(projectId, areaId, to, note, actor) {
      record("setAreaTier", projectId, areaId, to, note, actor);
      needProject(projectId);
      ownerOnly(actor);
      if (![0, 1, 2, 3].includes(to)) throw new ShipyardError("invalid", "A tier must be 0, 1, 2 or 3.");
      const policy = policies.get(projectId);
      const area = policy?.codeAreas.find((a) => a.id === areaId);
      if (!policy || !area) throw new ShipyardError("invalid", `No code area "${areaId}" in the policy.`);
      area.tierInEffect = to;
      if (area.proposedTier === to) delete area.proposedTier;
      return policy;
    },
    async setAreaPaths(projectId, areaId, paths, actor) {
      record("setAreaPaths", projectId, areaId, paths, actor);
      needProject(projectId);
      ownerOnly(actor);
      const policy = policies.get(projectId);
      const area = policy?.codeAreas.find((a) => a.id === areaId);
      if (!policy || !area) throw new ShipyardError("invalid", `No code area "${areaId}" in the policy.`);
      if (paths.length === 0 || paths.some((p) => p.trim() === "" || p.startsWith("/") || p.split("/").includes(".."))) {
        throw new ShipyardError("invalid", "The area needs paths inside the repository.");
      }
      area.paths = paths.map((p) => p.trim());
      return policy;
    },
    async createArea(projectId, input, tier, actor) {
      record("createArea", projectId, input, tier, actor);
      ownerOnly(actor);
      return changeAreas(projectId, { action: "create", ...input, tier });
    },
    async editArea(projectId, areaId, input, actor) {
      record("editArea", projectId, areaId, input, actor);
      ownerOnly(actor);
      return changeAreas(projectId, { action: "edit", id: areaId, ...input });
    },
    async splitArea(projectId, fromAreaId, input, actor) {
      record("splitArea", projectId, fromAreaId, input, actor);
      ownerOnly(actor);
      return changeAreas(projectId, { action: "split", fromAreaId, ...input });
    },
    async deleteArea(projectId, areaId, actor) {
      record("deleteArea", projectId, areaId, actor);
      ownerOnly(actor);
      return changeAreas(projectId, { action: "delete", id: areaId });
    },
    async previewAreaChange(projectId, change) {
      record("previewAreaChange", projectId, change);
      needProject(projectId);
      planAreaChange(policies.get(projectId)?.codeAreas ?? [], change);
      // The stub reads no git: the core lists the checkout's files.
      return { files: [], total: 0, tierChanges: 0, looser: 0, reason: "The stub reads no checkout." };
    },
    async unmappedFiles(projectId) {
      record("unmappedFiles", projectId);
      // Like the core without a checkout; the stub reads no git.
      if (!needProject(projectId).repo.path) return { files: [], total: 0, reason: `Project ${projectId} has no local git checkout (repo.path) to read.` };
      return { files: [{ path: "src/schemas.ts", suggestedAreaId: "backend" }, { path: "notes.txt" }], total: 2 };
    },
    async propose(projectId, input: ProposeInput, actor: Actor) {
      record("propose", projectId, input, actor);
      needProject(projectId);
      const item: QueueItem = {
        ...makeItem(projectId, `q-${items.length + 1}`, input.kind, OWNER_ONLY_KINDS.includes(input.kind) ? 3 : 2),
        title: input.title,
        body: input.body,
        evidence: input.evidence ?? [],
        ...(input.areaId ? { areaId: input.areaId } : {}),
        proposedBy: actor,
      };
      items.push(item);
      return item;
    },
    async listQueue(filter) {
      record("listQueue", filter);
      return items.filter(
        (i) =>
          (!filter?.projectId || i.projectId === filter.projectId) &&
          (!filter?.status || i.status === filter.status) &&
          (!filter?.kind || i.kind === filter.kind),
      );
    },
    async getQueueItem(projectId, itemId) {
      record("getQueueItem", projectId, itemId);
      return needItem(projectId, itemId);
    },
    async readBranchState(projectId, itemId) {
      record("readBranchState", projectId, itemId);
      const item = needItem(projectId, itemId);
      if (item.kind !== "change" || item.status !== "pending") return undefined;
      // The stub reads no git: it returns the state stored on the item, if any.
      return (item.payload as Partial<WorkChange> | undefined)?.branchState;
    },
    async canDecide(projectId, itemId, actor) {
      record("canDecide", projectId, itemId, actor);
      return permission(needItem(projectId, itemId), actor);
    },
    async decideQueueItem(projectId, itemId, input: DecideInput, actor: Actor) {
      record("decideQueueItem", projectId, itemId, input, actor);
      const item = needItem(projectId, itemId);
      if (item.status !== "pending") throw new ShipyardError("conflict", "This item was already decided.");
      const allowed = permission(item, actor);
      if (!allowed.allowed) throw new ShipyardError("forbidden", allowed.reason);
      item.status = input.decision === "accept" ? "accepted" : "rejected";
      item.decision = {
        by: actor,
        at: NOW,
        ...(input.note ? { note: input.note } : {}),
        edited: input.editedBody !== undefined || input.editedTitle !== undefined || input.editedPayload !== undefined,
        mode: actor.kind === "agent" ? "agent-on-instruction" : "human-web",
      };
      return item;
    },
    async settleSpecQuestion(projectId, itemId, index, input, actor) {
      record("settleSpecQuestion", projectId, itemId, index, input, actor);
      const item = needItem(projectId, itemId);
      ownerOnly(actor);
      if (item.kind !== "spec") throw new ShipyardError("invalid", "Only a spec has open questions.");
      if (item.status !== "pending") throw new ShipyardError("conflict", `This spec was already ${item.status}.`);
      const openQuestions = (item.payload as Partial<SpecPayload> | undefined)?.openQuestions ?? [];
      if (index >= openQuestions.length) throw new ShipyardError("not_found", `No open question ${index + 1}.`);
      const questions = specQuestions(openQuestions, item.questions);
      questions[index] = {
        text: questions[index]!.text,
        state: input.state,
        ...(input.state === "answered" && input.answer ? { answer: input.answer } : {}),
        ...(input.state === "discarded" && input.reason ? { reason: input.reason } : {}),
        settledBy: actor,
        settledAt: NOW,
      };
      item.questions = questions;
      return item;
    },
    async settleSpecAssumption(projectId, itemId, index, input, actor) {
      record("settleSpecAssumption", projectId, itemId, index, input, actor);
      const item = needItem(projectId, itemId);
      ownerOnly(actor);
      if (item.kind !== "spec") throw new ShipyardError("invalid", "Only a spec has assumptions.");
      if (item.status !== "pending") throw new ShipyardError("conflict", `This spec was already ${item.status}.`);
      const records = specAssumptions((item.payload as Partial<SpecPayload> | undefined)?.assumptions, item.assumptionRecords);
      if (index >= records.length) throw new ShipyardError("not_found", `No assumption ${index + 1}.`);
      const { question, assumption, reason } = records[index]!;
      records[index] = {
        question,
        assumption,
        reason,
        state: input.state,
        ...(input.state === "replaced" && input.answer ? { answer: input.answer } : {}),
        settledBy: actor,
        settledAt: NOW,
      };
      item.assumptionRecords = records;
      return item;
    },
    async redraftSpec(projectId, itemId, input, actor) {
      record("redraftSpec", projectId, itemId, input, actor);
      const item = needItem(projectId, itemId);
      ownerOnly(actor);
      if (item.kind !== "spec") throw new ShipyardError("invalid", "Only a spec can be redrafted.");
      if (item.status !== "pending") throw new ShipyardError("conflict", `This spec was already ${item.status}.`);
      const payload = item.payload as Partial<SpecPayload> | undefined;
      const questions = specQuestions(payload?.openQuestions ?? [], item.questions);
      if (!questions.some((question) => question.state !== "open")) {
        throw new ShipyardError("invalid", "Answer or discard at least one open question first.");
      }
      item.status = "replaced";
      item.decision = { by: actor, at: NOW, edited: false, mode: "human-web" };
      const workItemId = payload?.workItemId ?? "";
      const target = work.find((w) => w.projectId === projectId && w.id === workItemId);
      if (target) target.status = "new";
      const job: Job = {
        ...makeJob(projectId, `job-${jobs.length + 1}`),
        type: "shape",
        budgetUsd: input.budgetUsd,
        params: { workItemId, redraftOf: itemId },
        startedBy: actor,
      };
      jobs.push(job);
      return { item, job };
    },
    async resolveChangeConflicts(projectId, itemId, actor) {
      record("resolveChangeConflicts", projectId, itemId, actor);
      const item = needItem(projectId, itemId);
      ownerOnly(actor);
      if (item.kind !== "change") throw new ShipyardError("conflict", "Only a change has conflicts to resolve.");
      if (item.status !== "pending") throw new ShipyardError("conflict", `This change was already ${item.status}.`);
      const payload = item.payload as Partial<WorkChange> | undefined;
      if (!payload?.conflict) throw new ShipyardError("conflict", "This change has no recorded conflict.");
      const workItemId = payload.workItemId ?? "";
      const change: WorkChange = {
        ...(payload as WorkChange),
        account: "",
        next: "revise",
        budgetUsd: 5,
        spentUsd: 0,
        sentBack: { reason: "conflict", at: NOW, target: payload.conflict.target, targetCommit: payload.conflict.targetCommit, files: payload.conflict.files, checks: [] },
        updatedAt: NOW,
      };
      changes.set(`${projectId}/${workItemId}`, change);
      item.status = "replaced";
      item.decision = { by: actor, at: NOW, edited: false, mode: "human-web" };
      const target = work.find((w) => w.projectId === projectId && w.id === workItemId);
      if (target) target.status = "in-review";
      const job: Job = {
        ...makeJob(projectId, `job-${jobs.length + 1}`),
        type: "revise",
        budgetUsd: 5,
        params: { workItemId },
        startedBy: actor,
      };
      jobs.push(job);
      return { item, change, job };
    },
    async resolvedByHand(projectId, itemId, actor) {
      record("resolvedByHand", projectId, itemId, actor);
      const item = needItem(projectId, itemId);
      ownerOnly(actor);
      if (item.kind !== "change") throw new ShipyardError("conflict", "Only a change has a branch to resolve by hand.");
      if (item.status !== "pending") throw new ShipyardError("conflict", `This change was already ${item.status}.`);
      const payload = item.payload as Partial<WorkChange> | undefined;
      if (!payload?.branchMoved) throw new ShipyardError("conflict", "The branch of this change has no commits made by hand.");
      const workItemId = payload.workItemId ?? "";
      const change: WorkChange = {
        ...(payload as WorkChange),
        account: "",
        next: "adopt",
        budgetUsd: 5,
        spentUsd: 0,
        handResolution: {
          at: NOW,
          by: actor,
          previousHead: payload.headCommit ?? "",
          tip: payload.branchMoved.tip,
          baseCommit: payload.baseCommit ?? "",
          commits: [{ sha: payload.branchMoved.tip, author: "Owner", subject: "Resolve the conflict" }],
          state: "checking",
        },
        updatedAt: NOW,
      };
      delete change.branchMoved;
      changes.set(`${projectId}/${workItemId}`, change);
      item.status = "replaced";
      item.decision = { by: actor, at: NOW, edited: false, mode: "human-web" };
      const target = work.find((w) => w.projectId === projectId && w.id === workItemId);
      if (target) target.status = "in-review";
      const job: Job = { ...makeJob(projectId, `job-${jobs.length + 1}`), type: "adopt", budgetUsd: 0, params: { workItemId }, startedBy: actor };
      jobs.push(job);
      return { item, change, job };
    },

    async listMemory(projectId, filter) {
      record("listMemory", projectId, filter);
      needProject(projectId);
      return memory.filter(
        (e) =>
          e.projectId === projectId &&
          (!filter?.kind || e.kind === filter.kind) &&
          (!filter?.areaId || e.areaId === filter.areaId),
      );
    },
    async getMemoryEntry(projectId, kind, entryId) {
      record("getMemoryEntry", projectId, kind, entryId);
      needProject(projectId);
      const entry = memory.find((e) => e.projectId === projectId && e.kind === kind && e.id === entryId);
      if (!entry) throw new ShipyardError("not_found", `Entry "${entryId}" not found.`);
      return entry;
    },
    async searchMemory(projectId, query) {
      record("searchMemory", projectId, query);
      needProject(projectId);
      const q = query.toLowerCase();
      return memory.filter(
        (e) => e.projectId === projectId && (e.title.toLowerCase().includes(q) || e.body.toLowerCase().includes(q)),
      );
    },

    async updateMemoryEntry(projectId, kind, entryId, input, actor) {
      record("updateMemoryEntry", projectId, kind, entryId, input, actor);
      needProject(projectId);
      if (actor.kind !== "human") throw new ShipyardError("forbidden", "Only the owner, in the web app.");
      const entry = memory.find((e) => e.projectId === projectId && e.kind === kind && e.id === entryId);
      if (!entry) throw new ShipyardError("not_found", `Entry "${entryId}" not found.`);
      if (input.title !== undefined) entry.title = input.title;
      if (input.body !== undefined) entry.body = input.body;
      entry.acceptance = { by: actor, at: NOW, mode: "human-web", edited: true };
      entry.updatedAt = NOW;
      return entry;
    },
    async retireMemoryEntry(projectId, kind, entryId, input, actor) {
      record("retireMemoryEntry", projectId, kind, entryId, input, actor);
      needProject(projectId);
      if (actor.kind !== "human") throw new ShipyardError("forbidden", "Only the owner, in the web app.");
      const index = memory.findIndex((e) => e.projectId === projectId && e.kind === kind && e.id === entryId);
      if (index < 0) throw new ShipyardError("not_found", `Entry "${entryId}" not found.`);
      memory.splice(index, 1);
    },
    async countsByProject() {
      record("countsByProject");
      const counts: Record<string, { pending: number; memory: number; work: number }> = {};
      for (const id of projects.keys()) {
        counts[id] = {
          pending: items.filter((i) => i.projectId === id && i.status === "pending").length,
          memory: memory.filter((e) => e.projectId === id).length,
          work: work.filter((w) => w.projectId === id && w.status !== "done" && w.status !== "dropped").length,
        };
      }
      return counts;
    },

    async listWorkItems(projectId, filter) {
      record("listWorkItems", projectId, filter);
      needProject(projectId);
      return work.filter((w) => w.projectId === projectId && (!filter?.status || w.status === filter.status));
    },
    async getWorkItem(projectId, workItemId) {
      record("getWorkItem", projectId, workItemId);
      const item = needWork(projectId, workItemId);
      const spec = specs.get(`${projectId}/${workItemId}`);
      const change = changes.get(`${projectId}/${workItemId}`);
      return { item, ...(spec ? { spec } : {}), ...(change ? { change } : {}) };
    },
    async createWorkItem(projectId, input: CreateWorkItemInput, actor: Actor) {
      record("createWorkItem", projectId, input, actor);
      needProject(projectId);
      const item: WorkItem = {
        ...makeWorkItem(projectId, `w-${work.length + 1}`),
        title: input.title,
        intent: input.intent,
        source: input.source ?? { type: "manual" },
        createdBy: actor,
      };
      work.push(item);
      return item;
    },
    async createGithubIssue(projectId, input, actor) {
      record("createGithubIssue", projectId, input, actor);
      needProject(projectId);
      return { number: 1, url: "https://github.com/acme/demo/issues/1" };
    },
    async commentGithubIssue(projectId, input, actor) {
      record("commentGithubIssue", projectId, input, actor);
      needProject(projectId);
      return { repo: "acme/demo", number: input.number };
    },
    async editGithubIssue(projectId, input, actor) {
      record("editGithubIssue", projectId, input, actor);
      needProject(projectId);
      return { repo: "acme/demo", number: input.number };
    },
    async labelGithubIssue(projectId, input, actor) {
      record("labelGithubIssue", projectId, input, actor);
      needProject(projectId);
      return { repo: "acme/demo", number: input.number };
    },
    async closeGithubIssue(projectId, input, actor) {
      record("closeGithubIssue", projectId, input, actor);
      needProject(projectId);
      return { repo: "acme/demo", number: input.number };
    },
    async reopenGithubIssue(projectId, input, actor) {
      record("reopenGithubIssue", projectId, input, actor);
      needProject(projectId);
      return { repo: "acme/demo", number: input.number };
    },
    async readGithub(projectId, request, actor) {
      record("readGithub", projectId, request, actor);
      needProject(projectId);
      return { source: "GitHub, read at 2026-01-01T00:00:00.000Z; not shipyard memory", truncated: [], data: [] };
    },
    async listCiWatches(projectId) {
      record("listCiWatches", projectId);
      needProject(projectId);
      return [];
    },
    async removeFailedBuild(projectId, workItemId, actor) {
      record("removeFailedBuild", projectId, workItemId, actor);
      const item = needWork(projectId, workItemId);
      ownerOnly(actor);
      if (!item.failedBuild) throw new ShipyardError("conflict", "No failed build to remove.");
      delete item.failedBuild;
      return item;
    },
    async dropWorkItem(projectId, workItemId, input, actor) {
      record("dropWorkItem", projectId, workItemId, input, actor);
      const item = needWork(projectId, workItemId);
      ownerOnly(actor);
      if (item.status === "done") throw new ShipyardError("conflict", "A finished work item cannot be dropped.");
      item.status = "dropped";
      item.dropReason = input.reason;
      return item;
    },
    async startIncidentReview(projectId, workItemId, actor) {
      record("startIncidentReview", projectId, workItemId, actor);
      const item = needWork(projectId, workItemId);
      ownerOnly(actor);
      item.status = "incident-review";
      return stubReview(projectId, workItemId, "waiting");
    },
    async editIncidentReview(projectId, workItemId, input, actor) {
      record("editIncidentReview", projectId, workItemId, input, actor);
      needWork(projectId, workItemId);
      ownerOnly(actor);
      return { ...stubReview(projectId, workItemId, "draft"), summary: input.summary };
    },
    async acceptIncidentReview(projectId, workItemId, input, actor) {
      record("acceptIncidentReview", projectId, workItemId, input, actor);
      const item = needWork(projectId, workItemId);
      ownerOnly(actor);
      item.status = "done";
      return stubReview(projectId, workItemId, "accepted");
    },
    async skipIncidentReview(projectId, workItemId, input, actor) {
      record("skipIncidentReview", projectId, workItemId, input, actor);
      const item = needWork(projectId, workItemId);
      ownerOnly(actor);
      item.status = "done";
      return stubReview(projectId, workItemId, "skipped");
    },
    async restorePreview(projectId, workItemId, actor) {
      record("restorePreview", projectId, workItemId, actor);
      const item = needWork(projectId, workItemId);
      ownerOnly(actor);
      if (item.status !== "dropped") throw new ShipyardError("conflict", `This work item is ${item.status}.`);
      return { status: "ready", pendingSpec: false, issueState: "closed" };
    },
    async restoreWorkItem(projectId, workItemId, actor) {
      record("restoreWorkItem", projectId, workItemId, actor);
      const item = needWork(projectId, workItemId);
      ownerOnly(actor);
      if (item.status !== "dropped") throw new ShipyardError("conflict", `This work item is ${item.status}.`);
      item.status = "ready";
      delete item.dropReason;
      return item;
    },
    async reshapeWorkItem(projectId, workItemId, input, actor) {
      record("reshapeWorkItem", projectId, workItemId, input, actor);
      const item = needWork(projectId, workItemId);
      ownerOnly(actor);
      if (item.status !== "ready") throw new ShipyardError("conflict", `This work item is ${item.status}.`);
      item.status = "new";
      item.specNeedsOwner = true;
      const job: Job = {
        ...makeJob(projectId, `job-${jobs.length + 1}`),
        type: "shape",
        budgetUsd: input.budgetUsd,
        params: { workItemId, reshape: input.instructions },
        startedBy: actor,
      };
      jobs.push(job);
      return { item, job };
    },
    async shapeFirstRead(projectId, input, actor) {
      record("shapeFirstRead", projectId, input, actor);
      ownerOnly(actor);
      const started: Job[] = [];
      const waiting: string[] = [];
      for (const workItemId of input.workItemIds) {
        const item = needWork(projectId, workItemId);
        if (item.status !== "new") throw new ShipyardError("conflict", `This work item is ${item.status}.`);
        // Like a project with one slot: the first starts, the others wait.
        if (started.length > 0) {
          waiting.push(workItemId);
          continue;
        }
        const job: Job = { ...makeJob(projectId, `job-${jobs.length + 1}`), type: "shape", budgetUsd: input.budgetUsd, params: { workItemId }, startedBy: actor };
        jobs.push(job);
        started.push(job);
      }
      return { started, waiting };
    },
    async getWorkImage(projectId, workItemId, file) {
      record("getWorkImage", projectId, workItemId, file);
      const image = needWork(projectId, workItemId).images?.find((entry) => entry.file === file);
      if (!image) throw new ShipyardError("not_found", "No such image.");
      return { data: new Uint8Array([0x89, 0x50, 0x4e, 0x47]), type: image.type };
    },
    async getProofImage(projectId, workItemId, jobId, file) {
      record("getProofImage", projectId, workItemId, jobId, file);
      needWork(projectId, workItemId);
      if (jobId !== "job-proof" || file !== "01.webp") throw new ShipyardError("not_found", "No such screenshot.");
      return { data: new Uint8Array([0x52, 0x49, 0x46, 0x46]), type: "image/webp" };
    },
    async rereadIssue(projectId, workItemId, actor) {
      record("rereadIssue", projectId, workItemId, actor);
      const item = needWork(projectId, workItemId);
      ownerOnly(actor);
      if (item.source.type !== "github-issue") throw new ShipyardError("invalid", "Not from a GitHub issue.");
      const fields = { title: item.title, intent: item.intent, labels: item.source.labels };
      return { item, before: fields, after: fields, changed: false, textChanged: false, canShape: item.status === "new", excludedLabels: [] };
    },

    async getChangeDiff(projectId, itemId) {
      record("getChangeDiff", projectId, itemId);
      const item = needItem(projectId, itemId);
      if (item.kind !== "change") throw new ShipyardError("invalid", "Only a change item has a diff.");
      const diff = diffs.get(`${projectId}/${itemId}`);
      return diff === undefined ? { diff: "", truncated: false, available: false } : { diff, truncated: false, available: true };
    },

    async getWorkChangeDiff(projectId, workItemId) {
      record("getWorkChangeDiff", projectId, workItemId);
      needWork(projectId, workItemId);
      if (!changes.has(`${projectId}/${workItemId}`)) {
        throw new ShipyardError("invalid", "This work item has no built change.");
      }
      const diff = workDiffs.get(`${projectId}/${workItemId}`);
      return diff === undefined ? { diff: "", truncated: false, available: false } : { diff, truncated: false, available: true };
    },

    async startJob(input: StartJobInput, actor: Actor) {
      record("startJob", input, actor);
      needProject(input.projectId);
      if (jobs.some((j) => j.projectId === input.projectId && (j.status === "queued" || j.status === "running"))) {
        throw new ShipyardError("conflict", "A job is already running for this project.");
      }
      const usesWorker = input.type !== "intake" && input.type !== "open-pr" && input.type !== "merge" && input.type !== "adopt";
      if (input.type === "chat") throw new ShipyardError("invalid", 'No handler for job type "chat".');
      const capped = usesWorker;
      if (capped && !(input.budgetUsd !== undefined && input.budgetUsd > 0)) {
        throw new ShipyardError("invalid", "This job needs a budget above zero.");
      }
      if (input.type === "shape") {
        const workItemId = input.params?.workItemId;
        if (typeof workItemId !== "string") throw new ShipyardError("invalid", "shape needs params.workItemId.");
        if (needWork(input.projectId, workItemId).status !== "new") {
          throw new ShipyardError("conflict", "Only a new work item can be shaped.");
        }
      }
      if (input.type === "build") {
        const workItemId = input.params?.workItemId;
        if (typeof workItemId !== "string") throw new ShipyardError("invalid", "build needs params.workItemId.");
        if (needWork(input.projectId, workItemId).status !== "ready") {
          throw new ShipyardError("conflict", "Only a ready work item can be built.");
        }
        if (needProject(input.projectId).mode.access !== "act") {
          throw new ShipyardError("forbidden", "The project is in observe mode. The owner can switch it to act in Edit project.");
        }
      }
      if (input.type === "open-pr" || input.type === "review" || input.type === "revise" || input.type === "merge") {
        const workItemId = input.params?.workItemId;
        if (typeof workItemId !== "string") throw new ShipyardError("invalid", `${input.type} needs params.workItemId.`);
        needWork(input.projectId, workItemId);
        const change = changes.get(`${input.projectId}/${workItemId}`);
        if (!change) throw new ShipyardError("conflict", "This work item has no built change.");
        if (change.next !== input.type) {
          throw new ShipyardError("conflict", `The next step of this change is "${String(change.next)}", not "${input.type}".`);
        }
        if (usesWorker) change.budgetUsd += input.budgetUsd ?? 0;
        delete change.held;
      }
      const job: Job = {
        ...makeJob(input.projectId, `job-${jobs.length + 1}`),
        type: input.type,
        budgetUsd: capped ? (input.budgetUsd ?? 0) : 0,
        ...(input.params ? { params: input.params } : {}),
        startedBy: actor,
      };
      jobs.push(job);
      return job;
    },
    async getJob(jobId) {
      record("getJob", jobId);
      const job = jobs.find((j) => j.id === jobId);
      if (!job) throw new ShipyardError("not_found", `Job "${jobId}" not found.`);
      return job;
    },
    async listJobs(filter) {
      record("listJobs", filter);
      return jobs.filter((j) => !filter?.projectId || j.projectId === filter.projectId);
    },
    async cancelJob(jobId, actor) {
      record("cancelJob", jobId, actor);
      const job = jobs.find((j) => j.id === jobId);
      if (!job) throw new ShipyardError("not_found", `Job "${jobId}" not found.`);
      job.status = "cancelled";
      return job;
    },
    async cancelChain(jobId, actor) {
      record("cancelChain", jobId, actor);
      ownerOnly(actor);
      const job = jobs.find((j) => j.id === jobId);
      if (!job) throw new ShipyardError("not_found", `Job "${jobId}" not found.`);
      if (job.chain?.state !== "pending" && job.chain?.state !== "due") throw new ShipyardError("conflict", `Job ${jobId} has no pending policy chain.`);
      job.chain = { ...job.chain, state: "cancelled" };
      return job;
    },
    async sendChat(projectId, message, actor, onEvent, conversationId) {
      record("sendChat", projectId, message, actor, onEvent, conversationId);
      ownerOnly(actor);
      needProject(projectId);
      if (chat.some((t) => t.projectId === projectId && t.status === "running")) {
        throw new ShipyardError("conflict", "The agent is still answering the last message. Wait for the reply, or cancel it.");
      }
      if (conversationId !== undefined && !chat.some((t) => t.projectId === projectId && t.conversationId === conversationId)) {
        throw new ShipyardError("not_found", `No conversation "${conversationId}" in this project's chat.`);
      }
      const id = `chat-${chat.length + 1}`;
      const turn: ChatTurn = { id, projectId, conversationId: conversationId ?? id, message, status: "running", spentUsd: 0, createdAt: NOW };
      chat.push(turn);
      setTimeout(() => {
        onEvent?.({ type: "progress", message: "Reading README.md" });
        onEvent?.({ type: "text", text: "Hello " });
        onEvent?.({ type: "text", text: "there." });
        Object.assign(turn, { status: "succeeded", reply: "Hello there.", spentUsd: 0.02, finishedAt: NOW });
        onEvent?.({ type: "done", turn: { ...turn } });
      }, 0);
      return { ...turn };
    },
    async listChat(projectId) {
      record("listChat", projectId);
      needProject(projectId);
      return chat.filter((t) => t.projectId === projectId);
    },
    async cancelChat(projectId, actor) {
      record("cancelChat", projectId, actor);
      ownerOnly(actor);
      needProject(projectId);
      const turn = chat.find((t) => t.projectId === projectId && t.status === "running");
      if (!turn) throw new ShipyardError("conflict", "No chat turn is running in this project.");
      Object.assign(turn, { status: "cancelled", error: "Cancelled by the owner.", finishedAt: NOW });
      return turn;
    },
    async getJobOutput(jobId, index) {
      record("getJobOutput", jobId, index);
      const job = jobs.find((j) => j.id === jobId);
      const entry = job?.outputs?.[index];
      if (!job || !entry) throw new ShipyardError("not_found", `Job "${jobId}" has no kept output ${index}.`);
      const text = outputs.get(entry.file);
      return text === undefined ? { available: false, ...entry } : { available: true, ...entry, text };
    },
    async getJobTranscript(jobId, options) {
      record("getJobTranscript", jobId, options);
      const job = jobs.find((j) => j.id === jobId);
      if (!job) throw new ShipyardError("not_found", `Job "${jobId}" not found.`);
      const lines = transcripts.get(jobId);
      if (!lines) return { available: false, reason: job.hasTranscript ? "removed" : "not-recorded" };
      const offset = options?.offset ?? 0;
      const limit = options?.limit ?? 200;
      return { available: true, total: lines.length, offset, messages: lines.slice(offset, offset + limit) };
    },

    async listActivity(filter) {
      record("listActivity", filter);
      const matching = activity.filter((a) => !filter?.projectId || a.projectId === filter.projectId);
      const offset = filter?.offset ?? 0;
      return filter?.limit ? matching.slice(offset, offset + filter.limit) : matching.slice(offset);
    },

    async getIntakeState(projectId) {
      record("getIntakeState", projectId);
      needProject(projectId);
      return intakeStates.get(projectId);
    },

    async listGuides() {
      record("listGuides");
      return guides;
    },
    async getGuide(guideId) {
      record("getGuide", guideId);
      return needGuide(guideId);
    },
    async listGuideItems(filter) {
      record("listGuideItems", filter);
      return guideItems.filter((i) => !filter?.status || i.status === filter.status);
    },
    async getGuideItem(itemId) {
      record("getGuideItem", itemId);
      return needGuideItem(itemId);
    },
    async addGuide(input, actor) {
      record("addGuide", input, actor);
      ownerOnly(actor);
      const payload: GuidePayload = {
        action: "add",
        guideId: `guide-${guideItems.length + 1}`,
        title: input.path,
        repo: input.repo,
        path: input.path,
        role: input.role,
        commit: "c".repeat(40),
        text: "Keep it small.",
      };
      const item: QueueItem = { ...makeItem("", `q-guide-${guideItems.length + 1}`, "guide", 3), body: payload.text, payload, proposedBy: actor };
      guideItems.push(item);
      return item;
    },
    async checkGuideUpdate(guideId, actor) {
      record("checkGuideUpdate", guideId, actor);
      ownerOnly(actor);
      needGuide(guideId);
      return { message: "Nothing changed." };
    },
    async decideGuideItem(itemId, input, actor) {
      record("decideGuideItem", itemId, input, actor);
      const item = needGuideItem(itemId);
      if (item.status !== "pending") throw new ShipyardError("conflict", "This item was already decided.");
      ownerOnly(actor);
      item.status = input.decision === "accept" ? "accepted" : "rejected";
      item.decision = { by: actor, at: NOW, edited: false, mode: "human-web", ...(input.note ? { note: input.note } : {}) };
      return item;
    },
    async removeGuide(guideId, actor) {
      record("removeGuide", guideId, actor);
      ownerOnly(actor);
      guides.splice(guides.indexOf(needGuide(guideId)), 1);
      for (const project of projects.values()) {
        if (!project.guides) continue;
        project.guides = {
          build: (project.guides.build ?? []).filter((id) => id !== guideId),
          review: (project.guides.review ?? []).filter((id) => id !== guideId),
        };
      }
    },
    async setProjectGuides(projectId, input, actor) {
      record("setProjectGuides", projectId, input, actor);
      const project = needProject(projectId);
      ownerOnly(actor);
      project.guides = input;
      return project;
    },
    async getShipyardSettings() {
      record("getShipyardSettings");
      return { allowedDomains: [...shipyardHosts], skills: [...shipyardSkills], bugSignal: { ...BUG_SIGNAL_DEFAULTS } };
    },
    async setShipyardHosts(domains, actor) {
      record("setShipyardHosts", domains, actor);
      ownerOnly(actor);
      shipyardHosts.splice(0, shipyardHosts.length, ...domains);
      return { allowedDomains: [...shipyardHosts], skills: [...shipyardSkills], bugSignal: { ...BUG_SIGNAL_DEFAULTS } };
    },
    async setShipyardSkills(skills, actor) {
      record("setShipyardSkills", skills, actor);
      ownerOnly(actor);
      shipyardSkills.splice(0, shipyardSkills.length, ...skills);
      return { allowedDomains: [...shipyardHosts], skills: [...shipyardSkills], bugSignal: { ...BUG_SIGNAL_DEFAULTS } };
    },
    async listSecrets(projectId, actor) {
      record("listSecrets", projectId, actor);
      needProject(projectId);
      ownerOnly(actor);
      return [];
    },
    async setSecret(projectId, input, actor) {
      record("setSecret", projectId, { ...input, value: "(hidden)" }, actor);
      needProject(projectId);
      ownerOnly(actor);
      return { name: input.name, setAt: NOW };
    },
    async removeSecret(projectId, name, actor) {
      record("removeSecret", projectId, name, actor);
      needProject(projectId);
      ownerOnly(actor);
    },
    async listInstalledSkills(actor) {
      record("listInstalledSkills", actor);
      ownerOnly(actor);
      return [{ name: "pdf", description: "Reads PDF files.", source: "user", size: 120, refs: [] }];
    },
  };
}

/** A build guide in the stub's yard, used by the project "shipyard". */
export function seedGuide(core: StubCore): Guide {
  const owner: Actor = { kind: "human", id: "owner", via: "web" };
  const guide: Guide = {
    id: "ponytail",
    title: "Ponytail",
    repo: "dietrichgebert/ponytail",
    path: ".agents/rules/ponytail.md",
    commit: "5cc6136".padEnd(40, "0"),
    licence: "MIT",
    role: "build",
    text: "Keep changes small.",
    acceptedBy: owner,
    acceptedAt: NOW,
    versions: [{ commit: "5cc6136".padEnd(40, "0"), acceptedBy: owner, acceptedAt: NOW, itemId: "q-guide-0" }],
  };
  core.guides.push(guide);
  core.projects.get("shipyard")!.guides = { build: ["ponytail"] };
  return guide;
}

export const OWNER_TOKEN = "owner-token-0123456789abcdef";
export const MANAGER_TOKEN = "agent-manager-0123456789abcdef";
export const SCOPED_TOKEN = "agent-scoped-0123456789abcdef";

/** One manager that sees everything, and one memory-only agent limited to project "demo". */
export const TOKENS: Tokens = {
  ownerToken: OWNER_TOKEN,
  agents: [
    { id: "local-agent", token: MANAGER_TOKEN, manage: true, projects: "*" },
    { id: "demo-worker", token: SCOPED_TOKEN, manage: false, projects: ["demo"] },
  ],
};

/** A stub with two projects and a little of everything. */
export function seededCore(): StubCore {
  const core = createStubCore();
  for (const id of ["demo", "shipyard"]) {
    core.projects.set(id, makeProject(id));
    core.policies.set(id, { projectId: id, codeAreas: [], knowledgeAreas: DEFAULT_KNOWLEDGE_AREAS, updatedAt: NOW });
  }
  core.policies.get("demo")!.codeAreas = [
    { id: "backend", name: "Backend", paths: ["backend"], description: "The API.", tierInEffect: 2 },
    { id: "billing", name: "Billing", paths: ["backend/src/Billing/**"], description: "Stripe.", tierInEffect: 3 },
    { id: "admin", name: "Admin", paths: ["admin-interface/src/**/*.tsx"], description: "Backoffice.", tierInEffect: 1 },
  ];
  core.items.push(
    makeItem("demo", "q-map", "system-map", 2),
    makeItem("demo", "q-area", "area", 3),
    makeItem("shipyard", "q-ship", "system-map", 2),
    {
      ...makeItem("demo", "q-spec", "spec", 3),
      payload: {
        workItemId: "w-review",
        acceptanceCriteria: ["It works."],
        areaIds: ["billing"],
        tier: 3,
        openQuestions: [],
        outOfScope: [],
        memoryRefs: [],
      },
    },
  );
  core.memory.push(
    makeEntry("demo", "billing-overview", "system-map", "billing"),
    makeEntry("demo", "why-stripe", "decision", "billing"),
    makeEntry("shipyard", "central-memory", "decision"),
  );
  core.work.push(
    {
      ...makeWorkItem("demo", "w-issue"),
      title: "Invoices show the wrong VAT",
      source: {
        type: "github-issue",
        repo: "acme/demo",
        number: 12,
        url: "https://github.com/acme/demo/issues/12",
        labels: ["bug"],
      },
    },
    { ...makeWorkItem("demo", "w-review", "spec-review"), specItemId: "q-spec" },
    makeWorkItem("demo", "w-done", "done"),
    makeWorkItem("shipyard", "w-ship", "ready"),
  );
  core.specs.set("shipyard/w-ship", {
    workItemId: "w-ship",
    body: "Build it.",
    acceptanceCriteria: ["It works."],
    areaIds: [],
    tier: null,
    openQuestions: [],
    outOfScope: [],
    memoryRefs: [],
    anchor: { date: "2026-12-05" },
    acceptance: { by: { kind: "human", id: "owner", via: "web" }, at: NOW, edited: false },
    source: { itemId: "q-ship-spec" },
  });
  core.jobs.push(makeJob("demo", "job-demo"), makeJob("shipyard", "job-ship"));
  core.jobs[0]!.status = "succeeded";
  core.jobs[1]!.status = "succeeded";
  const owner: Actor = { kind: "human", id: "owner", via: "web" };
  core.activity.push(
    { at: NOW, actor: owner, projectId: "demo", action: "project.created" },
    { at: NOW, actor: owner, projectId: "shipyard", action: "project.created" },
    { at: NOW, actor: owner, action: "yard.created" },
  );
  return core;
}

/** Adds a built change under review to the shipyard project: work item `w-built`, review item `q-change` (tier 2). */
export function seedChange(core: StubCore, tier: Tier = 2): QueueItem {
  const item: QueueItem = {
    ...makeItem("shipyard", "q-change", "change", tier),
    title: "Say hello",
    body: "Added a greeting.",
    payload: {
      workItemId: "w-built",
      branch: "shipyard/w-built",
      baseCommit: "aaa111",
      headCommit: "bbb222",
      files: [{ path: "docs/hello.md", status: "added", areaId: "docs", tier }],
      tier,
      checks: [{ command: "npm test", ok: true, exitCode: 0, durationMs: 1200, outputTail: "ok" }],
      outsideSpec: [],
    },
  };
  core.items.push(item);
  core.work.push({ ...makeWorkItem("shipyard", "w-built", "change-review"), changeItemId: "q-change" });
  core.diffs.set("shipyard/q-change", "diff --git a/docs/hello.md b/docs/hello.md\n+hello\n");
  return item;
}

/**
 * Adds a change in the agent review loop to the shipyard project (act mode): work item `w-loop`
 * (`in-review`), one failed review round, `next` as given, a pull request, a build job and a
 * review job, and a diff by work item.
 */
export function seedPipeline(core: StubCore, next: WorkChange["next"] = "revise"): WorkChange {
  const project = core.projects.get("shipyard");
  if (project) project.mode.access = "act";
  const change: WorkChange = {
    workItemId: "w-loop",
    branch: "shipyard/w-loop",
    baseCommit: "aaa111",
    headCommit: "ccc333",
    files: [{ path: "docs/hello.md", status: "added", areaId: "docs", tier: 2 }],
    tier: 2,
    checks: [{ command: "npm test", ok: true, exitCode: 0, durationMs: 900, outputTail: "ok" }],
    outsideSpec: [],
    pr: { repo: "arcturus/software-shipyard", number: 7, url: "https://github.com/arcturus/software-shipyard/pull/7" },
    reviews: [
      {
        round: 1,
        jobId: "job-review-1",
        at: "2026-12-07T10:05:00.000Z",
        headCommit: "ccc333",
        passed: false,
        summary: "The greeting is missing a test.",
        findings: [{ severity: "blocking", title: "No test", detail: "Nothing checks the greeting.", file: "docs/hello.md", line: 1 }],
        criteria: [{ criterion: "A greeting exists", met: true, evidence: "docs/hello.md" }],
      },
    ],
    account: "Added a greeting.",
    next,
    budgetUsd: 5,
    spentUsd: 1.5,
    ...(next === "review" ? { held: "Less than $0.10 of the budget is left." } : {}),
    updatedAt: "2026-12-07T10:05:00.000Z",
  };
  core.work.push(makeWorkItem("shipyard", "w-loop", "in-review"));
  core.changes.set("shipyard/w-loop", change);
  core.workDiffs.set("shipyard/w-loop", "diff --git a/docs/hello.md b/docs/hello.md\n+hello\n");
  // Newest first, as the core lists them; the view must return them oldest first.
  core.jobs.push(
    { ...makeJob("shipyard", "job-review-1"), type: "review", status: "succeeded", params: { workItemId: "w-loop" }, createdAt: "2026-12-07T10:04:00.000Z" },
    { ...makeJob("shipyard", "job-build-1"), type: "build", status: "succeeded", params: { workItemId: "w-loop" }, createdAt: "2026-12-07T10:00:00.000Z" },
    { ...makeJob("shipyard", "job-other"), type: "build", status: "failed", params: { workItemId: "w-else" }, createdAt: "2026-12-07T09:00:00.000Z" },
  );
  return change;
}
