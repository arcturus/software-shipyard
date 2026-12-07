/**
 * The core: every rule of the shipyard. The web API and the MCP layer call
 * this and hold no logic of their own.
 */
import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { classifyPaths } from "./paths.js";
import { Yard, trimEnd } from "./store.js";
import {
  BudgetStop,
  DEFAULT_KNOWLEDGE_AREAS,
  JOB_TYPES,
  MEMORY_KINDS,
  WORK_STATUSES,
  OWNER_ONLY_KINDS,
  POLICY_KINDS,
  RESTRICTIVENESS,
  REVIEW_KINDS,
  ShipyardError,
  changeTier,
  isLoosening,
  type Activity,
  type Actor,
  type AreaPayload,
  type BudgetPayload,
  type BuildConfig,
  type ChangePayload,
  type ChangedFile,
  type CheckResult,
  type CodeArea,
  type CreateProjectInput,
  type CreateWorkItemInput,
  type DecideInput,
  type Job,
  type JobContext,
  type JobHandler,
  type JobStatus,
  type JobType,
  type KnowledgeArea,
  type KnowledgeKind,
  type KnowledgeTier,
  type MemoryEntry,
  type MemoryKind,
  type Permission,
  type Policy,
  type Project,
  type ProposeInput,
  type QueueItem,
  type QueueStatus,
  type ReviewKind,
  type ShipyardCore,
  type Signal,
  type SpecPayload,
  type StartJobInput,
  type Tier,
  type TierPayload,
  type UpdateProjectInput,
  type WorkItem,
  type WorkSource,
  type WorkSpec,
  type WorkStatus,
  type Worker,
  type Workspace,
  type WorkspaceChange,
} from "./types.js";

export interface CoreOptions {
  yardPath: string;
  worker: Worker;
  handlers: JobHandler[];
  /** For tests. */
  now?: () => Date;
}

export type TierTarget = TierPayload["target"];

const PROJECT_ID = /^[a-z0-9][a-z0-9-]{1,40}$/;
const SAFE_ID = /^[a-z0-9][a-z0-9-]*$/;
const TERMINAL: readonly JobStatus[] = ["succeeded", "failed", "stopped-budget", "cancelled"];
const DEFAULT_ACTIVITY_LIMIT = 200;

type QueueMeta = Omit<QueueItem, "body">;
type MemoryMeta = Omit<MemoryEntry, "body">;
type WorkMeta = Omit<WorkItem, "intent">;
type SpecMeta = Omit<WorkSpec, "body">;
/** A budget item also remembers the stopped job's params, so accepting it restarts the same work. */
type StoredBudgetPayload = BudgetPayload & { params?: Record<string, unknown> };
/** A job request after validation: the budget is always a number. */
type CheckedJobInput = { projectId: string; type: JobType; budgetUsd: number; params?: Record<string, unknown> };

/** Work item states in which the work is authorised or further along; no new spec may be proposed. */
const SPEC_CLOSED: readonly WorkStatus[] = ["ready", "building", "change-review", "done"];
const SIGNAL_KINDS: readonly string[] = ["jira", "sentry", "github", "other"];
const MAX_BUILD_COMMANDS = 10;
const MAX_DIFF_CHARS = 400_000;
/** Commits the shipyard makes in a project's repository carry this identity and run no hooks. */
const BUILD_GIT = [
  "-c",
  "user.name=Shipyard",
  "-c",
  "user.email=shipyard@localhost",
  "-c",
  "commit.gpgsign=false",
  "-c",
  "core.hooksPath=/dev/null",
];
/** What the core remembers about a build's workspace while it exists. */
/** `from` is the branch the build started from: the change is merged back into that one. */
type BuildRecord = { branch: string; baseCommit: string; path: string; from?: string };

export class Core implements ShipyardCore {
  private readonly yard: Yard;
  private readonly worker: Worker;
  private readonly handlers: Map<string, JobHandler>;
  private readonly now: () => Date;
  private readonly active = new Map<string, { job: Job; controller: AbortController }>();

  constructor(options: CoreOptions) {
    this.yard = new Yard(options.yardPath);
    this.worker = options.worker;
    this.handlers = new Map(options.handlers.map((handler) => [handler.type, handler]));
    this.now = options.now ?? (() => new Date());
  }

  async init(): Promise<void> {
    await this.yard.ensure();
    const interrupted: Job[] = [];
    for (const file of this.yard.list(".state", "jobs")) {
      if (!file.endsWith(".json")) continue;
      const job = this.yard.readJson<Job>(".state", "jobs", file);
      if (job.status === "running" || job.status === "queued") {
        job.status = "failed";
        job.error = "interrupted by restart";
        job.finishedAt = this.iso();
        this.saveJob(job);
        interrupted.push(job);
      }
    }
    if (interrupted.length > 0) {
      await this.yard.exclusive(async () => {
        for (const job of interrupted) {
          this.record({
            actor: { kind: "system", id: "shipyard", via: "job", jobId: job.id },
            projectId: job.projectId,
            action: "job.failed",
            subject: job.id,
            ref: { type: "job", id: job.id },
            detail: "interrupted by restart",
          });
          if (job.type === "build") {
            try {
              await this.abandonBuild(job, { kind: "system", id: "shipyard", via: "job", jobId: job.id });
            } catch (error) {
              console.warn(`shipyard: could not clean up after build ${job.id}: ${errorText(error)}`);
            }
          }
        }
        await this.yard.commit(`job.failed ${interrupted.length} interrupted by restart`);
      });
    }
  }

  // --------------------------------------------------------------- projects

  async listProjects(): Promise<Project[]> {
    return this.yard
      .list("projects")
      .filter((id) => this.yard.exists("projects", id, "project.yaml"))
      .map((id) => this.yard.readYaml<Project>("projects", id, "project.yaml"));
  }

  async getProject(projectId: string): Promise<Project> {
    return this.loadProject(projectId);
  }

  async createProject(input: CreateProjectInput, actor: Actor): Promise<Project> {
    if (!input || typeof input !== "object") throw new ShipyardError("invalid", "A project definition is required.");
    if (typeof input.id !== "string" || !PROJECT_ID.test(input.id)) {
      throw new ShipyardError(
        "invalid",
        "The project id must be 2 to 41 lowercase letters, digits or dashes, and start with a letter or digit.",
      );
    }
    if (!isText(input.name)) throw new ShipyardError("invalid", "The project needs a name.");
    if (!input.owner || !isText(input.owner.name)) {
      throw new ShipyardError("invalid", "The project needs a named owner.");
    }
    if (input.entry !== "shape" && input.entry !== "relearn") {
      throw new ShipyardError("invalid", 'The entry must be "shape" or "relearn".');
    }
    const repo = checkRepo(input.repo);
    const signals = checkSignals(input.signals ?? []);
    const people = checkPeople(input.people ?? []);
    // Only the owner, in the web app, can let agents write to a project. `build` is never taken here.
    const isOwnerOnWeb = actor.kind === "human" && actor.via === "web";
    const mode = checkMode({
      storage: input.mode?.storage ?? "overlay",
      access: isOwnerOnWeb ? (input.mode?.access ?? "observe") : "observe",
    });

    return this.yard.exclusive(async () => {
      if (this.yard.exists("projects", input.id)) {
        throw new ShipyardError("conflict", `A project with id "${input.id}" already exists.`);
      }
      const at = this.iso();
      const project: Project = {
        id: input.id,
        name: input.name.trim(),
        ...(isText(input.description) ? { description: input.description.trim() } : {}),
        owner: clean({ name: input.owner.name.trim(), contact: input.owner.contact }),
        people,
        repo,
        signals,
        mode,
        entry: input.entry,
        createdAt: at,
        createdBy: actor,
      };
      const policy: Policy = {
        projectId: project.id,
        codeAreas: [],
        knowledgeAreas: structuredClone(DEFAULT_KNOWLEDGE_AREAS),
        updatedAt: at,
      };
      this.yard.writeYaml(project, "projects", project.id, "project.yaml");
      this.yard.writeYaml(policy, "projects", project.id, "policy.yaml");
      this.record({
        actor,
        projectId: project.id,
        action: "project.created",
        subject: project.id,
        ref: { type: "project", id: project.id },
        detail: project.name,
      });
      await this.yard.commit(`project.created ${project.id} by ${describe(actor)}`);
      return project;
    });
  }

  async updateProject(projectId: string, input: UpdateProjectInput, actor: Actor): Promise<Project> {
    ownerOnly(actor, "change a project");
    this.loadProject(projectId);
    if (!input || typeof input !== "object") throw new ShipyardError("invalid", "Say what to change.");

    // Validate everything before touching the file.
    const next: Partial<Project> = {};
    if (input.name !== undefined) {
      if (!isText(input.name)) throw new ShipyardError("invalid", "The project needs a name.");
      next.name = input.name.trim();
    }
    if (input.description !== undefined && typeof input.description !== "string") {
      throw new ShipyardError("invalid", "The description must be text.");
    }
    if (input.owner !== undefined) {
      if (!input.owner || !isText(input.owner.name)) throw new ShipyardError("invalid", "The project needs a named owner.");
      next.owner = clean({ name: input.owner.name.trim(), contact: input.owner.contact });
    }
    if (input.people !== undefined) next.people = checkPeople(input.people);
    if (input.repo !== undefined) next.repo = checkRepo(input.repo);
    if (input.signals !== undefined) next.signals = checkSignals(input.signals);
    if (input.build !== undefined) next.build = checkBuild(input.build);

    return this.yard.exclusive(async () => {
      const project = this.loadProject(projectId);
      const before = JSON.stringify(project);
      const changed: string[] = [];
      const set = <K extends keyof Project>(key: K, value: Project[K] | undefined): void => {
        if (JSON.stringify(project[key] ?? null) === JSON.stringify(value ?? null)) return;
        if (value === undefined) delete project[key];
        else project[key] = value;
        changed.push(key);
      };
      if (next.name !== undefined) set("name", next.name);
      if (input.description !== undefined) set("description", isText(input.description) ? input.description.trim() : undefined);
      if (next.owner !== undefined) set("owner", next.owner);
      if (next.people !== undefined) set("people", next.people);
      if (next.repo !== undefined) set("repo", next.repo);
      if (next.signals !== undefined) set("signals", next.signals);
      if (next.build !== undefined) set("build", next.build);
      if (input.mode !== undefined) {
        if (!input.mode || typeof input.mode !== "object") throw new ShipyardError("invalid", "The mode must be an object.");
        set("mode", checkMode({ ...project.mode, ...clean({ storage: input.mode.storage, access: input.mode.access }) }));
      }
      if (changed.length === 0 || JSON.stringify(project) === before) return project;

      this.yard.writeYaml(project, "projects", projectId, "project.yaml");
      this.record({
        actor,
        projectId,
        action: "project.updated",
        subject: projectId,
        ref: { type: "project", id: projectId },
        detail: changed.join(", "),
      });
      await this.yard.commit(`project.updated ${projectId} by ${describe(actor)}`);
      return project;
    });
  }

  // ----------------------------------------------------------------- policy

  async getPolicy(projectId: string): Promise<Policy> {
    this.loadProject(projectId);
    return this.loadPolicy(projectId);
  }

  /**
   * Tightens one area's tier at once and logs `policy.tightened`. Without `to`
   * it moves one step (1 to 2, 2 to 3). Never loosens.
   */
  async tighten(projectId: string, target: TierTarget, reason: string, actor: Actor, to?: Tier): Promise<Policy> {
    this.loadProject(projectId);
    return this.yard.exclusive(() => this.tightenLocked(projectId, target, reason, actor, to));
  }

