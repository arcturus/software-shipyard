/**
 * The shared contract of the shipyard. Every part (core, worker, jobs, server,
 * MCP, web) is written against these types. Change them only with care: the
 * yard's files and the HTTP API mirror them.
 */

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";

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

/** A place work or problems come from. For `github`, `ref` is `owner/repo`. */
export interface Signal {
  kind: "jira" | "sentry" | "github" | "other";
  ref: string;
  note?: string;
  /**
   * github only: open issues carrying any of these labels are left for people and
   * never become work items. Default when absent: ["human-needed"].
   */
  excludeLabels?: string[];
  /**
   * github only, owner only: lower-case GitHub logins whose issues may start work by themselves
   * (`shapeOnArrival`, `acceptTier1Specs`). Absent: every author is trusted.
   */
  trustedAuthors?: string[];
}

export const DEFAULT_EXCLUDE_LABELS = ["human-needed"];

/** The reasons GitHub takes for closing an issue, as `gh issue close --reason` spells them. */
export const ISSUE_CLOSE_REASONS = ["completed", "not planned"] as const;
export type IssueCloseReason = (typeof ISSUE_CLOSE_REASONS)[number];

/** What a chat action on a GitHub issue returns. `note`: something the owner should know, such as a work item linked to the issue. */
export interface GithubIssueChange {
  repo: string;
  number: number;
  note?: string;
}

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
  signals: Signal[];
  mode: {
    /** overlay: shipyard files live only in the yard. in-repo: also in the project's repo. */
    storage: "overlay" | "in-repo";
    /** observe: agents never write to the project. act: tiers apply. */
    access: "observe" | "act";
  };
  /** How the shipyard prepares and checks a change an agent built. Owner only. */
  build?: BuildConfig;
  /** Steps the shipyard starts by itself. Owner only. Absent, or a switch absent, means off. */
  automation?: AutomationSettings;
  /**
   * Jobs at a time: how many jobs of this project may run at once, 1 to 4. Owner only.
   * Absent means 1. Whatever the number, a work item has at most one job at a time, each
   * project-wide job type (relearn-map, relearn-policy, intake, recheck-areas, recheck-memory) at most one, and merges
   * happen one at a time.
   */
  concurrency?: number;
  /** Jobs the shipyard starts by itself on a timer. Owner only. Absent, or a setting absent, means off. */
  schedule?: ScheduleSettings;
  /**
   * The yard's guides this project's agents get, per role, in order (see `Guide`). Owner only.
   * Absent, or a role absent, means none.
   */
  guides?: ProjectGuides;
  /** A sandboxed shell for build and revise agents. Owner only. Absent means off. */
  sandbox?: SandboxSettings;
  /** The owner hid the project page's Getting started list. Owner only. Absent means shown. */
  gettingStartedHidden?: boolean;
  /** How the project entered: shape (new) or relearn (existing). */
  entry: "shape" | "relearn";
  createdAt: string;
  createdBy: Actor;
}

/**
 * Shell commands the shipyard runs in a build's worktree. They execute code an agent wrote,
 * before any person has read it: in the project's sandbox when it is on (with no secrets), else
 * on this machine with the rights of the user running the shipyard. Only the owner, in the web
 * app, may set them.
 */
export interface BuildConfig {
  /** Run once before the checks, e.g. `npm ci`. A failure fails the build. */
  setup: string[];
  /** Each must exit 0 for the change to be proposed, e.g. `npm run typecheck`, `npm test`. */
  checks: string[];
}

/**
 * When `enabled`, build and revise agents get a shell (Bash) whose commands run inside the sandbox
 * runtime of the Claude Agent SDK (bubblewrap and socat on Linux). The commands can write only to
 * the worktree and `/tmp`, cannot read the home folder (except the worktree, a Node installation
 * under it and `readPaths`; `writePaths` are also writable), get a scratch home as `HOME`, get no secrets in their environment, and reach only `allowedDomains`: exact host names
 * (`registry.npmjs.org`) or a leading wildcard (`*.npmjs.org`). Empty means no network. A job whose
 * sandbox cannot start fails; commands never run unsandboxed.
 */
export interface SandboxSettings {
  enabled: boolean;
  allowedDomains: string[];
  /**
   * Lets commands create and connect to Unix sockets (tsx, some test runners, browsers). Weakens the
   * sandbox: the worker then hides the host's session bus, systemd, container and agent sockets.
   * Absent means off.
   */
  localSockets?: boolean;
  /**
   * macOS only: lets commands reach the system's certificate service (`com.apple.trustd.agent`),
   * which tools written in Dart or Go need to verify TLS certificates. Weakens the sandbox: one more
   * system service is a possible way for data to leave. Sets the sandbox runtime's
   * `enableWeakerNetworkIsolation`; Linux ignores it. Stored only when true; absent means off.
   */
  macosCertificateService?: boolean;
  /**
   * Lets commands use network ports of this machine directly (test runners and dev servers that
   * listen on 127.0.0.1). Weakens the sandbox: commands can also reach any local service without the
   * allowlist. Sets the sandbox runtime's `network.allowLocalBinding`: macOS binds, accepts and
   * connects to localhost on any port; Windows opens loopback; Linux ignores it (its sandbox has its
   * own loopback). Stored only when true; absent means off.
   */
  localPorts?: boolean;
  /**
   * Extra folders sandboxed commands may read, for toolchains installed under the home folder.
   * Absolute, or starting with `~/` for the real home. Read only, never writable. The home folder,
   * folders above it, the yard and the usual places of credentials are refused. Absent means none.
   */
  readPaths?: string[];
  /**
   * Extra folders sandboxed commands may write (and read), for toolchains that write in their own
   * folder, such as Flutter's SDK. Absolute, or starting with `~/`. Commands of any job of the
   * project can change them, and the change stays. Refused as `readPaths` are, and also system
   * folders, missing folders, the yard (with its worktrees), the checkouts, the shipyard's own folder
   * and its Node installation. The worktree's `.git` stays unwritable. Absent means none.
   */
  writePaths?: string[];
  /**
   * Never stored on a project: set by the core when it builds a job's context, to the folders no
   * `writePaths` entry may overlap (the yard and the checkouts), checked again when the sandbox is built.
   */
  writeRefused?: string[];
  /**
   * Never stored on a project: set at runtime to the job's scratch home (`JobContext.sandboxHome`),
   * the `HOME` of the sandboxed commands.
   */
  home?: string;
  /**
   * Never stored on a project: set by the build and revise jobs only, to the project's secrets
   * (`ProjectSecret`), as extra variables of the sandboxed commands' environment.
   */
  env?: Record<string, string>;
}

/**
 * A project secret as every response shows it: its name and when its value was last set. The value
 * is kept in `.state/secrets.json` (mode 0600, never committed) and only ever reaches the sandboxed
 * commands of build and revise jobs.
 */
export interface ProjectSecret {
  name: string;
  setAt: string;
}

/** The limits on a project's secrets: how many, and the length of a value in characters. */
export const SECRET_LIMITS = { perProject: 20, minValue: 8, maxValue: 8192 } as const;

/**
 * Replaces every occurrence of each secret's value with `[secret NAME]`, in a text or in every
 * text inside arrays and plain objects. Longer values are replaced first.
 * shortcut: exact values only; an encoded value (base64, URL-encoded) is not found.
 */
export function redactSecrets<T>(value: T, secrets: readonly { name: string; value: string }[]): T {
  if (secrets.length === 0) return value;
  const sorted = [...secrets].sort((a, b) => b.value.length - a.value.length);
  const walk = (input: unknown): unknown => {
    if (typeof input === "string") return sorted.reduce((text, secret) => text.split(secret.value).join(`[secret ${secret.name}]`), input);
    if (Array.isArray(input)) return input.map(walk);
    if (input && typeof input === "object" && Object.getPrototypeOf(input) === Object.prototype) {
      return Object.fromEntries(Object.entries(input).map(([key, entry]) => [key, walk(entry)]));
    }
    return input;
  };
  return walk(value) as T;
}

/** One automation switch. `budgetUsd` is the budget of each job it starts; it must be > 0 when on. */
export interface AutomationSwitch {
  enabled: boolean;
  budgetUsd: number;
}

/**
 * - buildOnSpecAccepted: when the owner accepts a `spec` item, start the `build` job for its
 *   work item. Only in `act` mode.
 * - shapeOnArrival: when a work item is created (by the owner, an agent or intake), start the
 *   `shape` job for it. Not for the work items of the project's first read of its issues (see
 *   `firstReadJobId`): the owner shapes those with `shapeFirstRead`.
 * - acceptTier1Specs: when a `spec` item is proposed in `act` mode, the shipyard accepts it itself
 *   if it names at least one area, every area it names exists with tier 1 in effect, and it has no
 *   open questions. It starts no job, so its `budgetUsd` is ignored and may be 0. A spec whose only
 *   open points are assumptions (see `SpecAssumption`) has no open questions.
 * - assumeInTier1: the shaping agent may settle small open points itself, as `assumptions` of the
 *   spec. The core keeps them in every spec, whatever the tiers of its areas; with the switch off,
 *   each one is turned into an open question before the spec is stored. It starts no job, so its
 *   `budgetUsd` is ignored and may be 0. The key keeps its old name.
 * - learnAfterMerge: when a work item's change is merged (through the shipyard, or on GitHub and
 *   noticed by intake), start the `learn` job for it, if the owner said something to learn from
 *   (see the `learn` job type). Proposals still go through the review queue.
 * Jobs started this way record `{ kind: "system", id: "automation", via: "job" }` as `startedBy`.
 * When the project has no free slot (see `Project.concurrency`), or the work item already has
 * a job, the start waits and runs when it can.
 */
export interface AutomationSettings {
  buildOnSpecAccepted?: AutomationSwitch;
  shapeOnArrival?: AutomationSwitch;
  acceptTier1Specs?: AutomationSwitch;
  assumeInTier1?: AutomationSwitch;
  learnAfterMerge?: AutomationSwitch;
  /**
   * After each merge the shipyard makes, read the CI runs of the default branch for the merge commit
   * until they finish, classify each red one, and act on it (see `CiWatch`). Reads only; it starts no
   * job. Stored only when true.
   */
  watchDefaultBranch?: boolean;
  /** How many likely-flaky runs of one pattern lead to a hotspot and an improvement work item. Absent means `FLAKY_REPEATS_DEFAULT`. */
  flakyRepeats?: number;
  /**
   * The GitHub issue the watch opens for a flaky pattern also gets the project's excluded labels
   * (default human-needed), so intake and shaping on arrival leave it to people. Never for a broken
   * default branch. Stored only when true.
   */
  watchIssuesForPeople?: boolean;
}

export const FLAKY_REPEATS_DEFAULT = 3;
export const FLAKY_REPEATS_MAX = 100;

export const AUTOMATION_SETTINGS = [
  "buildOnSpecAccepted",
  "shapeOnArrival",
  "acceptTier1Specs",
  "assumeInTier1",
  "learnAfterMerge",
] as const;
/** Settings that start no job, so they need no budget to be on. */
export const BUDGETLESS_AUTOMATION_SETTINGS: readonly AutomationSetting[] = ["acceptTier1Specs", "assumeInTier1"];
export type AutomationSetting = (typeof AUTOMATION_SETTINGS)[number];

/** An automatic start waiting for its project to be free. Kept as job state under `.state/`. */
export interface PendingAutoStart {
  projectId: string;
  workItemId: string;
  type: "build" | "shape" | "learn";
  setting: AutomationSetting;
  /** The switch's budget when the start was requested. */
  budgetUsd: number;
  requestedAt: string;
  /** The work item's creation time: waiting starts run oldest work item first. */
  workCreatedAt: string;
}

/**
 * The owner's choice, made in the web app when starting a map pass (`params.thenPolicy`), to start
 * the policy pass by itself once every `area` item the map pass proposed is decided and the
 * project has at least one code area. Kept as job state in `.state/chains/<projectId>.json`, not
 * in the job record; `getJob` and `listJobs` show it on the map pass as `Job.chain`.
 * - pending: the map pass still runs, or some of its areas are still pending.
 * - due: the policy pass should start, and waits for a free slot of the project.
 * - started: `policyJobId` was started, by `{ kind: "system", id: "automation", via: "job" }`.
 * - skipped: nothing was started, and `reason` says why (also in the activity list).
 * - cancelled: the owner cancelled it before it started.
 */
export interface PolicyChain {
  mapJobId: string;
  projectId: string;
  /** The policy pass's budget, chosen by the owner when the map pass was started. */
  budgetUsd: number;
  state: PolicyChainState;
  policyJobId?: string;
  reason?: string;
  requestedAt: string;
}

export type PolicyChainState = "pending" | "due" | "started" | "skipped" | "cancelled";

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
  /** Owner in the web app only (`forbidden` otherwise). Absent: no setup or check commands. */
  build?: BuildConfig;
  /** Owner in the web app only (`forbidden` otherwise). Absent: every switch off. */
  automation?: AutomationSettings;
}

/** What the owner may change after creation. The id never changes. */
/** What `updateCheckout` did: the branch, its commit before (null when it had none) and after, and whether local changes were discarded. */
export interface CheckoutUpdate {
  branch: string;
  before: string | null;
  after: string;
  reset: boolean;
}

/** The most files `unmappedFiles` returns; `total` still counts them all. */
export const UNMAPPED_FILES_LIMIT = 500;

/** A tracked file in no code area, with the area holding the most files in its folder, if any. */
export interface UnmappedFile {
  path: string;
  suggestedAreaId?: string;
}

/** What `unmappedFiles` returns. `reason` says why the list is empty when there is no checkout to read. */
export interface UnmappedFiles {
  files: UnmappedFile[];
  total: number;
  reason?: string;
}

/**
 * `shipyard.yaml` at the root of the yard. `allowedDomains` follows the rules of
 * `SandboxSettings.allowedDomains` and comes first in every project's effective hosts.
 */
export interface ShipyardSettings {
  allowedDomains: string[];
  /** The installed Claude skills workers get, per role. Missing in the file means none. */
  skills: EnabledSkill[];
  /** The bug signal's numbers. Optional in the file; `getShipyardSettings` fills in `BUG_SIGNAL_DEFAULTS`. */
  bugSignal: BugSignalSettings;
}

/**
 * The bug signal: when the bugs merged in a code area within `windowDays` weigh `threshold` or more,
 * the core proposes raising its tier by one. After the owner rejects that, none for `quietDays`.
 */
export interface BugSignalSettings {
  windowDays: number;
  threshold: number;
  quietDays: number;
}

export const BUG_SIGNAL_DEFAULTS: BugSignalSettings = { windowDays: 30, threshold: 3, quietDays: 30 };

/** What a work item weighs in the bug signal: 2 for an `incident` issue, 1 for a `bug` issue, else 0. */
export function bugWeight(item: WorkItem): 0 | 1 | 2 {
  // A default branch broken by a change is an incident; a flaky pattern's improvement item is not a bug.
  if (item.source.type === "ci-watch") return item.source.kind === "broken" ? 2 : 0;
  if (item.source.type !== "github-issue") return 0;
  const labels = item.source.labels.map((label) => label.toLowerCase());
  return labels.includes("incident") ? 2 : labels.includes("bug") ? 1 : 0;
}

/** True for a work item from an issue labelled `incident` (case and surrounding spaces ignored, as intake compares labels). */
/**
 * The first read of a project's issues: the intake job that created the oldest work item made by
 * intake. Its work items are not shaped on arrival, whatever `automation.shapeOnArrival` says.
 * Undefined when intake has created none yet (the next read that creates any is the first).
 */
export function firstReadJobId(items: readonly WorkItem[]): string | undefined {
  let first: WorkItem | undefined;
  for (const item of items) {
    if (item.createdBy.kind !== "system" || item.createdBy.id !== "intake") continue;
    if (!first || item.createdAt < first.createdAt) first = item;
  }
  return first?.createdBy.kind === "system" ? first.createdBy.jobId : undefined;
}

export function isIncident(item: WorkItem): boolean {
  if (item.source.type === "ci-watch") return item.source.kind === "broken";
  return item.source.type === "github-issue" && item.source.labels.some((label) => label.trim().toLowerCase() === "incident");
}

/** The kinds of work a skill can be given to: shaping, build (and revise), and review. */
export const SKILL_ROLES = ["shape", "build", "review"] as const;
export type SkillRole = (typeof SKILL_ROLES)[number];

