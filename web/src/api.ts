import type {
  Activity,
  Actor,
  CreateProjectInput,
  DecideInput,
  ErrorCode,
  Job,
  JobTranscript,
  JobType,
  MemoryEntry,
  MemoryKind,
  PendingAutoStart,
  Permission,
  Policy,
  Project,
  QueueItem,
  QueueStatus,
  ReviewKind,
  SettleAssumptionInput,
  SettleQuestionInput,
  Tier,
  UpdateProjectInput,
  WorkChange,
  WorkItem,
  WorkSpec,
  WorkStatus,
} from "../../src/core/types";

const TOKEN_KEY = "shipyard.ownerToken";
export const UNAUTHORIZED_EVENT = "shipyard:unauthorized";

export function getToken(): string | null {
  try {
    return localStorage.getItem(TOKEN_KEY);
  } catch {
    return null;
  }
}

export function setToken(token: string): void {
  localStorage.setItem(TOKEN_KEY, token.trim());
}

export function clearToken(): void {
  localStorage.removeItem(TOKEN_KEY);
}

/** Reads ?token= from the URL once, stores it and removes it from the address bar. */
export function captureTokenFromUrl(): void {
  const url = new URL(window.location.href);
  const token = url.searchParams.get("token");
  if (!token) return;
  setToken(token);
  url.searchParams.delete("token");
  window.history.replaceState(null, "", url.pathname + url.search + url.hash);
}

export class ApiError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: ErrorCode | "network" | "unknown",
    message: string,
  ) {
    super(message);
    this.name = "ApiError";
  }
}

async function request<T>(method: string, path: string, body?: unknown): Promise<T> {
  const token = getToken();
  if (!token) {
    window.dispatchEvent(new Event(UNAUTHORIZED_EVENT));
    throw new ApiError(401, "unauthorized", "No owner token is stored in this browser.");
  }
  let response: Response;
  try {
    response = await fetch(path, {
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        ...(body === undefined ? {} : { "Content-Type": "application/json" }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch {
    throw new ApiError(0, "network", "Could not reach the shipyard server. Is it running?");
  }
  if (response.status === 401) {
    window.dispatchEvent(new Event(UNAUTHORIZED_EVENT));
  }
  let data: unknown = undefined;
  const text = await response.text();
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      data = undefined;
    }
  }
  if (!response.ok) {
    const err = (data as { error?: { code?: ErrorCode; message?: string } } | undefined)?.error;
    throw new ApiError(
      response.status,
      err?.code ?? "unknown",
      err?.message ?? `The server answered ${response.status}.`,
    );
  }
  return data as T;
}

function query(params: Record<string, string | number | undefined | null>): string {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== null && value !== "") search.set(key, String(value));
  }
  const text = search.toString();
  return text ? `?${text}` : "";
}

const enc = encodeURIComponent;

export interface ProjectDetail {
  project: Project;
  policy: Policy;
  counts: ProjectCounts;
  /** Automatic starts waiting for a free slot, in the order they start. Absent on an older server. */
  waiting?: PendingAutoStart[];
}

/** `work` is absent on a server that does not know work items yet. */
export type ProjectCounts = { pending: number; memory: number; work?: number };
export interface WorkDetail {
  item: WorkItem;
  spec?: WorkSpec;
  /** The review item holding the latest drafted spec, if it exists. */
  specItem?: QueueItem;
  /** The review item holding the latest built change, if it exists. */
  changeItem?: QueueItem;
  /** The change from the end of the build to the merge; kept afterwards as the record of what happened. */
  change?: WorkChange;
  /** Every job run for this work item, oldest first. Absent on a server that does not send it yet. */
  jobs?: Job[];
  /** An automatic start of this item waiting for a free slot, if any. */
  autoStart?: PendingAutoStart;
}
/** The unified diff of a change item. `available` is false once its commits are gone. */
export interface ChangeDiff {
  diff: string;
  truncated: boolean;
  available: boolean;
}
export type JobItemSummary = Pick<QueueItem, "id" | "title" | "kind" | "status">;