  /** The body of `tighten`. Call only while holding the yard's lock. */
  private async tightenLocked(projectId: string, target: TierTarget, reason: string, actor: Actor, to?: Tier): Promise<Policy> {
    {
      const policy = this.loadPolicy(projectId);
      const area = this.findTarget(policy, target);
      const from: Tier = area.tierInEffect;
      const next: Tier = to ?? (from === 1 ? 2 : from === 2 ? 3 : from);
      if (target.type === "knowledge" && next !== 1 && next !== 2 && next !== 3) {
        throw new ShipyardError("invalid", "A knowledge tier must be 1, 2 or 3.");
      }
      if (![0, 1, 2, 3].includes(next)) throw new ShipyardError("invalid", "A tier must be 0, 1, 2 or 3.");
      if (isLoosening(from, next)) {
        throw new ShipyardError("invalid", "tighten can only make a tier more restrictive.");
      }
      if (next === from) return policy;
      area.tierInEffect = next as never;
      policy.updatedAt = this.iso();
      this.yard.writeYaml(policy, "projects", projectId, "policy.yaml");
      const subject = targetLabel(target);
      this.record({
        actor,
        projectId,
        action: "policy.tightened",
        subject,
        ref: { type: "project", id: projectId },
        detail: `tier ${from} to ${next}: ${reason}`,
      });
      await this.yard.commit(`policy.tightened ${projectId}/${subject} by ${describe(actor)}`);
      return policy;
    }
  }

  // ------------------------------------------------------------------ queue

  async propose(projectId: string, input: ProposeInput, actor: Actor): Promise<QueueItem> {
    this.loadProject(projectId);
    if (!input || typeof input !== "object") throw new ShipyardError("invalid", "A proposal is required.");
    if (!(REVIEW_KINDS as readonly string[]).includes(input.kind)) {
      throw new ShipyardError("invalid", `Unknown review kind "${String(input.kind)}".`);
    }
    if (!isText(input.title)) throw new ShipyardError("invalid", "A proposal needs a title.");
    if (typeof input.body !== "string") throw new ShipyardError("invalid", "A proposal needs a body.");
    if (input.areaId !== undefined && !SAFE_ID.test(input.areaId)) {
      throw new ShipyardError("invalid", "The area id must be lowercase letters, digits and dashes.");
    }

    return this.yard.exclusive(async () => {
      const policy = this.loadPolicy(projectId);
      let payload = input.payload;
      if (input.kind === "area") payload = checkAreaPayload(payload);
      if (input.kind === "tier") payload = this.checkTierPayload(policy, payload);
      if (input.kind === "budget" && payload !== undefined) payload = checkBudgetPayload(payload);
      let work: WorkItem | undefined;
      let change: { project: Project; work: WorkItem; payload: ChangePayload } | undefined;
      if (input.kind === "change") {
        if (actor.kind !== "system") {
          throw new ShipyardError("forbidden", "Only a build job can propose a change.");
        }
        change = await this.checkChangeProposal(projectId, policy, payload);
        payload = change.payload;
      }
      if (input.kind === "spec") {
        const spec = checkSpecPayload(payload);
        payload = spec;
        if (!this.workExists(projectId, spec.workItemId)) {
          throw new ShipyardError("invalid", `The spec names a work item that does not exist: "${spec.workItemId}".`);
        }
        work = this.readWork(projectId, spec.workItemId);
        this.assertSpecOpen(work);
        if (work.status === "spec-review") {
          throw new ShipyardError("conflict", `Work item ${work.id} already has a spec waiting for review (${work.specItemId ?? "unknown"}).`);
        }
      }

      const at = this.iso();
      const item: QueueItem = {
        id: this.newId("q", (id) => this.yard.exists("projects", projectId, "queue", `${id}.md`)),
        projectId,
        kind: input.kind,
        title: input.title.trim(),
        body: trimEnd(input.body),
        ...(input.areaId ? { areaId: input.areaId } : {}),
        anchor: clean({ commit: input.anchor?.commit, date: input.anchor?.date ?? at.slice(0, 10) }),
        evidence: [...(input.evidence ?? [])],
        ...(payload !== undefined ? { payload } : {}),
        status: "pending",
        tier: change ? change.payload.tier : tierFor(policy, input.kind),
        proposedBy: actor,
        ...(input.jobId ? { jobId: input.jobId } : {}),
        createdAt: at,
      };
      const ref = { type: "item" as const, id: item.id };
      this.record({ actor, projectId, action: "item.proposed", subject: item.id, ref, detail: `${item.kind}: ${item.title}` });

      if (change) {
        change.work.changeItemId = item.id;
        if (item.tier === 1) {
          // Tier 1: nobody has to accept it. Merge at once; if that cannot be done, leave it for the owner.
          const system: Actor = clean({ kind: "system" as const, id: "policy", via: "job" as const, jobId: input.jobId });
          const decision = { by: system, at, edited: false, mode: "auto" as const, note: "Accepted automatically: every path it touches is at tier 1 and the checks passed." };
          try {
            const merged = await this.acceptChange(change.project, policy, { ...item, status: "accepted", decision }, system, false);
            await this.yard.commit(`item.accepted ${projectId}/${item.id} by ${describe(system)} (auto)`);
            await this.removeWorkspace(change.project, change.work.id);
            return merged;
          } catch (error) {
            if (!(error instanceof ShipyardError)) throw error;
            this.record({
              actor: system,
              projectId,
              action: "change.held",
              subject: item.id,
              ref,
              detail: `Not merged automatically, left for review: ${error.message}`,
            });
          }
        }
        this.saveItem(item);
        this.moveWork(change.work, "change-review", actor);
        await this.yard.commit(`item.proposed ${projectId}/${item.id} by ${describe(actor)}`);
        return item;
      }

      if (item.tier === 1) {
        const system: Actor = clean({ kind: "system" as const, id: "policy", via: "job" as const, jobId: input.jobId });
        item.status = "accepted";
        item.decision = { by: system, at, edited: false, mode: "auto", note: "Accepted automatically: this kind is at tier 1." };
        this.applyAccepted(policy, item);
        this.saveItem(item);
        this.record({ actor: system, projectId, action: "item.accepted", subject: item.id, ref, detail: `auto: ${item.title}` });
        await this.yard.commit(`item.accepted ${projectId}/${item.id} by ${describe(system)} (auto)`);
        return item;
      }

      this.saveItem(item);
      if (work) {
        work.specItemId = item.id;
        this.moveWork(work, "spec-review", actor);
      }
      await this.yard.commit(`item.proposed ${projectId}/${item.id} by ${describe(actor)}`);
      return item;
    });
  }

