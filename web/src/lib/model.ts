import type {
  Actor,
  ChangePayload,
  ChangeTask,
  ChatTurn,
  GuideRole,
  IntakeState,
  JobStatus,
  JobType,
  KnowledgeKind,
  MemoryKind,
  QueueItem,
  QueueStatus,
  ReviewKind,
  SpecAssumption,
  SpecAssumptionRecord,
  SpecQuestion,
  SpecQuestionState,
  SkillRole,
  Tier,
  WorkItem,
  WorkStatus,
} from "../../../src/core/types";
import type { ReasonRowCode } from "../../../src/server/metrics";
import type { ListedJob } from "../api";

// Kept as local lists (the contract file is imported for types only). The
// `satisfies` checks fail the build if the contract gains or loses a kind.
export const MEMORY_KINDS = ["system-map", "decision", "incident", "hotspot", "open-question"] as const satisfies
  readonly MemoryKind[];
export const REVIEW_KINDS = [
  "system-map",
  "decision",
  "incident",
  "hotspot",
  "open-question",
  "area",
  "tier",
  "drift",
  "budget",
  "spec",
  "change",
  "guide",
] as const satisfies readonly ReviewKind[];

type Missing<All, Listed> = Exclude<All, Listed>;
// Compile-time completeness checks.
const _allMemory: Missing<MemoryKind, (typeof MEMORY_KINDS)[number]> extends never ? true : false = true;
const _allReview: Missing<ReviewKind, (typeof REVIEW_KINDS)[number]> extends never ? true : false = true;
void _allMemory;
void _allReview;

export const KIND_LABEL: Record<ReviewKind, string> = {
  "system-map": "System map",
  decision: "Decision",
  incident: "Incident",
  hotspot: "Hotspot",
  "open-question": "Open question",
  area: "Code area",
  tier: "Tier change",
  drift: "Drift finding",
  budget: "Budget",
  spec: "Spec",
  change: "Change",
  guide: "Guide",
};

/** The type of work a review item is, as the queue colours it. */
export type ReviewFamily = "memory" | "policy" | "spec" | "change" | "budget";

export const FAMILY_LABEL: Record<ReviewFamily, string> = {
  memory: "Memory",
  policy: "Policy",
  spec: "Spec",
  change: "Code change",
  budget: "Budget",
};

/** The family of a review kind. Guides are not in the project queue, so they have none. */
export function reviewFamilyOf(kind: ReviewKind): ReviewFamily | undefined {
  switch (kind) {
    case "system-map":
    case "decision":
    case "incident":
    case "hotspot":
    case "open-question":
    case "drift":
      return "memory";
    case "area":
    case "tier":
      return "policy";
    case "spec":
    case "change":
    case "budget":
      return kind;
    case "guide":
      return undefined;
  }
}

/** What each guide role reaches. Mirrors the contract's `guideRoleOf`. */
export const GUIDE_ROLE_HELP: Record<GuideRole, string> = {
  build: "Given to the build and revise agents.",
  review: "Given to the review agent.",
};

export const GUIDE_ROLES = ["build", "review"] as const satisfies readonly GuideRole[];
const _allGuideRoles: Missing<GuideRole, (typeof GUIDE_ROLES)[number]> extends never ? true : false = true;
void _allGuideRoles;

/** The largest guide text, in characters. Mirrors the contract's MAX_GUIDE_CHARS. */
export const MAX_GUIDE_CHARS = 20_000;

/** The most always-loaded skill text one role's agents get, in characters. Mirrors the contract's MAX_ALWAYS_SKILL_CHARS. */
export const MAX_ALWAYS_SKILL_CHARS = 60_000;

/** The pinned commit of a guide on GitHub. */
export function guideCommitUrl(repo: string, commit: string): string {
  return `https://github.com/${repo}/commit/${commit}`;
}

/** The guide's file at its pinned commit on GitHub. */
export function guideFileUrl(repo: string, commit: string, path: string): string {
  return `https://github.com/${repo}/blob/${commit}/${path.split("/").map(encodeURIComponent).join("/")}`;
}