/**
 * A skill installed for Claude on the shipyard's machine. `source` is `user` for one under
 * `~/.claude/skills`, or the identifier of the installed plugin it comes from.
 */
export interface InstalledSkill {
  name: string;
  description: string;
  source: string;
  /** Characters of its `SKILL.md` without the front matter: what it adds to a prompt when always loaded. */
  size: number;
  /** Skill names its text points to: names in backticks, and arrow targets (`→`, `->`) in fenced code blocks. */
  refs: string[];
}

/** The most characters of always-loaded skill text one role's agents get (`EnabledSkill.always`). */
export const MAX_ALWAYS_SKILL_CHARS = 60000;

/**
 * One enabled skill in `shipyard.yaml`. Two entries may not share a name and a role, since both
 * would be staged at `skills/<name>`, nor repeat the same name and source.
 */
export interface EnabledSkill {
  name: string;
  source: string;
  roles: SkillRole[];
  /**
   * The skill's `SKILL.md` text is put into the prompt of every job of its `roles`, besides being offered
   * through the Skill tool. Kept only when true; missing or false means offered only.
   */
  always?: boolean;
}

/** A skill a job's agents were given, as staged: `hash` is a sha256 of its files' relative paths and bytes. */
export interface StagedSkillRecord {
  name: string;
  source: string;
  hash: string;
  /** Whether any of the job's runs loaded the skill. Absent on jobs recorded before this was kept: not recorded. */
  loaded?: boolean;
  /** `shipyard` when the skill was always loaded: its text was in the prompt, not loaded by the agent. */
  loadedBy?: "shipyard";
}

/** The name in the manifest of the plugin skills are staged as. The agent sees each skill as `<plugin>:<name>`. */
export const SKILLS_PLUGIN = "shipyard-skills";

/** The skills staged for one job, laid out as a local plugin at `path`. `names` are the skills' names in it. */
export interface StagedSkills {
  path: string;
  names: string[];
  /** The role they were staged for; revise is staged as `build`. */
  role: SkillRole;
  /** Each staged skill's `description` from its `SKILL.md` front matter, by name; a skill without one has no key. */
  descriptions?: Record<string, string>;
  /** The always-loaded skills among `names`: each one's staged folder and `SKILL.md` text without front matter. */
  always?: { name: string; dir: string; text: string }[];
}

export interface UpdateProjectInput {
  name?: string;
  description?: string;
  owner?: Project["owner"];
  people?: Project["people"];
  repo?: Project["repo"];
  signals?: Signal[];
  mode?: Partial<Project["mode"]>;
  build?: BuildConfig;
  /** Each switch given replaces the stored one; a switch not given is left as it is. */
  automation?: AutomationSettings;
  /** Jobs at a time, a whole number from 1 to 4. */
  concurrency?: number;
  /** Each setting given replaces the stored one; a setting not given is left as it is. */
  schedule?: ScheduleSettings;
  /** Replaces the stored sandbox setting. */
  sandbox?: SandboxSettings;
  /** Hides (true) or shows (false) the Getting started list. */
  gettingStartedHidden?: boolean;
}

/** The range of `Project.concurrency`. */
export const MIN_CONCURRENCY = 1;
export const MAX_CONCURRENCY = 4;

/**
 * - intake: start the `intake` job every `everyMinutes` minutes (a whole number, at least
 *   `MIN_SCHEDULE_MINUTES`). Each project's turn falls at a fixed offset inside the interval
 *   (see `scheduleOffset`), so projects that share an interval do not all start at once.
 *   A turn that finds the project busy (an intake job running, or every job slot taken) is
 *   skipped and logged as `schedule.skipped`; it is not queued.
 * Jobs started this way record `{ kind: "system", id: "scheduler", via: "job" }` as `startedBy`.
 */
export interface ScheduleSettings {
  intake?: { enabled: boolean; everyMinutes: number };
  /**
   * Reads the default branch's CI runs every `everyMinutes` minutes, at the same offset rule as intake,
   * and records each new finished run as the after-merge watch does (see `CiWatch`). Ignored while
   * `automation.watchDefaultBranch` is off. Reads only: no job, no slot, no budget. A turn with no new
   * finished run is noted in the server log only; a turn while proposals of the watch are undecided
   * (work items it created still `new`, or its pending hotspots) is skipped and logged as `schedule.skipped`.
   */
  watch?: { enabled: boolean; everyMinutes: number };
  /**
   * Starts the `recheck-areas` job every `everyDays` days (a whole number, at least 1), with a budget
   * of `budgetUsd` (greater than 0), at the same offset rule as intake over `everyDays * 1440` minutes.
   * A turn is skipped, in the server log only, when the checkout's HEAD is the commit the last
   * successful run checked (`RecheckAreasState`); it is skipped and logged as `schedule.skipped` while
   * an `area` item proposed by an earlier `recheck-areas` job is pending, or while the project is busy.
   */
  recheckAreas?: RecheckAreasSchedule;
}

export interface RecheckAreasSchedule {
  enabled: boolean;
  everyDays: number;
  budgetUsd: number;
}

/** What Edit project offers when the owner first turns on `schedule.recheckAreas`. */
export const RECHECK_AREAS_SCHEDULE_DEFAULT: RecheckAreasSchedule = { enabled: false, everyDays: 7, budgetUsd: 5 };

/**
 * The commit the last successful `recheck-areas` run of a project checked, kept in
 * `.state/recheck-areas.json` (`{ [projectId]: RecheckAreasState }`), never committed. Written by
 * every successful run, including a scheduled one that found nothing and left no record.
 */
export interface RecheckAreasState {
  commit: string;
  /** When the run ended. */
  at: string;
}

/** The shortest interval a schedule may have, in minutes. */
export const MIN_SCHEDULE_MINUTES = 5;

/**
 * The minute, from 0 to `everyMinutes - 1`, at which a project's scheduled turn falls inside
 * each interval: a hash of the project id, modulo the interval. It depends only on the id and
 * the interval, so it stays the same across restarts. A turn falls in every minute `m` (counted
 * in whole minutes since 1970-01-01 UTC) for which `m % everyMinutes` equals this offset.
 */
export function scheduleOffset(projectId: string, everyMinutes: number): number {
  let hash = 0;
  for (let i = 0; i < projectId.length; i++) hash = (Math.imul(hash, 31) + projectId.charCodeAt(i)) >>> 0;
  return hash % everyMinutes;
}

/** The start of the next minute after `now` in which the project's scheduled turn falls. */
export function nextScheduledTurn(projectId: string, everyMinutes: number, now: Date): Date {
  const minute = Math.floor(now.getTime() / 60_000);
  const offset = scheduleOffset(projectId, everyMinutes);
  const wait = (((offset - (minute + 1)) % everyMinutes) + everyMinutes) % everyMinutes;
  return new Date((minute + 1 + wait) * 60_000);
}

// ----------------------------------------------------------------- policy

export const MEMORY_KINDS = ["system-map", "decision", "incident", "hotspot", "open-question"] as const;
export type MemoryKind = (typeof MEMORY_KINDS)[number];

/**
 * The payload of a memory item (of the entry's own kind) that changes an existing entry instead of
 * creating one. `update` takes the item's title, body and `areaId` (the entry keeps its area when
 * the item names none); for a decision it writes a new entry that `supersedes` the old one. `retire`
 * deletes the entry and needs a `reason`. A memory item whose payload has no `action` creates a new entry.
 */
export interface MemoryChangePayload {
  action: "update" | "retire";
  entryId: string;
  reason?: string;
}

/**
 * Kinds of review item.
 * - memory kinds: accepted items become memory entries.
 * - area: a proposed code area (a change to the policy).
 * - tier: a proposed tier change for a code or knowledge area.
 * - drift: a place where documents and code disagree.
 * - budget: a job reached its cap; continue or not.
 * - spec: a drafted spec for a work item. Accepting it authorises the work.
 * - change: a change an agent built for a work item, on its own branch. Accepting it merges it.
 *   Its tier is the most restrictive tier among the paths it touches (see `changeTier`).
 * - guide: a new guide, or a new version of one, fetched from GitHub (see `GuidePayload`). It
 *   belongs to the yard, not to a project. Accepting it stores the guide's text and commit.
 */
export const REVIEW_KINDS = [...MEMORY_KINDS, "area", "tier", "drift", "budget", "spec", "change", "guide"] as const;
export type ReviewKind = (typeof REVIEW_KINDS)[number];

/** Review kinds that change the policy. Always tier 3; cannot be earned. */
export const POLICY_KINDS: readonly ReviewKind[] = ["area", "tier"];

/**
 * Review kinds fixed at tier 3: policy changes; specs, because a spec authorises work; and guides,
 * because a guide's text becomes part of agents' instructions.
 */
export const OWNER_ONLY_KINDS: readonly ReviewKind[] = ["area", "tier", "spec", "guide"];

export type KnowledgeKind = MemoryKind | "drift";
export type KnowledgeTier = 1 | 2 | 3;

/**
 * The code areas still at their starting tier 0: at tier 0, with no accepted `tier` item targeting
 * them. An owner who keeps such an area at tier 0 on purpose records one through `setAreaTier`, so a
 * chosen 0 does not count.
 */
export function startingTierAreaIds(policy: Policy, items: readonly QueueItem[]): string[] {
  const decided = new Set<string>();
  for (const item of items) {
    if (item.kind !== "tier" || item.status !== "accepted") continue;
    const target = (item.payload as Partial<TierPayload> | undefined)?.target;
    if (target?.type === "code") decided.add(target.areaId);
  }
  return policy.codeAreas.filter((area) => area.tierInEffect === 0 && !decided.has(area.id)).map((area) => area.id);
}

/**
 * The "no code" rule of the Getting started list: a tracked file at the repository root matching
 * `README*`, `LICENSE*`, `LICENCE*` or `COPYING*` (case as written), `.gitignore` or `.gitattributes`,
 * or anything under `.git/`. A checkout whose tracked files all match has nothing to map.
 */
export function isNoCodePath(repoPath: string): boolean {
  if (repoPath.startsWith(".git/")) return true;
  if (repoPath.includes("/")) return false;
  return /^(README|LICENSE|LICENCE|COPYING)/.test(repoPath) || repoPath === ".gitignore" || repoPath === ".gitattributes";
}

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

/**
 * replaced: a `spec` the owner asked to redraft with the answers to its open questions. It was
 * neither accepted nor rejected; a new draft of the same work item takes its place. Or a `change`
 * whose conflicts the owner asked an agent to resolve: the resolved change comes back as a new item.
 */
export type QueueStatus = "pending" | "accepted" | "rejected" | "replaced";

export const AREA_ACTIONS = ["create", "edit", "split", "delete"] as const;
export type AreaAction = (typeof AREA_ACTIONS)[number];

/**
 * Payload of an `area` item. Without `action` (the map pass, the format before it existed),
 * accepting it adds the area at tier 0 or replaces an existing one's name, paths and description.
 * With `action` it is checked and applied like the owner's own change (see `AreaChange`): `create`
 * starts at `tier` (recorded as an accepted `tier` item) or at 0; `split` moves `paths` out of
 * `fromAreaId` into the new area `id`; `delete` removes `id`, whose `name` and `paths` are kept only
 * to show what goes.
 */
export interface AreaPayload {
  id: string;
  name: string;
  paths: string[];
  description: string;
  action?: AreaAction;
  fromAreaId?: string;
  tier?: Tier;
}

/**
 * A change to the code areas. An area's id never changes. `split` moves some of `fromAreaId`'s
 * paths, exactly as listed there, to the new area `id`, which starts at `tier` (recorded as an
 * accepted `tier` item) or takes `fromAreaId`'s tier. `delete`
 * leaves the area's files in no area, governed as tier 3.
 */
export type AreaChange =
  | { action: "create"; id: string; name: string; description?: string; paths: string[]; tier?: Tier }
  | { action: "edit"; id: string; name?: string; description?: string; paths?: string[] }
  | { action: "split"; fromAreaId: string; id: string; name: string; description?: string; paths: string[]; tier?: Tier }
  | { action: "delete"; id: string };

/** One tracked file whose area or tier an area change moves. `direction` is set when the tier changes. */
export interface AreaFileChange {
  path: string;
  from: { areaId: string | null; tier: Tier };
  to: { areaId: string | null; tier: Tier };
  direction?: "tighter" | "looser";
}

/** The most files `previewAreaChange` lists; the counts still cover them all. */
export const AREA_PREVIEW_LIMIT = 500;

/**
 * What an area change would do to the tracked files of the checkout (`git ls-files`), sorted by path.
 * `total` counts the files that change area or tier, `tierChanges` those whose tier changes and
 * `looser` those that end at a less restrictive tier. `reason` says why there is no file list.
 */
export interface AreaPreview {
  files: AreaFileChange[];
  total: number;
  tierChanges: number;
  looser: number;
  reason?: string;
}

/** Payload of a `budget` item. Accepting it starts a new job of the same type with this budget. */
export interface BudgetPayload {
  jobId: string;
  type: JobType;
  budgetUsd: number;
}

/** Payload of a `spec` item. The item's body is the spec itself, in markdown. */
export interface SpecPayload {
  workItemId: string;
  acceptanceCriteria: string[];
  /** Code areas the work is expected to touch. */
  areaIds: string[];
  /** The most restrictive tier in effect among those areas; null if none is known. */
  tier: Tier | null;
  openQuestions: string[];
  outOfScope: string[];
  /** Memory entries the spec relied on, and why each matters. */
  memoryRefs: { kind: MemoryKind; id: string; why: string }[];
  /**
   * Points the shaping agent was unsure about and decided itself. Absent or empty in most specs:
   * the core keeps them whenever `automation.assumeInTier1` is on, whatever the tiers of the areas
   * the spec names. With it off, each becomes an open question (see `assumptionQuestion`).
   */
  assumptions?: SpecAssumption[];
  /** The decision card the owner reads first. Absent on specs drafted before cards existed. */
  card?: DecisionCard;
  /**
   * Set only by the core, when a job handed the spec over still over a limit after its shorten
   * rounds: each field over, with its count and limit. The text is stored as the agent wrote it.
   */
  lengthOverruns?: LengthOverrun[];
}

// ---------------------------------------------------------- decision cards

/**
 * Every limit on what agents write, in one place. These are the limits stated to the agent. The core
 * pushes back only past `lengthCeiling(limit)`: it refuses such output with one `TooLongError` that
 * lists every field over. The job then asks the agent to shorten it, up to `SHORTEN_ROUNDS` times,
 * and after that hands it over with `acceptOverLimit`: it is stored as written and marked.
 */
export const TEXT_LIMITS = {
  /** Words in a card's headline. */
  headlineWords: 25,
  /** Bullets the agent may give under "Worth your attention". */
  attentionItems: 4,
  /** Bullets under "Not verified". */
  notVerifiedItems: 3,
  /** Words in the builder's account of a change. */
  builderAccountWords: 200,
  /** Words in the reviser's account of one round. */
  reviserAccountWords: 120,
  /** Words in the text a build or revise agent gives for the people reading the pull request. */
  prTextWords: 200,
  /** Words in a spec's body. */
  specBodyWords: 250,
  /** Words in each acceptance criterion. */
  criterionWords: 30,
  /** Words in the reason given for each memory reference. */
  memoryRefWhyWords: 20,
  /** Words in each bullet of a card. */
  bulletWords: 25,
} as const;

/**
 * How far past a limit of `TEXT_LIMITS`, as a fraction of it, the core accepts without a shorten
 * round and without a mark. It applies to word limits and entry-count limits alike.
 */
export const LENGTH_MARGIN = 0.2;

/** Shorten rounds a job asks for before it hands an answer over that is still over a limit. */
export const SHORTEN_ROUNDS = 2;

/** The most a field may have before the core pushes back: `ceil(limit * (1 + LENGTH_MARGIN))`. */
export function lengthCeiling(limit: number): number {
  // Rounded first, so that a floating-point error cannot push an exact product up by one.
  return Math.ceil(Math.round(limit * (1 + LENGTH_MARGIN) * 1e6) / 1e6);
}

/** One field of an agent's answer that is past `lengthCeiling` of its limit. `limit` is the stated limit. */
export interface LengthOverrun {
  /** The field, as the core names it: "body", "account", "card.headline", "acceptanceCriteria[2]". */
  field: string;
  /** Words in the field, or entries in the list. */
  count: number;
  limit: number;
  unit: "words" | "entries";
}