  async listQueue(filter: { projectId?: string; status?: QueueStatus; kind?: ReviewKind } = {}): Promise<QueueItem[]> {
    let projectIds: string[];
    if (filter.projectId !== undefined) {
      this.loadProject(filter.projectId);
      projectIds = [filter.projectId];
    } else {
      projectIds = (await this.listProjects()).map((project) => project.id);
    }
    const items: QueueItem[] = [];
    for (const projectId of projectIds) {
      for (const file of this.yard.list("projects", projectId, "queue")) {
        if (!file.endsWith(".md")) continue;
        const item = this.readItem(projectId, file.slice(0, -3));
        if (filter.status && item.status !== filter.status) continue;
        if (filter.kind && item.kind !== filter.kind) continue;
        items.push(item);
      }
    }
    return items.sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id));
  }

  async getQueueItem(projectId: string, itemId: string): Promise<QueueItem> {
    this.loadProject(projectId);
    return this.loadItem(projectId, itemId);
  }

  async canDecide(projectId: string, itemId: string, actor: Actor): Promise<Permission> {
    this.loadProject(projectId);
    const item = this.loadItem(projectId, itemId);
    return this.permission(this.loadPolicy(projectId), item, actor);
  }

  async decideQueueItem(projectId: string, itemId: string, input: DecideInput, actor: Actor): Promise<QueueItem> {
    this.loadProject(projectId);
    if (!input || (input.decision !== "accept" && input.decision !== "reject")) {
      throw new ShipyardError("invalid", 'The decision must be "accept" or "reject".');
    }
    return this.yard.exclusive(async () => {
      const item = this.loadItem(projectId, itemId);
      if (item.status !== "pending") {
        throw new ShipyardError("conflict", `Item ${itemId} was already ${item.status}.`);
      }
      const policy = this.loadPolicy(projectId);
      const permission = this.permission(policy, item, actor);
      if (!permission.allowed) throw new ShipyardError("forbidden", permission.reason);

      const at = this.iso();
      const mode: "human-web" | "agent-on-instruction" = actor.kind === "human" ? "human-web" : "agent-on-instruction";
      const note = isText(input.note) ? input.note.trim() : undefined;
      const ref = { type: "item" as const, id: item.id };

      if (input.decision === "reject") {
        item.status = "rejected";
        item.decision = clean({ by: actor, at, note, edited: false, mode });
        this.saveItem(item);
        this.record({ actor, projectId, action: "item.rejected", subject: item.id, ref, detail: item.title });
        if (item.kind === "spec") this.reopenWorkAfterRejectedSpec(item, actor);
        if (item.kind === "change") this.reopenWorkAfterRejectedChange(item, actor, note);
        await this.yard.commit(`item.rejected ${projectId}/${item.id} by ${describe(actor)}`);
        if (item.kind === "change") {
          const workItemId = (item.payload as Partial<ChangePayload> | undefined)?.workItemId;
          if (typeof workItemId === "string") await this.removeWorkspace(this.loadProject(projectId), workItemId);
        }
        return item;
      }

      if (item.kind === "change") {
        if (input.editedTitle !== undefined || input.editedBody !== undefined || input.editedPayload !== undefined) {
          throw new ShipyardError("invalid", "A change cannot be edited: accept what was built, or reject it.");
        }
        const project = this.loadProject(projectId);
        const merged = await this.acceptChange(
          project,
          policy,
          { ...item, status: "accepted", decision: clean({ by: actor, at, note, edited: false, mode }) },
          actor,
          true,
        );
        await this.yard.commit(`item.accepted ${projectId}/${merged.id} by ${describe(actor)}`);
        const workItemId = (merged.payload as ChangePayload).workItemId;
        await this.removeWorkspace(project, workItemId);
        return merged;
      }

      const title = isText(input.editedTitle) ? input.editedTitle.trim() : item.title;
      const body = typeof input.editedBody === "string" ? trimEnd(input.editedBody) : item.body;
      const payload = input.editedPayload !== undefined ? input.editedPayload : item.payload;
      const edited =
        title !== item.title || body !== item.body || JSON.stringify(payload ?? null) !== JSON.stringify(item.payload ?? null);

      const accepted: QueueItem = {
        ...item,
        title,
        body,
        ...(payload !== undefined ? { payload } : {}),
        status: "accepted",
        decision: clean({ by: actor, at, note, edited, mode }),
      };
      // Accepting a budget item starts the job again. Check that it can start before accepting anything.
      let restart: { project: Project; handler: JobHandler; input: CheckedJobInput } | undefined;
      if (accepted.kind === "budget") {
        const budget = checkBudgetPayload(accepted.payload);
        accepted.payload = budget;
        restart = this.checkJobInput(
          clean({ projectId, type: budget.type, budgetUsd: budget.budgetUsd, params: budget.params }),
        );
        this.assertProjectFree(projectId);
      }
      if (accepted.kind === "spec") {
        const spec = checkSpecPayload(accepted.payload);
        const original = (item.payload as Partial<SpecPayload> | undefined)?.workItemId;
        if (spec.workItemId !== original) {
          throw new ShipyardError("invalid", "A spec cannot be moved to a different work item.");
        }
        accepted.payload = spec;
      }
      // Side effects first: if the policy refuses (for example a tier past its cap) the item stays pending.
      const policyChange = this.applyAccepted(policy, accepted);
      this.saveItem(accepted);
      this.record({ actor, projectId, action: "item.accepted", subject: accepted.id, ref, detail: accepted.title });
      if (policyChange) {
        this.record({ actor, projectId, action: policyChange.action, subject: policyChange.subject, ref, detail: policyChange.detail });
      }
      await this.yard.commit(`item.accepted ${projectId}/${accepted.id} by ${describe(actor)}`);
      if (restart) {
        const job = await this.createJob(restart.project, restart.input, actor);
        this.schedule(job, restart.project, restart.handler);
      }
      return accepted;
    });
  }

  // ----------------------------------------------------------------- memory

  async listMemory(projectId: string, filter: { kind?: MemoryKind; areaId?: string } = {}): Promise<MemoryEntry[]> {
    this.loadProject(projectId);
    if (filter.kind !== undefined) checkMemoryKind(filter.kind);
    const kinds = filter.kind ? [filter.kind] : MEMORY_KINDS;
    const entries: MemoryEntry[] = [];
    for (const kind of kinds) {
      for (const file of this.yard.list("projects", projectId, "memory", kind)) {
        if (!file.endsWith(".md")) continue;
        const entry = this.readEntry(projectId, kind, file.slice(0, -3));
        if (filter.areaId && entry.areaId !== filter.areaId) continue;
        entries.push(entry);
      }
    }
    return entries;
  }

  async getMemoryEntry(projectId: string, kind: MemoryKind, entryId: string): Promise<MemoryEntry> {
    this.loadProject(projectId);
    checkMemoryKind(kind);
    if (!SAFE_ID.test(entryId) || !this.yard.exists("projects", projectId, "memory", kind, `${entryId}.md`)) {
      throw new ShipyardError("not_found", `No ${kind} entry "${entryId}" in project ${projectId}.`);
    }
    return this.readEntry(projectId, kind, entryId);
  }

  async searchMemory(projectId: string, query: string): Promise<MemoryEntry[]> {
    const terms = String(query ?? "")
      .toLowerCase()
      .split(/\s+/)
      .filter(Boolean);
    const entries = await this.listMemory(projectId);
    if (terms.length === 0) return [];
    return entries.filter((entry) => {
      const text = `${entry.title}\n${entry.body}`.toLowerCase();
      return terms.every((term) => text.includes(term));
    });
  }

  async updateMemoryEntry(
    projectId: string,
    kind: MemoryKind,
    entryId: string,
    input: { title?: string; body?: string },
    actor: Actor,
  ): Promise<MemoryEntry> {
    ownerOnly(actor, "edit a memory entry");
    if (!input || typeof input !== "object") throw new ShipyardError("invalid", "Give a new title or body.");
    if (input.title !== undefined && !isText(input.title)) throw new ShipyardError("invalid", "The title cannot be empty.");
    if (input.body !== undefined && typeof input.body !== "string") throw new ShipyardError("invalid", "The body must be text.");
    if (input.title === undefined && input.body === undefined) throw new ShipyardError("invalid", "Give a new title or body.");
    return this.yard.exclusive(async () => {
      const entry = await this.getMemoryEntry(projectId, kind, entryId);
      const at = this.iso();
      if (input.title !== undefined) entry.title = input.title.trim();
      if (input.body !== undefined) entry.body = trimEnd(input.body);
      entry.acceptance = { by: actor, at, mode: "human-web", edited: true };
      entry.updatedAt = at;
      this.saveEntry(entry);
      this.record({
        actor,
        projectId,
        action: "memory.updated",
        subject: `${kind}/${entryId}`,
        ref: { type: "memory", id: entryId, kind },
        detail: entry.title,
      });
      await this.yard.commit(`memory.updated ${projectId}/${kind}/${entryId} by ${describe(actor)}`);
      return entry;
    });
  }

  async retireMemoryEntry(
    projectId: string,
    kind: MemoryKind,
    entryId: string,
    input: { reason: string },
    actor: Actor,
  ): Promise<void> {
    ownerOnly(actor, "retire a memory entry");
    if (!input || !isText(input.reason)) throw new ShipyardError("invalid", "Say why the entry is being retired.");
    const reason = input.reason.trim();
    await this.yard.exclusive(async () => {
      const entry = await this.getMemoryEntry(projectId, kind, entryId);
      this.yard.remove("projects", projectId, "memory", kind, `${entryId}.md`);
      this.record({
        actor,
        projectId,
        action: "memory.retired",
        subject: `${kind}/${entryId}`,
        // The file is gone, so link to the item it came from when there is one.
        ref: entry.source.itemId ? { type: "item", id: entry.source.itemId } : { type: "project", id: projectId },
        detail: `${entry.title}: ${reason}`,
      });
      await this.yard.commit(`memory.retired ${projectId}/${kind}/${entryId} by ${describe(actor)}`);
      if (entry.acceptance.mode === "auto") {
        // Nobody reviewed this entry and it was wrong: that kind loses a step of autonomy at once.
        await this.tightenLocked(
          projectId,
          { type: "knowledge", kind },
          `An automatically accepted entry was retired ("${entry.title}"): ${reason}`,
          { kind: "system", id: "policy", via: "job" },
        );
      }
    });
  }

  async countsByProject(): Promise<Record<string, { pending: number; memory: number; work: number }>> {
    const counts: Record<string, { pending: number; memory: number; work: number }> = {};
    for (const project of await this.listProjects()) {
      let pending = 0;
      for (const file of this.yard.list("projects", project.id, "queue")) {
        if (file.endsWith(".md") && this.readItem(project.id, file.slice(0, -3)).status === "pending") pending++;
      }
      let memory = 0;
      for (const kind of MEMORY_KINDS) {
        memory += this.yard.list("projects", project.id, "memory", kind).filter((file) => file.endsWith(".md")).length;
      }
      const work = this.allWork(project.id).filter((item) => item.status !== "done" && item.status !== "dropped").length;
      counts[project.id] = { pending, memory, work };
    }
    return counts;
  }

  // ------------------------------------------------------------- work items

  async listWorkItems(projectId: string, filter: { status?: WorkStatus } = {}): Promise<WorkItem[]> {
    this.loadProject(projectId);
    if (filter.status !== undefined && !(WORK_STATUSES as readonly string[]).includes(filter.status)) {
      throw new ShipyardError("invalid", `Unknown work status "${String(filter.status)}".`);
    }
    return this.allWork(projectId)
      .filter((item) => !filter.status || item.status === filter.status)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id));
  }

  async getWorkItem(projectId: string, workItemId: string): Promise<{ item: WorkItem; spec?: WorkSpec }> {
    this.loadProject(projectId);
    const item = this.loadWork(projectId, workItemId);
    if (!this.yard.exists("projects", projectId, "work", workItemId, "spec.md")) return { item };
    const { meta, body } = this.yard.readDoc<SpecMeta>("projects", projectId, "work", workItemId, "spec.md");
    return { item, spec: { ...meta, body } };
  }

  async createWorkItem(projectId: string, input: CreateWorkItemInput, actor: Actor): Promise<WorkItem> {
    this.loadProject(projectId);
    const isOwnerOnWeb = actor.kind === "human" && actor.via === "web";
    const isAgent = actor.kind === "agent" && actor.via === "mcp";
    if (!isOwnerOnWeb && !isAgent && actor.kind !== "system") {
      throw new ShipyardError("forbidden", "A work item is created by the owner in the web app, an agent through MCP, or a job.");
    }
    if (!input || typeof input !== "object") throw new ShipyardError("invalid", "A work item definition is required.");
    if (!isText(input.title)) throw new ShipyardError("invalid", "A work item needs a title.");
    if (input.intent !== undefined && input.intent !== null && typeof input.intent !== "string") {
      throw new ShipyardError("invalid", "The intent must be text.");
    }
    const source = checkWorkSource(input.source);

    return this.yard.exclusive(async () => {
      if (source.type === "github-issue") {
        const repo = source.repo.toLowerCase();
        const existing = this.allWork(projectId).find(
          (item) => item.source.type === "github-issue" && item.source.repo.toLowerCase() === repo && item.source.number === source.number,
        );
        if (existing) {
          throw new ShipyardError("conflict", `Issue ${source.repo}#${source.number} is already work item ${existing.id}.`);
        }
      }
      const at = this.iso();
      const item: WorkItem = {
        id: this.newId("w", (id) => this.yard.exists("projects", projectId, "work", id)),
        projectId,
        title: input.title.trim(),
        intent: trimEnd(input.intent ?? ""),
        source,
        status: "new",
        createdAt: at,
        createdBy: actor,
        updatedAt: at,
      };
      this.saveWork(item);
      this.record({
        actor,
        projectId,
        action: "work.created",
        subject: item.id,
        ref: { type: "work", id: item.id },
        detail: source.type === "github-issue" ? `${item.title} (${source.repo}#${source.number})` : item.title,
      });
      await this.yard.commit(`work.created ${projectId}/${item.id} by ${describe(actor)}`);
      return item;
    });
  }

  async dropWorkItem(projectId: string, workItemId: string, input: { reason: string }, actor: Actor): Promise<WorkItem> {
    ownerOnly(actor, "drop a work item");
    this.loadProject(projectId);
    if (!input || !isText(input.reason)) throw new ShipyardError("invalid", "Say why the work item is being dropped.");
    const reason = input.reason.trim();
    return this.yard.exclusive(async () => {
      const item = this.loadWork(projectId, workItemId);
      if (item.status === "done") throw new ShipyardError("conflict", `Work item ${workItemId} is done and cannot be dropped.`);
      if (item.status === "dropped") throw new ShipyardError("conflict", `Work item ${workItemId} was already dropped.`);

      // A spec still waiting for review has nothing left to authorise.
      if (item.specItemId && this.yard.exists("projects", projectId, "queue", `${item.specItemId}.md`)) {
        const spec = this.readItem(projectId, item.specItemId);
        if (spec.status === "pending") {
          const at = this.iso();
          spec.status = "rejected";
          spec.decision = { by: actor, at, note: "work item dropped", edited: false, mode: "human-web" };
          this.saveItem(spec);
          this.record({ actor, projectId, action: "item.rejected", subject: spec.id, ref: { type: "item", id: spec.id }, detail: `${spec.title}: work item dropped` });
        }
      }
      // A build under way, or a built change waiting for review, goes with it.
      if (item.status === "building") {
        for (const running of this.active.values()) {
          const job = running.job;
          if (job.projectId !== projectId || job.type !== "build" || job.params?.workItemId !== item.id) continue;
          if (TERMINAL.includes(job.status)) continue;
          job.status = "cancelled";
          job.finishedAt = this.iso();
          job.log.push({ at: job.finishedAt, message: `Cancelled: the work item was dropped by ${describe(actor)}.` });
          this.saveJob(job);
          running.controller.abort();
          this.record({ actor, projectId, action: "job.cancelled", subject: job.id, ref: { type: "job", id: job.id }, detail: "work item dropped" });
        }
      }
      if (item.changeItemId && this.yard.exists("projects", projectId, "queue", `${item.changeItemId}.md`)) {
        const change = this.readItem(projectId, item.changeItemId);
        if (change.status === "pending") {
          change.status = "rejected";
          change.decision = { by: actor, at: this.iso(), note: "work item dropped", edited: false, mode: "human-web" };
          this.saveItem(change);
          this.record({ actor, projectId, action: "item.rejected", subject: change.id, ref: { type: "item", id: change.id }, detail: `${change.title}: work item dropped` });
        }
      }
      const hadWorkspace = item.status === "building" || item.status === "change-review";
      const from = item.status;
      item.status = "dropped";
      item.dropReason = reason;
      item.updatedAt = this.iso();
      this.saveWork(item);
      this.record({
        actor,
        projectId,
        action: "work.dropped",
        subject: item.id,
        ref: { type: "work", id: item.id },
        detail: `${from} -> dropped: ${reason}`,
      });
      await this.yard.commit(`work.dropped ${projectId}/${item.id} by ${describe(actor)}`);
      if (hadWorkspace) await this.removeWorkspace(this.loadProject(projectId), item.id);
      return item;
    });
  }

  /** For the shape job only: new -> shaping, and shaping -> new. */
  private async setWorkStatus(projectId: string, workItemId: string, status: "new" | "shaping", actor: Actor): Promise<WorkItem> {
    if (status !== "new" && status !== "shaping") {
      throw new ShipyardError("invalid", 'A job can only move a work item between "new" and "shaping".');
    }
    return this.yard.exclusive(async () => {
      const item = this.loadWork(projectId, workItemId);
      const allowed = (item.status === "new" && status === "shaping") || (item.status === "shaping" && status === "new");
      if (!allowed) {
        throw new ShipyardError("conflict", `Work item ${workItemId} is ${item.status}; a job cannot move it to ${status}.`);
      }
      this.moveWork(item, status, actor);
      await this.yard.commit(`work.status ${projectId}/${item.id} ${status} by ${describe(actor)}`);
      return item;
    });
  }

  /** Records what the system suggests for a code area. Never changes the tier in effect. */
  private async setProposedTier(projectId: string, areaId: string, tier: Tier, evidence: string[], actor: Actor): Promise<void> {
    if (tier !== 0 && tier !== 1 && tier !== 2 && tier !== 3) throw new ShipyardError("invalid", "A tier must be 0, 1, 2 or 3.");
    if (!Array.isArray(evidence) || !evidence.every((entry) => typeof entry === "string")) {
      throw new ShipyardError("invalid", "The evidence must be a list of text.");
    }
    await this.yard.exclusive(async () => {
      const policy = this.loadPolicy(projectId);
      const area = policy.codeAreas.find((candidate) => candidate.id === areaId);
      if (!area) throw new ShipyardError("invalid", `No code area "${String(areaId)}" in the policy.`);
      area.proposedTier = tier;
      area.proposedEvidence = evidence.map((entry) => entry.trim()).filter(Boolean);
      this.savePolicy(policy, this.iso());
      this.record({
        actor,
        projectId,
        action: "policy.tier-proposed",
        subject: `code:${areaId}`,
        ref: { type: "project", id: projectId },
        detail: `tier ${tier} proposed; tier ${area.tierInEffect} stays in effect`,
      });
      await this.yard.commit(`policy.tier-proposed ${projectId}/code:${areaId} by ${describe(actor)}`);
    });
  }


  // ------------------------------------------------------------------ build

  async getChangeDiff(projectId: string, itemId: string): Promise<{ diff: string; truncated: boolean; available: boolean }> {
    const project = this.loadProject(projectId);
    const item = this.loadItem(projectId, itemId);
    const payload = item.payload as Partial<ChangePayload> | undefined;
    if (item.kind !== "change" || !payload || !isCommit(payload.baseCommit) || !isCommit(payload.headCommit)) {
      throw new ShipyardError("invalid", `Item ${itemId} is not a change.`);
    }
    const gone = { diff: "", truncated: false, available: false };
    const repoPath = project.repo.path;
    if (!repoPath || !isGitCheckout(repoPath)) return gone;
    try {
      await repoGit(repoPath, ["cat-file", "-e", `${payload.baseCommit}^{commit}`]);
      await repoGit(repoPath, ["cat-file", "-e", `${payload.headCommit}^{commit}`]);
      const diff = await repoGit(repoPath, ["diff", "--no-color", "--no-ext-diff", "--no-textconv", "-M", payload.baseCommit, payload.headCommit]);
      if (diff.length > MAX_DIFF_CHARS) return { diff: diff.slice(0, MAX_DIFF_CHARS), truncated: true, available: true };
      return { diff, truncated: false, available: true };
    } catch {
      return gone;
    }
  }

  private worktreePath(projectId: string, workItemId: string): string {
    return this.yard.path(".state", "worktrees", projectId, workItemId);
  }

  private buildRecord(projectId: string, workItemId: string): BuildRecord | undefined {
    if (!this.yard.exists(".state", "builds", projectId, `${workItemId}.json`)) return undefined;
    try {
      return this.yard.readJson<BuildRecord>(".state", "builds", projectId, `${workItemId}.json`);
    } catch {
      return undefined;
    }
  }

  /** Throws unless an agent may build this work item now: act mode, a git checkout, and a ready item with a spec. */
  private assertBuildable(project: Project, workItemId: string): string {
    if (project.mode.access !== "act") {
      throw new ShipyardError(
        "forbidden",
        `Project ${project.id} is in observe mode, so agents may not write to it. The owner can switch its access to "act" under Edit project in the web app.`,
      );
    }
    const repoPath = project.repo.path;
    if (!repoPath || !path.isAbsolute(repoPath) || !isGitCheckout(repoPath)) {
      throw new ShipyardError("invalid", "A build needs the project's repo.path to be a local git repository.");
    }
    const work = this.loadWork(project.id, workItemId);
    if (work.status !== "ready") {
      throw new ShipyardError("conflict", `Work item ${workItemId} is ${work.status}; only a ready work item can be built.`);
    }
    if (!this.yard.exists("projects", project.id, "work", workItemId, "spec.md")) {
      throw new ShipyardError("conflict", `Work item ${workItemId} has no accepted spec.`);
    }
    return repoPath;
  }

  /** The branch a build starts from and a change is merged into. */
  private async defaultBranch(project: Project, repoPath: string): Promise<string> {
    let name = project.repo.defaultBranch?.trim();
    if (!name) {
      try {
        name = (await repoGit(repoPath, ["symbolic-ref", "--short", "HEAD"])).trim();
      } catch {
        throw new ShipyardError("invalid", "The checkout is not on a branch; set the project's default branch.");
      }
    }
    if (!/^[A-Za-z0-9._/-]+$/.test(name) || name.startsWith("-")) {
      throw new ShipyardError("invalid", `"${name}" is not a usable branch name.`);
    }
    return name;
  }

  private async openWorkspace(job: Job, workItemId: string, actor: Actor): Promise<Workspace> {
    if (job.status !== "running") throw new ShipyardError("conflict", `Job ${job.id} is no longer running.`);
    if (job.type !== "build" || job.params?.workItemId !== workItemId) {
      throw new ShipyardError("invalid", "A job can only open the workspace of the work item it was started for.");
    }
    return this.yard.exclusive(async () => {
      const project = this.loadProject(job.projectId);
      const repoPath = this.assertBuildable(project, workItemId);
      const work = this.readWork(project.id, workItemId);
      const from = await this.defaultBranch(project, repoPath);
      let baseCommit: string;
      try {
        baseCommit = (await repoGit(repoPath, ["rev-parse", "--verify", "--quiet", `refs/heads/${from}^{commit}`])).trim();
      } catch {
        throw new ShipyardError("invalid", `The checkout has no branch "${from}" to build from.`);
      }
      await this.removeWorkspace(project, workItemId);
      const workspace: Workspace = { path: this.worktreePath(project.id, workItemId), branch: `shipyard/${workItemId}`, baseCommit };
      fs.mkdirSync(path.dirname(workspace.path), { recursive: true });
      try {
        await repoGit(repoPath, ["worktree", "add", "-q", "-b", workspace.branch, workspace.path, baseCommit]);
      } catch (error) {
        await this.removeWorkspace(project, workItemId);
        throw new ShipyardError("invalid", `Could not create the build's worktree: ${errorText(error)}`);
      }
      const record: BuildRecord = { branch: workspace.branch, baseCommit, path: workspace.path, from };
      this.yard.writeJson(record, ".state", "builds", project.id, `${workItemId}.json`);
      this.moveWork(work, "building", actor);
      await this.yard.commit(`work.status ${project.id}/${work.id} building by ${describe(actor)}`);
      return workspace;
    });
  }

  private async commitWorkspace(job: Job, workItemId: string, message: string): Promise<WorkspaceChange> {
    if (job.status !== "running") throw new ShipyardError("conflict", `Job ${job.id} is no longer running.`);
    if (job.type !== "build" || job.params?.workItemId !== workItemId) {
      throw new ShipyardError("invalid", "A job can only commit the workspace of the work item it was started for.");
    }
    return this.yard.exclusive(async () => {
      const work = this.loadWork(job.projectId, workItemId);
      const record = this.buildRecord(job.projectId, workItemId);
      if (work.status !== "building" || !record || !fs.existsSync(record.path)) {
        throw new ShipyardError("conflict", `Work item ${workItemId} has no open workspace.`);
      }
      const wt = record.path;
      // Before staging: anything git ignores here would never be seen in review.
      const status = await repoGit(wt, ["status", "--porcelain=v1", "-z", "--ignored", "--untracked-files=all"]);
      const ignored = status
        .split("\0")
        .filter((entry) => entry.startsWith("!! "))
        .map((entry) => entry.slice(3).replace(/\/$/, ""));
      await repoGit(wt, ["add", "-A", "--", "."]);
      const staged = await repoGit(wt, ["diff", "--cached", "--name-only", "-z"]);
      if (staged !== "") {
        const text = isText(message) ? message.trim() : `Build ${workItemId}`;
        await repoGit(wt, [...BUILD_GIT, "commit", "-q", "--no-verify", "-m", text]);
      }
      const headCommit = (await repoGit(wt, ["rev-parse", "HEAD"])).trim();
      const files = classifyPaths(this.loadPolicy(job.projectId), await changedPaths(wt, record.baseCommit, headCommit));
      return { headCommit, files, blocked: files.filter((file) => file.tier === 0), ignored };
    });
  }

  /** Validates a `change` proposal and rebuilds everything a job must not decide: files, tier, outsideSpec. */
  private async checkChangeProposal(
    projectId: string,
    policy: Policy,
    payload: unknown,
  ): Promise<{ project: Project; work: WorkItem; payload: ChangePayload }> {
    const candidate = payload as Partial<ChangePayload> | undefined;
    if (!candidate || typeof candidate !== "object" || typeof candidate.workItemId !== "string") {
      throw new ShipyardError("invalid", "A change item needs a payload naming its work item.");
    }
    if (!this.workExists(projectId, candidate.workItemId)) {
      throw new ShipyardError("invalid", `The change names a work item that does not exist: "${candidate.workItemId}".`);
    }
    const project = this.loadProject(projectId);
    if (project.mode.access !== "act") {
      throw new ShipyardError("forbidden", `Project ${projectId} is in observe mode; no change can be proposed.`);
    }
    const work = this.readWork(projectId, candidate.workItemId);
    const record = this.buildRecord(projectId, work.id);
    if (work.status !== "building" || !record || !fs.existsSync(record.path)) {
      throw new ShipyardError("conflict", `Work item ${work.id} is ${work.status}; a change can only be proposed while it is being built.`);
    }
    const checks = checkChecks(candidate.checks);
    const headCommit = (await repoGit(record.path, ["rev-parse", "HEAD"])).trim();
    const files = classifyPaths(policy, await changedPaths(record.path, record.baseCommit, headCommit));
    if (files.length === 0) throw new ShipyardError("invalid", "The build changed nothing, so there is no change to propose.");
    const blocked = files.filter((file) => file.tier === 0);
    if (blocked.length > 0) {
      throw new ShipyardError(
        "forbidden",
        `The change touches paths in tier 0 (observe only) areas: ${blocked.map((file) => file.path).join(", ")}.`,
      );
    }
    let specAreas: string[] = [];
    if (this.yard.exists("projects", projectId, "work", work.id, "spec.md")) {
      specAreas = this.yard.readDoc<SpecMeta>("projects", projectId, "work", work.id, "spec.md").meta.areaIds ?? [];
    }
    const outsideSpec = [...new Set(files.map((file) => file.areaId ?? "(no area)"))].filter((id) => !specAreas.includes(id));
    return {
      project,
      work,
      payload: {
        workItemId: work.id,
        branch: record.branch,
        baseCommit: record.baseCommit,
        headCommit,
        files,
        tier: changeTier(files, checks),
        checks,
        outsideSpec,
      },
    };
  }

  /**
   * Accepting a change merges it. Everything is checked before the merge, and if recording the
   * result fails afterwards the merge is undone, so an item is never accepted without its merge
   * and a merge never stands without its record. Call only while holding the yard's lock.
   */
  private async acceptChange(project: Project, policy: Policy, accepted: QueueItem, actor: Actor, inReview: boolean): Promise<QueueItem> {
    const payload = accepted.payload as ChangePayload;
    if (project.mode.access !== "act") {
      throw new ShipyardError("forbidden", `Project ${project.id} is in observe mode; a change cannot be merged. It can be rejected.`);
    }
    const now = classifyPaths(policy, payload.files);
    const blocked = now.filter((file) => file.tier === 0);
    if (blocked.length > 0) {
      throw new ShipyardError(
        "forbidden",
        `This change touches paths that are now tier 0 (observe only) and cannot be accepted: ${blocked.map((file) => file.path).join(", ")}. It can be rejected.`,
      );
    }
    if (!this.workExists(project.id, payload.workItemId)) {
      throw new ShipyardError("conflict", `The work item of this change no longer exists: "${payload.workItemId}".`);
    }
    const work = this.readWork(project.id, payload.workItemId);
    const expected = inReview ? work.status === "change-review" && work.changeItemId === accepted.id : work.status === "building";
    if (!expected) {
      throw new ShipyardError("conflict", `Work item ${work.id} is ${work.status}; this change is no longer the one under review.`);
    }
    const repoPath = project.repo.path;
    if (!repoPath || !isGitCheckout(repoPath)) {
      throw new ShipyardError("conflict", "The project's checkout is missing, so the change cannot be merged.");
    }
    const before = (await repoGit(repoPath, ["rev-parse", "HEAD"])).trim();
    const mergeCommit = await this.mergeChange(project, repoPath, work, payload, actor);
    try {
      this.saveItem(accepted);
      work.changeItemId = accepted.id;
      work.mergeCommit = mergeCommit;
      this.moveWork(work, "done", actor);
      const ref = { type: "item" as const, id: accepted.id };
      const auto = accepted.decision?.mode === "auto";
      this.record({ actor, projectId: project.id, action: "item.accepted", subject: accepted.id, ref, detail: auto ? `auto: ${accepted.title}` : accepted.title });
      this.record({
        actor,
        projectId: project.id,
        action: "change.merged",
        subject: work.id,
        ref: { type: "work", id: work.id },
        detail: `${payload.branch} merged as ${mergeCommit.slice(0, 12)} (${payload.files.length} file(s), tier ${accepted.tier})`,
      });
    } catch (error) {
      await repoGit(repoPath, ["reset", "-q", "--hard", before]).catch(() => undefined);
      throw error;
    }
    return accepted;
  }

  /** Merges a build's branch into the default branch of the project's checkout. Leaves the checkout as it was on any failure. */
  private async mergeChange(project: Project, repoPath: string, work: WorkItem, payload: ChangePayload, actor: Actor): Promise<string> {
    // With no default branch set, the target is the branch the build started from, not whatever is checked out now.
    const target = project.repo.defaultBranch?.trim()
      ? await this.defaultBranch(project, repoPath)
      : (this.buildRecord(project.id, work.id)?.from ?? (await this.defaultBranch(project, repoPath)));
    let tip: string;
    try {
      tip = (await repoGit(repoPath, ["rev-parse", "--verify", "--quiet", `refs/heads/${payload.branch}^{commit}`])).trim();
    } catch {
      throw new ShipyardError("conflict", `The branch ${payload.branch} no longer exists. Reject this change and build the work item again.`);
    }
    if (tip !== payload.headCommit) {
      throw new ShipyardError("conflict", `The branch ${payload.branch} changed after this change was proposed. Reject it and build the work item again.`);
    }
    let current = "";
    try {
      current = (await repoGit(repoPath, ["symbolic-ref", "--short", "HEAD"])).trim();
    } catch {
      // detached HEAD
    }
    if (current !== target) {
      throw new ShipyardError(
        "conflict",
        `The checkout at ${repoPath} is on ${current ? `branch "${current}"` : "no branch"}, not "${target}". Switch it to "${target}" and accept again.`,
      );
    }
    const dirty = await repoGit(repoPath, ["status", "--porcelain", "--untracked-files=no"]);
    if (dirty.trim() !== "") {
      throw new ShipyardError(
        "conflict",
        `The checkout at ${repoPath} has uncommitted changes to tracked files. Commit or stash them and accept again.`,
      );
    }
    const before = (await repoGit(repoPath, ["rev-parse", "HEAD"])).trim();
    const message = `Merge ${payload.branch}: ${work.title}\n\nWork item ${work.id}. Accepted by ${describe(actor)}.`;
    try {
      await repoGit(repoPath, [...BUILD_GIT, "merge", "--no-ff", "--no-verify", "-q", "-m", message, payload.branch]);
    } catch (error) {
      await repoGit(repoPath, ["merge", "--abort"]).catch(() => undefined);
      const head = await repoGit(repoPath, ["rev-parse", "HEAD"]).then((out) => out.trim(), () => "");
      if (head !== "" && head !== before) await repoGit(repoPath, ["reset", "-q", "--hard", before]).catch(() => undefined);
      throw new ShipyardError(
        "conflict",
        `The change could not be merged into "${target}" (${firstLine(errorText(error))}). The checkout was left as it was. Reject this change and build the work item again, or resolve it by hand.`,
      );
    }
    return (await repoGit(repoPath, ["rev-parse", "HEAD"])).trim();
  }

  /** A rejected change sends its work item back to `ready`, so it can be built again. */
  private reopenWorkAfterRejectedChange(item: QueueItem, actor: Actor, note: string | undefined): void {
    const workItemId = (item.payload as Partial<ChangePayload> | undefined)?.workItemId;
    if (typeof workItemId !== "string" || !this.workExists(item.projectId, workItemId)) return;
    const work = this.readWork(item.projectId, workItemId);
    this.record({
      actor,
      projectId: item.projectId,
      action: "change.rejected",
      subject: work.id,
      ref: { type: "work", id: work.id },
      detail: note ? `${item.title}: ${note}` : item.title,
    });
    if (work.status === "change-review" && work.changeItemId === item.id) this.moveWork(work, "ready", actor);
  }

  /** Removes a build's worktree and branch. Best effort: it never throws. */
  private async removeWorkspace(project: Project, workItemId: string): Promise<void> {
    if (!SAFE_ID.test(workItemId)) return;
    const wt = this.worktreePath(project.id, workItemId);
    const repoPath = project.repo.path;
    const hasRepo = Boolean(repoPath && isGitCheckout(repoPath));
    if (hasRepo) await repoGit(repoPath!, ["worktree", "remove", "--force", wt]).catch(() => undefined);
    try {
      fs.rmSync(wt, { recursive: true, force: true });
    } catch {
      // Nothing more to do; the next build removes it again.
    }
    if (hasRepo) {
      await repoGit(repoPath!, ["worktree", "prune"]).catch(() => undefined);
      await repoGit(repoPath!, ["branch", "-q", "-D", `shipyard/${workItemId}`]).catch(() => undefined);
    }
    try {
      this.yard.remove(".state", "builds", project.id, `${workItemId}.json`);
    } catch {
      // as above
    }
  }

  /**
   * After a build job ended: if its work item is still `building` no change was proposed, so the
   * workspace goes and the item returns to `ready`. Call only while holding the yard's lock.
   */
  private async abandonBuild(job: Job, actor: Actor): Promise<void> {
    const workItemId = job.params?.workItemId;
    if (typeof workItemId !== "string" || !this.workExists(job.projectId, workItemId)) return;
    const work = this.readWork(job.projectId, workItemId);
    if (work.status !== "building" && work.status !== "dropped") return;
    if (!this.yard.exists("projects", job.projectId, "project.yaml")) return;
    await this.removeWorkspace(this.loadProject(job.projectId), workItemId);
    if (work.status === "building") {
      this.moveWork(work, "ready", actor);
      await this.yard.commit(`work.status ${job.projectId}/${work.id} ready (build ended without a change)`);
    }
  }

  // ------------------------------------------------------------------- jobs

  async startJob(input: StartJobInput, actor: Actor): Promise<Job> {
    const { project, handler, input: checked } = this.checkJobInput(input);
    const job = await this.yard.exclusive(() => this.createJob(project, checked, actor));
    const snapshot = structuredClone(job);
    this.schedule(job, project, handler);
    return snapshot;
  }

  /** Validates a job request without starting anything, and settles its budget. */
  private checkJobInput(input: StartJobInput): { project: Project; handler: JobHandler; input: CheckedJobInput } {
    if (!input || typeof input !== "object") throw new ShipyardError("invalid", "A job definition is required.");
    const project = this.loadProject(input.projectId);
    const handler = this.handlers.get(input.type);
    if (!handler) throw new ShipyardError("invalid", `No handler for job type "${String(input.type)}".`);
    if (input.params !== undefined && (input.params === null || typeof input.params !== "object" || Array.isArray(input.params))) {
      throw new ShipyardError("invalid", "The job's params must be an object.");
    }
    let budgetUsd = 0; // a job that uses no worker costs nothing
    if (handler.usesWorker !== false) {
      if (typeof input.budgetUsd !== "number" || !Number.isFinite(input.budgetUsd) || input.budgetUsd <= 0) {
        throw new ShipyardError("invalid", "The budget must be a number of US dollars greater than 0.");
      }
      budgetUsd = input.budgetUsd;
    }
    if (handler.needsCheckout !== false) {
      const repoPath = project.repo.path;
      if (!repoPath || !path.isAbsolute(repoPath) || !fs.existsSync(repoPath)) {
        throw new ShipyardError("invalid", "This job needs the project's repo.path to be an existing local checkout.");
      }
    }
    if (input.type === "shape") {
      const workItemId = input.params?.workItemId;
      if (typeof workItemId !== "string" || !this.workExists(project.id, workItemId)) {
        throw new ShipyardError("invalid", "A shape job needs params.workItemId naming a work item of this project.");
      }
      const work = this.readWork(project.id, workItemId);
      if (work.status !== "new") {
        throw new ShipyardError("conflict", `Work item ${workItemId} is ${work.status}; only a new work item can be shaped.`);
      }
    }
    if (input.type === "build") {
      const workItemId = input.params?.workItemId;
      if (typeof workItemId !== "string" || !this.workExists(project.id, workItemId)) {
        throw new ShipyardError("invalid", "A build job needs params.workItemId naming a work item of this project.");
      }
      this.assertBuildable(project, workItemId);
    }
    return { project, handler, input: clean({ projectId: project.id, type: input.type, budgetUsd, params: input.params }) };
  }

  /** One job per project. A cancelled job keeps the slot until its handler has actually returned. */
  private assertProjectFree(projectId: string): void {
    for (const running of this.active.values()) {
      if (running.job.projectId !== projectId) continue;
      const state = running.job.status === "cancelled" ? "was cancelled and is still stopping" : "is running";
      throw new ShipyardError("conflict", `Project ${projectId} already has a job that ${state} (${running.job.id}).`);
    }
  }

  /** Stores a queued job and takes the project's slot. Call only while holding the yard's lock. */
  private async createJob(project: Project, input: CheckedJobInput, actor: Actor): Promise<Job> {
    this.assertProjectFree(project.id);
    const created: Job = {
      id: this.newId("job", (id) => this.yard.exists(".state", "jobs", `${id}.json`)),
      projectId: project.id,
      type: input.type,
      status: "queued",
      budgetUsd: input.budgetUsd,
      spentUsd: 0,
      ...(input.params ? { params: structuredClone(input.params) } : {}),
      worker: this.worker.name,
      startedBy: actor,
      createdAt: this.iso(),
      itemIds: [],
      log: [],
    };
    this.saveJob(created);
    this.active.set(created.id, { job: created, controller: new AbortController() });
    try {
      this.record({
        actor,
        projectId: project.id,
        action: "job.started",
        subject: created.id,
        ref: { type: "job", id: created.id },
        detail: created.budgetUsd > 0 ? `${created.type}, budget $${created.budgetUsd}` : `${created.type}, no cost`,
      });
      await this.yard.commit(`job.started ${project.id}/${created.id} by ${describe(actor)}`);
    } catch (error) {
      // Nothing will run this job, so it must not keep the project's slot.
      this.active.delete(created.id);
      created.status = "failed";
      created.error = errorText(error);
      created.finishedAt = this.iso();
      try {
        this.saveJob(created);
      } catch {
        // The original error is the one worth reporting.
      }
      throw error;
    }
    return created;
  }

  /** Runs the job on a later tick. runJob never rejects; the catch is a last line of defence. */
  private schedule(job: Job, project: Project, handler: JobHandler): void {
    setImmediate(() => {
      this.runJob(job, project, handler).catch((error: unknown) => {
        console.warn(`shipyard: job ${job.id} ended unexpectedly: ${errorText(error)}`);
        this.active.delete(job.id);
      });
    });
  }

  async getJob(jobId: string): Promise<Job> {
    const running = this.active.get(jobId);
    if (running) return structuredClone(running.job);
    if (!/^[a-z0-9-]+$/.test(jobId) || !this.yard.exists(".state", "jobs", `${jobId}.json`)) {
      throw new ShipyardError("not_found", `No job "${jobId}".`);
    }
    return this.yard.readJson<Job>(".state", "jobs", `${jobId}.json`);
  }

  async listJobs(filter: { projectId?: string } = {}): Promise<Job[]> {
    const jobs: Job[] = [];
    for (const file of this.yard.list(".state", "jobs")) {
      if (!file.endsWith(".json")) continue;
      const id = file.slice(0, -5);
      const running = this.active.get(id);
      const job = running ? structuredClone(running.job) : this.yard.readJson<Job>(".state", "jobs", file);
      if (filter.projectId && job.projectId !== filter.projectId) continue;
      jobs.push(job);
    }
    return jobs.sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id));
  }

  async cancelJob(jobId: string, actor: Actor): Promise<Job> {
    const existing = await this.getJob(jobId);
    return this.yard.exclusive(async () => {
      const running = this.active.get(jobId);
      if (!running || TERMINAL.includes(running.job.status)) {
        throw new ShipyardError("conflict", `Job ${jobId} is not running (status: ${running?.job.status ?? existing.status}).`);
      }
      const job = running.job;
      job.status = "cancelled";
      job.finishedAt = this.iso();
      job.log.push({ at: job.finishedAt, message: `Cancelled by ${describe(actor)}.` });
      this.saveJob(job);
      running.controller.abort();
      // The slot stays taken until the handler has actually returned; runJob frees it.
      this.record({ actor, projectId: job.projectId, action: "job.cancelled", subject: job.id, ref: { type: "job", id: job.id } });
      await this.yard.commit(`job.cancelled ${job.projectId}/${job.id} by ${describe(actor)}`);
      return structuredClone(job);
    });
  }

  // --------------------------------------------------------------- activity

  async listActivity(filter: { projectId?: string; limit?: number } = {}): Promise<Activity[]> {
    const limit = filter.limit && filter.limit > 0 ? Math.floor(filter.limit) : DEFAULT_ACTIVITY_LIMIT;
    const all: Activity[] = [];
    for (const line of this.yard.readLines("activity.jsonl")) {
      try {
        all.push(JSON.parse(line) as Activity);
      } catch {
        // A damaged line must not hide the rest of the log.
      }
    }
    const filtered = filter.projectId ? all.filter((entry) => entry.projectId === filter.projectId) : all;
    return filtered.reverse().slice(0, limit);
  }

  // ------------------------------------------------------------ job runner

  /**
   * Runs one job to its end. It never rejects and never leaves the project
   * blocked: whatever fails, the job gets a final status and its slot is freed,
   * and the slot is only freed once the handler has actually returned.
   */
  private async runJob(job: Job, project: Project, handler: JobHandler): Promise<void> {
    const running = this.active.get(job.id);
    if (!running) return;
    try {
      if (job.status !== "queued") return; // cancelled before it started
      const { controller } = running;
      job.status = "running";
      job.startedAt = this.iso();
      this.saveJob(job);

      const actor: Actor = { kind: "system", id: job.type, via: "job", jobId: job.id };
      const ctx: JobContext = {
        job,
        project,
        policy: this.loadPolicy(project.id),
        worker: this.worker,
        actor,
        remainingBudgetUsd: () => Math.max(0, job.budgetUsd - job.spentUsd),
        // Spend is recorded whatever the job's status, so a cancelled or failing run still shows its cost.
        addSpend: (usd: number) => {
          if (Number.isFinite(usd) && usd > 0) {
            job.spentUsd = Math.round((job.spentUsd + usd) * 1e6) / 1e6;
            this.saveJob(job);
          }
        },
        log: (text: string) => {
          job.log.push({ at: this.iso(), message: text });
          this.saveJob(job);
        },
        propose: async (input: ProposeInput) => {
          if (job.status !== "running") throw new ShipyardError("conflict", `Job ${job.id} is no longer running.`);
          const item = await this.propose(project.id, { ...input, jobId: job.id }, actor);
          job.itemIds.push(item.id);
          this.saveJob(job);
          return item;
        },
        listMemory: (filter) => this.listMemory(project.id, filter),
        listQueue: (filter) => this.listQueue({ ...filter, projectId: project.id }),
        listWorkItems: (filter) => this.listWorkItems(project.id, filter),
        getWorkItem: (workItemId) => this.getWorkItem(project.id, workItemId),
        createWorkItem: (input) => this.createWorkItem(project.id, input, actor),
        setWorkStatus: (workItemId, status) => this.setWorkStatus(project.id, workItemId, status, actor),
        setProposedTier: (areaId, tier, evidence) => this.setProposedTier(project.id, areaId, tier, evidence, actor),
        openWorkspace: (workItemId) => this.openWorkspace(job, workItemId, actor),
        commitWorkspace: (workItemId, message) => this.commitWorkspace(job, workItemId, message),
        signal: controller.signal,
      };

      let outcome: { status: JobStatus; summary?: string; error?: string };
      try {
        const { summary } = await handler.run(ctx);
        outcome = { status: "succeeded", summary };
      } catch (error) {
        outcome = { status: isBudgetStop(error) ? "stopped-budget" : "failed", error: errorText(error) };
      }

      if (outcome.status === "stopped-budget" && job.status === "running") {
        try {
          const payload: StoredBudgetPayload = clean({ jobId: job.id, type: job.type, budgetUsd: job.budgetUsd, params: job.params });
          const item = await this.propose(
            project.id,
            {
              kind: "budget",
              title: `Job ${job.id} reached its budget of $${job.budgetUsd}`,
              body: [
                `The ${job.type} job stopped after spending $${job.spentUsd.toFixed(2)} of its $${job.budgetUsd} budget.`,
                "",
                `It proposed ${job.itemIds.length} item(s) before stopping.`,
                "",
                `Accept to start a new ${job.type} job with a budget of $${job.budgetUsd}; it continues from what is already proposed. Reject to leave it stopped.`,
              ].join("\n"),
              jobId: job.id,
              payload,
            },
            actor,
          );
          job.itemIds.push(item.id);
        } catch (proposeError) {
          job.log.push({ at: this.iso(), message: `Could not add the budget item: ${errorText(proposeError)}` });
        }
      }
      if (job.type === "build") {
        // A build that ended without a change leaves nothing behind and frees its work item.
        try {
          await this.yard.exclusive(() => this.abandonBuild(job, actor));
        } catch (cleanupError) {
          job.log.push({ at: this.iso(), message: `Could not clean up the build's workspace: ${errorText(cleanupError)}` });
        }
      }
      await this.finishJob(job, outcome.status, outcome);
    } catch (error) {
      // The bookkeeping itself failed (a damaged policy file, a full disk). Still end the job.
      console.warn(`shipyard: job ${job.id} could not be completed cleanly: ${errorText(error)}`);
      if (!TERMINAL.includes(job.status)) {
        job.status = "failed";
        job.error = errorText(error);
        job.finishedAt = this.iso();
      }
    } finally {
      try {
        this.saveJob(job);
      } catch (error) {
        console.warn(`shipyard: could not save job ${job.id}: ${errorText(error)}`);
      }
      this.active.delete(job.id);
    }
  }

  private async finishJob(job: Job, status: JobStatus, result: { summary?: string; error?: string }): Promise<void> {
    await this.yard.exclusive(async () => {
      if (TERMINAL.includes(job.status)) return; // cancelled while it ran
      // Log and commit first, so a caller that sees the final status also sees the record.
      this.record({
        actor: { kind: "system", id: job.type, via: "job", jobId: job.id },
        projectId: job.projectId,
        action: `job.${status}`,
        subject: job.id,
        ref: { type: "job", id: job.id },
        detail: result.summary ?? result.error,
      });
      await this.yard.commit(`job.${status} ${job.projectId}/${job.id}`);
      job.status = status;
      job.finishedAt = this.iso();
      if (result.summary !== undefined) job.summary = result.summary;
      if (result.error !== undefined) job.error = result.error;
      this.saveJob(job);
    });
  }

  private saveJob(job: Job): void {
    this.yard.writeJson(job, ".state", "jobs", `${job.id}.json`);
  }

  // ---------------------------------------------------------------- helpers

  private iso(): string {
    return this.now().toISOString();
  }

  private newId(prefix: string, taken: (id: string) => boolean): string {
    const day = this.iso().slice(0, 10).replace(/-/g, "");
    for (;;) {
      const random = Math.floor(Math.random() * 36 ** 6)
        .toString(36)
        .padStart(6, "0");
      const id = `${prefix}-${day}-${random}`;
      if (!taken(id)) return id;
    }
  }

  private record(entry: Omit<Activity, "at">): void {
    const activity: Activity = clean({ at: this.iso(), ...entry });
    this.yard.appendLine(JSON.stringify(activity), "activity.jsonl");
  }

  private loadProject(projectId: string): Project {
    if (typeof projectId !== "string" || !PROJECT_ID.test(projectId) || !this.yard.exists("projects", projectId, "project.yaml")) {
      throw new ShipyardError("not_found", `No project "${String(projectId)}".`);
    }
    return this.yard.readYaml<Project>("projects", projectId, "project.yaml");
  }

  private loadPolicy(projectId: string): Policy {
    const policy = this.yard.readYaml<Policy>("projects", projectId, "policy.yaml");
    policy.codeAreas ??= [];
    policy.knowledgeAreas ??= [];
    return policy;
  }

  private loadItem(projectId: string, itemId: string): QueueItem {
    if (typeof itemId !== "string" || !SAFE_ID.test(itemId) || !this.yard.exists("projects", projectId, "queue", `${itemId}.md`)) {
      throw new ShipyardError("not_found", `No queue item "${String(itemId)}" in project ${projectId}.`);
    }
    return this.readItem(projectId, itemId);
  }

  private readItem(projectId: string, itemId: string): QueueItem {
    const { meta, body } = this.yard.readDoc<QueueMeta>("projects", projectId, "queue", `${itemId}.md`);
    return { ...meta, evidence: meta.evidence ?? [], body };
  }

  private saveItem(item: QueueItem): void {
    const meta = clean({
      title: item.title,
      kind: item.kind,
      status: item.status,
      tier: item.tier,
      id: item.id,
      projectId: item.projectId,
      areaId: item.areaId,
      anchor: item.anchor,
      evidence: item.evidence,
      payload: item.payload,
      proposedBy: item.proposedBy,
      jobId: item.jobId,
      createdAt: item.createdAt,
      decision: item.decision,
    });
    this.yard.writeDoc(meta, item.body, "projects", item.projectId, "queue", `${item.id}.md`);
  }

  private readEntry(projectId: string, kind: MemoryKind, entryId: string): MemoryEntry {
    const { meta, body } = this.yard.readDoc<MemoryMeta>("projects", projectId, "memory", kind, `${entryId}.md`);
    return { ...meta, evidence: meta.evidence ?? [], body };
  }

  private saveEntry(entry: MemoryEntry): void {
    const meta = clean({
      title: entry.title,
      kind: entry.kind,
      id: entry.id,
      projectId: entry.projectId,
      areaId: entry.areaId,
      anchor: entry.anchor,
      evidence: entry.evidence,
      acceptance: entry.acceptance,
      source: entry.source,
      createdAt: entry.createdAt,
      updatedAt: entry.updatedAt,
    });
    this.yard.writeDoc(meta, entry.body, "projects", entry.projectId, "memory", entry.kind, `${entry.id}.md`);
  }

  private workExists(projectId: string, workItemId: string): boolean {
    return typeof workItemId === "string" && SAFE_ID.test(workItemId) && this.yard.exists("projects", projectId, "work", workItemId, "item.md");
  }

  private loadWork(projectId: string, workItemId: string): WorkItem {
    if (!this.workExists(projectId, workItemId)) {
      throw new ShipyardError("not_found", `No work item "${String(workItemId)}" in project ${projectId}.`);
    }
    return this.readWork(projectId, workItemId);
  }

  private readWork(projectId: string, workItemId: string): WorkItem {
    const { meta, body } = this.yard.readDoc<WorkMeta>("projects", projectId, "work", workItemId, "item.md");
    return { ...meta, intent: body };
  }

  /** Every work item of a project. A yard from before work items existed simply has none. */
  private allWork(projectId: string): WorkItem[] {
    return this.yard
      .list("projects", projectId, "work")
      .filter((id) => this.yard.exists("projects", projectId, "work", id, "item.md"))
      .map((id) => this.readWork(projectId, id));
  }

  private saveWork(item: WorkItem): void {
    const meta = clean({
      title: item.title,
      status: item.status,
      id: item.id,
      projectId: item.projectId,
      source: item.source,
      specItemId: item.specItemId,
      changeItemId: item.changeItemId,
      mergeCommit: item.mergeCommit,
      dropReason: item.dropReason,
      createdAt: item.createdAt,
      createdBy: item.createdBy,
      updatedAt: item.updatedAt,
    });
    this.yard.writeDoc(meta, item.intent, "projects", item.projectId, "work", item.id, "item.md");
  }

  /** Changes a work item's status, saves it and logs `work.status`. Call only while holding the yard's lock. */
  private moveWork(item: WorkItem, status: WorkStatus, actor: Actor): void {
    const from = item.status;
    item.status = status;
    item.updatedAt = this.iso();
    this.saveWork(item);
    this.record({
      actor,
      projectId: item.projectId,
      action: "work.status",
      subject: item.id,
      ref: { type: "work", id: item.id },
      detail: `${from} -> ${status}`,
    });
  }

  private assertSpecOpen(work: WorkItem): void {
    if (work.status === "dropped") throw new ShipyardError("conflict", `Work item ${work.id} was dropped.`);
    if (SPEC_CLOSED.includes(work.status)) {
      throw new ShipyardError("conflict", `Work item ${work.id} is already ${work.status}; its spec was accepted.`);
    }
  }

  /** A rejected spec sends its work item back to `new`, so it can be shaped again. */
  private reopenWorkAfterRejectedSpec(item: QueueItem, actor: Actor): void {
    const workItemId = (item.payload as Partial<SpecPayload> | undefined)?.workItemId;
    if (typeof workItemId !== "string" || !this.workExists(item.projectId, workItemId)) return;
    const work = this.readWork(item.projectId, workItemId);
    if (work.status === "spec-review" && work.specItemId === item.id) this.moveWork(work, "new", actor);
  }

  /** The tier that governs a decision now: the stricter of the item's tier and the policy's current one. */
  private governingTier(policy: Policy, item: QueueItem): Tier {
    const current = item.kind === "change" ? currentChangeTier(policy, item) : tierFor(policy, item.kind);
    return RESTRICTIVENESS[current] > RESTRICTIVENESS[item.tier] ? current : item.tier;
  }

  private permission(policy: Policy, item: QueueItem, actor: Actor): Permission {
    if (item.status !== "pending") {
      return { allowed: false, reason: `This item was already ${item.status}.` };
    }
    if (actor.kind === "system") {
      return { allowed: false, reason: "The system never decides review items; only the tier 1 rule accepts automatically." };
    }
    let tier = this.governingTier(policy, item);
    const isOwnerOnWeb = actor.kind === "human" && actor.via === "web";
    if (tier === 0 && item.kind === "change") {
      // It now touches an observe-only path: nobody can accept it. The owner can still reject it.
      if (isOwnerOnWeb) {
        return { allowed: true, reason: "This change now touches a tier 0 (observe only) path. It cannot be accepted; the owner can reject it." };
      }
      tier = 3;
    }
    if (isOwnerOnWeb) return { allowed: true, reason: `Tier ${tier}: the owner decides in the web app.` };
    if (tier === 2 || tier === 1) {
      if (actor.kind === "agent" && actor.via === "mcp") {
        return { allowed: true, reason: `Tier ${tier}: an agent may decide this when the owner instructs it.` };
      }
      return { allowed: false, reason: `Tier ${tier}: only the owner in the web app or an agent through MCP can decide this.` };
    }
    const why = POLICY_KINDS.includes(item.kind)
      ? "it changes the policy"
      : item.kind === "spec"
        ? "accepting a spec authorises the work"
        : item.kind === "change"
          ? `it touches paths governed by tier ${tier}`
          : `${item.kind} items are at tier ${tier}`;
    return { allowed: false, reason: `Only the owner can decide this, in the web app: ${why}.` };
  }

  /**
   * Applies what accepting an item means. Throws before writing anything if
   * the policy refuses. Returns a description when the policy changed.
   */
  private applyAccepted(policy: Policy, item: QueueItem): { action: string; subject: string; detail: string } | undefined {
    const decision = item.decision;
    if (!decision) throw new Error("applyAccepted needs a decided item");

    if ((MEMORY_KINDS as readonly string[]).includes(item.kind)) {
      const kind = item.kind as MemoryKind;
      const base = slug(item.title);
      let id = base;
      for (let n = 2; this.yard.exists("projects", item.projectId, "memory", kind, `${id}.md`); n++) {
        id = `${base}-${n}`;
      }
      const entry: MemoryEntry = {
        id,
        projectId: item.projectId,
        kind,
        title: item.title,
        body: item.body,
        ...(item.areaId ? { areaId: item.areaId } : {}),
        anchor: item.anchor,
        evidence: item.evidence,
        acceptance: { by: decision.by, at: decision.at, mode: decision.mode, edited: decision.edited },
        source: clean({ itemId: item.id, jobId: item.jobId, proposedBy: item.proposedBy }),
        createdAt: decision.at,
        updatedAt: decision.at,
      };
      this.saveEntry(entry);
      return undefined;
    }

    if (item.kind === "area") {
      const payload = checkAreaPayload(item.payload);
      const existing = policy.codeAreas.find((area) => area.id === payload.id);
      if (existing) {
        existing.name = payload.name;
        existing.paths = payload.paths;
        existing.description = payload.description;
      } else {
        const area: CodeArea = { ...payload, tierInEffect: 0 };
        policy.codeAreas.push(area);
      }
      this.savePolicy(policy, decision.at);
      return {
        action: existing ? "policy.area-updated" : "policy.area-added",
        subject: payload.id,
        detail: `${payload.name}: ${payload.paths.join(", ")}`,
      };
    }

    if (item.kind === "tier") {
      const payload = this.checkTierPayload(policy, item.payload);
      const area = this.findTarget(policy, payload.target);
      const from: Tier = area.tierInEffect;
      area.tierInEffect = payload.to as never;
      if (area.proposedTier === payload.to) {
        delete area.proposedTier;
        delete area.proposedEvidence;
      }
      this.savePolicy(policy, decision.at);
      return {
        action: isLoosening(from, payload.to) ? "policy.loosened" : "policy.tier-changed",
        subject: targetLabel(payload.target),
        detail: `tier ${from} to ${payload.to}`,
      };
    }

    if (item.kind === "spec") {
      const payload = checkSpecPayload(item.payload);
      if (!this.workExists(item.projectId, payload.workItemId)) {
        throw new ShipyardError("invalid", `The spec names a work item that does not exist: "${payload.workItemId}".`);
      }
      const work = this.readWork(item.projectId, payload.workItemId);
      this.assertSpecOpen(work);
      if (work.status !== "spec-review" || work.specItemId !== item.id) {
        throw new ShipyardError("conflict", `Work item ${work.id} is ${work.status}; this spec is no longer the one under review.`);
      }
      const spec: WorkSpec = {
        ...payload,
        body: item.body,
        anchor: item.anchor,
        acceptance: { by: decision.by, at: decision.at, edited: decision.edited },
        source: clean({ itemId: item.id, jobId: item.jobId }),
      };
      const { body, ...meta } = spec;
      this.yard.writeDoc({ title: item.title, ...meta }, body, "projects", item.projectId, "work", work.id, "spec.md");
      this.moveWork(work, "ready", decision.by);
      return undefined;
    }

    return undefined; // drift: nothing beyond the status yet. budget: decideQueueItem starts the new job.
  }

  private savePolicy(policy: Policy, at: string): void {
    policy.updatedAt = at;
    this.yard.writeYaml(policy, "projects", policy.projectId, "policy.yaml");
  }

  private findTarget(policy: Policy, target: TierTarget): CodeArea | KnowledgeArea {
    if (target?.type === "code") {
      const area = policy.codeAreas.find((candidate) => candidate.id === target.areaId);
      if (!area) throw new ShipyardError("invalid", `No code area "${target.areaId}" in the policy.`);
      return area;
    }
    if (target?.type === "knowledge") {
      const area = policy.knowledgeAreas.find((candidate) => candidate.kind === target.kind);
      if (!area) throw new ShipyardError("invalid", `No knowledge area "${String(target.kind)}" in the policy.`);
      return area;
    }
    throw new ShipyardError("invalid", 'A tier target needs type "code" or "knowledge".');
  }

  private checkTierPayload(policy: Policy, payload: unknown): TierPayload {
    const candidate = payload as Partial<TierPayload> | undefined;
    if (!candidate || typeof candidate !== "object" || !candidate.target) {
      throw new ShipyardError("invalid", "A tier item needs a payload with target, from and to.");
    }
    const to = candidate.to;
    if (to !== 0 && to !== 1 && to !== 2 && to !== 3) throw new ShipyardError("invalid", "A tier must be 0, 1, 2 or 3.");
    const area = this.findTarget(policy, candidate.target);
    if (candidate.target.type === "knowledge") {
      if (to === 0) throw new ShipyardError("invalid", "A knowledge tier must be 1, 2 or 3.");
      const cap = (area as KnowledgeArea).cap;
      if ((to as KnowledgeTier) < cap) {
        throw new ShipyardError(
          "invalid",
          `${candidate.target.kind} entries are capped at tier ${cap}; they cannot move to tier ${to}.`,
        );
      }
    }
    const from = candidate.from === 0 || candidate.from === 1 || candidate.from === 2 || candidate.from === 3 ? candidate.from : area.tierInEffect;
    return { target: candidate.target, from, to };
  }
}

