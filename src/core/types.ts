/**
 * The shared contract of the shipyard. Every part (core, worker, jobs, server,
 * MCP, web) is written against these types. Change them only with care: the
 * yard's files and the HTTP API mirror them.
 */

// ---------------------------------------------------------------- actors

/** Who did something. Recorded on every action and in the activity log. */
export type Actor =
  | { kind: "human"; id: string; via: "web" }
  | { kind: "agent"; id: string; via: "mcp" }
  | { kind: "system"; id: string; via: "job"; jobId?: string };

// ----------------------------------------------------------------- tiers

/**
 * 0 observe: agents read and record only.
 * 1 agent alone: the agent acts, the owner is told afterwards.
 * 2 agent proposes: a human decides (for knowledge: in the web app or by instructing an agent).
 * 3 human-led: only the owner, in the web app.
 */
export type Tier = 0 | 1 | 2 | 3;

/** Higher number = more restrictive. Order: 0 (observe) > 3 > 2 > 1. */
export const RESTRICTIVENESS: Record<Tier, number> = { 0: 4, 3: 3, 2: 2, 1: 1 };

/** True when moving from `from` to `to` gives agents more freedom. */
export function isLoosening(from: Tier, to: Tier): boolean {
  return RESTRICTIVENESS[to] < RESTRICTIVENESS[from];
}

// --------------------------------------------------------------- projects

export interface Project {
  /** Slug: lowercase letters, digits and dashes. Also the folder name in the yard. */
  id: string;
  name: string;
  description?: string;
  /** The one accountable human. */
  owner: { name: string; contact?: string };
  /** Other people whose work the shipyard must not disrupt. */
  people: { name: string; role?: string }[];
  repo: {
    /** Absolute path of a local checkout the worker can read. */
    path?: string;
    remote?: string;
    defaultBranch?: string;
  };
  /** Where bugs, incidents and errors come from. May be empty. */
  signals: { kind: "jira" | "sentry" | "github" | "other"; ref: string; note?: string }[];
  mode: {
    /** overlay: shipyard files live only in the yard. in-repo: also in the project's repo. */
    storage: "overlay" | "in-repo";
    /** observe: agents never write to the project. act: tiers apply. */
    access: "observe" | "act";
  };
  /** How the project entered: shape (new) or relearn (existing). */
  entry: "shape" | "relearn";
  createdAt: string;
  createdBy: Actor;
}

export interface CreateProjectInput {
  id: string;
  name: string;
  description?: string;
  owner: { name: string; contact?: string };
  people?: { name: string; role?: string }[];
  repo?: Project["repo"];
  signals?: Project["signals"];
  /** Defaults: storage overlay, access observe. */
  mode?: Partial<Project["mode"]>;
  entry: Project["entry"];
}

// ----------------------------------------------------------------- policy

export const MEMORY_KINDS = ["system-map", "decision", "incident", "hotspot", "open-question"] as const;
export type MemoryKind = (typeof MEMORY_KINDS)[number];

/**
 * Kinds of review item.
 * - memory kinds: accepted items become memory entries.
 * - area: a proposed code area (a change to the policy).
 * - tier: a proposed tier change for a code or knowledge area.
 * - drift: a place where documents and code disagree.
 * - budget: a job reached its cap; continue or not.
 */
export const REVIEW_KINDS = [...MEMORY_KINDS, "area", "tier", "drift", "budget"] as const;
export type ReviewKind = (typeof REVIEW_KINDS)[number];

/** Review kinds that change the policy. Always tier 3; cannot be earned. */
export const POLICY_KINDS: readonly ReviewKind[] = ["area", "tier"];

export type KnowledgeKind = MemoryKind | "drift";
export type KnowledgeTier = 1 | 2 | 3;

export interface CodeArea {
  id: string;
  name: string;
  /** Paths or globs relative to the repo root. */
  paths: string[];
  description: string;
  /** What the system suggests, with its evidence. No effect until confirmed. */
  proposedTier?: Tier;
  proposedEvidence?: string[];
  tierInEffect: Tier;
}

export interface KnowledgeArea {
  kind: KnowledgeKind;
  tierInEffect: KnowledgeTier;
  /** The loosest tier this kind may ever reach (1 or 2). */
  cap: KnowledgeTier;
  proposedTier?: KnowledgeTier;
  proposedEvidence?: string[];
}

export interface Policy {
  projectId: string;
  codeAreas: CodeArea[];
  knowledgeAreas: KnowledgeArea[];
  updatedAt: string;
}

