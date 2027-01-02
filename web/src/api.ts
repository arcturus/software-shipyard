import type {
  Activity,
  IntakeState,
  Actor,
  AddGuideInput,
  AreaChange,
  AreaPreview,
  BranchState,
  ChatEvent,
  ChatTurn,
  CheckoutUpdate,
  CreateProjectInput,
  DecideInput,
  EnabledSkill,
  ErrorCode,
  Guide,
  GuideRole,
  IncidentEdit,
  IncidentReview,
  InstalledSkill,
  IssueReread,
  Job,
  JobTranscript,
  JobType,
  MemoryEntry,
  MemoryKind,
  PendingAutoStart,
  Permission,
  Policy,
  Project,
  ProjectGuides,
  ProjectSecret,
  QueueItem,
  QueueStatus,
  RestorePreview,
  ReviewKind,
  SettleAssumptionInput,
  SettleQuestionInput,
  ShipyardSettings,
  Tier,
  UnmappedFiles,
  UpdateProjectInput,
  WorkChange,
  WorkItem,
  WorkSpec,
  WorkStatus,
} from "../../src/core/types";
import type { MetricsDays, ProjectMetrics } from "../../src/server/metrics";
import type { SetupReport } from "../../src/server/setup";

/** A job as the job list sends it: without its log, which only `getJob` returns. */
export type ListedJob = Omit<Job, "log">;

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
  const response = await send(method, path, body);
  const text = await response.text();
  try {
    return (text ? JSON.parse(text) : undefined) as T;
  } catch {
    return undefined as T;
  }
}

/** Sends a request with the owner token and returns the response, or throws its error as an `ApiError`. */
async function send(method: string, path: string, body?: unknown): Promise<Response> {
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
  if (response.ok) return response;
  let data: unknown = undefined;
  try {
    data = JSON.parse(await response.text());
  } catch {
    data = undefined;
  }
  const err = (data as { error?: { code?: ErrorCode; message?: string } } | undefined)?.error;
  throw new ApiError(response.status, err?.code ?? "unknown", err?.message ?? `The server answered ${response.status}.`);
}

/**
 * Sends one chat message, to `conversationId` or else a new conversation, and reads the turn's
 * server-sent events until it is done. A refusal (such as a turn already running) throws before any
 * event. If the stream breaks, the turn goes on on the server.
 */
async function streamChat(projectId: string, input: { message: string; conversationId?: string }, onEvent: (event: ChatEvent) => void): Promise<void> {
  const response = await send("POST", `/api/projects/${enc(projectId)}/chat`, input);
  const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return;
    buffer += value;
    let end: number;
    while ((end = buffer.indexOf("\n\n")) >= 0) {
      const data = buffer
        .slice(0, end)
        .split("\n")
        .filter((line) => line.startsWith("data: "))
        .map((line) => line.slice(6))
        .join("\n");
      buffer = buffer.slice(end + 2);
      if (data) onEvent(JSON.parse(data) as ChatEvent);
    }
  }
}

/** A file of the API (a stored image, a kept output) as an object URL: the API needs the owner token, which an <img> or a link cannot send. */
async function imageUrl(path: string): Promise<string> {
  const token = getToken();
  if (!token) {
    window.dispatchEvent(new Event(UNAUTHORIZED_EVENT));
    throw new ApiError(401, "unauthorized", "No owner token is stored in this browser.");
  }
  let response: Response;
  try {
    response = await fetch(path, { headers: { Authorization: `Bearer ${token}` } });
  } catch {
    throw new ApiError(0, "network", "Could not reach the shipyard server. Is it running?");
  }
  if (response.status === 401) window.dispatchEvent(new Event(UNAUTHORIZED_EVENT));
  if (!response.ok) throw new ApiError(response.status, "unknown", `The server answered ${response.status}.`);
  return URL.createObjectURL(await response.blob());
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
  /** The incident review of an incident in (or past) review. */
  incidentReview?: IncidentReview;
}
/** The unified diff of a change item. `available` is false once its commits are gone. */
export interface ChangeDiff {
  diff: string;
  truncated: boolean;
  available: boolean;
}
export type JobItemSummary = Pick<QueueItem, "id" | "title" | "kind" | "status">;
/** A project that turned a guide on, and for which role. */
export interface GuideUse {
  projectId: string;
  name: string;
  role: GuideRole;
}
export interface GuidesOverview {
  guides: Guide[];
  /** `guide` items waiting for the owner. */
  pending: QueueItem[];
  /** The projects that use each guide, by guide id. */
  usage: Record<string, GuideUse[]>;
}