// ------------------------------------------------------------ free helpers

function tierFor(policy: Policy, kind: ReviewKind): Tier {
  if (OWNER_ONLY_KINDS.includes(kind)) return 3;
  if (kind === "budget") return 2;
  const area =
    policy.knowledgeAreas.find((candidate) => candidate.kind === kind) ??
    DEFAULT_KNOWLEDGE_AREAS.find((candidate) => candidate.kind === kind);
  return area ? area.tierInEffect : 3;
}

/** Runs git in a project's checkout or a build's worktree. Arguments are never passed through a shell. */
function repoGit(cwd: string, args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile("git", ["-C", cwd, ...args], { maxBuffer: 256 * 1024 * 1024, env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } }, (error, stdout, stderr) => {
      if (error) reject(new Error(`${stderr || stdout || error.message}`.trim()));
      else resolve(stdout);
    });
  });
}

function isGitCheckout(repoPath: string): boolean {
  return fs.existsSync(repoPath) && fs.existsSync(path.join(repoPath, ".git"));
}

function isCommit(value: unknown): value is string {
  return typeof value === "string" && /^[0-9a-f]{7,64}$/.test(value);
}

function firstLine(text: string): string {
  return text.split("\n").find((line) => line.trim() !== "")?.trim() ?? text;
}