/** One overrun in a sentence: "body is 281 words; the limit is 250". */
export function describeOverrun(overrun: LengthOverrun): string {
  return overrun.unit === "entries"
    ? `${overrun.field} has ${overrun.count} entries; the limit is ${overrun.limit}`
    : `${overrun.field} is ${overrun.count} words; the limit is ${overrun.limit}`;
}

/** How far one overrun is past its limit: "body: 31 words over its limit of 250". */
export function overrunExcess(overrun: LengthOverrun): string {
  const over = overrun.count - overrun.limit;
  const unit = overrun.unit === "entries" ? (over === 1 ? "entry" : "entries") : over === 1 ? "word" : "words";
  return `${overrun.field}: ${over} ${unit} over its limit of ${overrun.limit}`;
}

/**
 * The short card shown first on a spec or a change; everything else sits under "Details".
 * - headline: one sentence. A spec: what will be done. A change: what was done and whether checks passed.
 * - attention: only what is unusual or risky. Empty means "Nothing unusual". On a change the core
 *   puts its own required lines first (failed or skipped check, area outside the spec, path in no
 *   area, escalation, assumption, deleted file, new dependency), whatever the agent wrote.
 * - notVerified: what the agent could not check.
 * - facts: change only, computed by the core; an agent cannot set them.
 */
export interface DecisionCard {
  headline: string;
  attention: string[];
  notVerified: string[];
  facts?: ChangeFacts;
}

/** What an agent may write on a card. */
export type DecisionCardInput = Pick<DecisionCard, "headline" | "attention" | "notVerified">;

/** The facts the core adds to a change's card when the change is submitted. */
export interface ChangeFacts {
  files: number;
  linesAdded: number;
  linesRemoved: number;
  tier: Tier;
  checksPassed: number;
  checksFailed: number;
  /** Configured checks that did not run. */
  checksSkipped: number;
  /** As `ChangePayload.outsideSpec`. */
  outsideSpec: string[];
  /** 0 for the build; for a revision, the rounds the change had used when it was submitted. */
  round: number;
}

/** Words in a text, counted as runs of non-space characters. */
export function countWords(text: string): number {
  return text.split(/\s+/).filter(Boolean).length;
}

/** One open point the shaping agent settled itself, with the narrowest reading, easiest to undo. */
export interface SpecAssumption {
  /** What the agent could not determine. */
  question: string;
  /** What it assumed. */
  assumption: string;
  /** Why it chose that reading. */
  reason: string;
}

/** The open question an assumption becomes when the core does not let the spec keep it. */
export function assumptionQuestion(assumption: SpecAssumption): string {
  return `${assumption.question} (The shaping agent proposed to assume: ${assumption.assumption})`;
}

/**
 * Where the owner stands on one assumption of a pending spec.
 * - kept: the agent's assumption stands (the default, and how a replacement is reversed).
 * - replaced: the owner's `answer` takes its place, as binding direction.
 */
export type SpecAssumptionState = "kept" | "replaced";

export interface SpecAssumptionRecord extends SpecAssumption {
  state: SpecAssumptionState;
  answer?: string;
  /** Who last replaced it or put it back, and when. */
  settledBy?: Actor;
  settledAt?: string;
}

/** What the owner sets on one assumption. `answer` is required for `replaced`. */
export interface SettleAssumptionInput {
  state: SpecAssumptionState;
  answer?: string;
}

/**
 * One record per entry of `assumptions`, in the same order. A stored record whose question and
 * assumption no longer match the entry at its index (or a missing one) counts as kept.
 */