export const KIND_PLURAL: Record<MemoryKind, string> = {
  "system-map": "System map",
  decision: "Decisions",
  incident: "Incidents",
  hotspot: "Hotspots",
  "open-question": "Open questions",
};

export const KIND_HELP: Record<KnowledgeKind, string> = {
  "system-map": "What exists and how it fits together.",
  decision: "What was chosen and why.",
  incident: "What broke, the cause and what changed afterwards.",
  hotspot: "Areas that cause the most problems.",
  "open-question": "Things nobody has confirmed yet.",
  drift: "Places where documents and code disagree.",
};

export const TIER_NAME: Record<Tier, string> = {
  0: "Observe",
  1: "Agent alone",
  2: "Agent proposes",
  3: "Human-led",
};

/** What a tier means for work on code. */
export const TIER_CODE_HELP: Record<Tier, string> = {
  0: "Agents read and record only.",
  1: "The agent acts alone: its change merges once the checks pass and a second agent's review passes, and you are told afterwards.",
  2: "The agent proposes a change; you approve it, here or by instructing an agent.",
  3: "Human-led: the agent assists, and only you can accept its change, here in the web app.",
};

/** What a tier means for a review item. */
export const TIER_REVIEW_HELP: Record<Tier, string> = {
  0: "Agents read and record only.",
  1: "Accepted automatically; you are told and can revert.",
  2: "You decide, here or by instructing an agent.",
  3: "Only you, here in the web app.",
};

/** What a tier means for a change an agent built: who accepts it, and so who merges it. */
export const TIER_CHANGE_HELP: Record<Tier, string> = {
  0: "Agents may not write here. A change touching this cannot be accepted.",
  1: "Merged without waiting for a person, once the checks and a second agent's review have passed; you are told.",
  2: "You accept it, here or by instructing an agent.",
  3: "Only you can accept it, here in the web app.",
};

export const STATUS_LABEL: Record<QueueStatus, string> = {
  pending: "Pending",
  accepted: "Accepted",
  rejected: "Rejected",
  replaced: "Replaced",
};

export const QUESTION_STATE_LABEL: Record<SpecQuestionState, string> = {
  open: "Open",
  answered: "Answered",
  discarded: "Discarded",
};

/**
 * One record per open question of a spec, in order. Mirrors the contract's `specQuestions` (the
 * contract file is imported for types only): a stored record whose text no longer matches the
 * question at its index, or a missing one, counts as open.
 */
export function specQuestionsOf(openQuestions: readonly string[], records?: readonly SpecQuestion[]): SpecQuestion[] {
  return openQuestions.map((text, index): SpecQuestion => {
    const record = records?.[index];
    return record && record.text === text ? record : { text, state: "open" };
  });
}

/**
 * One record per assumption of a spec, in order. Mirrors the contract's `specAssumptions`: a stored
 * record whose question and assumption no longer match the entry at its index, or a missing one,
 * counts as kept.
 */
export function specAssumptionsOf(
  assumptions: readonly SpecAssumption[] | undefined,
  records?: readonly SpecAssumptionRecord[],
): SpecAssumptionRecord[] {
  return (assumptions ?? []).map((entry, index): SpecAssumptionRecord => {
    const record = records?.[index];
    const base = { question: entry.question, assumption: entry.assumption, reason: entry.reason };
    return record && record.question === entry.question && record.assumption === entry.assumption
      ? { ...record, ...base }
      : { ...base, state: "kept" };
  });
}

export const JOB_TYPE_LABEL: Record<JobType, string> = {
  "relearn-map": "Relearn: map pass",
  "relearn-policy": "Relearn: policy pass",
  intake: "Check GitHub",
  shape: "Shape: draft a spec",
  build: "Build: implement a work item",
  "open-pr": "Open a pull request",
  review: "Review: a second agent reads the change",
  revise: "Revise: apply the review's findings",
  merge: "Merge, or hand the change to a person",
  learn: "Learn: propose memory from your answers",
  adopt: "Check a branch you resolved by hand",
  chat: "Chat: one turn with the project's agent",
  "incident-review": "Incident review: draft the five whys",
  "recheck-areas": "Recheck code areas against the code",
  "recheck-memory": "Recheck memory against the code",
};