/**
 * The paths that differ between two commits. A rename is listed under its new path, and its old
 * path is also listed as deleted: moving a file out of an area changes that area too.
 */
async function changedPaths(cwd: string, base: string, head: string): Promise<{ path: string; status: ChangedFile["status"] }[]> {
  const out = await repoGit(cwd, ["diff", "--name-status", "-M", "-z", "--no-ext-diff", base, head]);
  const tokens = out.split("\0");
  const result: { path: string; status: ChangedFile["status"] }[] = [];
  for (let i = 0; i < tokens.length; ) {
    const code = tokens[i]!;
    if (code === "") break;
    if (code.startsWith("R") || code.startsWith("C")) {
      const from = tokens[i + 1]!;
      const to = tokens[i + 2]!;
      if (code.startsWith("R")) {
        result.push({ path: to, status: "renamed" });
        result.push({ path: from, status: "deleted" });
      } else {
        result.push({ path: to, status: "added" });
      }
      i += 3;
    } else {
      const file = tokens[i + 1]!;
      result.push({ path: file, status: code.startsWith("A") ? "added" : code.startsWith("D") ? "deleted" : "modified" });
      i += 2;
    }
  }
  return result;
}

/** The tier that governs a stored change under the policy as it is now. 0 when it touches an observe-only path. */
function currentChangeTier(policy: Policy, item: QueueItem): Tier {
  const payload = item.payload as Partial<ChangePayload> | undefined;
  if (!payload || !Array.isArray(payload.files) || payload.files.length === 0) return 3;
  const files = classifyPaths(
    policy,
    payload.files.map((file) => ({ path: String(file.path), status: file.status })),
  );
  if (files.some((file) => file.tier === 0)) return 0;
  return changeTier(files, Array.isArray(payload.checks) ? payload.checks : []);
}