export const api = {
  me: () => request<{ actor: Actor }>("GET", "/api/me"),

  listProjects: () => request<{ projects: Project[] }>("GET", "/api/projects").then((r) => r.projects),
  /** Projects with their pending and memory counts, in one request. */
  listProjectsWithCounts: () =>
    request<{ projects: Project[]; counts?: Record<string, ProjectCounts> }>("GET", "/api/projects").then((r) =>
      r.projects.map((project) => ({ project, counts: r.counts?.[project.id] })),
    ),
  createProject: (input: CreateProjectInput) =>
    request<{ project: Project }>("POST", "/api/projects", input).then((r) => r.project),
  getProject: (id: string) => request<ProjectDetail>("GET", `/api/projects/${enc(id)}`),
  updateProject: (id: string, input: UpdateProjectInput) =>
    request<{ project: Project }>("PATCH", `/api/projects/${enc(id)}`, input).then((r) => r.project),
  /** Owner only: sets a code area's tier in effect, recorded as a tier item the owner accepted. */
  setAreaTier: (projectId: string, areaId: string, input: { to: Tier; note?: string }) =>
    request<{ policy: Policy }>(
      "POST",
      `/api/projects/${enc(projectId)}/areas/${enc(areaId)}/tier`,
      input,
    ).then((r) => r.policy),

  listWork: (projectId: string, filter: { status?: WorkStatus } = {}) =>
    request<{ items: WorkItem[] }>("GET", `/api/projects/${enc(projectId)}/work${query(filter)}`).then(
      (r) => r.items,
    ),
  createWorkItem: (projectId: string, input: { title: string; intent: string }) =>
    request<{ item: WorkItem }>("POST", `/api/projects/${enc(projectId)}/work`, input).then((r) => r.item),
  getWorkItem: (projectId: string, workItemId: string) =>
    request<WorkDetail>("GET", `/api/projects/${enc(projectId)}/work/${enc(workItemId)}`),
  dropWorkItem: (projectId: string, workItemId: string, input: { reason: string }) =>
    request<{ item: WorkItem }>(
      "POST",
      `/api/projects/${enc(projectId)}/work/${enc(workItemId)}/drop`,
      input,
    ).then((r) => r.item),

  listQueue: (filter: { status?: QueueStatus; projectId?: string; kind?: ReviewKind } = {}) =>
    request<{ items: QueueItem[] }>("GET", `/api/queue${query(filter)}`).then((r) => r.items),
  getQueueItem: (projectId: string, itemId: string) =>
    request<{ item: QueueItem; permission: Permission }>(
      "GET",
      `/api/projects/${enc(projectId)}/queue/${enc(itemId)}`,
    ),
  getChangeDiff: (projectId: string, itemId: string) =>
    request<ChangeDiff>("GET", `/api/projects/${enc(projectId)}/queue/${enc(itemId)}/diff`),
  /** The same diff by work item: available as soon as the change is built, before any review item exists. */
  getWorkChangeDiff: (projectId: string, workItemId: string) =>
    request<ChangeDiff>("GET", `/api/projects/${enc(projectId)}/work/${enc(workItemId)}/diff`),
  decide: (projectId: string, itemId: string, input: DecideInput) =>
    request<{ item: QueueItem }>(
      "POST",
      `/api/projects/${enc(projectId)}/queue/${enc(itemId)}/decision`,
      input,
    ).then((r) => r.item),
  /** Owner only: answers, discards or reopens one open question of a pending spec, by its position. */
  settleQuestion: (projectId: string, itemId: string, index: number, input: SettleQuestionInput) =>
    request<{ item: QueueItem }>(
      "POST",
      `/api/projects/${enc(projectId)}/queue/${enc(itemId)}/questions/${index}`,
      input,
    ).then((r) => r.item),
  /** Owner only: replaces one assumption of a pending spec with an answer, or puts it back, by its position. */
  settleAssumption: (projectId: string, itemId: string, index: number, input: SettleAssumptionInput) =>
    request<{ item: QueueItem }>(
      "POST",
      `/api/projects/${enc(projectId)}/queue/${enc(itemId)}/assumptions/${index}`,
      input,
    ).then((r) => r.item),
  /** Owner only: closes a pending spec as replaced and starts a shape job that folds in the answers. */
  redraftSpec: (projectId: string, itemId: string, input: { budgetUsd: number }) =>
    request<{ item: QueueItem; job: Job }>(
      "POST",
      `/api/projects/${enc(projectId)}/queue/${enc(itemId)}/redraft`,
      input,
    ),

  listMemory: (projectId: string, filter: { kind?: MemoryKind; areaId?: string; q?: string } = {}) =>
    request<{ entries: MemoryEntry[] }>("GET", `/api/projects/${enc(projectId)}/memory${query(filter)}`).then(
      (r) => r.entries,
    ),
  getMemoryEntry: (projectId: string, kind: MemoryKind, entryId: string) =>
    request<{ entry: MemoryEntry }>(
      "GET",
      `/api/projects/${enc(projectId)}/memory/${enc(kind)}/${enc(entryId)}`,
    ).then((r) => r.entry),
  updateMemoryEntry: (projectId: string, kind: MemoryKind, entryId: string, input: { title?: string; body?: string }) =>
    request<{ entry: MemoryEntry }>(
      "PATCH",
      `/api/projects/${enc(projectId)}/memory/${enc(kind)}/${enc(entryId)}`,
      input,
    ).then((r) => r.entry),
  retireMemoryEntry: (projectId: string, kind: MemoryKind, entryId: string, input: { reason: string }) =>
    request<void>("DELETE", `/api/projects/${enc(projectId)}/memory/${enc(kind)}/${enc(entryId)}`, input),

  listJobs: (projectId?: string) =>
    request<{ jobs: Job[] }>("GET", `/api/jobs${query({ projectId })}`).then((r) => r.jobs),
  startJob: (projectId: string, input: { type: JobType; budgetUsd?: number; params?: Record<string, unknown> }) =>
    request<{ job: Job }>("POST", `/api/projects/${enc(projectId)}/jobs`, input).then((r) => r.job),
  /** The job with a summary of each item it proposed, in the order it proposed them. */
  getJob: (jobId: string) =>
    request<{ job: Job; items?: JobItemSummary[] }>("GET", `/api/jobs/${enc(jobId)}`).then((r) => ({
      job: r.job,
      items: r.items ?? [],
    })),
  cancelJob: (jobId: string) =>
    request<{ job: Job }>("POST", `/api/jobs/${enc(jobId)}/cancel`).then((r) => r.job),
  /** One page of the job's agent transcript, or why there is none. */
  getJobTranscript: (jobId: string, page: { offset?: number; limit?: number } = {}) =>
    request<{ transcript: JobTranscript }>("GET", `/api/jobs/${enc(jobId)}/transcript${query(page)}`).then(
      (r) => r.transcript,
    ),

  /** `hideQuiet` leaves out jobs that found nothing; `offset` skips that many matching entries, newest first. */
  listActivity: (filter: { projectId?: string; limit?: number; offset?: number; hideQuiet?: boolean } = {}) =>
    request<{ activity: Activity[] }>(
      "GET",
      `/api/activity${query({
        projectId: filter.projectId,
        limit: filter.limit,
        offset: filter.offset || undefined,
        hideQuiet: filter.hideQuiet ? "true" : undefined,
      })}`,
    ).then((r) => r.activity),
};