/** Starting knowledge policy for a new project. Decisions and incidents are capped at tier 2. */
export const DEFAULT_KNOWLEDGE_AREAS: KnowledgeArea[] = [
  { kind: "system-map", tierInEffect: 2, cap: 1 },
  { kind: "hotspot", tierInEffect: 2, cap: 1 },
  { kind: "open-question", tierInEffect: 2, cap: 1 },
  { kind: "drift", tierInEffect: 2, cap: 1 },
  { kind: "decision", tierInEffect: 3, cap: 2 },
  { kind: "incident", tierInEffect: 3, cap: 2 },
];

// ------------------------------------------------------------ review queue

/** Where and when a piece of knowledge was true. */
export interface Anchor {
  commit?: string;
  /** ISO date. */
  date: string;
}

export type QueueStatus = "pending" | "accepted" | "rejected";

/** Payload of an `area` item. */
export interface AreaPayload {
  id: string;
  name: string;
  paths: string[];
  description: string;
}

/** Payload of a `budget` item. Accepting it starts a new job of the same type with this budget. */
export interface BudgetPayload {
  jobId: string;
  type: JobType;
  budgetUsd: number;
}

/** Payload of a `tier` item. */
export interface TierPayload {
  target: { type: "code"; areaId: string } | { type: "knowledge"; kind: KnowledgeKind };
  from: Tier;
  to: Tier;
}

export interface QueueItem {
  id: string;
  projectId: string;
  kind: ReviewKind;
  title: string;
  /** Markdown. For memory kinds this becomes the entry's body. */
  body: string;
  /** Code area this item is about, if any. */
  areaId?: string;
  anchor: Anchor;
  /** Why the proposer believes this: file paths, observations. */
  evidence: string[];
  /** Structured content for `area` and `tier` items. */
  payload?: AreaPayload | TierPayload | BudgetPayload | Record<string, unknown>;
  status: QueueStatus;
  /** The tier that governed this item when it was proposed. */
  tier: Tier;
  proposedBy: Actor;
  jobId?: string;
  createdAt: string;
  decision?: {
    by: Actor;
    at: string;
    note?: string;
    /** True if the owner changed the body or payload before accepting. */
    edited: boolean;
    /** auto: accepted by a tier 1 rule without a human reading it. */
    mode: "human-web" | "agent-on-instruction" | "auto";
  };
}

export interface ProposeInput {
  kind: ReviewKind;
  title: string;
  body: string;
  areaId?: string;
  anchor?: Partial<Anchor>;
  evidence?: string[];
  payload?: QueueItem["payload"];
  jobId?: string;
}

export interface DecideInput {
  decision: "accept" | "reject";
  note?: string;
  editedTitle?: string;
  editedBody?: string;
  editedPayload?: QueueItem["payload"];
}

/** Whether an actor may decide an item, and why not. */
export interface Permission {
  allowed: boolean;
  reason: string;
}

// ------------------------------------------------------------------ memory

export interface MemoryEntry {
  id: string;
  projectId: string;
  kind: MemoryKind;
  title: string;
  /** Markdown. */
  body: string;
  areaId?: string;
  anchor: Anchor;
  evidence: string[];
  /** How this entry was accepted. `auto` means no human reviewed it. */
  acceptance: { by: Actor; at: string; mode: "human-web" | "agent-on-instruction" | "auto"; edited: boolean };
  source: { itemId?: string; jobId?: string; proposedBy: Actor };
  createdAt: string;
  updatedAt: string;
}

// -------------------------------------------------------------------- jobs

export const JOB_TYPES = ["relearn-map"] as const;
export type JobType = (typeof JOB_TYPES)[number];

export type JobStatus = "queued" | "running" | "succeeded" | "failed" | "stopped-budget" | "cancelled";

export interface Job {
  id: string;
  projectId: string;
  type: JobType;
  status: JobStatus;
  /** Spending cap in US dollars. The job stops when it is reached. */
  budgetUsd: number;
  spentUsd: number;
  worker: string;
  startedBy: Actor;
  createdAt: string;
  startedAt?: string;
  finishedAt?: string;
  error?: string;
  summary?: string;
  /** Queue items this job proposed. */
  itemIds: string[];
  log: { at: string; message: string }[];
}

export interface StartJobInput {
  projectId: string;
  type: JobType;
  budgetUsd: number;
}

// ---------------------------------------------------------------- activity

export interface Activity {
  at: string;
  actor: Actor;
  projectId?: string;
  /** e.g. project.created, item.proposed, item.accepted, item.rejected, job.started, policy.tightened */
  action: string;
  subject?: string;
  /** What the action was about, so interfaces can link to it. */
  ref?: { type: "project" | "item" | "job" | "memory"; id: string; kind?: MemoryKind };
  detail?: string;
}

// ------------------------------------------------------------------ errors

export type ErrorCode = "not_found" | "invalid" | "conflict" | "forbidden" | "unauthorized";

export class ShipyardError extends Error {
  constructor(
    public readonly code: ErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "ShipyardError";
  }
}