/** Jobs that call no agent and so cost nothing. */
export const FREE_JOB_TYPES: readonly JobType[] = ["intake", "open-pr", "merge", "adopt"];

/**
 * The steps a built change goes through after the build, in order. Each is a job of the same name.
 * `adopt` runs only after you said a branch was resolved by hand.
 */
export const CHANGE_TASKS = ["open-pr", "review", "revise", "merge", "adopt"] as const satisfies readonly ChangeTask[];
const _allTasks: Missing<ChangeTask, (typeof CHANGE_TASKS)[number]> extends never ? true : false = true;
void _allTasks;

/** Short names for the steps of a change, as shown in the pipeline. */
export const CHANGE_TASK_LABEL: Record<ChangeTask | "build", string> = {
  build: "Build",
  "open-pr": "Open pull request",
  review: "Review",
  revise: "Revise",
  merge: "Merge",
  adopt: "Check the branch resolved by hand",
};

export const CHANGE_TASK_HELP: Record<ChangeTask | "build", string> = {
  build: "An agent implements the spec in its own worktree; the shipyard runs the checks.",
  "open-pr": "The shipyard pushes the branch and opens a pull request. No agent, no cost.",
  review: "A second agent reads the change against the spec. It cannot write, and it does not see the builder's account.",
  revise: "The building side applies the review's blocking findings; the checks run again.",
  merge: "The shipyard merges the change if the policy allows it without a person; otherwise it hands it to you. No agent, no cost.",
  adopt:
    "After you said the branch was resolved by hand: the shipyard runs the checks on its tip. Passing, the tip becomes the change's head and an agent reviews it; failing, the change keeps its head. No agent, no cost.",
};

export function isChangeTask(value: unknown): value is ChangeTask {
  return (CHANGE_TASKS as readonly unknown[]).includes(value);
}

/** Review rounds before an unresolved change goes to a person. Mirrors the contract's MAX_REVIEW_ROUNDS. */
export const MAX_REVIEW_ROUNDS = 3;

/** The shortest schedule interval, in minutes. Mirrors the contract's MIN_SCHEDULE_MINUTES. */
export const MIN_SCHEDULE_MINUTES = 5;

/**
 * The start of the next minute in which a project's scheduled check falls. Mirrors the contract's
 * `nextScheduledTurn` (the contract file is imported for types only): the turn falls in every
 * minute since 1970-01-01 UTC whose remainder by the interval equals a hash of the project id.
 */
export function nextScheduledTurn(projectId: string, everyMinutes: number, now: Date): Date {
  let hash = 0;
  for (let i = 0; i < projectId.length; i++) hash = (Math.imul(hash, 31) + projectId.charCodeAt(i)) >>> 0;
  const offset = hash % everyMinutes;
  const minute = Math.floor(now.getTime() / 60_000);
  const wait = (((offset - (minute + 1)) % everyMinutes) + everyMinutes) % everyMinutes;
  return new Date((minute + 1 + wait) * 60_000);
}