function incident(projectId: string, workItemId: string, step: string, body?: unknown): Promise<IncidentReview> {
  return request<{ review: IncidentReview }>("POST", `/api/projects/${enc(projectId)}/work/${enc(workItemId)}/incident/${step}`, body).then(
    (r) => r.review,
  );
}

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
  /** Fetches the checkout and takes it to the remote tip of its default branch. */
  updateCheckout: (id: string, input: { discardLocal?: boolean }) =>
    request<{ checkout: CheckoutUpdate }>("POST", `/api/projects/${enc(id)}/checkout`, input).then((r) => r.checkout),
  /** Owner only: sets a code area's tier in effect, recorded as a tier item the owner accepted. */
  setAreaTier: (projectId: string, areaId: string, input: { to: Tier; note?: string }) =>
    request<{ policy: Policy }>(
      "POST",
      `/api/projects/${enc(projectId)}/areas/${enc(areaId)}/tier`,
      input,
    ).then((r) => r.policy),
  /** Owner only: replaces a code area's paths. Logged as `policy.area-updated`. */
  setAreaPaths: (projectId: string, areaId: string, paths: string[]) =>
    request<{ policy: Policy }>(
      "POST",
      `/api/projects/${enc(projectId)}/areas/${enc(areaId)}/paths`,
      { paths },
    ).then((r) => r.policy),
  /** Owner only: adds a code area at the chosen tier. */
  createArea: (projectId: string, input: { id: string; name: string; description?: string; paths: string[]; tier: Tier }) =>
    request<{ policy: Policy }>("POST", `/api/projects/${enc(projectId)}/areas`, input).then((r) => r.policy),
  /** Owner only: changes a code area's name, description or paths. Its id never changes. */
  editArea: (projectId: string, areaId: string, input: { name?: string; description?: string; paths?: string[] }) =>
    request<{ policy: Policy }>("PATCH", `/api/projects/${enc(projectId)}/areas/${enc(areaId)}`, input).then((r) => r.policy),
  /** Owner only: moves some of an area's paths to a new area, at `tier` or else the source area's tier. */
  splitArea: (projectId: string, fromAreaId: string, input: { id: string; name: string; description?: string; paths: string[]; tier?: Tier }) =>
    request<{ policy: Policy }>("POST", `/api/projects/${enc(projectId)}/areas/${enc(fromAreaId)}/split`, input).then((r) => r.policy),
  /** Owner only: removes a code area; its files fall to no area (tier 3). */
  deleteArea: (projectId: string, areaId: string) =>
    request<{ policy: Policy }>("DELETE", `/api/projects/${enc(projectId)}/areas/${enc(areaId)}`).then((r) => r.policy),
  /** The files an area change would move to another area or tier. Writes nothing. */
  previewAreaChange: (projectId: string, change: AreaChange) =>
    request<AreaPreview>("POST", `/api/projects/${enc(projectId)}/areas/preview`, change),
  /** Tracked files of the checkout in no code area, each with a suggested area. At most 500; `total` counts all. */
  unmappedFiles: (projectId: string) => request<UnmappedFiles>("GET", `/api/projects/${enc(projectId)}/unmapped-files`),

  /** Flow metrics of the work items finished in the last `days` (default 30 on the server). */
  getMetrics: (projectId: string, days: MetricsDays) =>
    request<ProjectMetrics>("GET", `/api/projects/${enc(projectId)}/metrics${query({ days })}`),
  listWork: (projectId: string, filter: { status?: WorkStatus } = {}) =>
    request<{ items: WorkItem[] }>("GET", `/api/projects/${enc(projectId)}/work${query(filter)}`).then(
      (r) => r.items,
    ),
  createWorkItem: (projectId: string, input: { title: string; intent: string }) =>
    request<{ item: WorkItem }>("POST", `/api/projects/${enc(projectId)}/work`, input).then((r) => r.item),
  getWorkItem: (projectId: string, workItemId: string) =>
    request<WorkDetail>("GET", `/api/projects/${enc(projectId)}/work/${enc(workItemId)}`),
  dropWorkItem: (projectId: string, workItemId: string, input: { reason: string; closeIssue?: boolean }) =>
    request<{ item: WorkItem }>(
      "POST",
      `/api/projects/${enc(projectId)}/work/${enc(workItemId)}/drop`,
      input,
    ).then((r) => r.item),
  /** Owner only: deletes the local branch of the work item's last failed build, and its record. */
  removeFailedBuild: (projectId: string, workItemId: string) =>
    request<{ item: WorkItem }>("DELETE", `/api/projects/${enc(projectId)}/work/${enc(workItemId)}/failed-build`).then((r) => r.item),
  /** Owner only: what restoring a dropped work item would give back, and the issue's state now. */
  restorePreview: (projectId: string, workItemId: string) =>
    request<RestorePreview>("GET", `/api/projects/${enc(projectId)}/work/${enc(workItemId)}/restore`),
  /** Owner only: brings a dropped work item back. */
  restoreWorkItem: (projectId: string, workItemId: string) =>
    request<{ item: WorkItem }>("POST", `/api/projects/${enc(projectId)}/work/${enc(workItemId)}/restore`).then((r) => r.item),
  /** Owner only: sends a ready work item back to new and starts a shape job with the instructions. */
  reshapeWorkItem: (projectId: string, workItemId: string, input: { instructions: string; budgetUsd: number }) =>
    request<{ item: WorkItem; job: Job }>(
      "POST",
      `/api/projects/${enc(projectId)}/work/${enc(workItemId)}/reshape`,
      input,
    ),
  /** Owner only: shapes work items of the first read of the project's issues, each with the budget; some may wait their turn. */
  shapeFirstRead: (projectId: string, input: { workItemIds: string[]; budgetUsd: number }) =>
    request<{ started: Job[]; waiting: string[] }>("POST", `/api/projects/${enc(projectId)}/work/shape-first-read`, input),
  /** Owner only: incident reviews. Each answers with the review as stored. */
  startIncidentReview: (projectId: string, workItemId: string) => incident(projectId, workItemId, "start"),
  editIncidentReview: (projectId: string, workItemId: string, input: IncidentEdit) => incident(projectId, workItemId, "edit", input),
  acceptIncidentReview: (projectId: string, workItemId: string, actions: number[]) => incident(projectId, workItemId, "accept", { actions }),
  skipIncidentReview: (projectId: string, workItemId: string, reason: string) => incident(projectId, workItemId, "skip", { reason }),
  /** Owner only: reads a GitHub issue work item's issue again and updates its title, text and labels. */
  rereadIssue: (projectId: string, workItemId: string) =>
    request<IssueReread>("POST", `/api/projects/${enc(projectId)}/work/${enc(workItemId)}/reread`),
  /** An object URL for one of the work item's stored images; revoke it when done. */
  workImageUrl: (projectId: string, workItemId: string, file: string) =>
    imageUrl(`/api/projects/${enc(projectId)}/work/${enc(workItemId)}/images/${enc(file)}`),
  /** An object URL for one screenshot the building agent kept, by the job that took it; revoke it when done. */
  proofImageUrl: (projectId: string, workItemId: string, jobId: string, file: string) =>
    imageUrl(`/api/projects/${enc(projectId)}/work/${enc(workItemId)}/proof/${enc(jobId)}/${enc(file)}`),

  listQueue: (filter: { status?: QueueStatus; projectId?: string; kind?: ReviewKind } = {}) =>
    request<{ items: QueueItem[] }>("GET", `/api/queue${query(filter)}`).then((r) => r.items),
  /** For a pending change, the state of its branch is read as the item is opened and returned as `branchState`. */
  getQueueItem: (projectId: string, itemId: string) =>
    request<{ item: QueueItem; permission: Permission; branchState?: BranchState }>(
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
  /**
   * Owner only: for a pending change with a recorded conflict (found by Accept or by reading its
   * branch state), asks an agent to resolve it.
   * The item is replaced and the change goes back to revise; past the round limit it stays pending,
   * to be resolved by hand. `job` is the revise job, when it started.
   */
  resolveChangeConflicts: (projectId: string, itemId: string) =>
    request<{ item: QueueItem; change: WorkChange; job?: Job }>(
      "POST",
      `/api/projects/${enc(projectId)}/queue/${enc(itemId)}/resolve-conflicts`,
    ),
  /**
   * Owner only: "I resolved it by hand", for a pending change whose branch has commits the
   * shipyard did not make. The item is replaced and the adopt task runs the checks on the branch's
   * tip; the change comes back after an agent review. `job` is the adopt job, when it started.
   */
  resolvedByHand: (projectId: string, itemId: string) =>
    request<{ item: QueueItem; change: WorkChange; job?: Job }>(
      "POST",
      `/api/projects/${enc(projectId)}/queue/${enc(itemId)}/resolved-by-hand`,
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

  /** When the project's issues were last read, and with what result; null before the first read. */
  getIntakeState: (projectId: string) =>
    request<{ intakeState: IntakeState | null }>("GET", `/api/projects/${enc(projectId)}/intake-state`).then((r) => r.intakeState),
  listChat: (projectId: string) =>
    request<{ turns: ChatTurn[] }>("GET", `/api/projects/${enc(projectId)}/chat`).then((r) => r.turns),
  sendChat: streamChat,
  cancelChat: (projectId: string) =>
    request<{ turn: ChatTurn }>("POST", `/api/projects/${enc(projectId)}/chat/cancel`).then((r) => r.turn),
  listJobs: (projectId?: string) =>
    request<{ jobs: ListedJob[] }>("GET", `/api/jobs${query({ projectId })}`).then((r) => r.jobs),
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
  /** Stops the policy pass that was to follow this map pass. */
  cancelChain: (jobId: string) =>
    request<{ job: Job }>("POST", `/api/jobs/${enc(jobId)}/cancel-chain`).then((r) => r.job),
  /** An object URL for the whole output of one of the job's failed commands (`job.outputs[index]`); revoke it when done. */
  jobOutputUrl: (jobId: string, index: number) => imageUrl(`/api/jobs/${enc(jobId)}/outputs/${index}`),
  /** One page of the job's agent transcript, or why there is none. */
  getJobTranscript: (jobId: string, page: { offset?: number; limit?: number } = {}) =>
    request<{ transcript: JobTranscript }>("GET", `/api/jobs/${enc(jobId)}/transcript${query(page)}`).then(
      (r) => r.transcript,
    ),

  /** `offset` skips that many matching entries, newest first. */
  listActivity: (filter: { projectId?: string; limit?: number; offset?: number } = {}) =>
    request<{ activity: Activity[] }>(
      "GET",
      `/api/activity${query({
        projectId: filter.projectId,
        limit: filter.limit,
        offset: filter.offset || undefined,
      })}`,
    ).then((r) => r.activity),

  /** The yard's guides, the `guide` items waiting for the owner, and which projects use each guide. */
  listGuides: () => request<GuidesOverview>("GET", "/api/guides"),
  getGuide: (guideId: string) => request<{ guide: Guide; usedBy: GuideUse[] }>("GET", `/api/guides/${enc(guideId)}`),
  /** Fetches the file and creates a `guide` item. Nothing is stored as a guide until the owner accepts it. */
  addGuide: (input: AddGuideInput) => request<{ item: QueueItem }>("POST", "/api/guides", input).then((r) => r.item),
  listGuideItems: (filter: { status?: "pending" | "accepted" | "rejected" } = {}) =>
    request<{ items: QueueItem[] }>("GET", `/api/guides/items${query(filter)}`).then((r) => r.items),
  getGuideItem: (itemId: string) =>
    request<{ item: QueueItem }>("GET", `/api/guides/items/${enc(itemId)}`).then((r) => r.item),
  decideGuideItem: (itemId: string, input: { decision: "accept" | "reject"; note?: string }) =>
    request<{ item: QueueItem }>("POST", `/api/guides/items/${enc(itemId)}/decision`, input).then((r) => r.item),
  /** Looks for a newer commit of the guide's file. `item` is set when one was found. */
  checkGuideUpdate: (guideId: string) =>
    request<{ item?: QueueItem; message: string }>("POST", `/api/guides/${enc(guideId)}/check`),
  /** Removes the guide from the yard and from every project that used it. */
  removeGuide: (guideId: string) => request<void>("DELETE", `/api/guides/${enc(guideId)}`),
  /** The latest results of the setup check, kept in the server's memory. */
  getSetup: () => request<{ setup: SetupReport }>("GET", "/api/setup").then((r) => r.setup),
  /** Runs the setup check again: every check, or with a project only that project's read and push checks. */
  checkSetup: (projectId?: string) =>
    request<{ setup: SetupReport }>("POST", "/api/setup/check", projectId ? { projectId } : {}).then((r) => r.setup),
  /** The shipyard's own settings: the hosts every project's agents get. */
  getShipyardSettings: () => request<{ settings: ShipyardSettings }>("GET", "/api/shipyard/settings").then((r) => r.settings),
  /** Replaces the shipyard's hosts. Owner only; the core checks each host. */
  setShipyardHosts: (allowedDomains: string[]) =>
    request<{ settings: ShipyardSettings }>("PUT", "/api/shipyard/settings", { allowedDomains }).then((r) => r.settings),
  /** Replaces the skills workers get, per role; the hosts are sent as saved. Owner only; the core checks each entry. */
  setShipyardSkills: (allowedDomains: string[], skills: EnabledSkill[]) =>
    request<{ settings: ShipyardSettings }>("PUT", "/api/shipyard/settings", { allowedDomains, skills }).then((r) => r.settings),
  /** The Claude skills installed on the shipyard's machine. */
  listInstalledSkills: () => request<{ skills: InstalledSkill[] }>("GET", "/api/shipyard/skills").then((r) => r.skills),
  /** Replaces the project's guides: per role, in order. A role left out means none. */
  setProjectGuides: (projectId: string, guides: ProjectGuides) =>
    request<{ project: Project }>("PUT", `/api/projects/${enc(projectId)}/guides`, guides).then((r) => r.project),
  /** The project's secrets: names and dates, never values. */
  listSecrets: (projectId: string) =>
    request<{ secrets: ProjectSecret[] }>("GET", `/api/projects/${enc(projectId)}/secrets`).then((r) => r.secrets),
  /** Adds a secret, or with `replace` replaces the value of one that exists. The value is never sent back. */
  setSecret: (projectId: string, name: string, value: string, replace: boolean) =>
    request<{ secret: ProjectSecret }>("PUT", `/api/projects/${enc(projectId)}/secrets/${enc(name)}`, { value, ...(replace ? { replace: true } : {}) }).then(
      (r) => r.secret,
    ),
  removeSecret: (projectId: string, name: string) => request<void>("DELETE", `/api/projects/${enc(projectId)}/secrets/${enc(name)}`),
};