// ------------------------------------------------------------------ worker

/** A task given to an agent. The worker never writes to the project. */
export interface WorkerTask {
  instructions: string;
  /** Directory the agent works in (the project's checkout). */
  cwd: string;
  access: "read-only";
  /** JSON Schema the final output must match. */
  outputSchema: Record<string, unknown>;
  budgetUsd: number;
  maxTurns?: number;
  onProgress?: (message: string) => void;
  signal?: AbortSignal;
}

export interface WorkerResult {
  /** Parsed output; the caller validates it against its own schema. Undefined if the worker stopped early. */
  output?: unknown;
  costUsd: number;
  stoppedForBudget: boolean;
}

/** Thrown by a worker when a run fails after spending money, so the cost is not lost. */
export class WorkerError extends Error {
  constructor(
    message: string,
    public readonly costUsd: number,
  ) {
    super(message);
    this.name = "WorkerError";
  }
}

export interface Worker {
  name: string;
  run(task: WorkerTask): Promise<WorkerResult>;
}

// ------------------------------------------------------------ job handlers

export interface JobContext {
  job: Job;
  project: Project;
  policy: Policy;
  worker: Worker;
  /** Actor to use for anything the job proposes. */
  actor: Actor;
  /** Budget left, in US dollars. */
  remainingBudgetUsd(): number;
  addSpend(usd: number): void;
  log(message: string): void;
  /** Adds a review item (auto-accepted if its tier is 1). Records it on the job. */
  propose(input: ProposeInput): Promise<QueueItem>;
  listMemory(filter?: { kind?: MemoryKind; areaId?: string }): Promise<MemoryEntry[]>;
  /** This project's review items, so a job can avoid proposing something twice. */
  listQueue(filter?: { status?: QueueStatus; kind?: ReviewKind }): Promise<QueueItem[]>;
  signal: AbortSignal;
}

export interface JobHandler {
  type: JobType;
  /** Returns a one-paragraph summary. Throw `BudgetStop` to end as stopped-budget. */
  run(ctx: JobContext): Promise<{ summary: string }>;
}

export class BudgetStop extends Error {
  constructor(message = "The job reached its budget.") {
    super(message);
    this.name = "BudgetStop";
  }
}

// -------------------------------------------------------------------- core

/**
 * The one interface the web API and the MCP layer both use. It holds all the
 * rules; the front ends hold none.
 */
export interface ShipyardCore {
  listProjects(): Promise<Project[]>;
  getProject(projectId: string): Promise<Project>;
  createProject(input: CreateProjectInput, actor: Actor): Promise<Project>;

  getPolicy(projectId: string): Promise<Policy>;

  propose(projectId: string, input: ProposeInput, actor: Actor): Promise<QueueItem>;
  /** Without projectId: across all projects. Newest first. */
  listQueue(filter?: { projectId?: string; status?: QueueStatus; kind?: ReviewKind }): Promise<QueueItem[]>;
  getQueueItem(projectId: string, itemId: string): Promise<QueueItem>;
  canDecide(projectId: string, itemId: string, actor: Actor): Promise<Permission>;
  /** Throws ShipyardError("forbidden") when the policy does not let this actor decide. */
  decideQueueItem(projectId: string, itemId: string, input: DecideInput, actor: Actor): Promise<QueueItem>;

  listMemory(projectId: string, filter?: { kind?: MemoryKind; areaId?: string }): Promise<MemoryEntry[]>;
  getMemoryEntry(projectId: string, kind: MemoryKind, entryId: string): Promise<MemoryEntry>;
  /** Plain case-insensitive text search over title and body. */
  searchMemory(projectId: string, query: string): Promise<MemoryEntry[]>;
  /** Owner in the web app only. The entry is then marked as reviewed and edited by a human. */
  updateMemoryEntry(
    projectId: string,
    kind: MemoryKind,
    entryId: string,
    input: { title?: string; body?: string },
    actor: Actor,
  ): Promise<MemoryEntry>;
  /**
   * Owner in the web app only. Removes the entry from memory (git keeps its history).
   * Retiring an entry that was accepted automatically tightens that kind by one tier.
   */
  retireMemoryEntry(
    projectId: string,
    kind: MemoryKind,
    entryId: string,
    input: { reason: string },
    actor: Actor,
  ): Promise<void>;
  /** Pending review items and memory entries per project id. */
  countsByProject(): Promise<Record<string, { pending: number; memory: number }>>;

  startJob(input: StartJobInput, actor: Actor): Promise<Job>;
  getJob(jobId: string): Promise<Job>;
  listJobs(filter?: { projectId?: string }): Promise<Job[]>;
  cancelJob(jobId: string, actor: Actor): Promise<Job>;

  listActivity(filter?: { projectId?: string; limit?: number }): Promise<Activity[]>;
}