function checkBuild(build: unknown): BuildConfig {
  const candidate = build as Partial<BuildConfig> | null;
  if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) {
    throw new ShipyardError("invalid", "The build settings must have setup and checks command lists.");
  }
  const commands = (value: unknown, what: string): string[] => {
    if (value === undefined) return [];
    if (!Array.isArray(value) || !value.every(isText)) {
      throw new ShipyardError("invalid", `Each ${what} command must be non-empty text.`);
    }
    if (value.length > MAX_BUILD_COMMANDS) {
      throw new ShipyardError("invalid", `At most ${MAX_BUILD_COMMANDS} ${what} commands are allowed.`);
    }
    return value.map((command: string) => command.trim());
  };
  return { setup: commands(candidate.setup, "setup"), checks: commands(candidate.checks, "check") };
}

function checkChecks(checks: unknown): CheckResult[] {
  if (checks === undefined) return [];
  if (!Array.isArray(checks)) throw new ShipyardError("invalid", "A change's checks must be a list.");
  return checks.map((entry: Partial<CheckResult>) => {
    if (!entry || typeof entry !== "object" || typeof entry.command !== "string" || typeof entry.ok !== "boolean") {
      throw new ShipyardError("invalid", "Each check needs a command and whether it passed.");
    }
    return {
      command: entry.command,
      ok: entry.ok,
      exitCode: typeof entry.exitCode === "number" ? entry.exitCode : null,
      durationMs: typeof entry.durationMs === "number" && entry.durationMs >= 0 ? entry.durationMs : 0,
      outputTail: typeof entry.outputTail === "string" ? entry.outputTail.slice(-4000) : "",
    };
  });
}