/** `owner/repo` when a remote address is a GitHub repository, as the core reads it. */
export function githubRepoOf(remote: string | undefined): string | undefined {
  if (!remote) return undefined;
  // owner/name is stored as https://github.com/owner/name, so it counts before saving too.
  const short = /^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?$/.exec(remote.trim());
  if (short) return short[1] === "." || short[1] === ".." || short[2] === "." || short[2] === ".." ? undefined : `${short[1]}/${short[2]}`;
  const match = /^(?:https:\/\/github\.com\/|git@github\.com:)([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+?)(?:\.git)?\/?$/.exec(remote.trim());
  return match?.[1];
}

export const WORK_STATUS_LABEL: Record<WorkStatus, string> = {
  new: "New",
  shaping: "Shaping",
  "spec-review": "Spec review",
  ready: "Ready to build",
  building: "Building",
  "in-review": "In review",
  "change-review": "Change review",
  "incident-review": "Incident review",
  done: "Done",
  dropped: "Dropped",
};

/** The path a work item follows, from intent to merged change. */
export const WORK_PATH: readonly WorkStatus[] = [
  "new",
  "shaping",
  "spec-review",
  "ready",
  "building",
  "in-review",
  "change-review",
  "done",
];

export const WORK_STATUS_HELP: Record<WorkStatus, string> = {
  new: "Nobody has shaped it yet. Start Shape to have an agent draft a spec.",
  shaping: "An agent is reading the memory and the code to draft a spec.",
  "spec-review": "A drafted spec is waiting for your review.",
  ready: "You accepted the spec. The work is authorised and ready to build.",
  building: "An agent is implementing the accepted spec on its own branch.",
  "in-review":
    "The change is built and is going through its pull request, a second agent's review and any revisions.",
  "change-review": "A built change is waiting in the review queue for a person. Accepting it merges it.",
  "incident-review":
    "An incident waits for its review: an agent drafts the five whys, and you confirm or correct them, then accept or skip the review. Its issue stays open until then.",
  done: "The change was merged into the default branch.",
  dropped: "This work was dropped and will not be done.",
};

/** As the core decides: a work item from an issue labelled `incident`, case and surrounding spaces ignored, or the watch's broken default branch. */
export function isIncidentItem(item: Pick<WorkItem, "source">): boolean {
  if (item.source.type === "ci-watch") return item.source.kind === "broken";
  return item.source.type === "github-issue" && item.source.labels.some((label) => label.trim().toLowerCase() === "incident");
}

export function isWorkOpen(status: WorkStatus): boolean {
  return status !== "done" && status !== "dropped";
}

/** Short text for where a work item came from. */
export function workSourceLabel(source: WorkItem["source"]): string {
  if (source.type === "ci-watch") return "From the default-branch watch";
  return source.type === "github-issue" ? `${source.repo} #${source.number}` : "Added by hand";
}

export const DEFAULT_EXCLUDE_LABELS = ["human-needed"];
export const GITHUB_REPO_PATTERN = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

export const JOB_STATUS_LABEL: Record<JobStatus, string> = {
  queued: "Queued",
  running: "Running",
  succeeded: "Finished",
  failed: "Failed",
  "stopped-budget": "Stopped at budget",
  cancelled: "Cancelled",
};

/** "Read the issue again" is offered for a work item from a GitHub issue that is not done or dropped. */
export function canRereadIssue(item: Pick<WorkItem, "source" | "status">): boolean {
  return item.source.type === "github-issue" && item.status !== "done" && item.status !== "dropped";
}

export function isJobActive(status: JobStatus): boolean {
  return status === "queued" || status === "running";
}

/** The job of this type that finished last, whatever its outcome, or undefined when none has finished. */
export function latestFinishedJob(jobs: readonly ListedJob[], type: JobType): ListedJob | undefined {
  let latest: ListedJob | undefined;
  for (const j of jobs) {
    if (j.type !== type || isJobActive(j.status) || !j.finishedAt) continue;
    if (!latest || j.finishedAt > latest.finishedAt!) latest = j;
  }
  return latest;
}

/**
 * When issues were last read: the newer of the latest intake job that succeeded and the project's
 * intake state, which also counts scheduled runs that found nothing and left no job record.
 */
export function issuesLastReadAt(jobs: readonly ListedJob[], intakeState?: IntakeState | null): string | undefined {
  const fromJobs = latestFinishedJob(
    jobs.filter((j) => j.status === "succeeded"),
    "intake",
  )?.finishedAt;
  const fromState = intakeState?.status === "succeeded" ? intakeState.at : undefined;
  return fromJobs && fromState ? (fromJobs > fromState ? fromJobs : fromState) : (fromJobs ?? fromState);
}

export const ACCEPTANCE_LABEL: Record<NonNullable<QueueItem["decision"]>["mode"], string> = {
  "human-web": "Reviewed by a person",
  "agent-on-instruction": "Accepted by an agent on instruction",
  auto: "Not reviewed by a person",
  outside: "Decided on GitHub, outside the shipyard",
};

export function isMemoryKind(kind: string): kind is MemoryKind {
  return (MEMORY_KINDS as readonly string[]).includes(kind);
}

export function actorLabel(actor: Actor): string {
  switch (actor.kind) {
    case "human":
      return actor.id === "owner" ? "Owner" : actor.id;
    case "agent":
      return `Agent ${actor.id}`;
    case "system":
      if (actor.id === "pipeline") return "Pipeline";
      return actor.jobId ? `System (job ${actor.jobId})` : `System (${actor.id})`;
  }
}

/** What started a job: the work item it serves, or else who started it. */
export type StartedFrom = { workItemId: string } | { label: string };

export function startedFrom(job: Pick<ListedJob, "params" | "startedBy">): StartedFrom {
  const workItemId = job.params?.["workItemId"];
  if (typeof workItemId === "string") return { workItemId };
  const by = job.startedBy;
  if (by.kind === "system" && by.id === "scheduler") return { label: "The schedule" };
  if (by.kind === "system" && by.id === "automation") return { label: "Automation" };
  if (by.kind === "system" && by.id === "pipeline") return { label: "The pipeline" };
  return { label: actorLabel(by) };
}

/** The jobs of one type and one status; an absent filter lets every job through. */
export function filterJobs<T extends Pick<ListedJob, "type" | "status">>(
  jobs: readonly T[],
  filter: { type?: JobType; status?: JobStatus },
): T[] {
  return jobs.filter((j) => (!filter.type || j.type === filter.type) && (!filter.status || j.status === filter.status));
}

export function actorVia(actor: Actor): string {
  // The chain itself: it starts the next task of a change when the one before succeeds.
  if (actor.kind === "system" && actor.id === "pipeline") return "the chain, automatically";
  return actor.via === "web" ? "web app" : actor.via === "mcp" ? "MCP" : "job";
}

/** What accepting an item of this kind does. */
export function acceptEffect(kind: ReviewKind): string {
  if (isMemoryKind(kind)) {
    return `Accepting adds this to the collective memory as ${kind === "system-map" || kind === "hotspot" || kind === "decision" ? "a" : "an"} ${KIND_LABEL[kind].toLowerCase()} entry.`;
  }
  switch (kind) {
    case "area":
      return "Accepting adds this code area to the autonomy policy at tier 0 (observe). Its tier is proposed separately.";
    case "tier":
      return "Accepting changes the tier in effect in the autonomy policy.";
    case "drift":
      return "Accepting records that this finding is real. Nothing else changes yet.";
    case "budget":
      return "Accepting starts a new run of the job with the budget shown above. Rejecting leaves the job stopped.";
    case "spec":
      return "Accepting authorises this work: the spec is recorded and the work item becomes ready to build. Rejecting sends the work item back to new, and your note guides the next draft.";
    case "change":
      return "Accepting merges this change: its pull request on GitHub when it has one, otherwise the branch in the project's local checkout. Rejecting discards the branch, closes the pull request and sends the work item back to ready; your note is given to the next build.";
    case "guide":
      return "Accepting stores this text and commit as the guide, for jobs started from now on in the projects that use it. Rejecting leaves the guide as it was.";
    default:
      return "";
  }
}

const dateTime = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" });
const dateOnly = new Intl.DateTimeFormat(undefined, { dateStyle: "medium" });

export function formatDateTime(iso: string | undefined): string {
  if (!iso) return "";
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? iso : dateTime.format(d);
}

export function formatDate(iso: string | undefined): string {
  if (!iso) return "";
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? iso : dateOnly.format(d);
}

export function formatUsd(value: number): string {
  return `$${value.toFixed(2)}`;
}

/** A duration in whichever unit reads best: "45 min", "3 h 20 min", "2.4 days". */
export function formatDuration(ms: number): string {
  const minutes = Math.round(ms / 60_000);
  if (minutes < 60) return `${minutes} min`;
  if (minutes < 24 * 60) {
    const rest = minutes % 60;
    return rest ? `${Math.floor(minutes / 60)} h ${rest} min` : `${minutes / 60} h`;
  }
  const days = Math.round((ms / 86_400_000) * 10) / 10;
  return `${days} ${days === 1 ? "day" : "days"}`;
}

/** A short label for each reason a change waited for a person, as the Metrics tab lists them. */
export const TIER_REASON_LABELS: Record<ReasonRowCode, string> = {
  checks: "Checks failed or did not run",
  dependency: "Adds or changes a dependency",
  "not-reviewed": "No passing agent review of its last commit",
  escalated: "Escalated to a person",
  "length-overrun": "An account or card over the length limit",
  "outside-commits": "Commits no shipyard agent wrote",
  "beyond-auto-spec": "Goes beyond an automatically accepted spec",
  "conflict-by-hand": "Conflicts left to a person",
  "hand-resolution-failed": "A hand resolution failed its checks",
  "unmapped-existing": "Existing files in no area",
  "escalated-other": "Escalated for another reason",
};

/**
 * What a project's jobs and chat turns have cost so far, whatever their status. Rounded to 1e-6 as
 * the core rounds spend. Only jobs and turns are added up: a change's spentUsd is already the sum of
 * its jobs, and a turn from before turns were kept is a chat job, counted once.
 */
export function totalSpentUsd(jobs: readonly ListedJob[], chat: readonly ChatTurn[] = []): number {
  const jobIds = new Set(jobs.map((job) => job.id));
  const costs = [...jobs, ...chat.filter((turn) => !jobIds.has(turn.id))].map((one) => one.spentUsd);
  return Math.round(costs.reduce((sum, usd) => sum + usd, 0) * 1e6) / 1e6;
}

/** One conversation of a project's chat, as the panel lists it. */
export interface Conversation {
  id: string;
  /** The first message, shortened to one line. */
  title: string;
  /** When its newest turn was sent or ended. */
  lastUsedAt: string;
  /** Its turns, oldest first. */
  turns: ChatTurn[];
}

/** Groups the chat's turns (oldest first, as listed) by conversation, newest used first. */
export function conversationsOf(turns: readonly ChatTurn[], max = 60): Conversation[] {
  const byId = new Map<string, Conversation>();
  for (const turn of turns) {
    const id = turn.conversationId ?? turn.id;
    const used = turn.finishedAt && turn.finishedAt > turn.createdAt ? turn.finishedAt : turn.createdAt;
    const conversation = byId.get(id);
    if (conversation) {
      conversation.turns.push(turn);
      if (used > conversation.lastUsedAt) conversation.lastUsedAt = used;
    } else {
      const line = turn.message.replace(/\s+/g, " ").trim();
      byId.set(id, { id, title: line.length > max ? `${line.slice(0, max - 1).trimEnd()}…` : line || "(no message)", lastUsedAt: used, turns: [turn] });
    }
  }
  return [...byId.values()].sort((a, b) => b.lastUsedAt.localeCompare(a.lastUsedAt));
}

/**
 * One line on the skills some jobs' agents loaded, as a union of their names. Undefined when none
 * was offered; "not recorded" when a job was recorded before loading was kept and none shows as loaded.
 */
export function skillsUsedLine(jobs: readonly ListedJob[]): string | undefined {
  const records = jobs.flatMap((job) => job.skills ?? []);
  if (records.length === 0) return undefined;
  const used = [...new Set(records.filter((record) => record.loaded === true).map((record) => record.name))];
  const always = new Set(records.filter((record) => record.loadedBy === "shipyard").map((record) => record.name));
  if (used.length > 0) return `Used skills: ${used.map((name) => (always.has(name) ? `${name} (always loaded)` : name)).join(", ")}`;
  return records.every((record) => record.loaded === false) ? "No skill used" : "Skill use not recorded";
}

/** A skill row of the settings page, as far as the reference note reads it. */
interface SkillRefRow {
  name: string;
  roles: readonly SkillRole[];
  always: boolean;
  missing: boolean;
  refs: readonly string[];
}

/**
 * For an always-loaded skill, each skill its text points to that is installed (by exact name) but not
 * enabled for one of its roles, with those roles. Empty for a skill that is not always loaded.
 */
export function skillRefNotes(skill: SkillRefRow, rows: readonly SkillRefRow[]): { ref: string; roles: SkillRole[] }[] {
  if (!skill.always || skill.missing) return [];
  const installed = rows.filter((row) => !row.missing);
  return skill.refs.flatMap((ref) => {
    const named = installed.filter((row) => row.name === ref);
    if (ref === skill.name || named.length === 0) return [];
    const roles = skill.roles.filter((role) => !named.some((row) => row.roles.includes(role)));
    return roles.length ? [{ ref, roles }] : [];
  });
}

/** The part of a change payload the tier note reads; an item from before tier reasons has none. */
type TierReasonsOf = Partial<Pick<ChangePayload, "files" | "tierReasons">> | undefined;

/** Whether the core recorded that existing files in no area are all that keeps the change's files from tier 1. */
export function unmappedExisting(payload: TierReasonsOf): boolean {
  return Array.isArray(payload?.tierReasons) && payload.tierReasons.some((reason) => reason.code === "unmapped-existing");
}

/**
 * The reasons to show: only when every file is tier 1, or the core recorded `unmapped-existing`
 * (otherwise the file list explains the tier), and some were recorded.
 */
function shownTierReasons(payload: TierReasonsOf): string[] {
  const files = Array.isArray(payload?.files) ? payload.files : [];
  const reasons = Array.isArray(payload?.tierReasons) ? payload.tierReasons : [];
  if (files.length === 0 || (!unmappedExisting(payload) && files.some((file) => file.tier !== 1))) return [];
  return reasons.map((reason) => reason.text);
}

/**
 * The note above a change's card, in markdown, saying why a change whose files are all tier 1 (or
 * all but existing files in no area) waits; undefined when there is none.
 */
export function tierReasonsNote(payload: TierReasonsOf): string | undefined {
  const reasons = shownTierReasons(payload);
  const lead = unmappedExisting(payload)
    ? "Every file but the existing ones in no area is in a tier 1 area. This change waits for you because"
    : "Every file is in a tier 1 area. This change waits for you because";
  if (reasons.length === 0) return undefined;
  if (reasons.length === 1) return `${lead} ${reasons[0]}.`;
  return [`${lead}:`, "", ...reasons.map((reason) => `- ${reason}`)].join("\n");
}

/** The first reason, shortened to `max` characters and without code marks, for the queue list. */
export function firstTierReason(payload: TierReasonsOf, max = 70): string | undefined {
  const first = shownTierReasons(payload)[0]?.replace(/`/g, "");
  if (first === undefined) return undefined;
  return first.length > max ? `${first.slice(0, max - 1).trimEnd()}…` : first;
}

/**
 * A build job's summary with its count of unmet criteria marked as the builder's own report, so it is
 * not read as the reviewer's verdict. The phrase is the one `src/jobs/build.ts` writes.
 */
export function buildSummaryText(summary: string): string {
  return summary.replace(/ reported as not met\b/, " the builder itself reported as not met (not the review's verdict)");
}

export function shortCommit(commit: string | undefined): string {
  return commit ? commit.slice(0, 10) : "";
}

export function slugify(text: string): string {
  return text
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 41);
}

export const PROJECT_ID_PATTERN = /^[a-z0-9][a-z0-9-]{1,40}$/;