export function specAssumptions(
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

/**
 * Where the owner stands on one open question of a spec. A question is identified by its index
 * in `SpecPayload.openQuestions`, whose list and wording are never rewritten.
 * - open: not settled; the builder takes the narrowest reading and reports it.
 * - answered: `answer` is binding direction, with the weight of an acceptance criterion.
 * - discarded: the owner said it needs no answer; `reason` is optional.
 */
export type SpecQuestionState = "open" | "answered" | "discarded";

export interface SpecQuestion {
  /** The question's wording, as in `openQuestions`. */
  text: string;
  state: SpecQuestionState;
  answer?: string;
  reason?: string;
  /** Who last settled or reopened it, and when. */
  settledBy?: Actor;
  settledAt?: string;
}

/** What the owner sets on one open question. `answer` is required for `answered`. */
export interface SettleQuestionInput {
  state: SpecQuestionState;
  answer?: string;
  reason?: string;
}

/**
 * One record per entry of `openQuestions`, in the same order. A stored record whose text no longer
 * matches the question at its index (or a missing one) counts as open.
 */
export function specQuestions(openQuestions: readonly string[], records?: readonly SpecQuestion[]): SpecQuestion[] {
  return openQuestions.map((text, index): SpecQuestion => {
    const record = records?.[index];
    return record && record.text === text ? { ...record } : { text, state: "open" };
  });
}

/** One path a change touches, with the area and tier that govern it. */
export interface ChangedFile {
  /** Relative to the repo root. For a rename, the new path. */
  path: string;
  status: "added" | "modified" | "deleted" | "renamed";
  /** The code area the path falls in; null when it is in no area. */
  areaId: string | null;
  /** The area's tier in effect. A path in no area is governed as tier 3. */
  tier: Tier;
  /** True when a new path in no area took the area and tier of the rest of the change (see `classifyPaths`). */
  inherited?: boolean;
}

export interface CheckResult {
  command: string;
  ok: boolean;
  exitCode: number | null;
  durationMs: number;
  /** The last part of the command's output. */
  outputTail: string;
  /**
   * The whole output, cut in the middle past 5 MB, as the runner returned it. Only in memory: a
   * failed command's output is kept in a file (`Job.outputs`), and this field is never stored.
   */
  output?: string;
  /** True when it ran in the project's sandbox. Absent (results from before) means on the host. */
  sandboxed?: boolean;
}

/**
 * Payload of a `change` item. The item's body is the agents' accounts by round (see `WorkChange.accounts`).
 * The core recomputes `files` and `tier` from git and the policy; a job cannot set them.
 */
export interface ChangePayload {
  workItemId: string;
  branch: string;
  baseCommit: string;
  headCommit: string;
  files: ChangedFile[];
  /** The governing tier: see `changeTier`. */
  tier: Tier;
  checks: CheckResult[];
  /** Areas the change touches that the accepted spec did not name. "(no area)" stands for unmapped paths. */
  outsideSpec: string[];
  /** The pull request, when the project has a GitHub remote. */
  pr?: PullRequestRef;
  /** Every agent review round so far, oldest first. */
  reviews: ReviewRound[];
  /** Set when the change came to a person for a reason other than its tier. */
  escalated?: string;
  /**
   * Set when, before the merge, the shipyard merged the target branch into the change because
   * the branch had moved since the build. `headCommit` is then that update commit.
   */
  update?: ChangeUpdate;
  /**
   * Set when accepting the change failed because its target branch moved after it reached a
   * person and merging the target into it now conflicts. The owner can then ask an agent to
   * resolve the conflicts (`resolveChangeConflicts`). Cleared by the revision that resolves them.
   */
  conflict?: ChangeConflict;
  /**
   * The state of the change's branch against its target, as last read while the change waited for
   * a decision (`readBranchState`). Cleared when the change's head moves.
   */
  branchState?: BranchState;
  /**
   * Set when accepting the change failed because its branch had moved since it was reviewed,
   * locally or on GitHub. The owner can then say they resolved it by hand (`resolvedByHand`).
   * Cleared when the owner does, and by a later accept that finds the branch as reviewed.
   */
  branchMoved?: BranchMoved;
  /**
   * Commits on the change's branch that no shipyard agent wrote, adopted through
   * `resolvedByHand` once the checks passed on them, oldest first. Absent when there are none.
   */
  outsideCommits?: OutsideCommit[];
  /** The latest "I resolved it by hand": what is being checked, what was adopted, or why it was not. */
  handResolution?: HandResolution;
  /**
   * The decision card of the latest build or revision: the agent's headline and bullets, the core's
   * required attention lines first, and the facts the core computed. Absent on changes built
   * before cards existed.
   */
  card?: DecisionCard;
  /**
   * Set only by the core, when the latest build or revision handed its account or card over still
   * over a limit after its shorten rounds: each field over, with its count and limit. The text is
   * stored as the agent wrote it. Cleared by a later round within the limits.
   */
  lengthOverruns?: LengthOverrun[];
  /**
   * Why a change whose files are all tier 1 waits for a person, in the order the rules ran. Set only
   * by the core, again each time it computes the tier. Absent when there is none, and on changes
   * made before reasons were recorded.
   */
  tierReasons?: TierReason[];
  /**
   * The checks GitHub reported for the pull request's head commit, as last read before a merge.
   * `waitingSince` is set while the merge waits for them to finish. Absent on changes from before.
   */
  githubChecks?: GithubChecksState;
  /** Set when a person accepted it with `confirmChecks` while a check on GitHub had failed. */
  acceptedOnRed?: AcceptedOnRed;
}

/**
 * A change accepted over failed checks on GitHub: the failed checks, the signature keys read from
 * their logs, and the known flaky pattern (`CiPattern.key`) one of them matches, if any.
 */
export interface AcceptedOnRed {
  at: string;
  checks: { name: string; url: string }[];
  signatures: string[];
  pattern?: string;
}

/** One check GitHub reports for a commit: a check run or a commit status. */
export interface GithubCheck {
  name: string;
  /** Skipped and neutral count as passed; cancelled and timed out as failed. */
  state: "running" | "passed" | "failed";
  url: string;
  /** For a GitHub Actions run: the workflow file, such as `.github/workflows/ci.yml`. */
  workflowPath?: string;
  /** For a failed check: the tail of its failed log, when it could be read. */
  logTail?: string;
}

export interface GithubChecks {
  /** The pull request's head commit, which the checks belong to. */
  headCommit: string;
  checks: GithubCheck[];
}

export interface GithubChecksState extends GithubChecks {
  /** While the merge waits for running checks (or for checks to be reported): since when. */
  waitingSince?: string;
}

/** A rule that kept a change whose files are all tier 1 from merging without a person. */
export type TierReasonCode =
  | "checks"
  | "dependency"
  | "not-reviewed"
  | "escalated"
  | "length-overrun"
  | "outside-commits"
  | "beyond-auto-spec"
  | "conflict-by-hand"
  | "hand-resolution-failed"
  | "unmapped-existing";

/** One reason a change waits for a person: a stable code and a sentence that names the concrete thing. */
export interface TierReason {
  code: TierReasonCode;
  /** Starts lower case, to follow "This change waits for you because ": "it adds a dependency: `x`". */
  text: string;
}

/** The account of one build or revision, kept as written; a later round never rewrites it. */
export interface ChangeAccount {
  /** 0 for the build; for a revision, the rounds the change had used when it was submitted. */
  round: number;
  /** The agent's own words, within `TEXT_LIMITS` (builder or reviser). */
  account: string;
  /** What the job added beneath it: each acceptance criterion, the answers to findings, notes. */
  details?: string;
  /** A line the core wrote for this round, such as that no file changed in it. */
  note?: string;
  /** The agent's text for the people reading the pull request, within `TEXT_LIMITS.prTextWords`. Only when given. */
  prText?: string;
  at: string;
  jobId: string;
}

/**
 * The shipyard's own commit that brings a change up to date with its target branch: a merge
 * commit (never a rebase) whose first parent is `reviewedCommit` and second `targetCommit`,
 * made by the shipyard, not by an agent, followed by the project's setup and checks.
 */
export interface ChangeUpdate {
  /** The update (merge) commit. */
  commit: string;
  /** The change's head just before the update: what the agent review covered. */
  reviewedCommit: string;
  /** The tip of the target branch that was merged in. It is the change's new base. */
  targetCommit: string;
  /** The setup and checks run on the update commit. */
  checks: CheckResult[];
  at: string;
  /** When the checks of the update were recorded. Absent while they have not run. */
  checkedAt?: string;
}

/**
 * Why the shipyard, not a review, sent a change back to the `revise` task: the target branch
 * moved, and merging it into the change conflicted, or the checks failed on the result; or
 * (`github-checks`) the checks GitHub ran on the pull request failed.
 */
export interface SentBack {
  reason: "conflict" | "checks" | "github-checks";
  at: string;
  /** The target branch and the tip of it that was merged in. github-checks: the target branch and the change's head commit. */
  target: string;
  targetCommit: string;
  /** conflict: the files git could not merge. */
  files: string[];
  /** checks: the setup or check commands that failed, with their output. */
  checks: CheckResult[];
  /** github-checks: the checks that failed on GitHub, with their links and log tails. */
  githubChecks?: GithubCheck[];
}

/**
 * A conflict found when a person accepted a change: merging the tip of the target branch into the
 * change's head conflicts in `files`. Found with `git merge-tree`; nothing was written.
 */
export interface ChangeConflict {
  /** The target branch and its tip when the conflict was found. */
  target: string;
  targetCommit: string;
  /** The files git could not merge. */
  files: string[];
  at: string;
  /** When the owner asked an agent to resolve the conflicts. Absent until then. */
  resolveRequestedAt?: string;
  /** Set when the agent could not resolve them, or the round limit was reached: a person must resolve them by hand. */
  byHand?: boolean;
}

/**
 * The state of a pending change's branch, read without changing the branch, the worktree or the
 * checkout:
 * - `up-to-date`: the tip of the target is already in the change;
 * - `behind`: the target moved, and merging it into the change merges cleanly;
 * - `conflict`: merging the target into the change conflicts in `files`;
 * - `changed-outside`: the branch's tip is not the commit the shipyard recorded (`headCommit`);
 * - `unknown`: the state could not be read (`reason` says why). Accepting still reports the real error.
 */
export type BranchStateKind = "up-to-date" | "behind" | "conflict" | "changed-outside" | "unknown";

export interface BranchState {
  kind: BranchStateKind;
  /** conflict: the files git could not merge. Empty otherwise. */
  files: string[];
  /** The target branch and its tip, once they were read. */
  target?: string;
  targetCommit?: string;
  /** changed-outside and unknown: why, in one sentence. */
  reason?: string;
  /** When this state was found. A later read that finds the same state keeps it. */
  checkedAt: string;
}

/** Accepting found the change's branch at another commit than the one that was reviewed. */
export interface BranchMoved {
  /** local: the branch in the project's checkout. github: the pull request's branch. */
  where: "local" | "github";
  /** The tip of the branch when accepting failed. */
  tip: string;
  /** The change's head: the commit that was reviewed. */
  reviewedCommit: string;
  at: string;
}

/** A commit on a change's branch that no shipyard agent wrote. */
export interface OutsideCommit {
  sha: string;
  /** The author's name, as git records it. */
  author: string;
  /** The first line of the commit message. */
  subject: string;
}

/**
 * The owner's "I resolved it by hand" on a change waiting for a decision: the tip of its branch,
 * with commits the shipyard did not make, is checked by the `adopt` task. Passing, it becomes the
 * change's head and goes to the agent review; failing, the head stays `previousHead`.
 */
export interface HandResolution {
  at: string;
  by: Actor;
  /** The change's head before: the commit the shipyard built and the agent review covered. */
  previousHead: string;
  /** The tip of the branch, taken as the change's head when the checks pass. */
  tip: string;
  /** The commit the change's files are counted from once adopted. */
  baseCommit: string;
  /** `previousHead..tip`, oldest first. None of them was written by a shipyard agent. */
  commits: OutsideCommit[];
  /** checking: the adopt task runs the checks. adopted: they passed. failed: they did not, or the task failed. */
  state: "checking" | "adopted" | "failed";
  /** Set when the change had used every review round: the limit was waived this once, because a person did the work. */
  pastRoundLimit?: boolean;
  /** The setup and checks run on `tip`. */
  checks?: CheckResult[];
  checkedAt?: string;
  /** failed: why, in one sentence. */
  failure?: string;
  /** adopted: when the agent review of `tip` was recorded. */
  reviewedAt?: string;
}

export interface PullRequestRef {
  /** `owner/repo`. */
  repo: string;
  number: number;
  url: string;
}

export interface ReviewFinding {
  /** blocking: must be fixed before the review can pass. suggestion: optional. */
  severity: "blocking" | "suggestion";
  title: string;
  detail: string;
  file?: string;
  line?: number;
}

/** One pass of the reviewing agent over a change. */
export interface ReviewRound {
  round: number;
  jobId: string;
  at: string;
  /** The commit that was reviewed. */
  headCommit: string;
  /** Computed by the core with `reviewPassed`; the reviewer cannot set it. */
  passed: boolean;
  summary: string;
  findings: ReviewFinding[];
  /** The reviewer's own check of each acceptance criterion of the spec. */
  criteria: { criterion: string; met: boolean; evidence: string }[];
}

/** What the reviewing agent returns. */
export interface ReviewInput {
  summary: string;
  findings: ReviewFinding[];
  criteria: { criterion: string; met: boolean; evidence: string }[];
}

/** A review passes only with no blocking finding and every criterion met. */
export function reviewPassed(review: ReviewInput): boolean {
  return review.findings.every((f) => f.severity !== "blocking") && review.criteria.every((c) => c.met);
}

/** Review rounds before an unresolved change goes to a person. */
export const MAX_REVIEW_ROUNDS = 3;

/**
 * The steps a built change goes through. Each is a job of the same name. `adopt` runs only after
 * the owner's "I resolved it by hand" (`resolvedByHand`), and only the owner can start it.
 */
export const CHANGE_TASKS = ["open-pr", "review", "revise", "merge", "adopt"] as const;
export type ChangeTask = (typeof CHANGE_TASKS)[number];

/**
 * The state of a work item's change from the end of the build to the merge.
 * Stored in the yard beside the work item. `files`, `tier` and `outsideSpec` are
 * always computed by the core.
 */
export interface WorkChange extends ChangePayload {
  /**
   * The latest account in markdown (its words, then its details). Replaced after each revision;
   * kept so that older changes, which have no `accounts`, read as before.
   */
  account: string;
  /** Every account by round, oldest first. Absent on changes built before rounds were kept. */
  accounts?: ChangeAccount[];
  /**
   * What happens next: a task (a job to run), "decision" (waiting for a person, see `itemId`),
   * or null when the change is finished (merged or discarded).
   */
  next: ChangeTask | "decision" | null;
  /** The review item, once the change is waiting for a person or was merged automatically. */
  itemId?: string;
  /** One budget for the whole change, from build to merge. */
  budgetUsd: number;
  spentUsd: number;
  /** Why the chain stopped before `next` ran, if it did (out of budget, a failed task). */
  held?: string;
  /** While `next` is "revise" because the shipyard sent the change back: why. Cleared by the revision. */
  sentBack?: SentBack;
  /**
   * Every send-back so far, oldest first. Each counts as a round towards `MAX_REVIEW_ROUNDS`,
   * together with `reviews`. A send-back the owner asked for (`resolveChangeConflicts`) is not
   * listed: it does not count as a round.
   */
  sendBacks?: SentBack[];
  /**
   * Set once a "resolved by hand" was adopted when the change had already used every round. A
   * second one at the limit is refused.
   */
  roundLimitWaived?: boolean;
  /**
   * The proof of work each build and revise job handed over, oldest first. The last one is what the
   * change shows; earlier ones stay reachable by their job. Absent on changes from before. No tier
   * rule reads it.
   */
  proofs?: ProofSet[];
  /** Set once a build or revise job ran with the project's secrets: its screenshots may show one. */
  builtWithSecrets?: boolean;
  updatedAt: string;
}

/** Limits on the screenshots one build or revise job may keep. */
export const PROOF_LIMITS = { files: 12, bytes: 2 * 1024 * 1024 } as const;

/** One screenshot as the building agent lists it: a file in its proof folder, and what it shows. */
export interface ProofInput {
  file: string;
  /** The acceptance criterion it shows, by its position in the spec (the first is 1). */
  criterion: number;
  caption: string;
  url: string;
  /** The window size, such as "1280x800". */
  viewport: string;
}

/**
 * One kept screenshot: `.state/proof/<projectId>/<workItemId>/<jobId>/<file>` in the yard, which is
 * never committed. `file` is the name the shipyard gave it; the type was checked from the bytes.
 */
export interface ProofShot extends ProofInput {
  type: ImageType;
}

/** A listed screenshot that was not kept, and why. `file` is the name the agent gave. */
export interface SkippedProof {
  file: string;
  reason: string;
}

/** The screenshots one build or revise job handed over, all taken at `commit`, the head of the branch when it ended. */
export interface ProofSet {
  jobId: string;
  commit: string;
  at: string;
  shots: ProofShot[];
  skipped?: SkippedProof[];
  /** Why there are none: the agent's `proofNote` (`noteBy: "agent"`), or the shipyard's own reason. */
  note?: string;
  noteBy?: "agent" | "shipyard";
}

/** A proof set's screenshots under each acceptance criterion, in the spec's order; a criterion with none has an empty list. */
export function proofByCriterion(criteria: readonly string[], set: ProofSet | undefined): { criterion: string; shots: ProofShot[] }[] {
  return criteria.map((criterion, index) => ({ criterion, shots: (set?.shots ?? []).filter((shot) => shot.criterion === index + 1) }));
}

/** Rounds a change has used: its agent reviews plus the shipyard's send-backs. */
export function roundsUsed(change: Pick<WorkChange, "reviews" | "sendBacks">): number {
  return change.reviews.length + (change.sendBacks?.length ?? 0);
}

/**
 * The tier that governs a change: the most restrictive among its files. A change
 * that would be tier 1 (merge without waiting) is held at tier 2 unless at least
 * one check ran and all passed. A file at tier 0 makes the change inadmissible;
 * callers must refuse it before asking.
 */
export function changeTier(files: ChangedFile[], checks: CheckResult[]): Tier {
  let tier: Tier = 1;
  for (const file of files) if (RESTRICTIVENESS[file.tier] > RESTRICTIVENESS[tier]) tier = file.tier;
  if (tier === 1 && (checks.length === 0 || checks.some((check) => !check.ok))) return 2;
  return tier;
}

/** Payload of a `tier` item. */
export interface TierPayload {
  target: { type: "code"; areaId: string } | { type: "knowledge"; kind: KnowledgeKind };
  from: Tier;
  to: Tier;
  /** Bug signal only: the bugs that reached the threshold. */
  bugs?: BugEvidence[];
}

/** One bug counted by the bug signal. `mergedAt` is the decision time of its change item. */
export interface BugEvidence {
  workItemId: string;
  title: string;
  issueUrl?: string;
  mergeCommit?: string;
  mergedAt: string;
  /** 2 for an incident, 1 for a bug. */
  weight: 1 | 2;
}

export interface QueueItem {
  id: string;
  /** Empty (`""`) for a `guide` item: it belongs to the yard, not to a project. */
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
  payload?: AreaPayload | TierPayload | BudgetPayload | SpecPayload | ChangePayload | GuidePayload | MemoryChangePayload | Record<string, unknown>;
  status: QueueStatus;
  /** The tier that governed this item when it was proposed. */
  tier: Tier;
  proposedBy: Actor;
  jobId?: string;
  createdAt: string;
  /**
   * spec only: why the shipyard did not accept it automatically although
   * `automation.acceptTier1Specs` was on. One line.
   */
  autoAcceptSkipped?: string;
  /**
   * spec only: the owner's answers to the open questions, one record per entry of
   * `payload.openQuestions` (see `specQuestions`). Absent until the owner settles one. Only the
   * owner, in the web app, sets it, and only while the item is pending.
   */
  questions?: SpecQuestion[];
  /**
   * spec only: the owner's record of each assumption, one per entry of `payload.assumptions` (see
   * `specAssumptions`). Absent until the owner replaces one. Only the owner, in the web app, sets
   * it, and only while the item is pending.
   */
  assumptionRecords?: SpecAssumptionRecord[];
  decision?: {
    by: Actor;
    at: string;
    note?: string;
    /** True if the owner changed the body or payload before accepting. */
    edited: boolean;
    /**
     * auto: accepted by a tier 1 rule without a human reading it.
     * outside: a change whose pull request was merged or closed on GitHub, not through the shipyard.
     */
    mode: "human-web" | "agent-on-instruction" | "auto" | "outside";
    /** The job this decision started at once, if any: a budget restart or an automatic build. */
    startedJobId?: string;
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
  /**
   * Only on a reject of a change, and only from the owner in the web app: the pull request is
   * closed, but the branch (local and remote) and its worktree are kept (`WorkItem.keptBranch`).
   */
  keepBranch?: boolean;
  /**
   * Only on an accept of a change: merge even though checks on GitHub failed or are still running.
   * Without it, such an accept is refused with a message naming the checks.
   */
  confirmChecks?: boolean;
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
  /** Decisions only: the id of the decision this one replaced. */
  supersedes?: string;
  /** Decisions only: the id of the decision that replaced this one. The entry is kept. */
  supersededBy?: string;
  /**
   * The last commit a `recheck-memory` job found this entry still true at, when, and by which job.
   * It changes neither `acceptance` nor `updatedAt`. An accepted update of the entry clears it.
   */
  checked?: { commit: string; at: string; jobId: string };
  createdAt: string;
  updatedAt: string;
}

// ------------------------------------------------------------------ guides

/**
 * Who a guide is for. `build` guides are given to the build and revise agents, `review` guides
 * to the review agent.
 */
export const GUIDE_ROLES = ["build", "review"] as const;
export type GuideRole = (typeof GUIDE_ROLES)[number];

/** The largest guide text, in characters. A larger file is refused. */
export const MAX_GUIDE_CHARS = 20_000;

/** One accepted version of a guide. Earlier versions' text stays in the yard's git history. */
export interface GuideVersion {
  commit: string;
  acceptedBy: Actor;
  acceptedAt: string;
  /** The `guide` item whose acceptance stored this version. */
  itemId: string;
}

/**
 * Text from one file of a public GitHub repository, pinned to one commit, that the shipyard adds
 * to the instructions of the agents of its role. It belongs to the yard, not to a project, and is
 * stored there (`guides/<id>.md`): agents never fetch it. Only the owner, in the web app, adds,
 * updates or removes one, always through a `guide` item.
 */
export interface Guide {
  /** Slug: lowercase letters, digits and dashes. */
  id: string;
  title: string;
  /** `owner/repo` on GitHub. */
  repo: string;
  /** The file's path in the repository. */
  path: string;
  /** The full commit the text is pinned to. */
  commit: string;
  /** The licence the repository states, as GitHub reports it. Absent when it states none. */
  licence?: string;
  role: GuideRole;
  /** The text, as it was at `commit`. */
  text: string;
  /** Who accepted the current version, and when. */
  acceptedBy: Actor;
  acceptedAt: string;
  /** Every version accepted so far, oldest first. The last one is the current version. */
  versions: GuideVersion[];
}

/**
 * Payload of a `guide` item. `add` proposes a new guide; `update` a new version of `guideId`.
 * The item's body is the whole text for `add`, and the difference from the pinned text for `update`.
 */
export interface GuidePayload {
  action: "add" | "update";
  guideId: string;
  title: string;
  repo: string;
  path: string;
  role: GuideRole;
  /** The full commit the new text was fetched at. */
  commit: string;
  licence?: string;
  /** The whole new text. */
  text: string;
  /** update only: the commit the guide is pinned to now. */
  previousCommit?: string;
  /** update only: a unified diff from the pinned text to the new one. */
  diff?: string;
}

/** What the owner gives to add a guide. Without `commit`, the latest commit that changed the file. */
export interface AddGuideInput {
  /** `owner/repo` on GitHub. */
  repo: string;
  path: string;
  role: GuideRole;
  /** A full or abbreviated commit. */
  commit?: string;
}

/** The guides a project's agents use, per role, in order. */
export interface ProjectGuides {
  build?: string[];
  review?: string[];
}

/** The guide role a job type's agent gets, if any. Guides reach no other agent. */
export function guideRoleOf(type: JobType): GuideRole | undefined {
  if (type === "build" || type === "revise") return "build";
  if (type === "review") return "review";
  return undefined;
}

/**
 * Where guides come from: public GitHub repositories. Read-only. Both methods throw
 * ShipyardError("not_found") when the file (or the commit) does not exist, and any other error
 * when the repository cannot be read.
 */
export interface GuideSource {
  /** The file's text at `commit` (full or abbreviated), with the full commit and the repository's licence. */
  getFile(repo: string, path: string, commit: string): Promise<{ text: string; commit: string; licence?: string }>;
  /** The full commit of the latest change to `path` on the repository's default branch. */
  latestCommit(repo: string, path: string): Promise<string>;
}

/** Counts of a pull request's checks by state. */
export interface GithubCheckSummary {
  passed: number;
  failed: number;
  running: number;
}

export interface GithubPullRequest {
  number: number;
  title: string;
  author: string;
  branch: string;
  base: string;
  draft: boolean;
  /** GitHub's: OPEN, CLOSED or MERGED. */
  state: string;
  /** GitHub's, such as APPROVED, CHANGES_REQUESTED or REVIEW_REQUIRED; empty when none. */
  reviewDecision: string;
  checks: GithubCheckSummary;
  createdAt: string;
  updatedAt: string;
  url: string;
}

export interface GithubPullRequestDetail extends GithubPullRequest {
  body: string;
  files: { path: string; additions: number; deletions: number }[];
  reviews: { author: string; state: string; body: string; submittedAt: string }[];
  comments: { author: string; body: string; createdAt: string }[];
  checkResults: GithubCheck[];
}

export interface GithubRun {
  id: string;
  workflow: string;
  title: string;
  branch: string;
  event: string;
  status: string;
  conclusion: string;
  commit: string;
  createdAt: string;
  /** From start to last update, for a completed run. */
  durationSeconds?: number;
  url: string;
}

export interface GithubRunDetail extends GithubRun {
  jobs: {
    name: string;
    status: string;
    conclusion: string;
    startedAt: string;
    completedAt: string;
    url: string;
    steps: { number: number; name: string; status: string; conclusion: string }[];
  }[];
  /** For a failed run: the failed jobs' log, or its end. */
  failedLog?: string;
  /** Why the failed log could not be read. */
  failedLogError?: string;
}

/** How the default-branch watch classifies a red run. */
export type CiRunClass = "flaky" | "broken" | "unknown";

/**
 * What a failed log says went wrong. `key` groups runs by cause, such as `TestTimeoutError@5000ms`;
 * `tests` are the `file:line` entries of the failing tests, kept as evidence.
 */
export interface CiSignature {
  key: string;
  errorType: string;
  limitMs?: number;
  tests: string[];
}

/** One CI run of a watched merge commit, once it finished. `class` and `evidence` only for a red one. */
export interface WatchedRun {
  id: string;
  url: string;
  workflow: string;
  commit: string;
  /** When the run was created on GitHub. */
  at: string;
  conclusion: string;
  failedJobs: string[];
  signature?: CiSignature;
  class?: CiRunClass;
  evidence: string[];
  /** Where the run came from: a pull request the shipyard opened for a work item. Absent: the default branch (`main`). */
  source?: { type: "pr"; pr: number; workItemId: string };
}

/**
 * One merge the shipyard made with `automation.watchDefaultBranch` on, kept committed in the yard as
 * `projects/<id>/ci-watch/<commit>.yaml`. The watch reads its runs until every run for the commit has
 * finished (`finishedAt`); `greenAt` is set when they all passed. `incidentWorkItemId`: the incident
 * it opened for a broken default branch.
 * The scheduled watch (`schedule.watch`) stores runs of a commit the shipyard did not merge in the same
 * file, with no `workItemId`, `mergedAt` set to its first run's time and `finishedAt` set at once.
 * A likely-flaky run of a pull request the shipyard opened is stored the same way, in the file of the
 * pull request's head commit, with `pr` set; the run's `source` names the pull request and work item.
 */
export interface CiWatch {
  projectId: string;
  /** Absent for a commit the shipyard did not merge, recorded by the scheduled watch or from a pull request. */
  workItemId?: string;
  commit: string;
  mergedAt: string;
  runs: WatchedRun[];
  /** A record of a pull request's head commit, not of the default branch: the pull request's number. */
  pr?: number;
  finishedAt?: string;
  greenAt?: string;
  incidentWorkItemId?: string;
}

export interface GithubIssue {
  number: number;
  title: string;
  author: string;
  labels: string[];
  state: string;
  createdAt: string;
  closedAt: string;
  url: string;
}

export interface GithubCommit {
  sha: string;
  /** The first line of the message. */
  message: string;
  author: string;
  date: string;
  url: string;
}

/** Filters `list_ci_runs` takes, as `gh run list --status` names them. */
export const GITHUB_RUN_STATUSES = [
  "queued",
  "in_progress",
  "completed",
  "requested",
  "waiting",
  "pending",
  "action_required",
  "cancelled",
  "failure",
  "neutral",
  "skipped",
  "stale",
  "startup_failure",
  "success",
  "timed_out",
] as const;
export type GithubRunStatus = (typeof GITHUB_RUN_STATUSES)[number];

/**
 * Reads a project's own GitHub repository for the chat. Read-only, so it is there whatever
 * SHIPYARD_GITHUB_WRITE says. `limit` is passed to GitHub as is; the core caps what it returns.
 */
export interface GithubReader {
  listPullRequests(repo: string, input: { state: "open" | "closed" | "merged" | "all"; limit: number }): Promise<GithubPullRequest[]>;
  getPullRequest(repo: string, number: number): Promise<GithubPullRequestDetail>;
  listRuns(repo: string, input: { branch?: string; status?: GithubRunStatus; limit: number }): Promise<GithubRun[]>;
  getRun(repo: string, runId: string): Promise<GithubRunDetail>;
  listIssues(repo: string, input: { state: "open" | "closed" | "all"; limit: number }): Promise<GithubIssue[]>;
  /** Recent commits on the default branch. */
  listCommits(repo: string, input: { limit: number }): Promise<GithubCommit[]>;
}

/** What the chat asks `readGithub` for, one variant per MCP tool. */
export type GithubReadRequest =
  | { tool: "list_pull_requests"; state?: "open" | "closed" | "merged" | "all"; limit?: number }
  | { tool: "get_pull_request"; number: number }
  | { tool: "list_ci_runs"; branch?: string; status?: GithubRunStatus; limit?: number }
  | { tool: "get_ci_run"; runId: string }
  | { tool: "list_issues"; state?: "open" | "closed" | "all"; limit?: number }
  | { tool: "list_commits"; limit?: number };

export type GithubReadData = GithubPullRequest[] | GithubPullRequestDetail | GithubRun[] | GithubRunDetail | GithubIssue[] | GithubCommit[];

export interface GithubReadResult {
  /** "GitHub, read at <iso time>; not shipyard memory". */
  source: string;
  /** What was cut, such as "pullRequests" or "failedLog". Empty when nothing was. */
  truncated: string[];
  data: GithubReadData;
}

/** Caps on what `readGithub` returns. `text` is a log's or a pull request body's length, kept from the end for a log. */
export const GITHUB_READ_LIMITS = { defaultItems: 20, maxItems: 50, text: 4000, comment: 1000 } as const;

/** One GitHub issue as it is now. `state` is GitHub's, such as "OPEN" or "CLOSED". */
export interface IssueSnapshot {
  number: number;
  title: string;
  body: string;
  url: string;
  labels: string[];
  author?: string;
  state: string;
  /** The images the body links to on GitHub's attachment hosts, as read now. Absent when it links to none. */
  images?: IssueImages;
}

/** The image types an issue's attachment is stored as, checked by content. */
export const IMAGE_TYPES = ["image/png", "image/jpeg", "image/gif", "image/webp"] as const;
export type ImageType = (typeof IMAGE_TYPES)[number];

/** One image downloaded from an issue: `link` is the URL as it appears in the issue's text. */
export interface IssueImage {
  link: string;
  type: ImageType;
  data: Uint8Array;
}

/** An attachment link that was not stored, and why (not an image, over a limit, could not be read). */
export interface SkippedImage {
  link: string;
  reason: string;
}

/** What reading an issue's images gave: the images to store and the links that were skipped. */
export interface IssueImages {
  images: IssueImage[];
  skipped: SkippedImage[];
}

/**
 * One stored image of a work item: `projects/<id>/work/<itemId>/images/<file>`, downloaded from
 * `link`, which appears in the work item's intent.
 */
export interface WorkImage {
  file: string;
  link: string;
  type: ImageType;
}

/** A work item's image copied for one job's agents: `path` is a file they may Read. */
export interface StagedImage {
  path: string;
  link: string;
}

/** A change's screenshot copied for the reviewing agent: `path` is a file it may Read. */
export interface StagedProof extends Omit<ProofShot, "file" | "type"> {
  path: string;
}

/** Where one issue is read from, to read a work item's issue again. Read-only. */
export interface IssueReader {
  /** Throws, naming the cause, when the issue cannot be read (deleted, no access, network). */
  getIssue(repo: string, number: number): Promise<IssueSnapshot>;
}

/** What a work item said about its issue, before or after reading it again. */
export interface IssueFields {
  title: string;
  intent: string;
  labels: string[];
}

/** What restoring a dropped work item would give back. */
export interface RestorePreview {
  /** The status the work item goes back to. */
  status: "new" | "spec-review" | "ready";
  /** True when the spec the drop rejected goes back to waiting for review. */
  pendingSpec: boolean;
  /** The pull request of the change the drop discarded, which stays closed. */
  prUrl?: string;
  /** The issue's state on GitHub now; `unknown` when it could not be read. Absent for a work item without an issue. */
  issueState?: "open" | "closed" | "unknown";
}

/** The result of reading a work item's issue again. */
export interface IssueReread {
  item: WorkItem;
  before: IssueFields;
  after: IssueFields;
  changed: boolean;
  /** The title or the intent changed: shaping again would read different text. */
  textChanged: boolean;
  /** The work item is `new`, so a shape job can start now and will read the new text. */
  canShape: boolean;
  /** Labels the issue now carries that intake excludes. The update is applied anyway. */
  excludedLabels: string[];
  /** Present when stored images were added or removed: their links. Shaping again would see different images. */
  images?: { added: string[]; removed: string[] };
}

// -------------------------------------------------------------------- jobs

/**
 * relearn-map: propose code areas and a system map (worker, needs a checkout). params:
 *   { thenPolicy?: { budgetUsd } } starts the policy pass by itself after its areas are decided
 *   (see `PolicyChain`); only the owner in the web app may set it, and it is not kept in `params`.
 * relearn-policy: propose a tier for each confirmed code area (worker, needs a checkout). Started
 *   by a policy chain, params: { followsJobId } names the map pass it follows.
 * intake: turn open issues from the project's github signals into work items (no worker, no cost).
 * shape: draft a spec for one work item; params: { workItemId, redraftOf?, reshape? } (worker, needs a checkout).
 *   `redraftOf` names a `replaced` spec item whose settled questions and replaced assumptions the
 *   new draft folds in. `reshape` holds the owner's instructions for replacing an accepted spec.
 * build: implement a ready work item on its own branch; params: { workItemId } (worker, needs a
 *   git checkout and `act` access).
 * open-pr: push the branch and open a pull request (no worker).
 * review: a second agent reviews the change, read-only (worker).
 * revise: the building agent applies the review's findings (worker).
 * merge: merge the change if the policy allows, otherwise hand it to a person (no worker).
 * adopt: run the setup and checks on a branch the owner resolved by hand, and adopt its tip as
 *   the change's head when they pass (no worker). Only the owner can start it.
 *   The last five take params: { workItemId } and run only when they are the change's `next` task.
 * learn: propose memory entries from what the owner said while settling a merged work item;
 *   params: { workItemId } (worker, needs a checkout). Runs only for a `done` work item with a
 *   `mergeCommit` and something the owner said: an answered or discarded open question or a
 *   replaced assumption of its accepted spec, or a note on a rejected spec or change of it.
 *   Every proposal goes through the review queue; the job never writes memory itself.
 *   A merged incident in `incident-review` can be learned from too.
 * incident-review: drafts the five whys of an incident in `incident-review`; params: { workItemId }
 *   (worker, read-only, needs a checkout). A redraft gets the owner's edits and answers. It stores
 *   the draft on the review and decides nothing.
 * recheck-areas: compare the code areas with the tracked files and propose area changes for the
 *   drift found (worker, read-only, needs a checkout). A free check runs first; when it finds
 *   nothing the job ends at no cost without calling the worker. Every proposal is an owner-only
 *   `area` item carrying the job's id; areas named by a pending `area` item are left out.
 * recheck-memory: recheck memory entries against the code (worker, read-only, needs a checkout). A
 *   free check diffs each entry's area paths (or, without an area, its evidence files) from its
 *   checked commit, or else its anchor, to HEAD; when nothing changed the job ends at no cost
 *   without calling the worker. Still-true entries get `checked`; the rest become update, retire or
 *   `drift` items carrying the job's id. It never proposes retiring a decision.
 * chat: no longer started. Turns of the project's chat were chat jobs before they became
 *   `ChatTurn`s; the type stays so those records can still be read, and no handler runs it.
 */
export const JOB_TYPES = [
  "relearn-map",
  "relearn-policy",
  "intake",
  "shape",
  "build",
  "open-pr",
  "review",
  "revise",
  "merge",
  "learn",
  "adopt",
  "chat",
  "incident-review",
  "recheck-areas",
  "recheck-memory",
] as const;
export type JobType = (typeof JOB_TYPES)[number];

export type JobStatus = "queued" | "running" | "succeeded" | "failed" | "stopped-budget" | "cancelled";

export interface Job {
  id: string;
  projectId: string;
  type: JobType;
  status: JobStatus;
  /** Spending cap in US dollars. The job stops when it is reached. 0 for jobs that use no worker. */
  budgetUsd: number;
  spentUsd: number;
  /** Job-specific input, e.g. { workItemId } for shape. */
  params?: Record<string, unknown>;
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
  /**
   * Set when the first line of the job's transcript was written, and never changed after. A job
   * with this flag but no transcript file had its transcript removed by the retention limit.
   */
  hasTranscript?: boolean;
  /**
   * The guides the job's agents were given, in order, and the commit of each, as they were when
   * the job started. Absent when it got none.
   */
  guides?: { id: string; commit: string }[];
  /** The skills the job's agents were given, as staged when it ran. Absent when it got none. */
  skills?: StagedSkillRecord[];
  /** A past chat job that succeeded: the agent's reply, and the Claude Code session it was kept in. */
  chat?: ChatResult;
  /** A map pass started with `params.thenPolicy`: its policy chain. Shown when the job is read, not stored with it. */
  chain?: Pick<PolicyChain, "budgetUsd" | "state" | "policyJobId" | "reason">;
  /**
   * The whole output of each failed setup or check command, in order: `file` is the name of the
   * file under `.state/jobs/`, `<jobId>.output-<n>.txt`. Removed with the transcripts
   * (`TRANSCRIPT_KEEP`); the entry stays. Absent when none was kept.
   */
  outputs?: JobOutput[];
}

export interface JobOutput {
  command: string;
  file: string;
}

/** What `getJobOutput` returns: the text of a kept output, or that the retention limit removed it. */
export type JobOutputText = { available: true; command: string; file: string; text: string } | { available: false; command: string; file: string };

export interface ChatResult {
  reply: string;
  sessionId?: string;
}

/**
 * One turn of a project's chat: the owner's message and the agent's reply. Not a job: it takes no
 * job slot, writes no activity and no yard commit, and has no spending cap. Each change of a turn
 * is one line of `.state/chat/<projectId>.jsonl`; the last line with its id is the turn.
 * `listChat` also lists the chat jobs from before turns, with the job's id and status.
 */
export interface ChatTurn {
  id: string;
  projectId: string;
  /**
   * The conversation the turn belongs to: the id of its first turn. Stored turns and chat jobs from
   * before conversations have none; `listChat` gives them the id of the oldest listed turn.
   */
  conversationId?: string;
  message: string;
  /** The reply once the turn succeeded. While it runs, `listChat` gives the text written so far. */
  reply?: string;
  /** A stored turn is running, succeeded, failed or cancelled; a listed chat job keeps its job status. */
  status: JobStatus;
  spentUsd: number;
  error?: string;
  createdAt: string;
  finishedAt?: string;
  /** The Claude Code session the turn was kept in; the next turn of its conversation resumes the newest one. */
  sessionId?: string;
}

/** What a running turn reports: a step of the agent (which file it reads), more reply text, and the end. */
export type ChatEvent = { type: "progress"; message: string } | { type: "text"; text: string } | { type: "done"; turn: ChatTurn };

/** How many transcripts each project keeps: those of its newest jobs that have one. */
export const TRANSCRIPT_KEEP = 50;
/** The largest page of transcript lines one request may ask for. */
export const MAX_TRANSCRIPT_PAGE = 500;
/** The page size when none is asked for. */
export const DEFAULT_TRANSCRIPT_PAGE = 200;

/**
 * One line of a job's transcript, `.state/jobs/<jobId>.transcript.jsonl`.
 * - task: the start of one agent task, naming it.
 * - message: one message of the agent run, as the worker gave it (text, tool call, tool result, result).
 */
export type TranscriptLine = { at: string; kind: "task"; task: string } | { at: string; kind: "message"; message: unknown };

/**
 * One page of a job's transcript, or why there is none.
 * - not-recorded: the job wrote no transcript (it ran before transcripts were kept, or ran no agent).
 * - removed: the job had a transcript and the retention limit deleted it.
 */
export type JobTranscript =
  | { available: true; total: number; offset: number; messages: TranscriptLine[] }
  | { available: false; reason: "not-recorded" | "removed" };

export interface StartJobInput {
  projectId: string;
  type: JobType;
  /** Must be > 0 for jobs that use a worker. Ignored (0) for the rest. */
  budgetUsd?: number;
  params?: Record<string, unknown>;
}

// -------------------------------------------------------------- work items

/**
 * A piece of work on a project, from intent to merged change.
 * new -> shaping -> spec-review -> ready -> building -> in-review -> change-review -> done; or dropped.
 * in-review: built, and going through pull request, agent review and revisions.
 * change-review: waiting for a person to accept or reject the change.
 * incident-review: an incident (see `isIncident`) whose change merged, or whose review the owner
 *   started without a change: it stays open until the owner accepts or skips its review, then `done`.
 * A failed or rejected build returns the item to `ready`.
 */
export const WORK_STATUSES = [
  "new",
  "shaping",
  "spec-review",
  "ready",
  "building",
  "in-review",
  "change-review",
  "incident-review",
  "done",
  "dropped",
] as const;
export type WorkStatus = (typeof WORK_STATUSES)[number];

export type WorkSource =
  | { type: "manual" }
  | { type: "github-issue"; repo: string; number: number; url: string; labels: string[]; author?: string }
  /**
   * Made by the default-branch watch (`CiWatch`). `broken`: an incident for a change that broke the
   * default branch. `flaky`: the improvement item of a repeating flaky `pattern` (its signature key).
   * `runs`: the addresses of the CI runs it is based on, and of later runs commented on its issue.
   * `issue`: the GitHub issue the watch opened for it, when it could open one.
   */
  | { type: "ci-watch"; kind: "broken" | "flaky"; runs: string[]; pattern?: string; issue?: LinkedIssue };

/** An issue a work item stands for. */
export interface LinkedIssue {
  repo: string;
  number: number;
  url: string;
}

/** The issue of a `github-issue` work item, or the one the watch opened for a `ci-watch` work item. */
export function linkedIssue(item: WorkItem): LinkedIssue | undefined {
  if (item.source.type === "github-issue") return { repo: item.source.repo, number: item.source.number, url: item.source.url };
  return item.source.type === "ci-watch" ? item.source.issue : undefined;
}

export interface WorkItem {
  id: string;
  projectId: string;
  title: string;
  /** Markdown: what is wanted, in the requester's words. For an issue, its body. */
  intent: string;
  source: WorkSource;
  status: WorkStatus;
  /** The review item holding the latest drafted spec, if any. */
  specItemId?: string;
  /** The review item holding the latest built change, if any. */
  changeItemId?: string;
  /** Set when the change was merged. */
  mergeCommit?: string;
  dropReason?: string;
  /**
   * Set when a change built from an automatically accepted spec was rejected: every later spec
   * of this work item waits for the owner, whatever `automation.acceptTier1Specs` says.
   */
  specNeedsOwner?: boolean;
  /**
   * Set when the owner rejected a change and kept its branch: the next build continues from it.
   * Cleared when the work item is done or dropped, which removes the branch and its worktree.
   */
  keptBranch?: KeptBranch;
  /**
   * Set when the last build's checks still failed after its repair rounds: its branch was kept,
   * local only and never pushed, under `branch`. Cleared, and the branch deleted, when the next build
   * proposes a change, when the work item is dropped or its incident review starts, and by the owner.
   */
  failedBuild?: FailedBuild;
  /** The images of its issue stored with it, each tied to its link in `intent`. Absent when none. */
  images?: WorkImage[];
  /** Image links of its issue that were not stored, with the reason. Absent when none. */
  skippedImages?: SkippedImage[];
  createdAt: string;
  createdBy: Actor;
  updatedAt: string;
}

/** A build whose checks still failed after its repair rounds, as recorded on its work item. */
export interface FailedBuild {
  /** `shipyard/<work item id>-failed`, local only. */
  branch: string;
  /** The tip of the branch: the agent's last commit. */
  commit: string;
  /** The first check that still failed. */
  command: string;
  /** The part of its output where it fails (`failureExcerpt`). */
  excerpt: string;
  jobId: string;
  /** Its whole output, `Job.outputs[].file`, when it was kept. */
  outputFile?: string;
  /** The files the failed branch changed, from the build's base. */
  files?: string[];
  at: string;
}

/** A branch kept after its change was rejected, and where it is. */
export interface KeptBranch {
  /** `shipyard/<work item id>`, locally and on the remote when there was a pull request. */
  branch: string;
  /** Absolute path of the kept worktree. */
  path: string;
  /** The URL of the pull request that was closed, when there was one. */
  prUrl?: string;
  /** The commit the first build started from: a later build's change is counted from it. */
  baseCommit: string;
  at: string;
}

/** The accepted spec of a work item. */
export interface WorkSpec extends SpecPayload {
  /** Markdown. */
  body: string;
  anchor: Anchor;
  /**
   * `mode` and `setting` are absent on specs accepted before they were recorded. `mode: "auto"`
   * with `setting` means the shipyard accepted it by that automation setting, without a person.
   */
  acceptance: {
    by: Actor;
    at: string;
    edited: boolean;
    mode?: NonNullable<QueueItem["decision"]>["mode"];
    setting?: AutomationSetting;
  };
  source: { itemId: string; jobId?: string };
  /**
   * The open questions as the owner left them when the spec was accepted, one per entry of
   * `openQuestions`. Absent when the owner settled none. The builder and the reviewer get the
   * answers as binding direction.
   */
  questions?: SpecQuestion[];
  /**
   * The assumptions as the owner left them when the spec was accepted, one per entry of
   * `assumptions`. Absent when the owner replaced none. A replaced assumption reaches the builder
   * and the reviewer as the owner's answer; a kept one as the shaping agent's assumption.
   */
  assumptionRecords?: SpecAssumptionRecord[];
}

// ---------------------------------------------------------- incident review

/** The longest chain of whys a review may hold. */
export const MAX_INCIDENT_WHYS = 7;

/** Said by every draft, and kept with it: what the drafting agent could not see. */
export const INCIDENT_LIMITATION =
  "This review was drafted by an agent that sees only the code, its history and the issue. It does not see production logs or monitoring.";

/**
 * What an accepted review may create, each at its usual tier: a work item (a missing test or check),
 * a `tier` item for a code area (pending; a review never changes a tier itself), a `guide` item for
 * a file of a public repository, or a memory proposal of another kind.
 */
export const INCIDENT_ACTION_KINDS = ["work", "tier", "guide", "memory"] as const;
export type IncidentActionKind = (typeof INCIDENT_ACTION_KINDS)[number];

export interface IncidentAction {
  kind: IncidentActionKind;
  title: string;
  /** Markdown: what to do and why. */
  body: string;
  /** tier: the code area, and the tier proposed for it. */
  areaId?: string;
  to?: Tier;
  /** memory: the kind of entry proposed (not `incident`). */
  memoryKind?: MemoryKind;
  /** guide: the public GitHub repository (`owner/repo`), the file, and the role. */
  repo?: string;
  path?: string;
  role?: GuideRole;
}

/**
 * One why of the chain. `answeredBy`: `agent` as drafted, `confirmed` when the owner confirmed the
 * agent's answer, `owner` when the owner wrote, edited or replaced it. An agent's answer without
 * evidence is a `guess` and carries `ownerQuestion`, a question for the owner.
 */
export interface IncidentWhy {
  id: string;
  question: string;
  answer: string;
  /** A commit, a file and line, a pull request, or a quote from the issue. */
  evidence: string[];
  guess?: boolean;
  ownerQuestion?: string;
  answeredBy: "agent" | "confirmed" | "owner";
}

/**
 * The incident review of a work item, `work/<id>/incident-review.md`: `summary` (what happened) is
 * the body; the rest is front matter. `waiting` has no draft yet; `draft` can be edited, redrafted,
 * accepted or skipped; `accepted` and `skipped` are final. Only the owner, in the web app, edits,
 * accepts or skips it, whatever the incident knowledge tier is.
 */
export interface IncidentReview {
  projectId: string;
  workItemId: string;
  state: "waiting" | "draft" | "accepted" | "skipped";
  summary: string;
  whys: IncidentWhy[];
  factors: string[];
  actions: IncidentAction[];
  limitation: string;
  startedAt: string;
  /** Who started the review: the system when the change merged, or the owner. */
  startedBy: Actor;
  /** The latest draft: the job that wrote it. */
  drafted?: { jobId: string; at: string; by: Actor; round: number };
  /** The owner's latest saved edits. */
  edited?: { by: Actor; at: string };
  decision?: {
    by: Actor;
    at: string;
    outcome: "accepted" | "skipped";
    /** skipped: the owner's reason. */
    reason?: string;
    /** accepted: the indexes of `actions` the owner chose, and what each created. */
    chosen?: number[];
    created?: { action: number; type: "work" | "item" | "guide-item"; id: string }[];
    memoryEntryId?: string;
  };
}

/** What a draft job hands the core. */
export interface IncidentDraft {
  summary: string;
  whys: { question: string; answer: string; evidence: string[]; guess?: boolean; ownerQuestion?: string }[];
  factors: string[];
  actions: IncidentAction[];
}

/** The owner's edits. A why with the `id` of a stored why keeps its provenance unless its text changed. */
export interface IncidentEdit {
  summary: string;
  whys: { id?: string; question: string; answer: string; evidence: string[]; confirmed?: boolean }[];
  factors: string[];
  actions: IncidentAction[];
}

export interface CreateWorkItemInput {
  title: string;
  intent: string;
  /** Defaults to manual. */
  source?: WorkSource;
  /** For a `github-issue` source created by a job only: the issue's images, stored with the work item. */
  images?: IssueImages;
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
  ref?: { type: "project" | "item" | "job" | "memory" | "work"; id: string; kind?: MemoryKind };
  detail?: string;
}

/**
 * The end of a project's last intake run, kept in `.state/intake.json` (`{ [projectId]: IntakeState }`),
 * never committed. Written for every finished run, including a scheduled one that left no record.
 */
export interface IntakeState {
  /** When the run ended. */
  at: string;
  status: JobStatus;
  /** The run's summary, or its error. */
  summary?: string;
  /**
   * The issues the last run that returned a set left for people because of a label, as sorted
   * `owner/repo#n` keys in lower case. A run that returns none (failed, cancelled, no signal) keeps the previous set.
   */
  leftForLabel?: string[];
}

export interface ActivityFilter {
  projectId?: string;
  limit?: number;
  /** Skips this many matching entries, newest first, after the other filters. */
  offset?: number;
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

/** Thrown by a change host whose installed `gh` has no `--attach` option, so no picture can be uploaded. */
export class NoAttachError extends ShipyardError {
  constructor(message: string) {
    super("conflict", message);
    this.name = "NoAttachError";
  }
}

/**
 * Thrown by the core when an agent's text is past `lengthCeiling` of one or more limits of
 * `TEXT_LIMITS`. `overruns` lists every such field, and the message names each; `field` is the first.
 */
export class TooLongError extends ShipyardError {
  public readonly overruns: LengthOverrun[];
  public readonly field: string;

  constructor(overruns: readonly LengthOverrun[], message?: string) {
    super("invalid", message ?? tooLongMessage(overruns));
    this.name = "TooLongError";
    this.overruns = overruns.map((overrun) => ({ ...overrun }));
    this.field = overruns[0]?.field ?? "";
  }
}

/** The message of a `TooLongError`: every field over, then what to do. */
export function tooLongMessage(overruns: readonly LengthOverrun[]): string {
  const fields = overruns.map((overrun) => overrun.field);
  return `${overruns.map(describeOverrun).join(". ")}. Shorten ${fields.length === 1 ? fields[0] : `each of these: ${fields.join(", ")}`}.`;
}

// ------------------------------------------------------------------ worker

/**
 * A task given to an agent.
 * - read-only: read and search tools only, inside `cwd`.
 * - write: also create and edit files, inside `cwd` only. No commands, no git, no network, unless
 *   `sandbox` is on: then commands run in the sandbox it describes.
 *   `cwd` must be a build worktree, never a project's own checkout.
 */
export interface WorkerTask {
  instructions: string;
  /** Directory the agent works in: the project's checkout, or a build worktree. */
  cwd: string;
  access: "read-only" | "write";
  /**
   * write only: called with each path the agent wants to create or change, relative to `cwd`,
   * already resolved (no `..`, symlinks followed). Return a reason to refuse it, or undefined to allow.
   * The worker itself always refuses paths outside `cwd` and anything under `.git`.
   */
  writeGuard?: (relativePath: string) => string | undefined;
  /**
   * write only: the project's sandbox setting. When it is enabled the agent also gets a shell whose
   * commands run in the sandbox (see `SandboxSettings`). Absent or off: no shell, as before.
   */
  sandbox?: SandboxSettings;
  /**
   * Absolute paths of files outside `cwd` the agent may also open with Read, such as the work
   * item's images copied for the job. Nothing else outside `cwd` is opened up.
   */
  readFiles?: string[];
  /**
   * Absolute paths of directories outside `cwd` whose files the agent may also read and search
   * (Read, and Grep or Glob with a `path` there), symlinks followed. Never writable, also for a write
   * task. The shape job sets it to the project's own directory in the yard; build and revise to the
   * staged output of failed commands (`JobContext.saveOutput`).
   */
  readRoots?: string[];
  /**
   * read-only only: gives the agent the `fetch_url` tool, limited to these hosts. Only the shape job
   * sets it, when the project's effective hosts (`JobContext.allowedDomains`) are not empty.
   */
  fetch?: WorkerFetch;
  /**
   * The skills staged for the job's role (`JobContext.stageSkills`). The agent gets the `Skill` tool for
   * exactly these, and may read and search the staged folder. Absent: no skills, as before.
   */
  skills?: StagedSkills;
  /**
   * A chat turn only: the run is kept in Claude Code's session store, and with `resume` it continues
   * that session, whose earlier turns the agent sees. Its output is the reply text, not structured
   * output, and it streams the reply to `onText`. Every other task keeps no session.
   */
  session?: { resume?: string };
  /**
   * A chat turn only: an MCP server of tools the agent may call, mounted under `name` (never
   * `shipyard`). The server holds its own scope and rules; the worker allows its tools and nothing
   * more. Every other task leaves it unset.
   */
  tools?: { name: string; instance: McpServer };
  /** JSON Schema the final output must match. Ignored for a task with `session`, whose output is text. */
  outputSchema: Record<string, unknown>;
  budgetUsd: number;
  maxTurns?: number;
  onProgress?: (message: string) => void;
  /** A task with `session` only: called with each piece of reply text as the agent writes it. */
  onText?: (text: string) => void;
  /**
   * Called with every message of the run as it arrives (assistant text, tool calls, tool results,
   * the result), for the job's transcript. A throw from it is caught by the worker and ignored.
   */
  onMessage?: (message: unknown) => void;
  signal?: AbortSignal;
}

/** The web reads a read-only task may make with `fetch_url` (see `src/worker/fetch.ts`). */
export interface WorkerFetch {
  /** Exact host names, or a leading `*.` for any subdomain, as in `SandboxSettings`. */
  allowedDomains: string[];
  /** Called with one line per request: address, status and size, or why it was refused. */
  log(message: string): void;
  /** Requests made so far. The job passes the same object to each of its tasks, so the limit is per job. */
  counter: { requests: number };
}

export interface WorkerResult {
  /** Parsed output; the caller validates it against its own schema. Undefined if the worker stopped early. */
  output?: unknown;
  costUsd: number;
  stoppedForBudget: boolean;
  /**
   * The skills the run loaded: each `Skill` call the gate allowed and whose result was not an error,
   * by plain name, once each, in order of first load. Absent when the task had no skills.
   */
  skillsLoaded?: string[];
  /** For a task with `session`: the id of the session the run was kept in, to resume next time. */
  sessionId?: string;
}

/** Thrown by a worker when a run fails after spending money, so the cost is not lost. */
export class WorkerError extends Error {
  constructor(
    message: string,
    public readonly costUsd: number,
    /** As `WorkerResult.skillsLoaded`: the skills loaded before the run failed or was cancelled. */
    public readonly skillsLoaded?: string[],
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

/** How a job hands an agent's answer to the core. */
export interface SubmitOptions {
  /**
   * Store an answer still over a limit after the job's shorten rounds, as written, and mark the
   * fields over. Only `JobContext` takes it; nothing reachable from the HTTP API or MCP sets it.
   */
  acceptOverLimit?: boolean;
}

export interface JobContext {
  job: Job;
  project: Project;
  /** Intake only: `leftForLabel` of the project's intake state when the job started. Absent when none is stored. */
  lastLeftForLabel?: string[];
  /**
   * The project's effective hosts, read when the job starts: the shipyard's (`shipyard.yaml`), then
   * the project's own `sandbox.allowedDomains`, without duplicates. Jobs read hosts here, never from
   * the project file.
   */
  allowedDomains: string[];
  policy: Policy;
  /** The code areas still at their starting tier 0 (see `startingTierAreaIds`), read when called. */
  startingTierAreaIds?(): string[];
  worker: Worker;
  /** Actor to use for anything the job proposes. */
  actor: Actor;
  /** Budget left, in US dollars. */
  remainingBudgetUsd(): number;
  addSpend(usd: number): void;
  log(message: string): void;
  /**
   * The job's transcript, under `.state/jobs/`. `startTask` writes a marker line naming an agent
   * task; `append` writes one message of it. Neither ever throws: a write error is a job log line.
   */
  transcript: {
    startTask(name: string): void;
    append(message: unknown): void;
  };
  /**
   * Adds a review item (auto-accepted if its tier is 1). Records it on the job. A spec over a
   * limit is refused with a `TooLongError`, unless `acceptOverLimit` is set: then it is stored as
   * written, with `lengthOverruns` on its payload, and never accepted automatically. Only a job
   * can set this option; the owner's API and the MCP tools cannot.
   */
  propose(input: ProposeInput, options?: SubmitOptions): Promise<QueueItem>;
  listMemory(filter?: { kind?: MemoryKind; areaId?: string }): Promise<MemoryEntry[]>;
  /** recheck-memory: records that the entry was found still true at `commit` (`MemoryEntry.checked`). Leaves its acceptance alone. */
  markMemoryChecked(kind: MemoryKind, entryId: string, commit: string): Promise<void>;
  /** This project's review items, so a job can avoid proposing something twice. */
  listQueue(filter?: { status?: QueueStatus; kind?: ReviewKind }): Promise<QueueItem[]>;
  listWorkItems(filter?: { status?: WorkStatus }): Promise<WorkItem[]>;
  getWorkItem(workItemId: string): Promise<{ item: WorkItem; spec?: WorkSpec; incidentReview?: IncidentReview }>;
  /**
   * For the incident-review job: stores its draft on the work item's review, which must be in
   * `incident-review`. The core sets each why's provenance and the limitation sentence.
   */
  saveIncidentDraft?(workItemId: string, draft: IncidentDraft): Promise<IncidentReview>;
  /**
   * Copies the work item's stored images into a new folder under the system's temporary folder,
   * outside every checkout and worktree, for this job's agents to Read. The folder is removed
   * when the job ends. Empty when it has none.
   */
  stageImages?(workItemId: string): Promise<StagedImage[]>;
  /**
   * build and revise only: the folder the agent puts its screenshots in, `/tmp/shipyard-proof/<job id>`,
   * outside every checkout. Set, and created, only when the project's sandbox and local sockets are
   * both on; removed when the job ends.
   */
  proofDir?: string;
  /**
   * The job's scratch home, `/tmp/shipyard-home/<jobId>/`: the `HOME` of its sandboxed commands
   * (the setup and check commands and the agent's shell), shared by them and by no other job. Set,
   * and created empty, only for build, revise, merge and adopt jobs of a project whose sandbox is on;
   * removed when the job ends.
   */
  sandboxHome?: string;
  /**
   * For review: copies the screenshots taken at the change's head commit into a new folder under the
   * system's temporary folder, for the agent to Read, as `stageImages` does. Empty when there are none.
   */
  stageProof?(workItemId: string): Promise<StagedProof[]>;
  /**
   * Copies the installed skills enabled in `shipyard.yaml` for `role` into a new folder under the
   * system's temporary folder, laid out as a local plugin, and records each on the job with a hash of
   * its content. An enabled skill that is not installed is named in the job's log and skipped. The
   * folder is removed when the job ends. Undefined when no skill is staged.
   */
  stageSkills?(role: SkillRole): Promise<StagedSkills | undefined>;
  /**
   * Keeps the whole output of a failed setup or check command: writes it to
   * `.state/jobs/<jobId>.output-<n>.txt`, records it on `job.outputs`, and copies it into a folder
   * under the system's temporary folder, outside every checkout, for the agent to read and search
   * (a read root, never writable). The folder is removed when the job ends. Never throws: a write
   * error is a job log line and undefined.
   */
  saveOutput?(command: string, output: string): { file: string; staged?: string } | undefined;
  /** Marks the job's staged skills of these names as loaded (`StagedSkillRecord.loaded`). Never unmarks one. */
  markSkillsLoaded?(names: readonly string[]): void;
  /**
   * The project's own directory in the yard, `<yard>/projects/<id>`. Only the shape job gives it to
   * its agent, as a read-only root. Nothing else in the yard is opened up.
   */
  projectYardDir?: string;
  /** Creates a work item as this job's actor. */
  createWorkItem(input: CreateWorkItemInput): Promise<WorkItem>;
  /** For the shape job: new -> shaping, and shaping -> new on failure. Other moves belong to the core. */
  setWorkStatus(workItemId: string, status: "new" | "shaping"): Promise<WorkItem>;
  /**
   * For the build job. Creates a git worktree on a new branch from the default branch and
   * moves the work item ready -> building. Throws unless the project is in `act` mode and the
   * work item is `ready` with an accepted spec.
   */
  openWorkspace(workItemId: string): Promise<Workspace>;
  /**
   * Commits whatever the agent changed in the workspace (if anything) and classifies the whole
   * change since `baseCommit` against the policy. `files` is empty when nothing differs from the base.
   */
  commitWorkspace(workItemId: string, message: string): Promise<WorkspaceChange>;
  /**
   * The workspace of a change that is already built, for the review and revise jobs.
   * With `reset`, uncommitted leftovers of an earlier failed attempt are discarded first.
   */
  getWorkspace(workItemId: string, options?: { reset?: boolean }): Promise<Workspace>;
  /**
   * For build and revise, after the last commit and the checks. Records the change (files and
   * tier computed by the core; refused when a file is at tier 0 or nothing changed), pushes to
   * the pull request if there is one, and sets what comes next.
   * `account` is the agent's own words, at most `TEXT_LIMITS.builderAccountWords` for a build and
   * `reviserAccountWords` for a revision; `details` is what the job adds beneath it. A text over a
   * limit, or a card over one, is refused with one `TooLongError` listing every field over, unless
   * `acceptOverLimit` is set: then it is stored as written, with `lengthOverruns` on the change,
   * and it does not merge without a person. The core adds the facts and its required attention
   * lines to the card, and makes a headline when none is given.
   * `prText` is the agent's text for the people reading the pull request, at most
   * `TEXT_LIMITS.prTextWords`: it is kept on the round's account, put in the pull request's
   * description when it opens and in the revision comment, with the project's secrets hidden.
   * `proof` lists screenshots in `proofDir`; the core keeps those within `PROOF_LIMITS` and logs the
   * rest as skipped, with the reason. Without `proofDir` the list is ignored and the shipyard's reason
   * is recorded instead. The proof never changes the tier.
   */
  submitChange(
    workItemId: string,
    input: { account: string; details?: string; prText?: string; card?: DecisionCardInput; checks: CheckResult[]; proof?: ProofInput[]; proofNote?: string },
    options?: SubmitOptions,
  ): Promise<WorkChange>;
  getChange(workItemId: string): Promise<WorkChange>;
  getChangeDiff(workItemId: string): Promise<{ diff: string; truncated: boolean; available: boolean }>;
  /** For open-pr: pushes the branch and opens the pull request. */
  openPullRequest(workItemId: string): Promise<WorkChange>;
  /** For review: records the round, posts it on the pull request, and sets what comes next. */
  recordReview(workItemId: string, review: ReviewInput): Promise<WorkChange>;
  /**
   * For merge: merges if the policy allows it without a person, otherwise creates the review item.
   * Runs under the project's merge lock. When the target branch moved since the change's base,
   * the shipyard first merges it into the change as its own commit and calls `check` on the
   * worktree to run the setup and checks (none run without it). A conflict or a failing check
   * sends the change back to `revise` (`next: "revise"`, `sentBack` set) instead.
   */
  finalizeChange(
    workItemId: string,
    options?: { check?: (workspace: Workspace) => Promise<CheckResult[]> },
  ): Promise<{ merged: boolean; change: WorkChange }>;
  /**
   * For adopt: calls `check` on the worktree, which is at the tip the owner resolved by hand, and
   * records the result. Passing (or with no `check`, no checks), the tip becomes the change's head,
   * its files, tier and `outsideSpec` are recomputed and `next` is "review". Failing, the worktree
   * goes back to the previous head and the change comes back to a person as a new item showing the
   * failing check.
   */
  checkHandResolution(
    workItemId: string,
    options?: { check?: (workspace: Workspace) => Promise<CheckResult[]> },
  ): Promise<WorkChange>;
  /** For intake: notices pull requests merged or closed on GitHub and records them. Returns what it found. */
  syncPullRequests(): Promise<{ merged: string[]; closed: string[] }>;
  /** Records what the system suggests for a code area. It has no effect on the tier in effect. */
  setProposedTier(areaId: string, tier: Tier, evidence: string[]): Promise<void>;
  signal: AbortSignal;
  /**
   * The guides the project turned on for this job's role (see `guideRoleOf`), in order, as they
   * were when the job started; recorded on `job.guides`. Absent or empty: none.
   */
  guides?: Guide[];
  /**
   * build and revise only, with the project's sandbox on: the project's secrets, read when the job
   * started. The job gives them to the sandboxed commands; the core replaces their values in the
   * job's log, transcript and submitted change with `[secret NAME]`. Absent when there are none.
   */
  secrets?: { name: string; value: string }[];
}

export interface Workspace {
  /** Absolute path of the worktree. The only place a build agent may write. */
  path: string;
  branch: string;
  baseCommit: string;
}

export interface WorkspaceChange {
  headCommit: string;
  files: ChangedFile[];
  /** Files in a tier 0 area. A change with any of these cannot be proposed. */
  blocked: ChangedFile[];
  /** Paths the agent created that git ignores. They would escape review, so a build with any must fail. */
  ignored: string[];
}

/**
 * Where pull requests live. The only part of the shipyard that writes outside the machine.
 * `repo` is always `owner/repo`. Every method throws ShipyardError("conflict") with a message
 * a person can act on when the host refuses.
 */
export interface ChangeHost {
  /** Fetches a branch of the remote into the checkout without touching its working tree; returns its tip. */
  fetchBranch(repo: string, checkoutPath: string, branch: string): Promise<string>;
  /** Pushes a local branch, replacing a remote branch of the same name. */
  pushBranch(repo: string, checkoutPath: string, branch: string): Promise<void>;
  openPullRequest(repo: string, input: { head: string; base: string; title: string; body: string }): Promise<PullRequestRef>;
  comment(pr: PullRequestRef, body: string): Promise<void>;
  /**
   * Posts a comment with pictures uploaded and shown inline: the body refers to each as
   * `![alt](./<file name>)`. Rejects with `NoAttachError` when the host cannot upload pictures.
   * A host without it posts no pictures.
   */
  commentWithImages?(pr: PullRequestRef, body: string, images: { path: string; alt: string }[]): Promise<void>;
  /** Posts a comment on an issue. A host without it posts nothing on issues. */
  commentOnIssue?(repo: string, issue: number, body: string): Promise<void>;
  /** Opens an issue, with the labels (already checked by the core) creating any the repository lacks. A host without it opens no issues. */
  createIssue?(repo: string, input: { title: string; body: string; labels?: string[] }): Promise<{ number: number; url: string }>;
  /** Closes an issue with a comment, posted first when not blank, and an optional reason. A host without it closes no issues. */
  closeIssue?(repo: string, issue: number, comment: string, reason?: IssueCloseReason): Promise<void>;
  /** Reads whether a number of the repository is a pull request, and the issue's labels and state. Writes nothing. */
  issueKind?(repo: string, issue: number): Promise<{ pullRequest: boolean; labels: string[]; state: "open" | "closed" }>;
  /** Sets an issue's title and/or body. A host without it edits no issues. */
  editIssue?(repo: string, issue: number, input: { title?: string; body?: string }): Promise<void>;
  /** Adds and removes an issue's labels (already checked by the core), creating labels to add that the repository lacks. */
  labelIssue?(repo: string, issue: number, input: { add: string[]; remove: string[] }): Promise<void>;
  /** Reopens an issue, then posts the comment when not blank. A host without it reopens no issues. */
  reopenIssue?(repo: string, issue: number, comment: string): Promise<void>;
  getState(pr: PullRequestRef): Promise<{ state: "open" | "merged" | "closed"; mergeCommit?: string }>;
  /** Merges with a merge commit and deletes the remote branch. */
  merge(pr: PullRequestRef, input: { title: string; body: string }): Promise<{ mergeCommit: string }>;
  /** Closes without merging, with a comment, and deletes the remote branch unless `keepBranch` is set. */
  close(pr: PullRequestRef, comment: string, options?: { keepBranch?: boolean }): Promise<void>;
  /** Deletes a branch of the shipyard (`shipyard/...`) on the remote. */
  deleteBranch(repo: string, branch: string): Promise<void>;
  /**
   * The checks GitHub reports for the pull request's head commit: check runs and commit statuses.
   * A host without it is treated as reporting none.
   */
  getChecks?(pr: PullRequestRef): Promise<GithubChecks>;
  /** The tail of a failed GitHub Actions check's failed log, cut to 4000 characters; undefined for other checks. */
  failedLog?(pr: PullRequestRef, check: GithubCheck): Promise<string | undefined>;
}

export interface JobHandler {
  type: JobType;
  /** Default true. When false the job needs no budget and costs nothing. */
  usesWorker?: boolean;
  /** Default true. When true the project must have a checkout at `repo.path`. */
  needsCheckout?: boolean;
  /**
   * Returns a one-paragraph summary. Set `foundNothing` when the run found nothing: a run the
   * scheduler started then leaves no job record, activity line or commit. Throw `BudgetStop` to end as stopped-budget.
   * Intake also returns `leftForLabel`, the sorted keys of the issues it left for people, saved in `IntakeState`.
   * recheck-areas returns `checkedCommit`, the checkout's HEAD it checked, saved in `RecheckAreasState`.
   */
  run(ctx: JobContext): Promise<{ summary: string; foundNothing?: true; leftForLabel?: string[]; checkedCommit?: string }>;
}

/**
 * Thrown by a build or revise when checks still fail after the repair rounds. `failed` are the
 * failing results, each with `excerpt` (its failure part) and `file`, its kept output, when saved.
 */
export class ChecksFailedError extends Error {
  constructor(
    message: string,
    public readonly failed: readonly { command: string; excerpt: string; file?: string }[],
  ) {
    super(message);
    this.name = "ChecksFailedError";
  }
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
  /** Owner in the web app only. */
  updateProject(projectId: string, input: UpdateProjectInput, actor: Actor): Promise<Project>;
  /**
   * Fetches the project's checkout and takes it to the remote tip of its default branch.
   * `discardLocal` (owner in the web app only) resets a dirty or diverged checkout instead of refusing.
   */
  updateCheckout(projectId: string, options: { discardLocal?: boolean }, actor: Actor): Promise<CheckoutUpdate>;

  getPolicy(projectId: string): Promise<Policy>;
  /**
   * Owner in the web app only. Sets a code area's tier in effect by recording a `tier` item
   * proposed and accepted by the owner in one step (mode `human-web`). Logs `policy.loosened`
   * or `policy.tier-changed`. Writes nothing when the tier would not change.
   */
  setAreaTier(projectId: string, areaId: string, to: Tier, note: string | undefined, actor: Actor): Promise<Policy>;
  /**
   * Owner only, from the web app: replaces a code area's paths (non-empty, none escaping the
   * repository). Logs `policy.area-updated`. Writes nothing when the paths would not change.
   * No MCP tool calls it.
   */
  setAreaPaths(projectId: string, areaId: string, paths: string[], actor: Actor): Promise<Policy>;
  /**
   * Owner in the web app only, like the three below. Adds a code area at `tier`, recorded as an
   * accepted `tier` item. Each of the four refuses a path listed exactly the same in another area
   * (naming it), and refuses while a build, revise or merge job works on a work item whose spec names
   * an area whose files would change area or tier. Each logs a `policy.*` entry listing the files
   * that change tier, and commits to the yard.
   */
  createArea(projectId: string, input: { id: string; name: string; description?: string; paths: string[] }, tier: Tier, actor: Actor): Promise<Policy>;
  /** Changes an area's name, description or paths. Its id never changes. Logs `policy.area-updated`. */
  editArea(projectId: string, areaId: string, input: { name?: string; description?: string; paths?: string[] }, actor: Actor): Promise<Policy>;
  /** Moves some of an area's paths to a new area at `tier`, or else the source area's tier. Logs `policy.area-added`. */
  splitArea(projectId: string, fromAreaId: string, input: { id: string; name: string; description?: string; paths: string[]; tier?: Tier }, actor: Actor): Promise<Policy>;
  /** Removes an area; its files fall to no area, governed as tier 3. Logs `policy.area-removed`. */
  deleteArea(projectId: string, areaId: string, actor: Actor): Promise<Policy>;
  /** Read-only, for anyone who can see the project: checks an area change and lists the files it moves. */
  previewAreaChange(projectId: string, change: AreaChange): Promise<AreaPreview>;
  /**
   * Read-only: the tracked files of the checkout (`git ls-files`) in no code area, sorted by path,
   * each with a suggested area. At most `UNMAPPED_FILES_LIMIT` files; `total` counts them all.
   * Without a checkout: an empty list with a reason.
   */
  unmappedFiles(projectId: string): Promise<UnmappedFiles>;

  propose(projectId: string, input: ProposeInput, actor: Actor): Promise<QueueItem>;
  /** Without projectId: across all projects. Newest first. */
  listQueue(filter?: { projectId?: string; status?: QueueStatus; kind?: ReviewKind }): Promise<QueueItem[]>;
  getQueueItem(projectId: string, itemId: string): Promise<QueueItem>;
  /**
   * For a pending `change` item waiting for a decision: reads the state of its branch against its
   * target (`BranchState`) without changing the branch, the worktree or the checkout. Git runs in
   * a scratch repository that borrows the checkout's objects; with a pull request, both branches
   * are fetched from GitHub into it. A state that differs from the stored one is stored on the
   * change and the item and committed; a `conflict` also records `ChangePayload.conflict`, so the
   * owner can ask an agent to resolve it before any Accept. Undefined for any other item.
   */
  readBranchState(projectId: string, itemId: string): Promise<BranchState | undefined>;
  canDecide(projectId: string, itemId: string, actor: Actor): Promise<Permission>;
  /** Throws ShipyardError("forbidden") when the policy does not let this actor decide. */
  decideQueueItem(projectId: string, itemId: string, input: DecideInput, actor: Actor): Promise<QueueItem>;
  /**
   * Owner in the web app only. Answers, discards or reopens the open question at `index` of a
   * pending `spec` item. Throws ShipyardError("conflict") once the spec is decided. Never accepts
   * the spec: the owner accepts it or asks for a redraft.
   */
  settleSpecQuestion(
    projectId: string,
    itemId: string,
    index: number,
    input: SettleQuestionInput,
    actor: Actor,
  ): Promise<QueueItem>;
  /**
   * Owner in the web app only. Replaces the assumption at `index` of a pending `spec` item with the
   * owner's answer, or puts the agent's assumption back (`kept`). Throws ShipyardError("conflict")
   * once the spec is decided. Never accepts the spec.
   */
  settleSpecAssumption(
    projectId: string,
    itemId: string,
    index: number,
    input: SettleAssumptionInput,
    actor: Actor,
  ): Promise<QueueItem>;
  /**
   * Owner in the web app only. Closes a pending `spec` item with at least one settled question or
   * replaced assumption as
   * `replaced`, moves its work item back to `new` and starts a `shape` job with
   * `params: { workItemId, redraftOf: itemId }` and the given budget.
   */
  redraftSpec(projectId: string, itemId: string, input: { budgetUsd: number }, actor: Actor): Promise<{ item: QueueItem; job: Job }>;
  /**
   * Owner in the web app only, under the project's merge lock. For a pending `change` item with a
   * recorded conflict (`ChangePayload.conflict`, from a failed Accept or `readBranchState`): marks the item `replaced`
   * and sends the change back to `revise` with `sentBack.reason` "conflict", then starts the revise
   * task with what is left of the change's budget (or holds the change, saying why). The send-back
   * does not count towards `MAX_REVIEW_ROUNDS`. When the change has already used them all, the
   * item stays pending and the change's `escalated` says the conflicts must be resolved by hand.
   * Throws ShipyardError("conflict") for an item that is not pending or has no recorded conflict.
   */
  resolveChangeConflicts(projectId: string, itemId: string, actor: Actor): Promise<{ item: QueueItem; change: WorkChange; job?: Job }>;
  /**
   * Owner in the web app only, under the project's merge lock: "I resolved it by hand". For a
   * pending `change` item whose branch has commits the shipyard did not make, on GitHub or in the
   * change's worktree. A worktree behind the pull request's branch is fast-forwarded; one ahead of
   * it or diverged from it is refused, naming both commits. Refused (`conflict`, or `forbidden`
   * for a tier 0 path), with the change and the item left as they were, when the branch does not
   * contain the change's head, a file of the change has conflict markers, a path is at tier 0,
   * the worktree has uncommitted changes, or the change has used every review round and the limit
   * was already waived once. Otherwise records the commits in `handResolution`, marks the item
   * `replaced`, sets `next: "adopt"` and starts the adopt task, which runs the checks: passing,
   * the tip becomes the head and the change goes to the agent review, then back to a person;
   * failing, the head stays as it was and a new item shows the failing check.
   */
  resolvedByHand(projectId: string, itemId: string, actor: Actor): Promise<{ item: QueueItem; change: WorkChange; job?: Job }>;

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
  /** Per project id: pending review items, memory entries, and work items that are not done or dropped. */
  countsByProject(): Promise<Record<string, { pending: number; memory: number; work: number }>>;

  /** Newest first. */
  listWorkItems(projectId: string, filter?: { status?: WorkStatus }): Promise<WorkItem[]>;
  /** `autoStart`: an automatic start of this work item that is waiting for the project to be free. */
  getWorkItem(
    projectId: string,
    workItemId: string,
  ): Promise<{ item: WorkItem; spec?: WorkSpec; change?: WorkChange; autoStart?: PendingAutoStart; incidentReview?: IncidentReview }>;
  /**
   * Owner in the web app only. Starts the incident review of an incident (`isIncident`) that is not
   * done, dropped or already in review, without waiting for a change: anything in flight goes as
   * when the work item is dropped. Moves it to `incident-review` with an empty review. No MCP tool.
   */
  startIncidentReview(projectId: string, workItemId: string, actor: Actor): Promise<IncidentReview>;
  /** Owner in the web app only. Saves the owner's edits of a drafted review. No MCP tool. */
  editIncidentReview(projectId: string, workItemId: string, input: IncidentEdit, actor: Actor): Promise<IncidentReview>;
  /**
   * Owner in the web app only. Accepts a drafted review: writes one `incident` memory entry reviewed
   * by the owner, creates the actions at the indexes in `actions`, makes the work item `done` and
   * closes its issue. One yard commit. No MCP tool.
   */
  acceptIncidentReview(projectId: string, workItemId: string, input: { actions: number[] }, actor: Actor): Promise<IncidentReview>;
  /**
   * Owner in the web app only. Skips the review with a reason (logged), writes no memory, makes the
   * work item `done` and closes its issue. One yard commit. No MCP tool.
   */
  skipIncidentReview(projectId: string, workItemId: string, input: { reason: string }, actor: Actor): Promise<IncidentReview>;
  /** A human in the web app or an agent through MCP. */
  createWorkItem(projectId: string, input: CreateWorkItemInput, actor: Actor): Promise<WorkItem>;
  /**
   * Opens an issue in the project's GitHub repository (`repo.remote`), through the change host.
   * Needs a host that can open issues, a GitHub remote and `mode.access` "act". Logs `issue.created`.
   * `labels`: at most 10, each 1–50 characters after trimming, with no comma or line break.
   */
  createGithubIssue(projectId: string, input: { title: string; body: string; labels?: string[] }, actor: Actor): Promise<{ number: number; url: string }>;
  /**
   * The five chat actions on an existing issue of the project's GitHub repository. Each needs what
   * createGithubIssue needs (`conflict` without a writing host or a GitHub remote, `forbidden` in
   * observe mode), refuses a pull request's number with `invalid`, hides the project's secrets in
   * the text it sends, and logs `issue.commented`, `issue.edited`, `issue.labelled`, `issue.closed`
   * or `issue.reopened` with subject `<repo>#<number>`. No deletion.
   */
  commentGithubIssue(projectId: string, input: { number: number; body: string }, actor: Actor): Promise<GithubIssueChange>;
  /** Sets the title and/or body. When a work item came from the issue, `note` names it and its status. */
  editGithubIssue(projectId: string, input: { number: number; title?: string; body?: string }, actor: Actor): Promise<GithubIssueChange>;
  /**
   * Adds and removes labels (each checked as for createGithubIssue). Removing a label of the GitHub
   * signal's `excludeLabels` (default human-needed, any case) is `forbidden`: a person does it on GitHub.
   */
  labelGithubIssue(projectId: string, input: { number: number; add?: string[]; remove?: string[] }, actor: Actor): Promise<GithubIssueChange>;
  /** Closes an open issue with a reason, posting the comment first when given. */
  closeGithubIssue(projectId: string, input: { number: number; reason: IssueCloseReason; comment?: string }, actor: Actor): Promise<GithubIssueChange>;
  /** Reopens a closed issue, then posts the comment when given. */
  reopenGithubIssue(projectId: string, input: { number: number; comment?: string }, actor: Actor): Promise<GithubIssueChange>;
  /**
   * Reads the project's own GitHub repository (`repo.remote`) through the GitHub reader, for the
   * chat. Allowed in observe mode. Lists and text are capped (`GITHUB_READ_LIMITS`) and the
   * project's secrets hidden. Writes no activity entry and makes no yard commit.
   */
  readGithub(projectId: string, request: GithubReadRequest, actor: Actor): Promise<GithubReadResult>;
  /** The default-branch watch's records of the project's merges (`CiWatch`), oldest merge first. */
  listCiWatches(projectId: string): Promise<CiWatch[]>;
  /**
   * Owner in the web app only. Not allowed once the item is done. With `closeIssue`, the item's
   * linked issue (`linkedIssue`) is also closed as not planned; a failed close leaves the drop standing.
   */
  dropWorkItem(projectId: string, workItemId: string, input: { reason: string; closeIssue?: boolean }, actor: Actor): Promise<WorkItem>;
  /**
   * Owner only. Deletes the local branch of the work item's last failed build (`failedBuild`) and
   * clears the record. `conflict` when there is none.
   */
  removeFailedBuild(projectId: string, workItemId: string, actor: Actor): Promise<WorkItem>;
  /** Owner in the web app only. What restoring a `dropped` work item would give back (otherwise `conflict`). Reads only. */
  restorePreview(projectId: string, workItemId: string, actor: Actor): Promise<RestorePreview>;
  /**
   * Owner in the web app only. For a `dropped` work item (otherwise `conflict`): a spec the drop
   * rejected goes back to pending and the item to `spec-review`; otherwise `ready` with an accepted
   * spec, else `new`. Removes `dropReason`, logs `work.restored`. Starts nothing; a discarded change stays discarded.
   */
  restoreWorkItem(projectId: string, workItemId: string, actor: Actor): Promise<WorkItem>;
  /**
   * Owner in the web app only. For a `ready` work item (otherwise `conflict`): removes any build
   * waiting to start automatically, sets `specNeedsOwner`, moves it to `new`, logs `work.reshaped`
   * with the instructions and starts a `shape` job with `params: { workItemId, reshape: instructions }`.
   * The accepted spec stays in place until a new one is accepted.
   */
  reshapeWorkItem(
    projectId: string,
    workItemId: string,
    input: { instructions: string; budgetUsd: number },
    actor: Actor,
  ): Promise<{ item: WorkItem; job: Job }>;
  /**
   * Owner in the web app only. Shapes work items of the first read (see `firstReadJobId`) that are
   * still `new`, each with `budgetUsd`. Each starts now when the project has a free slot, otherwise
   * it waits in the project's pending list as an automatic start does. Refused (`invalid`) when a
   * listed item is not from the first read; `conflict` when one is no longer `new`.
   */
  shapeFirstRead(
    projectId: string,
    input: { workItemIds: string[]; budgetUsd: number },
    actor: Actor,
  ): Promise<{ started: Job[]; waiting: string[] }>;
  /**
   * Owner in the web app only. Reads a `github-issue` work item's issue again and updates its
   * title, intent, labels and stored images. Never changes its status, spec, change or jobs. Refused for a
   * closed issue, and for a work item that is done or dropped.
   */
  rereadIssue(projectId: string, workItemId: string, actor: Actor): Promise<IssueReread>;
  /** One stored image of a work item, by its file name in `item.images`. */
  getWorkImage(projectId: string, workItemId: string, file: string): Promise<{ data: Uint8Array; type: ImageType }>;
  /** One kept screenshot of a work item's change, by the job that took it and its file name in that job's `ProofSet`. */
  getProofImage(projectId: string, workItemId: string, jobId: string, file: string): Promise<{ data: Uint8Array; type: ImageType }>;

  /**
   * The unified diff of a `change` item, base to head. `available` is false once the branch is
   * gone and its commits can no longer be found (for example after a rejection).
   */
  getChangeDiff(projectId: string, itemId: string): Promise<{ diff: string; truncated: boolean; available: boolean }>;
  /** The same, by work item: available as soon as the change is built, before any review item exists. */
  getWorkChangeDiff(
    projectId: string,
    workItemId: string,
  ): Promise<{ diff: string; truncated: boolean; available: boolean }>;

  startJob(input: StartJobInput, actor: Actor): Promise<Job>;
  getJob(jobId: string): Promise<Job>;
  listJobs(filter?: { projectId?: string }): Promise<Job[]>;
  cancelJob(jobId: string, actor: Actor): Promise<Job>;
  /** Stops a map pass's policy chain while it is pending or due. Owner only, in the web app. */
  cancelChain(jobId: string, actor: Actor): Promise<Job>;
  /**
   * One page of a job's transcript, oldest line first. `limit` defaults to `DEFAULT_TRANSCRIPT_PAGE`
   * and is capped at `MAX_TRANSCRIPT_PAGE`. Owner only: not exposed through MCP.
   */
  getJobTranscript(jobId: string, options?: { offset?: number; limit?: number }): Promise<JobTranscript>;
  /**
   * The whole output of a job's failed command, `job.outputs[index]` (0 first). `not_found` for no such
   * entry; `available: false` once the retention limit removed its file. Owner only: not exposed through MCP.
   */
  getJobOutput(jobId: string, index: number): Promise<JobOutputText>;

  /**
   * Owner in the web app only. Starts one turn of the project's chat at once, whatever jobs the
   * project runs or has waiting, and returns it running; `onEvent` hears its progress, text and end.
   * Without `conversationId` the turn starts a new conversation and session; with it, the turn
   * resumes that conversation's newest session (`not_found` if it has no turn).
   * Refused with `conflict` while a turn of the project runs, in any conversation. Not exposed through MCP.
   */
  sendChat(projectId: string, message: string, actor: Actor, onEvent?: (event: ChatEvent) => void, conversationId?: string): Promise<ChatTurn>;
  /** The project's chat, oldest first: past chat jobs and turns, each with its `conversationId`. A running turn has its text so far as `reply`. */
  listChat(projectId: string): Promise<ChatTurn[]>;
  /** Owner in the web app only. Stops the running turn and returns it, cancelled, once it has ended. */
  cancelChat(projectId: string, actor: Actor): Promise<ChatTurn>;

  listActivity(filter?: ActivityFilter): Promise<Activity[]>;
  /** When the project's issues were last read, and with what result. Undefined before the first finished intake run. */
  getIntakeState(projectId: string): Promise<IntakeState | undefined>;

  /** The yard's guides, by id. None of the guide methods is exposed through MCP. */
  listGuides(): Promise<Guide[]>;
  getGuide(guideId: string): Promise<Guide>;
  /** The yard's `guide` items, newest first. They are not part of any project's queue. */
  listGuideItems(filter?: { status?: QueueStatus }): Promise<QueueItem[]>;
  getGuideItem(itemId: string): Promise<QueueItem>;
  /**
   * Owner in the web app only. Fetches the file at the commit (default: the latest that changed
   * it) and creates a pending `guide` item with the whole text. No guide exists until it is accepted.
   */
  addGuide(input: AddGuideInput, actor: Actor): Promise<QueueItem>;
  /**
   * Owner in the web app only. Looks up the latest commit that changed the guide's file. When it
   * differs from the pinned one, creates a `guide` item with the difference and both commits;
   * otherwise creates nothing. `message` says which, for a person.
   */
  checkGuideUpdate(guideId: string, actor: Actor): Promise<{ item?: QueueItem; message: string }>;
  /** Only the owner, in the web app, whatever the policy. Accepting stores the guide's text and commit. */
  decideGuideItem(itemId: string, input: { decision: "accept" | "reject"; note?: string }, actor: Actor): Promise<QueueItem>;
  /** Owner in the web app only. Removes the guide from the yard and from every project that used it. */
  removeGuide(guideId: string, actor: Actor): Promise<void>;
  /** Owner in the web app only. Sets which guides the project's agents use, per role, in order. */
  setProjectGuides(projectId: string, guides: ProjectGuides, actor: Actor): Promise<Project>;
  /** Owner in the web app only. The project's secrets, names and dates only, never values. Not exposed through MCP. */
  listSecrets(projectId: string, actor: Actor): Promise<ProjectSecret[]>;
  /**
   * Owner in the web app only, with the project's sandbox on. Adds a secret, or with `replace` replaces
   * the value of one that exists. Refuses an invalid or reserved name, a name already in use (without
   * `replace`), a value outside `SECRET_LIMITS` and a secret over the per-project limit. Logs
   * `project.secret-added` or `-replaced` with the name only and commits. Not exposed through MCP.
   */
  setSecret(projectId: string, input: { name: string; value: string; replace?: boolean }, actor: Actor): Promise<ProjectSecret>;
  /** Owner in the web app only. Removes a secret, logs `project.secret-removed` with its name and commits. */
  removeSecret(projectId: string, name: string, actor: Actor): Promise<void>;

  /** The shipyard-wide settings in `shipyard.yaml`. A missing file means no hosts. Not exposed through MCP. */
  getShipyardSettings(): Promise<ShipyardSettings>;
  /**
   * Owner in the web app only. Replaces the shipyard's hosts, which every project's agents get
   * before the project's own. Writes `shipyard.yaml`, logs `shipyard.hosts-updated` with the hosts
   * added and removed, and commits; nothing when nothing changed. Not exposed through MCP.
   */
  setShipyardHosts(domains: string[], actor: Actor): Promise<ShipyardSettings>;
  /**
   * Owner in the web app only. Replaces the skills workers get, per role. Each entry needs a name,
   * a source and at least one known role; two entries may not share a name and a role, nor a name
   * and a source. Writes `shipyard.yaml`, logs `shipyard.skills-updated` and commits; nothing when
   * nothing changed. Not exposed through MCP.
   */
  setShipyardSkills(skills: EnabledSkill[], actor: Actor): Promise<ShipyardSettings>;
  /** Owner in the web app only. The Claude skills installed on the machine. Not exposed through MCP. */
  listInstalledSkills(actor: Actor): Promise<InstalledSkill[]>;
}