function checkAreaPayload(payload: unknown): AreaPayload {
  const candidate = payload as Partial<AreaPayload> | undefined;
  if (!candidate || typeof candidate !== "object") {
    throw new ShipyardError("invalid", "An area item needs a payload with id, name, paths and description.");
  }
  if (typeof candidate.id !== "string" || !SAFE_ID.test(candidate.id)) {
    throw new ShipyardError("invalid", "The area id must be lowercase letters, digits and dashes.");
  }
  if (!isText(candidate.name)) throw new ShipyardError("invalid", "The area needs a name.");
  if (!Array.isArray(candidate.paths) || candidate.paths.length === 0 || !candidate.paths.every(isText)) {
    throw new ShipyardError("invalid", "The area needs at least one path.");
  }
  return {
    id: candidate.id,
    name: candidate.name.trim(),
    paths: candidate.paths.map((entry) => entry.trim()),
    description: typeof candidate.description === "string" ? candidate.description.trim() : "",
  };
}

function checkBudgetPayload(payload: unknown): StoredBudgetPayload {
  const candidate = payload as Partial<StoredBudgetPayload> | undefined;
  if (!candidate || typeof candidate !== "object") {
    throw new ShipyardError("invalid", "A budget item needs a payload with jobId, type and budgetUsd.");
  }
  if (typeof candidate.jobId !== "string" || candidate.jobId === "") {
    throw new ShipyardError("invalid", "A budget item needs the id of the job that stopped.");
  }
  if (!(JOB_TYPES as readonly string[]).includes(candidate.type as string)) {
    throw new ShipyardError("invalid", `Unknown job type "${String(candidate.type)}".`);
  }
  if (typeof candidate.budgetUsd !== "number" || !Number.isFinite(candidate.budgetUsd) || candidate.budgetUsd <= 0) {
    throw new ShipyardError("invalid", "The budget must be a number of US dollars greater than 0.");
  }
  const params = candidate.params;
  if (params !== undefined && (params === null || typeof params !== "object" || Array.isArray(params))) {
    throw new ShipyardError("invalid", "A budget item's params must be an object.");
  }
  return clean({ jobId: candidate.jobId, type: candidate.type as JobType, budgetUsd: candidate.budgetUsd, params });
}

