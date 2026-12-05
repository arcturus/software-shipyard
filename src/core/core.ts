/**
 * The core: every rule of the shipyard. The web API and the MCP layer call
 * this and hold no logic of their own.
 */
import fs from "node:fs";
import { Yard, trimEnd } from "./store.js";
import {
  BudgetStop,
  DEFAULT_KNOWLEDGE_AREAS,
  MEMORY_KINDS,
  POLICY_KINDS,
  RESTRICTIVENESS,
  REVIEW_KINDS,
  ShipyardError,
  isLoosening,
  type Activity,
  type Actor,
  type AreaPayload,
  type CodeArea,
  type CreateProjectInput,
  type DecideInput,
  type Job,
  type JobContext,
  type JobHandler,
  type JobStatus,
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
  type StartJobInput,
  type Tier,
  type TierPayload,
  type Worker,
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
            detail: "interrupted by restart",
          });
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
    const storage = input.mode?.storage ?? "overlay";
    const access = input.mode?.access ?? "observe";
    if (storage !== "overlay" && storage !== "in-repo") {
      throw new ShipyardError("invalid", 'The storage mode must be "overlay" or "in-repo".');
    }
    if (access !== "observe" && access !== "act") {
      throw new ShipyardError("invalid", 'The access mode must be "observe" or "act".');
    }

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
        people: (input.people ?? []).map((person) => clean({ name: person.name, role: person.role })),
        repo: clean({
          path: input.repo?.path,
          remote: input.repo?.remote,
          defaultBranch: input.repo?.defaultBranch,
        }),
        signals: (input.signals ?? []).map((signal) =>
          clean({ kind: signal.kind, ref: signal.ref, note: signal.note }),
        ),
        mode: { storage, access },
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
      this.record({ actor, projectId: project.id, action: "project.created", subject: project.id, detail: project.name });
      await this.yard.commit(`project.created ${project.id} by ${describe(actor)}`);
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
    return this.yard.exclusive(async () => {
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
        detail: `tier ${from} to ${next}: ${reason}`,
      });
      await this.yard.commit(`policy.tightened ${projectId}/${subject} by ${describe(actor)}`);
      return policy;
    });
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
        tier: tierFor(policy, input.kind),
        proposedBy: actor,
        ...(input.jobId ? { jobId: input.jobId } : {}),
        createdAt: at,
      };
      this.record({ actor, projectId, action: "item.proposed", subject: item.id, detail: `${item.kind}: ${item.title}` });

      if (item.tier === 1) {
        const system: Actor = clean({ kind: "system" as const, id: "policy", via: "job" as const, jobId: input.jobId });
        item.status = "accepted";
        item.decision = { by: system, at, edited: false, mode: "auto", note: "Accepted automatically: this kind is at tier 1." };
        this.applyAccepted(policy, item);
        this.saveItem(item);
        this.record({ actor: system, projectId, action: "item.accepted", subject: item.id, detail: `auto: ${item.title}` });
        await this.yard.commit(`item.accepted ${projectId}/${item.id} by ${describe(system)} (auto)`);
        return item;
      }

      this.saveItem(item);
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

      if (input.decision === "reject") {
        item.status = "rejected";
        item.decision = clean({ by: actor, at, note, edited: false, mode });
        this.saveItem(item);
        this.record({ actor, projectId, action: "item.rejected", subject: item.id, detail: item.title });
        await this.yard.commit(`item.rejected ${projectId}/${item.id} by ${describe(actor)}`);
        return item;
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
      // Side effects first: if the policy refuses (for example a tier past its cap) the item stays pending.
      const policyChange = this.applyAccepted(policy, accepted);
      this.saveItem(accepted);
      this.record({ actor, projectId, action: "item.accepted", subject: accepted.id, detail: accepted.title });
      if (policyChange) {
        this.record({ actor, projectId, action: policyChange.action, subject: policyChange.subject, detail: policyChange.detail });
      }
      await this.yard.commit(`item.accepted ${projectId}/${accepted.id} by ${describe(actor)}`);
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

  // ------------------------------------------------------------------- jobs

  async startJob(input: StartJobInput, actor: Actor): Promise<Job> {
    if (!input || typeof input !== "object") throw new ShipyardError("invalid", "A job definition is required.");
    const project = this.loadProject(input.projectId);
    const handler = this.handlers.get(input.type);
    if (!handler) throw new ShipyardError("invalid", `No handler for job type "${String(input.type)}".`);
    if (typeof input.budgetUsd !== "number" || !Number.isFinite(input.budgetUsd) || input.budgetUsd <= 0) {
      throw new ShipyardError("invalid", "The budget must be a number of US dollars greater than 0.");
    }
    if (input.type === "relearn-map") {
      const repoPath = project.repo.path;
      if (!repoPath || !fs.existsSync(repoPath)) {
        throw new ShipyardError("invalid", "This job needs the project's repo.path to be an existing local checkout.");
      }
    }

    const job = await this.yard.exclusive(async () => {
      for (const running of this.active.values()) {
        if (running.job.projectId === project.id) {
          throw new ShipyardError("conflict", `Project ${project.id} already has a job running (${running.job.id}).`);
        }
      }
      const created: Job = {
        id: this.newId("job", (id) => this.yard.exists(".state", "jobs", `${id}.json`)),
        projectId: project.id,
        type: input.type,
        status: "queued",
        budgetUsd: input.budgetUsd,
        spentUsd: 0,
        worker: this.worker.name,
        startedBy: actor,
        createdAt: this.iso(),
        itemIds: [],
        log: [],
      };
      this.active.set(created.id, { job: created, controller: new AbortController() });
      this.saveJob(created);
      this.record({ actor, projectId: project.id, action: "job.started", subject: created.id, detail: `${created.type}, budget $${created.budgetUsd}` });
      await this.yard.commit(`job.started ${project.id}/${created.id} by ${describe(actor)}`);
      return created;
    });

    const snapshot = structuredClone(job);
    setImmediate(() => {
      void this.runJob(job, project, handler);
    });
    return snapshot;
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
      this.active.delete(jobId);
      this.record({ actor, projectId: job.projectId, action: "job.cancelled", subject: job.id });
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

  private async runJob(job: Job, project: Project, handler: JobHandler): Promise<void> {
    const running = this.active.get(job.id);
    if (!running || job.status !== "queued") return;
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
      signal: controller.signal,
    };

    try {
      const { summary } = await handler.run(ctx);
      await this.finishJob(job, "succeeded", { summary });
    } catch (error) {
      if (isBudgetStop(error)) {
        if (job.status === "running") {
          try {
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
                  "Accept to record that it should continue with a new job; reject to leave it stopped.",
                ].join("\n"),
                jobId: job.id,
                payload: { jobId: job.id, type: job.type, budgetUsd: job.budgetUsd, spentUsd: job.spentUsd },
              },
              actor,
            );
            job.itemIds.push(item.id);
          } catch (proposeError) {
            job.log.push({ at: this.iso(), message: `Could not add the budget item: ${errorText(proposeError)}` });
          }
        }
        await this.finishJob(job, "stopped-budget", { error: errorText(error) });
      } else {
        await this.finishJob(job, "failed", { error: errorText(error) });
      }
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
        detail: result.summary ?? result.error,
      });
      await this.yard.commit(`job.${status} ${job.projectId}/${job.id}`);
      job.status = status;
      job.finishedAt = this.iso();
      if (result.summary !== undefined) job.summary = result.summary;
      if (result.error !== undefined) job.error = result.error;
      this.saveJob(job);
      this.active.delete(job.id);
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

  /** The tier that governs a decision now: the stricter of the item's tier and the policy's current one. */
  private governingTier(policy: Policy, item: QueueItem): Tier {
    const current = tierFor(policy, item.kind);
    return RESTRICTIVENESS[current] > RESTRICTIVENESS[item.tier] ? current : item.tier;
  }

  private permission(policy: Policy, item: QueueItem, actor: Actor): Permission {
    if (item.status !== "pending") {
      return { allowed: false, reason: `This item was already ${item.status}.` };
    }
    if (actor.kind === "system") {
      return { allowed: false, reason: "The system never decides review items; only the tier 1 rule accepts automatically." };
    }
    const tier = this.governingTier(policy, item);
    const isOwnerOnWeb = actor.kind === "human" && actor.via === "web";
    if (isOwnerOnWeb) return { allowed: true, reason: `Tier ${tier}: the owner decides in the web app.` };
    if (tier === 2 || tier === 1) {
      if (actor.kind === "agent" && actor.via === "mcp") {
        return { allowed: true, reason: `Tier ${tier}: an agent may decide this when the owner instructs it.` };
      }
      return { allowed: false, reason: `Tier ${tier}: only the owner in the web app or an agent through MCP can decide this.` };
    }
    const why = POLICY_KINDS.includes(item.kind) ? "it changes the policy" : `${item.kind} items are at tier ${tier}`;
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

    return undefined; // drift, budget: nothing beyond the status yet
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
  if (POLICY_KINDS.includes(kind)) return 3;
  if (kind === "budget") return 2;
  const area =
    policy.knowledgeAreas.find((candidate) => candidate.kind === kind) ??
    DEFAULT_KNOWLEDGE_AREAS.find((candidate) => candidate.kind === kind);
  return area ? area.tierInEffect : 3;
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