function checkSpecPayload(payload: unknown): SpecPayload {
  const candidate = payload as Partial<SpecPayload> | undefined;
  if (!candidate || typeof candidate !== "object") {
    throw new ShipyardError("invalid", "A spec item needs a payload naming its work item.");
  }
  if (typeof candidate.workItemId !== "string" || !SAFE_ID.test(candidate.workItemId)) {
    throw new ShipyardError("invalid", "A spec item needs the id of its work item.");
  }
  const texts = (value: unknown, name: string): string[] => {
    if (value === undefined || value === null) return [];
    if (!Array.isArray(value) || !value.every((entry) => typeof entry === "string")) {
      throw new ShipyardError("invalid", `${name} must be a list of text.`);
    }
    return value.map((entry: string) => entry.trim()).filter(Boolean);
  };
  const tier = candidate.tier ?? null;
  if (tier !== null && tier !== 0 && tier !== 1 && tier !== 2 && tier !== 3) {
    throw new ShipyardError("invalid", "The spec's tier must be 0, 1, 2, 3 or null.");
  }
  const refs = candidate.memoryRefs ?? [];
  if (!Array.isArray(refs)) throw new ShipyardError("invalid", "memoryRefs must be a list.");
  const memoryRefs = refs.map((ref) => {
    if (!ref || typeof ref !== "object" || !(MEMORY_KINDS as readonly string[]).includes(ref.kind) || !isText(ref.id)) {
      throw new ShipyardError("invalid", "Each memory reference needs a memory kind and an entry id.");
    }
    return { kind: ref.kind, id: ref.id.trim(), why: typeof ref.why === "string" ? ref.why.trim() : "" };
  });
  return {
    workItemId: candidate.workItemId,
    acceptanceCriteria: texts(candidate.acceptanceCriteria, "acceptanceCriteria"),
    areaIds: texts(candidate.areaIds, "areaIds"),
    tier,
    openQuestions: texts(candidate.openQuestions, "openQuestions"),
    outOfScope: texts(candidate.outOfScope, "outOfScope"),
    memoryRefs,
  };
}

function checkWorkSource(source: unknown): WorkSource {
  if (source === undefined || source === null) return { type: "manual" };
  const candidate = source as { type?: unknown; repo?: unknown; number?: unknown; url?: unknown; labels?: unknown; author?: unknown };
  if (typeof candidate !== "object") throw new ShipyardError("invalid", "The source must be an object.");
  if (candidate.type === "manual") return { type: "manual" };
  if (candidate.type !== "github-issue") throw new ShipyardError("invalid", `Unknown work source "${String(candidate.type)}".`);
  if (!isText(candidate.repo)) throw new ShipyardError("invalid", "An issue source needs its repository.");
  if (typeof candidate.number !== "number" || !Number.isInteger(candidate.number) || candidate.number <= 0) {
    throw new ShipyardError("invalid", "An issue source needs its issue number.");
  }
  if (!isText(candidate.url)) throw new ShipyardError("invalid", "An issue source needs its address.");
  const labels = candidate.labels ?? [];
  if (!Array.isArray(labels) || !labels.every((label) => typeof label === "string")) {
    throw new ShipyardError("invalid", "An issue source's labels must be a list of text.");
  }
  return clean({
    type: "github-issue" as const,
    repo: candidate.repo.trim(),
    number: candidate.number,
    url: candidate.url.trim(),
    labels: [...(labels as string[])],
    author: isText(candidate.author) ? candidate.author.trim() : undefined,
  });
}

function checkRepo(repo: unknown): Project["repo"] {
  if (repo === undefined || repo === null) return {};
  if (typeof repo !== "object") throw new ShipyardError("invalid", "repo must be an object.");
  const candidate = repo as { path?: unknown; remote?: unknown; defaultBranch?: unknown };
  const repoPath = candidate.path;
  if (repoPath !== undefined && repoPath !== null && typeof repoPath !== "string") {
    throw new ShipyardError("invalid", "repo.path must be a string.");
  }
  if (isText(repoPath) && !path.isAbsolute(repoPath.trim())) {
    throw new ShipyardError("invalid", "repo.path must be an absolute path to a local checkout.");
  }
  return clean({
    path: isText(repoPath) ? path.normalize(repoPath.trim()) : undefined,
    remote: isText(candidate.remote) ? candidate.remote.trim() : undefined,
    defaultBranch: isText(candidate.defaultBranch) ? candidate.defaultBranch.trim() : undefined,
  });
}

function checkPeople(people: unknown): Project["people"] {
  if (!Array.isArray(people)) throw new ShipyardError("invalid", "people must be a list.");
  return people.map((person: { name?: unknown; role?: unknown }) => {
    if (!person || typeof person !== "object" || !isText(person.name)) {
      throw new ShipyardError("invalid", "Each person needs a name.");
    }
    return clean({ name: person.name.trim(), role: isText(person.role) ? person.role.trim() : undefined });
  });
}

function checkSignals(signals: unknown): Signal[] {
  if (!Array.isArray(signals)) throw new ShipyardError("invalid", "signals must be a list.");
  return signals.map((signal: Partial<Signal>) => {
    if (!signal || typeof signal !== "object" || !SIGNAL_KINDS.includes(signal.kind as string)) {
      throw new ShipyardError("invalid", `A signal's kind must be one of: ${SIGNAL_KINDS.join(", ")}.`);
    }
    if (!isText(signal.ref)) throw new ShipyardError("invalid", "A signal needs a ref.");
    const labels = signal.excludeLabels;
    if (labels !== undefined && (!Array.isArray(labels) || !labels.every((label) => typeof label === "string"))) {
      throw new ShipyardError("invalid", "A signal's excludeLabels must be a list of text.");
    }
    return clean({
      kind: signal.kind as Signal["kind"],
      ref: signal.ref.trim(),
      note: isText(signal.note) ? signal.note.trim() : undefined,
      excludeLabels: labels?.map((label) => label.trim()).filter(Boolean),
    });
  });
}

function checkMode(mode: { storage?: unknown; access?: unknown }): Project["mode"] {
  if (mode.storage !== "overlay" && mode.storage !== "in-repo") {
    throw new ShipyardError("invalid", 'The storage mode must be "overlay" or "in-repo".');
  }
  if (mode.access !== "observe" && mode.access !== "act") {
    throw new ShipyardError("invalid", 'The access mode must be "observe" or "act".');
  }
  return { storage: mode.storage, access: mode.access };
}

function ownerOnly(actor: Actor, what: string): void {
  if (actor.kind !== "human" || actor.via !== "web") {
    throw new ShipyardError("forbidden", `Only the owner can ${what}, in the web app.`);
  }
}

function checkMemoryKind(kind: string): asserts kind is MemoryKind {
  if (!(MEMORY_KINDS as readonly string[]).includes(kind)) {
    throw new ShipyardError("invalid", `Unknown memory kind "${kind}".`);
  }
}

function targetLabel(target: TierTarget): string {
  return target.type === "code" ? `code:${target.areaId}` : `knowledge:${target.kind satisfies KnowledgeKind}`;
}

function describe(actor: Actor): string {
  return `${actor.kind}:${actor.id} via ${actor.via}`;
}

function slug(title: string): string {
  const base = title
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60)
    .replace(/-+$/, "");
  return base || "entry";
}

function isText(value: unknown): value is string {
  return typeof value === "string" && value.trim() !== "";
}

/** Drops undefined values so files stay tidy. */
function clean<T extends object>(value: T): T {
  for (const key of Object.keys(value) as (keyof T)[]) {
    if (value[key] === undefined) delete value[key];
  }
  return value;
}

function isBudgetStop(error: unknown): boolean {
  return error instanceof BudgetStop || (error instanceof Error && error.name === "BudgetStop");
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
