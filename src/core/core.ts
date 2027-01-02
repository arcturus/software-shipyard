/**
 * The core: every rule of the shipyard. The web API and the MCP layer call
 * this and hold no logic of their own.
 */
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { checkIncidentActions, incidentMemoryBody, withDraft, withEdit } from "./incident.js";
import { classifyPaths, governingTier, matchArea, tierZeroDetail } from "./paths.js";
import { copySkill, findSkills, hashSkill, skillBody } from "./skills.js";
import { Yard, trimEnd } from "./store.js";
import {
  SAFE_ID,
  type StoredBudgetPayload,
  checkReview,
  checkBuild,
  checkAutomation,
  checkConcurrency,
  isRecheckDays,
  isScheduleInterval,
  checkSchedule,
  SECRET_NAME,
  RESERVED_SECRET_PREFIX,
  RESERVED_SECRET_NAMES,
  checkSandbox,
  bugSignalSettings,
  checkDomains,
  checkSkills,
  checkChecks,
  checkAreaPayload,
  checkAreaPaths,
  areaChangeOf,
  planAreaChange,
  checkBudgetPayload,
  checkSpecPayload,
  checkCardShape,
  checkWords,
  checkCardLimits,
  checkSpecLimits,
  checkIssueImages,
  checkWorkSource,
  checkRepo,
  checkPeople,
  checkSignals,
  checkMode,
  checkMemoryKind,
  memoryChangeOf,
  isText,
  clean,
} from "./validate.js";
import {
  allTier1,
  tier1BesidesUnmapped,
  submitReasons,
  checksReason,
  outsideCommitsReason,
  sinceSubmit,
  withReason,
  whoAccepts,
  oneLine,
  proofIssueComment,
  proofPrComment,
  pullRequestBody,
  PR_TEXT_HEADING,
  ESCALATED_PREFIX,
  OUTSIDE_PREFIX,
  itemLink,
  cardMarkdown,
  skippedChecks,
  requiredAttention,
  changeCard,
  accountsBody,
  reviewComment,
  describe,
  acceptedOnRedLine,
} from "./cards.js";
import { classifyRun, groupPatterns, prFlaky, redRunDetail, runCancelled, runPassed, runSource, signatureOf, watchedRuns } from "./ci-watch.js";
import { actionsRunId } from "../host/github.js";
import {
  isCommit,
  firstLine,
  errorText,
  checkGuideRepo,
  checkGuidePath,
  checkGuideRole,
  checkGuideCommit,
  checkGuidePayload,
  cleanGuides,
  sameFile,
  guideTitle,
  shortSha,
  githubFileUrl,
  guideSourceError,
  codeFence,
  textDiff,
} from "./guides.js";
import {
  IMAGE_EXTENSIONS,
  PROOF_ROOT,
  NO_PROOF_SANDBOX,
  NO_PROOF_SOCKETS,
  NO_PROOF_FOLDER,
  readProof,
} from "./proof.js";
import { chatInstructions } from "../jobs/chat.js";
import { SANDBOX_HOME_ROOT } from "../worker/sandbox.js";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import {
  BudgetStop,
  WorkerError,
  BUG_SIGNAL_DEFAULTS,
  bugWeight,
  INCIDENT_LIMITATION,
  isIncident,
  linkedIssue,
  CHANGE_TASKS,
  DEFAULT_KNOWLEDGE_AREAS,
  DEFAULT_TRANSCRIPT_PAGE,
  GUIDE_ROLES,
  MAX_ALWAYS_SKILL_CHARS,
  MAX_CONCURRENCY,
  MAX_GUIDE_CHARS,
  MAX_REVIEW_ROUNDS,
  MAX_TRANSCRIPT_PAGE,
  TRANSCRIPT_KEEP,
  DEFAULT_EXCLUDE_LABELS,
  ISSUE_CLOSE_REASONS,
  MEMORY_KINDS,
  MIN_CONCURRENCY,
  WORK_STATUSES,
  OWNER_ONLY_KINDS,
  POLICY_KINDS,
  RESTRICTIVENESS,
  REVIEW_KINDS,
  SKILLS_PLUGIN,
  SKILL_ROLES,
  SECRET_LIMITS,
  NoAttachError,
  redactSecrets,
  ChecksFailedError,
  type JobOutputText,
  ShipyardError,
  TEXT_LIMITS,
  TooLongError,
  UNMAPPED_FILES_LIMIT,
  AREA_PREVIEW_LIMIT,
  assumptionQuestion,
  changeTier,
  firstReadJobId,
  guideRoleOf,
  isLoosening,
  startingTierAreaIds,
  overrunExcess,
  reviewPassed,
  roundsUsed,
  scheduleOffset,
  specAssumptions,
  specQuestions,
  type Activity,
  type ActivityFilter,
  type IntakeState,
  type RecheckAreasSchedule,
  type RecheckAreasState,
  type Actor,
  type AddGuideInput,
  type AreaChange,
  type AreaFileChange,
  type AreaPreview,
  type AutomationSetting,
  type BranchState,
  type ChangeAccount,
  type ChangeConflict,
  type ChangeHost,
  type ChangePayload,
  type ChangedFile,
  type CheckResult,
  type CheckoutUpdate,
  type ChatEvent,
  type ChatTurn,
  type CodeArea,
  type CreateProjectInput,
  type CreateWorkItemInput,
  type DecideInput,
  type DecisionCardInput,
  type EnabledSkill,
  type Guide,
  type GuidePayload,
  type GuideRole,
  type GuideSource,
  GITHUB_READ_LIMITS,
  GITHUB_RUN_STATUSES,
  type GithubReadData,
  type GithubReader,
  type GithubRun,
  type GithubRunDetail,
  type WorkSource,
  type GithubReadRequest,
  type GithubReadResult,
  type GithubIssueChange,
  type IssueCloseReason,
  type GithubCheck,
  type GithubChecksState,
  type GuideVersion,
  type HandResolution,
  type ImageType,
  type IncidentAction,
  type IncidentDraft,
  type IncidentEdit,
  type IncidentReview,
  type InstalledSkill,
  type IssueFields,
  type IssueImages,
  type IssueReader,
  type IssueReread,
  type IssueSnapshot,
  type Job,
  type JobContext,
  type JobHandler,
  type JobStatus,
  type JobTranscript,
  type JobType,
  type KnowledgeArea,
  type KnowledgeKind,
  type KnowledgeTier,
  type KeptBranch,
  type LengthOverrun,
  type MemoryEntry,
  type MemoryKind,
  type OutsideCommit,
  type PendingAutoStart,
  type Permission,
  type PolicyChain,
  type Policy,
  type UnmappedFiles,
  type Project,
  type ProjectGuides,
  type ProjectSecret,
  type ProposeInput,
  type QueueItem,
  type QueueStatus,
  type RestorePreview,
  type ReviewInput,
  type ReviewKind,
  type ReviewRound,
  type ScheduleSettings,
  type SentBack,
  type SettleAssumptionInput,
  type SettleQuestionInput,
  type ShipyardSettings,
  type Signal,
  type ShipyardCore,
  type SkippedImage,
  type SkillRole,
  type StagedImage,
  type ProofInput,
  type ProofSet,
  type StagedProof,
  type StagedSkillRecord,
  type StagedSkills,
  type SpecAssumptionRecord,
  type SpecPayload,
  type SpecQuestion,
  type StartJobInput,
  type SubmitOptions,
  type Tier,
  type BugEvidence,
  type AcceptedOnRed,
  type AutomationSettings,
  type CiWatch,
  type WatchedRun,
  FLAKY_REPEATS_DEFAULT,
  type TierPayload,
  type TierReason,
  type TranscriptLine,
  type UpdateProjectInput,
  type WorkChange,
  type WorkImage,
  type WorkItem,
  type WorkSpec,
  type WorkStatus,
  type Worker,
  type Workspace,
  type WorkspaceChange,
} from "./types.js";

export { proofIssueComment, PROOF_SECRETS_SENTENCE, proofPrComment, pullRequestBody } from "./cards.js";
export { PROOF_ROOT, NO_PROOF_SANDBOX, NO_PROOF_SOCKETS, readProof } from "./proof.js";
export { githubFileUrl, textDiff } from "./guides.js";

export interface CoreOptions {
  yardPath: string;
  worker: Worker;
  handlers: JobHandler[];
  /** Where pull requests live. Without one, changes have no pull request and merge locally. */
  changeHost?: ChangeHost;
  /**
   * The address the owner opens the shipyard's web app at, for links in pull requests. Without
   * one, a pull request names the item's path in the web app instead of linking to it.
   */
  publicUrl?: string;
  /** Where guides are read from. Read-only. Without one, guides cannot be added or checked for updates. */
  guideSource?: GuideSource;
  /** Where a work item's GitHub issue is read again from. Read-only. Without one, issues cannot be reread. */
  issueSource?: IssueReader;
  /** Where the chat reads the project's pull requests, CI runs, issues and commits. Read-only. Without one, it cannot. */
  githubReader?: GithubReader;
  /**
   * Absolute folder the shipyard clones projects into, as `<checkoutsRoot>/<id>`, when a project
   * has a remote and no `repo.path`. Must be outside the yard. Without one, nothing is cloned.
   */
  checkoutsRoot?: string;
  /** Runs git for cloning and updating checkouts. For tests; the default runs the real git. */
  git?: GitExecutor;
  /** For tests. */
  now?: () => Date;
  /** Where installed Claude skills are found. For tests; the default is `~/.claude`. */
  claudeDir?: string;
  /**
   * Makes the tools a chat turn may call: an MCP server scoped to the one project, given to the
   * worker as `WorkerTask.tools`. Called once per turn. Without it a turn has no tools. The core
   * does not know the MCP layer; the process entry point supplies this.
   */
  chatTools?: (core: ShipyardCore, projectId: string) => McpServer;
}

/** The name a chat turn's tool server is mounted under, apart from the worker's own `shipyard` server. */
const CHAT_TOOL_SERVER = "project";

/** Runs git with `args`, in `cwd` when given. Resolves with stdout; rejects with git's message. */
export type GitExecutor = (args: string[], options?: { cwd?: string; timeoutMs?: number }) => Promise<string>;

/** How long a clone may take before it is stopped. */
const CLONE_TIMEOUT_MS = 30 * 60_000;
/** How long a fetch or local git step of a checkout update may take. */
const CHECKOUT_GIT_TIMEOUT_MS = 10 * 60_000;
/** No prompts, no hooks: the shipyard runs git unattended. */
const UNATTENDED_GIT = ["-c", "core.hooksPath=/dev/null"];

const defaultGit: GitExecutor = (args, options) =>
  new Promise((resolve, reject) => {
    execFile(
      "git",
      args,
      {
        ...(options?.cwd ? { cwd: options.cwd } : {}),
        ...(options?.timeoutMs ? { timeout: options.timeoutMs } : {}),
        maxBuffer: 64 * 1024 * 1024,
        env: {
          ...process.env,
          GIT_TERMINAL_PROMPT: "0",
          GCM_INTERACTIVE: "never",
          GIT_SSH_COMMAND: process.env.GIT_SSH_COMMAND ?? "ssh -o BatchMode=yes",
        },
      },
      (error, stdout, stderr) => {
        if (error) reject(new Error(`${stderr || stdout || error.message}`.trim()));
        else resolve(stdout);
      },
    );
  });

export type TierTarget = TierPayload["target"];

const PROJECT_ID = /^[a-z0-9][a-z0-9-]{1,40}$/;
const TERMINAL: readonly JobStatus[] = ["succeeded", "failed", "stopped-budget", "cancelled"];
const DEFAULT_ACTIVITY_LIMIT = 200;

type QueueMeta = Omit<QueueItem, "body">;
type MemoryMeta = Omit<MemoryEntry, "body">;
type WorkMeta = Omit<WorkItem, "intent">;
type CiWatchSource = Extract<WorkSource, { type: "ci-watch" }>;
type SpecMeta = Omit<WorkSpec, "body">;
/** A job request after validation: the budget is always a number. */
type CheckedJobInput = { projectId: string; type: JobType; budgetUsd: number; params?: Record<string, unknown> };

/** Work item states in which the work is authorised or further along; no new spec may be proposed. */
const SPEC_CLOSED: readonly WorkStatus[] = ["ready", "building", "in-review", "change-review", "done"];
/** The jobs a change goes through, build included. */
const CHAIN_TYPES: readonly JobType[] = ["build", ...CHANGE_TASKS];
/** With less than this left of a change's budget, no worker task is started. */
const MIN_TASK_BUDGET = 0.1;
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
/** The area automatic mapping puts new files in when no area covers them. */
const NO_MAPPED_AREA = "no-mapped";
/** Who starts a job when an automation setting does, not a person. */
const AUTOMATION_ACTOR: Actor = { kind: "system", id: "automation", via: "job" };
/** Who proposes the bug signal's `tier` and `hotspot` items. Marks a `tier` item as the bug signal's. */
const BUG_SIGNAL_ACTOR: Actor = { kind: "system", id: "bug-signal", via: "job" };
/** Who records the default-branch watch's runs and proposes its hotspots and work items. */
const CI_WATCH_ACTOR: Actor = { kind: "system", id: "ci-watch", via: "job" };
/** The code area that takes the hotspots of flaky CI patterns. The owner creates it; the watch never does. */
const CI_WATCH_AREA = "run";
/**
 * The label a work item's issue carries for each status. The others carry none: a merge closes
 * the issue through "Closes #N", which GitHub already shows.
 */
export const STATUS_LABELS: Partial<Record<WorkStatus, string>> = {
  shaping: "shipyard:shaping",
  "spec-review": "shipyard:spec-review",
  ready: "shipyard:ready",
  building: "shipyard:building",
  "in-review": "shipyard:reviewing",
  "change-review": "shipyard:awaiting-review",
};
/** How long after a merge the watch waits for its runs to appear and finish before it stops reading. */
const CI_WATCH_LIMIT_MS = 3 * 60 * 60_000;
/** How many runs of the default branch one watch tick lists, newest first. */
const CI_WATCH_RUNS = 30;
const DAY_MS = 24 * 60 * 60 * 1000;
/** Who starts a job when a project's schedule does, not a person. */
const SCHEDULER_ACTOR: Actor = { kind: "system", id: "scheduler", via: "job" };
/** How often the schedule's timer looks for projects whose turn has come. Turns fall on whole minutes. */
const SCHEDULE_TICK_MS = 60_000;
/** After a push, how long GitHub may take to report a check before a pull request counts as having none. */
const GITHUB_CHECKS_GRACE_MS = 2 * 60_000;
/** How long after a push a merge waits for the checks on GitHub to finish before a person is asked. */
const GITHUB_CHECKS_LIMIT_MS = 30 * 60_000;
/** How the activity log names each setting. */
const AUTOMATION_LABELS: Record<AutomationSetting, string> = {
  buildOnSpecAccepted: "Build when a spec is accepted",
  shapeOnArrival: "Shape new work items as they arrive",
  acceptTier1Specs: "Accept specs that stay in tier 1 areas",
  assumeInTier1: "Let the shaping agent record assumptions",
  learnAfterMerge: "Learn from answers after a merge",
};
/**
 * The policy a yard-level item is judged by. It has no areas, so only the kind's fixed tier counts:
 * a `guide` item is an owner-only kind, at tier 3.
 */
const YARD_POLICY: Policy = { projectId: "", codeAreas: [], knowledgeAreas: [], updatedAt: "" };
/** What the core remembers about a build's workspace while it exists. */
/** `from` is the branch the build started from: the change is merged back into that one. */
type BuildRecord = { branch: string; baseCommit: string; path: string; from?: string };

export class Core implements ShipyardCore {
  private readonly yard: Yard;
  private readonly worker: Worker;
  private readonly handlers: Map<string, JobHandler>;
  private readonly now: () => Date;
  private readonly active = new Map<string, { job: Job; controller: AbortController }>();
  /** The `job.started` line of each running job whose record waits for its end (`deferRecord`), by job id. */
  private readonly heldStarts = new Map<string, Activity>();
  /** Jobs that ended leaving no record: their file is gone and must not be written again. */
  private readonly unrecorded = new Set<string>();
  /** Each scheduled job's run, from `schedule` until it has ended. `shutdown` waits for them. */
  private readonly running = new Set<Promise<void>>();
  /** The running chat turn of each project, by project id: one at a time per project, whatever its conversation. */
  private readonly chats = new Map<string, { turn: ChatTurn; controller: AbortController; ended: Promise<ChatTurn> }>();
  private readonly changeHost: ChangeHost | undefined;
  /** The last status-label call of each work item, by `project/work` id, so the next one waits for it. */
  private readonly labelChains = new Map<string, Promise<void>>();
  private readonly publicUrl: string | undefined;
  private readonly guideSource: GuideSource | undefined;
  private readonly issueSource: IssueReader | undefined;
  private readonly githubReader: GithubReader | undefined;
  /** Build jobs that submitted a change in this process, so their cost and the chain go to that change. */
  private readonly submitted = new Set<string>();
  /** One merge at a time per project: the tail of each project's chain of merges. */
  private readonly mergeLocks = new Map<string, Promise<void>>();
  /** The schedule's one timer, while the core is running. Cleared by `shutdown`. */
  private scheduleTimer: NodeJS.Timeout | undefined;
  /** The last minute (since 1970-01-01 UTC) the schedule has looked at. */
  private scheduleMinute = 0;
  /** Ticks run one after another; this is the tail of that chain. It never rejects. */
  private scheduleChain: Promise<void> = Promise.resolve();
  private readonly checkoutsRoot: string | undefined;
  private readonly git: GitExecutor;
  /** Project ids whose clone is under way in this process, so two creations cannot race for one folder. */
  private readonly cloning = new Set<string>();
  /** Where installed Claude skills are found (`CoreOptions.claudeDir`). */
  private readonly claudeDir: string;
  private readonly chatTools: CoreOptions["chatTools"];

  constructor(options: CoreOptions) {
    this.yard = new Yard(options.yardPath);
    this.worker = options.worker;
    this.handlers = new Map(options.handlers.map((handler) => [handler.type, handler]));
    this.now = options.now ?? (() => new Date());
    this.changeHost = options.changeHost;
    this.publicUrl = isText(options.publicUrl) ? options.publicUrl.trim().replace(/\/+$/, "") : undefined;
    this.guideSource = options.guideSource;
    this.issueSource = options.issueSource;
    this.githubReader = options.githubReader;
    this.git = options.git ?? defaultGit;
    this.claudeDir = options.claudeDir ?? path.join(os.homedir(), ".claude");
    this.chatTools = options.chatTools;
    if (options.checkoutsRoot !== undefined) {
      const root = path.resolve(options.checkoutsRoot);
      const yard = path.resolve(options.yardPath);
      // A checkout inside the yard would be committed to it by `git add -A`.
      if (root === yard || root.startsWith(yard + path.sep)) {
        throw new ShipyardError("invalid", `The checkouts folder ${root} must be outside the yard (${yard}).`);
      }
      this.checkoutsRoot = root;
    }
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
          if ((job.type === "intake" || job.type === "recheck-areas") && job.startedBy.kind === "system" && job.startedBy.id === SCHEDULER_ACTOR.id) {
            // A scheduled intake or area recheck holds back its start line until it ends; the restart ended it.
            const start: Activity = clean({
              at: job.createdAt,
              actor: job.startedBy,
              projectId: job.projectId,
              action: "job.started",
              subject: job.id,
              ref: { type: "job" as const, id: job.id },
              detail: `${job.budgetUsd > 0 ? `${job.type}, budget $${job.budgetUsd}` : `${job.type}, no cost`}, started by the schedule`,
            });
            this.yard.appendLine(JSON.stringify(start), "activity.jsonl");
          }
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
          if ((CHANGE_TASKS as readonly string[]).includes(job.type)) {
            // The task did not finish: its cost counts, and it stays next so it can be started again.
            try {
              const workItemId = job.params?.workItemId;
              const change = typeof workItemId === "string" ? this.changeOf(job.projectId, workItemId) : undefined;
              if (change && change.next !== null) {
                if (job.spentUsd > 0) change.spentUsd = Math.round((change.spentUsd + job.spentUsd) * 1e6) / 1e6;
                change.held = `The ${job.type} task was interrupted by a restart. Next: ${change.next}.`;
                this.saveChange(job.projectId, change);
              }
            } catch (error) {
              console.warn(`shipyard: could not mark the change of job ${job.id} as held: ${errorText(error)}`);
            }
          }
        }
        await this.yard.commit(`job.failed ${interrupted.length} interrupted by restart`);
      });
    }
    // A turn that was running has no process left to finish it.
    for (const file of this.yard.list(".state", "chat")) {
      if (!file.endsWith(".jsonl")) continue;
      for (const turn of this.storedTurns(file.slice(0, -6))) {
        if (turn.status === "running") this.saveTurn({ ...turn, status: "failed", error: "The server restarted", finishedAt: this.iso() });
      }
    }
    // A policy chain that was due when the server stopped starts once its project is free.
    for (const file of this.yard.list(".state", "chains")) {
      if (file.endsWith(".json")) await this.startPending(file.slice(0, -5));
    }
    this.startScheduleTimer();
  }

  /**
   * Stops the schedule: clears its timer and waits for a turn under way to finish, so no
   * scheduled job starts afterwards. Then waits, without cancelling anything, until every
   * running job (and any task its chain starts), every chat turn and the yard's queue of
   * writes have settled, so nothing writes in the yard once it resolves.
   */
  async shutdown(): Promise<void> {
    if (this.scheduleTimer !== undefined) {
      clearInterval(this.scheduleTimer);
      this.scheduleTimer = undefined;
    }
    await this.scheduleChain;
    // A job that ends can start the next task of its chain, and both write through the yard's queue: loop until all are quiet.
    for (;;) {
      const pending = [...this.running, ...[...this.chats.values()].map((chat) => chat.ended)];
      if (pending.length > 0) {
        await Promise.allSettled(pending);
        continue;
      }
      const writes = this.yard.idle();
      await writes;
      if (this.running.size === 0 && this.chats.size === 0 && writes === this.yard.idle()) return;
    }
  }

  // --------------------------------------------------------------- schedule

  private startScheduleTimer(): void {
    if (this.scheduleTimer !== undefined) return;
    // Turns from the current minute on: the minute the core starts in is not looked at again.
    this.scheduleMinute = minuteOf(this.now());
    this.scheduleTimer = setInterval(() => {
      this.scheduleChain = this.scheduleChain
        .then(() => this.runScheduledTurns())
        .catch((error: unknown) => console.warn(`shipyard: the schedule could not run: ${errorText(error)}`));
    }, SCHEDULE_TICK_MS);
    // The timer alone must not keep the process alive.
    this.scheduleTimer.unref?.();
  }

  /**
   * Starts `intake` for every project whose turn fell in a minute since the last tick, and runs the
   * scheduled default-branch watch of every project whose `schedule.watch` turn fell, and starts
   * `recheck-areas` for every project whose `schedule.recheckAreas` turn fell. Turns missed while a
   * tick was late still count, but a project gets at most one start of each per tick.
   */
  private async runScheduledTurns(): Promise<void> {
    if (this.scheduleTimer === undefined) return;
    const minute = minuteOf(this.now());
    const from = this.scheduleMinute;
    if (minute <= from) return;
    this.scheduleMinute = minute;
    const watchTurns: { project: Project; everyMinutes: number }[] = [];
    const recheckTurns: { project: Project; setting: RecheckAreasSchedule }[] = [];
    for (const project of await this.listProjects()) {
      const recheck = project.schedule?.recheckAreas;
      if (recheck?.enabled === true && isRecheckDays(recheck.everyDays) && turnBetween(project.id, recheck.everyDays * DAY_MINUTES, from, minute)) {
        recheckTurns.push({ project, setting: recheck });
      }
      const watch = project.schedule?.watch;
      // Read only while the watch automation is on; the stored setting is kept either way.
      if (watch?.enabled === true && isScheduleInterval(watch.everyMinutes) && project.automation?.watchDefaultBranch === true) {
        if (turnBetween(project.id, watch.everyMinutes, from, minute)) watchTurns.push({ project, everyMinutes: watch.everyMinutes });
      }
      const intake = project.schedule?.intake;
      // A project without a schedule, or with a damaged one, never gets a scheduled job.
      if (!intake || intake.enabled !== true || !isScheduleInterval(intake.everyMinutes)) continue;
      if (!turnBetween(project.id, intake.everyMinutes, from, minute)) continue;
      await this.startScheduledIntake(project.id, intake.everyMinutes);
    }
    await this.recheckGithubChecks();
    await this.recheckMergeRuns();
    for (const turn of watchTurns) await this.scheduledWatch(turn.project, turn.everyMinutes);
    for (const turn of recheckTurns) await this.startScheduledRecheck(turn.project, turn.setting);
  }

  /**
   * A `schedule.recheckAreas` turn. Skipped, with `schedule.skipped`, while an area item of an earlier
   * `recheck-areas` job is pending or the project is busy; skipped in the server log only when the
   * checkout's HEAD is the commit the last successful run checked. Otherwise starts the job with its
   * record held back, so a run that finds nothing leaves none. Never throws.
   */
  private async startScheduledRecheck(project: Project, setting: RecheckAreasSchedule): Promise<void> {
    const projectId = project.id;
    const label = `schedule.recheckAreas, every ${setting.everyDays} day${setting.everyDays === 1 ? "" : "s"}`;
    const skip = async (reason: string): Promise<void> => {
      this.record({
        actor: SCHEDULER_ACTOR,
        projectId,
        action: "schedule.skipped",
        subject: projectId,
        ref: { type: "project", id: projectId },
        detail: `recheck-areas was not started (${label}): ${reason}`,
      });
      await this.yard.commit(`schedule.skipped ${projectId} recheck-areas`);
    };
    try {
      const undecided = this.undecidedRecheckProposals(projectId);
      if (undecided.length > 0) {
        await this.yard.exclusive(() => skip(`proposals from the previous run are undecided: ${undecided.join(", ")}`));
        return;
      }
      const head = await this.checkoutHead(project);
      const last = this.readRecheckStates()[projectId]?.commit;
      if (head !== undefined && head === last) {
        // In the server log only: a turn with nothing new to check leaves no activity line or commit.
        console.info(`shipyard: the area recheck of ${projectId} skipped its turn (${label}): no new commit since ${head.slice(0, 12)}`);
        return;
      }
      const start = await this.yard.exclusive(async (): Promise<{ job: Job; project: Project; handler: JobHandler } | undefined> => {
        if (this.scheduleTimer === undefined) return undefined;
        const problem = this.slotProblem(projectId, { type: "recheck-areas" });
        if (problem) {
          await skip(problem);
          return undefined;
        }
        const checked = this.checkJobInput({ projectId, type: "recheck-areas", budgetUsd: setting.budgetUsd });
        const job = await this.createJob(checked.project, checked.input, SCHEDULER_ACTOR, { detail: `started by the schedule (${label})`, deferRecord: true });
        return { job, project: checked.project, handler: checked.handler };
      });
      if (start) this.schedule(start.job, start.project, start.handler);
    } catch (error) {
      try {
        await this.yard.exclusive(() => skip(errorText(error)));
      } catch (recordError) {
        console.warn(`shipyard: could not log a skipped scheduled area recheck of ${projectId}: ${errorText(recordError)}`);
      }
    }
  }

  /** Area items proposed by a `recheck-areas` job that still wait for the owner. */
  private undecidedRecheckProposals(projectId: string): string[] {
    return this.allItems(projectId)
      .filter((item) => item.kind === "area" && item.status === "pending" && item.jobId !== undefined && item.proposedBy.kind === "system" && item.proposedBy.id === "recheck-areas")
      .map((item) => `area item ${item.id}`);
  }

  /** The commit at the checkout's HEAD, or undefined without a git checkout. */
  private async checkoutHead(project: Project): Promise<string | undefined> {
    const repoPath = project.repo.path;
    if (!repoPath || !path.isAbsolute(repoPath) || !isGitCheckout(repoPath)) return undefined;
    try {
      return (await this.git([...UNATTENDED_GIT, "rev-parse", "HEAD"], { cwd: repoPath, timeoutMs: CHECKOUT_GIT_TIMEOUT_MS })).trim() || undefined;
    } catch {
      return undefined;
    }
  }

  /**
   * Starts `merge` again for changes whose merge waits for checks on GitHub, one per project and
   * only when the project has no job running, so it never runs beside another job. Never throws.
   */
  private async recheckGithubChecks(): Promise<void> {
    const starts: { job: Job; project: Project; handler: JobHandler }[] = [];
    try {
      await this.yard.exclusive(async () => {
        if (this.scheduleTimer === undefined) return;
        for (const project of await this.listProjects()) {
          if (project.mode.access !== "act" || this.projectBusy(project.id)) continue;
          for (const work of this.allWork(project.id)) {
            const change = work.status === "in-review" ? this.changeOf(project.id, work.id) : undefined;
            if (change?.next !== "merge" || !change.githubChecks?.waitingSince || change.held !== undefined) continue;
            try {
              const checked = this.checkJobInput({ projectId: project.id, type: "merge", params: { workItemId: work.id } });
              const job = await this.createJob(checked.project, checked.input, SCHEDULER_ACTOR, {
                manual: false,
                detail: "started again to read the checks on GitHub",
              });
              starts.push({ job, project: checked.project, handler: checked.handler });
            } catch (error) {
              console.warn(`shipyard: could not start the merge of ${work.id} again: ${errorText(error)}`);
            }
            break;
          }
        }
      });
    } catch (error) {
      console.warn(`shipyard: could not look for changes waiting for checks on GitHub: ${errorText(error)}`);
    }
    for (const start of starts) this.schedule(start.job, start.project, start.handler);
  }

  /** A scheduled turn: starts `intake`, or, when the project is busy, skips the turn and logs it. Never throws. */
  private async startScheduledIntake(projectId: string, everyMinutes: number): Promise<void> {
    const ref = { type: "project" as const, id: projectId };
    const skip = async (reason: string): Promise<void> => {
      this.record({
        actor: SCHEDULER_ACTOR,
        projectId,
        action: "schedule.skipped",
        subject: projectId,
        ref,
        detail: `intake was not started (schedule.intake, every ${everyMinutes} minutes): ${reason}`,
      });
      await this.yard.commit(`schedule.skipped ${projectId} intake`);
    };
    try {
      const start = await this.yard.exclusive(async (): Promise<{ job: Job; project: Project; handler: JobHandler } | undefined> => {
        // Shut down while waiting for the lock: start nothing.
        if (this.scheduleTimer === undefined) return undefined;
        const problem = this.slotProblem(projectId, { type: "intake" });
        if (problem) {
          await skip(problem);
          return undefined;
        }
        const checked = this.checkJobInput({ projectId, type: "intake" });
        // Its record is held back: a run that finds nothing leaves none.
        const job = await this.createJob(checked.project, checked.input, SCHEDULER_ACTOR, {
          detail: `started by the schedule (schedule.intake, every ${everyMinutes} minutes)`,
          deferRecord: true,
        });
        return { job, project: checked.project, handler: checked.handler };
      });
      if (start) this.schedule(start.job, start.project, start.handler);
    } catch (error) {
      try {
        await this.yard.exclusive(() => skip(errorText(error)));
      } catch (recordError) {
        console.warn(`shipyard: could not log a skipped scheduled intake of ${projectId}: ${errorText(recordError)}`);
      }
    }
  }

  // --------------------------------------------------------------- projects

  async listProjects(): Promise<Project[]> {
    return this.yard
      .list("projects")
      .filter((id) => this.yard.exists("projects", id, "project.yaml"))
      .map((id) => this.yard.readYaml<Project>("projects", id, "project.yaml"));
  }

  /** The folders no `sandbox.writePaths` entry may overlap: the yard (with `.state/worktrees`), the checkouts folder and every project's checkout. */
  private async sandboxWriteRefused(): Promise<string[]> {
    const checkouts = (await this.listProjects()).flatMap((project) => (project.repo.path ? [project.repo.path] : []));
    return [...new Set([this.yard.root, ...(this.checkoutsRoot ? [this.checkoutsRoot] : []), ...checkouts])];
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
    // Only the owner, in the web app, can let agents write to a project, or set the commands a build runs.
    const isOwnerOnWeb = actor.kind === "human" && actor.via === "web";
    if (input.automation !== undefined && !isOwnerOnWeb) {
      throw new ShipyardError("forbidden", "Only the owner can choose what runs by itself, in the web app.");
    }
    if (input.build !== undefined && !isOwnerOnWeb) {
      throw new ShipyardError("forbidden", "Only the owner can set setup and check commands, in the web app.");
    }
    if (signals.some((signal) => signal.trustedAuthors !== undefined) && !isOwnerOnWeb) {
      throw new ShipyardError("forbidden", "Only the owner can choose trusted authors, in the web app.");
    }
    const build = input.build !== undefined ? checkBuild(input.build) : undefined;
    const automation = input.automation !== undefined ? checkAutomation(input.automation) : undefined;
    const mode = checkMode({
      storage: input.mode?.storage ?? "overlay",
      access: isOwnerOnWeb ? (input.mode?.access ?? "observe") : "observe",
    });

    if (this.yard.exists("projects", input.id)) {
      throw new ShipyardError("conflict", `A project with id "${input.id}" already exists.`);
    }
    const cloned = await this.cloneFor(input.id, repo);
    if (cloned) repo.path = cloned;

    const created = this.yard.exclusive(async () => {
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
        ...(build ? { build } : {}),
        ...(automation ? { automation } : {}),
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
      this.recordTrustedAuthors(project.id, [], signals, actor);
      await this.yard.commit(`project.created ${project.id} by ${describe(actor)}`);
      return project;
    });
    try {
      return await created;
    } catch (error) {
      // The project was not saved: the clone made for it goes too.
      if (cloned) fs.rmSync(cloned, { recursive: true, force: true });
      throw error;
    }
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
    const automation = input.automation !== undefined ? checkAutomation(input.automation) : undefined;
    const concurrency = input.concurrency !== undefined ? checkConcurrency(input.concurrency) : undefined;
    const schedule = input.schedule !== undefined ? checkSchedule(input.schedule) : undefined;
    const sandbox = input.sandbox !== undefined ? checkSandbox(input.sandbox, this.yard.root, await this.sandboxWriteRefused()) : undefined;
    if (input.gettingStartedHidden !== undefined && typeof input.gettingStartedHidden !== "boolean") {
      throw new ShipyardError("invalid", "gettingStartedHidden must be true or false.");
    }

    // A project that already has a checkout is never cloned again.
    const cloned = next.repo !== undefined && !this.loadProject(projectId).repo.path ? await this.cloneFor(projectId, next.repo) : undefined;
    if (cloned) next.repo = { ...next.repo, path: cloned };

    const saving = this.yard.exclusive(async () => {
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
      if (automation !== undefined) {
        const merged: AutomationSettings = { ...project.automation, ...automation };
        // Off, and the default number of repeats, are stored as no value: given so, they remove a stored one.
        const given = input.automation as Record<string, unknown>;
        if ("watchDefaultBranch" in given && automation.watchDefaultBranch === undefined) delete merged.watchDefaultBranch;
        if ("flakyRepeats" in given && automation.flakyRepeats === undefined) delete merged.flakyRepeats;
        if ("watchIssuesForPeople" in given && automation.watchIssuesForPeople === undefined) delete merged.watchIssuesForPeople;
        set("automation", merged);
      }
      // 1 is the default, so it is stored as no value and project files stay as they were.
      if (concurrency !== undefined) set("concurrency", concurrency === MIN_CONCURRENCY ? undefined : concurrency);
      if (schedule !== undefined) {
        const merged: ScheduleSettings = { ...project.schedule, ...schedule };
        set("schedule", Object.keys(merged).length > 0 ? merged : undefined);
      }
      if (sandbox !== undefined) set("sandbox", sandbox);
      // Shown is the default, so it is stored as no value.
      if (input.gettingStartedHidden !== undefined) set("gettingStartedHidden", input.gettingStartedHidden || undefined);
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
      this.recordTrustedAuthors(projectId, JSON.parse(before).signals, project.signals, actor);
      await this.yard.commit(`project.updated ${projectId} by ${describe(actor)}`);
      return project;
    });
    let updated: Project;
    try {
      updated = await saving;
    } catch (error) {
      if (cloned) fs.rmSync(cloned, { recursive: true, force: true });
      throw error;
    }
    // More slots may be free now: waiting automatic starts take them. Lowering the number stops
    // nothing that runs; only new starts wait.
    if (concurrency !== undefined) void this.startPending(projectId);
    return updated;
  }

  /** Logs `project.trusted-authors-changed` for each github signal whose trusted authors changed. Call inside the commit that saves them. */
  private recordTrustedAuthors(projectId: string, before: Signal[], after: Signal[], actor: Actor): void {
    const lists = (signals: Signal[]): Map<string, string> =>
      new Map(signals.filter((signal) => signal.kind === "github").map((signal) => [signal.ref.toLowerCase(), JSON.stringify(signal.trustedAuthors ?? null)]));
    const old = lists(before);
    for (const signal of after) {
      if (signal.kind !== "github") continue;
      const now = JSON.stringify(signal.trustedAuthors ?? null);
      if ((old.get(signal.ref.toLowerCase()) ?? "null") === now) continue;
      this.record({
        actor,
        projectId,
        action: "project.trusted-authors-changed",
        subject: projectId,
        ref: { type: "project", id: projectId },
        detail: signal.trustedAuthors ? `${signal.ref}: ${signal.trustedAuthors.map((login) => `@${login}`).join(", ") || "nobody"}` : `${signal.ref}: everyone is trusted`,
      });
    }
  }

  /**
   * Clones `repo.remote` into `<checkoutsRoot>/<projectId>` when there is a checkouts folder, a
   * remote and no path; returns the clone's path, or undefined when nothing is to be cloned. Runs
   * outside the yard's lock. A GitHub remote is tried over SSH, then HTTPS. On failure nothing is
   * left at the target and it throws.
   */
  private async cloneFor(projectId: string, repo: Project["repo"]): Promise<string | undefined> {
    if (!this.checkoutsRoot || !repo.remote || repo.path) return undefined;
    const target = path.join(this.checkoutsRoot, projectId);
    if (this.cloning.has(projectId) || fs.existsSync(target)) {
      throw new ShipyardError("conflict", `${target} already exists or is being cloned; the shipyard clones only into a free folder.`);
    }
    this.cloning.add(projectId);
    try {
      fs.mkdirSync(this.checkoutsRoot, { recursive: true });
      const github = githubRepo(repo.remote);
      const urls = github ? [`git@github.com:${github}.git`, `https://github.com/${github}.git`] : [repo.remote];
      const failures: string[] = [];
      for (const url of urls) {
        try {
          await this.git([...UNATTENDED_GIT, "clone", "--", url, target], { timeoutMs: CLONE_TIMEOUT_MS });
          return target;
        } catch (error) {
          fs.rmSync(target, { recursive: true, force: true });
          failures.push(`${url}: ${firstLine(errorText(error))}`);
        }
      }
      const hint =
        !github && failures[0]?.includes("does not exist")
          ? " A GitHub repository can be given as owner/name, https://github.com/owner/name or git@github.com:owner/name.git."
          : "";
      throw new ShipyardError("invalid", `Could not clone the repository into ${target}. ${failures.join(" ")}${hint}`);
    } finally {
      this.cloning.delete(projectId);
    }
  }

  async updateCheckout(projectId: string, options: { discardLocal?: boolean }, actor: Actor): Promise<CheckoutUpdate> {
    const discardLocal = options?.discardLocal ?? false;
    if (typeof discardLocal !== "boolean") throw new ShipyardError("invalid", "discardLocal must be true or false.");
    if (discardLocal) ownerOnly(actor, "discard local changes in a checkout");
    const project = this.loadProject(projectId);
    const repoPath = project.repo.path;
    if (!repoPath || !path.isAbsolute(repoPath) || !isGitCheckout(repoPath)) {
      throw new ShipyardError("invalid", `Project ${projectId} has no local git checkout (repo.path) to update.`);
    }
    this.assertCheckoutFree(projectId);
    const git = (...args: string[]): Promise<string> =>
      this.git([...UNATTENDED_GIT, ...args], { cwd: repoPath, timeoutMs: CHECKOUT_GIT_TIMEOUT_MS }).then((out) => out.trim());
    const ok = (...args: string[]): Promise<boolean> => git(...args).then(() => true, () => false);

    // Fetching only moves remote-tracking refs, so it runs outside the lock.
    try {
      await git("fetch", "--quiet", "origin");
    } catch (error) {
      throw new ShipyardError("invalid", `Could not fetch from origin: ${firstLine(errorText(error))}`);
    }
    let branch = project.repo.defaultBranch?.trim();
    if (!branch) branch = (await git("symbolic-ref", "--short", "-q", "refs/remotes/origin/HEAD").catch(() => "")).replace(/^origin\//, "");
    if (!branch) branch = await this.defaultBranch(project, repoPath);
    if (!/^[A-Za-z0-9._/-]+$/.test(branch) || branch.startsWith("-")) throw new ShipyardError("invalid", `"${branch}" is not a usable branch name.`);
    const name = branch;
    const remoteTip = await git("rev-parse", "--verify", "--quiet", `refs/remotes/origin/${name}^{commit}`).catch(() => {
      throw new ShipyardError("invalid", `The remote has no branch "${name}".`);
    });

    return this.yard.exclusive(async () => {
      this.assertCheckoutFree(projectId);
      const current = await git("symbolic-ref", "--short", "-q", "HEAD").catch(() => "");
      const head = await git("rev-parse", "--verify", "--quiet", "HEAD^{commit}").catch(() => "");
      const localTip = await git("rev-parse", "--verify", "--quiet", `refs/heads/${name}^{commit}`).catch(() => "");
      const dirty = (await git("status", "--porcelain", "--untracked-files=no")) !== "";
      const problems: string[] = [];
      if (dirty) problems.push("it has uncommitted changes");
      if (localTip && !(await ok("merge-base", "--is-ancestor", localTip, remoteTip))) problems.push(`its branch ${name} has commits that are not on origin/${name}`);
      // A detached HEAD's own commits would be left behind by switching away.
      if (!current && head && !(await ok("merge-base", "--is-ancestor", head, remoteTip))) problems.push("HEAD is detached on commits that are not on the remote");
      if (problems.length > 0 && !discardLocal) {
        throw new ShipyardError(
          "conflict",
          `The checkout was left as it is: ${problems.join("; ")}. The owner can discard local changes from the project's edit page in the web app.`,
        );
      }
      const reset = problems.length > 0;
      try {
        if (reset) {
          await git("switch", "--quiet", "--discard-changes", "-C", name, remoteTip);
          await git("reset", "--quiet", "--hard", remoteTip);
          // The owner's answer: discarding also removes untracked files. Ignored files stay.
          await git("clean", "-f", "-d", "--quiet");
        } else {
          if (current !== name) await git("switch", "--quiet", ...(localTip ? [name] : ["-c", name, remoteTip]));
          await git("merge", "--quiet", "--ff-only", remoteTip);
        }
      } catch (error) {
        throw new ShipyardError("conflict", `Could not take the checkout to origin/${name}: ${firstLine(errorText(error))}`);
      }
      const before = localTip || null;
      this.record({
        actor,
        projectId,
        action: reset ? "project.checkout-reset" : "project.checkout-updated",
        subject: projectId,
        ref: { type: "project", id: projectId },
        detail: `${name}: ${before ? before.slice(0, 12) : "none"} -> ${remoteTip.slice(0, 12)}${reset ? ` (discarded: ${problems.join("; ")})` : ""}`,
      });
      await this.yard.commit(`${reset ? "project.checkout-reset" : "project.checkout-updated"} ${projectId} by ${describe(actor)}`);
      return { branch: name, before, after: remoteTip, reset };
    });
  }

  /** Throws `conflict` while a job of the project is queued or running, or a build worktree exists. Kept branches do not count. */
  private assertCheckoutFree(projectId: string): void {
    const job = [...this.active.values()].find((running) => running.job.projectId === projectId)?.job;
    if (job) throw new ShipyardError("conflict", `Project ${projectId} has a ${job.type} job that is ${job.status} (${job.id}); update the checkout when it has finished.`);
    for (const workItemId of this.yard.list(".state", "worktrees", projectId)) {
      const kept = this.workExists(projectId, workItemId) && this.readWork(projectId, workItemId).keptBranch !== undefined;
      if (!kept) throw new ShipyardError("conflict", `A build worktree exists for work item ${workItemId}; update the checkout when it is gone.`);
    }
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

  /**
   * The owner sets a code area's tier in effect from the web app. It is recorded
   * as a `tier` item proposed and accepted by the owner in one step, and applied
   * like any accepted tier item, so loosening still only happens through one.
   * A request that would not change the tier writes nothing.
   */
  async setAreaTier(projectId: string, areaId: string, to: Tier, note: string | undefined, actor: Actor): Promise<Policy> {
    ownerOnly(actor, "set a code area's tier");
    this.loadProject(projectId);
    if (to !== 0 && to !== 1 && to !== 2 && to !== 3) throw new ShipyardError("invalid", "A tier must be 0, 1, 2 or 3.");
    if (typeof areaId !== "string" || !SAFE_ID.test(areaId)) {
      throw new ShipyardError("invalid", `No code area "${String(areaId)}" in the policy.`);
    }
    if (note !== undefined && typeof note !== "string") throw new ShipyardError("invalid", "The note must be text.");

    return this.yard.exclusive(async () => {
      const policy = this.loadPolicy(projectId);
      const target: TierTarget = { type: "code", areaId };
      const area = this.findTarget(policy, target) as CodeArea;
      const from: Tier = area.tierInEffect;
      // A chosen 0 on an area still at its starting tier 0 is recorded, so it stops counting as starting.
      if (from === to && !(to === 0 && startingTierAreaIds(policy, this.allItems(projectId)).includes(areaId))) return policy;

      const at = this.iso();
      const reason = isText(note) ? note.trim() : undefined;
      const item: QueueItem = {
        id: this.newId("q", (id) => this.yard.exists("projects", projectId, "queue", `${id}.md`)),
        projectId,
        kind: "tier",
        title: from === to ? `${area.name}: kept at tier ${to}` : `${area.name}: tier ${from} to ${to}`,
        body: reason ?? "Set by the owner on the Edit project page.",
        areaId,
        anchor: { date: at.slice(0, 10) },
        evidence: [],
        payload: { target, from, to },
        status: "accepted",
        tier: tierFor(policy, "tier"),
        proposedBy: actor,
        createdAt: at,
        decision: clean({ by: actor, at, note: reason, edited: false, mode: "human-web" as const }),
      };
      const ref = { type: "item" as const, id: item.id };
      // Side effects first: if the policy refuses, nothing is written.
      const policyChange = this.applyAccepted(policy, item);
      this.saveItem(item);
      this.record({ actor, projectId, action: "item.proposed", subject: item.id, ref, detail: `${item.kind}: ${item.title}` });
      this.record({ actor, projectId, action: "item.accepted", subject: item.id, ref, detail: item.title });
      if (policyChange) {
        this.record({ actor, projectId, action: policyChange.action, subject: policyChange.subject, ref, detail: policyChange.detail });
      }
      await this.yard.commit(`item.accepted ${projectId}/${item.id} by ${describe(actor)}`);
      return policy;
    });
  }

  /**
   * The owner replaces a code area's paths from the web app. Each path must be non-empty and stay
   * inside the repository. Saves the policy and logs `policy.area-updated`. Writes nothing when the
   * paths would not change.
   */
  async setAreaPaths(projectId: string, areaId: string, paths: string[], actor: Actor): Promise<Policy> {
    ownerOnly(actor, "change a code area's paths");
    this.loadProject(projectId);
    if (typeof areaId !== "string" || !SAFE_ID.test(areaId)) {
      throw new ShipyardError("invalid", `No code area "${String(areaId)}" in the policy.`);
    }
    const cleaned = checkAreaPaths(paths);

    return this.yard.exclusive(async () => {
      const policy = this.loadPolicy(projectId);
      const area = this.findTarget(policy, { type: "code", areaId }) as CodeArea;
      if (area.paths.length === cleaned.length && area.paths.every((entry, i) => entry === cleaned[i])) return policy;
      area.paths = cleaned;
      this.savePolicy(policy, this.iso());
      this.record({ actor, projectId, action: "policy.area-updated", subject: areaId, ref: { type: "project", id: projectId }, detail: `${area.name}: ${cleaned.join(", ")}` });
      await this.yard.commit(`policy.area-updated ${projectId}/${areaId} by ${describe(actor)}`);
      return policy;
    });
  }

  async createArea(projectId: string, input: { id: string; name: string; description?: string; paths: string[] }, tier: Tier, actor: Actor): Promise<Policy> {
    ownerOnly(actor, "create a code area");
    if (tier !== 0 && tier !== 1 && tier !== 2 && tier !== 3) throw new ShipyardError("invalid", "A tier must be 0, 1, 2 or 3.");
    const { id, name, description, paths } = input ?? ({} as never);
    return this.changeAreas(projectId, clean({ action: "create" as const, id, name, description, paths, tier }), actor);
  }

  async editArea(projectId: string, areaId: string, input: { name?: string; description?: string; paths?: string[] }, actor: Actor): Promise<Policy> {
    ownerOnly(actor, "edit a code area");
    const given = (input ?? {}) as { id?: unknown; name?: string; description?: string; paths?: string[] };
    if (given.id !== undefined && given.id !== areaId) {
      throw new ShipyardError("invalid", "A code area's id cannot be changed: specs and memory refer to it.");
    }
    const { name, description, paths } = given;
    return this.changeAreas(projectId, clean({ action: "edit" as const, id: areaId, name, description, paths }), actor);
  }

  async splitArea(projectId: string, fromAreaId: string, input: { id: string; name: string; description?: string; paths: string[]; tier?: Tier }, actor: Actor): Promise<Policy> {
    ownerOnly(actor, "split a code area");
    const { id, name, description, paths, tier } = input ?? ({} as never);
    return this.changeAreas(projectId, clean({ action: "split" as const, fromAreaId, id, name, description, paths, tier }), actor);
  }

  async deleteArea(projectId: string, areaId: string, actor: Actor): Promise<Policy> {
    ownerOnly(actor, "delete a code area");
    return this.changeAreas(projectId, { action: "delete", id: areaId }, actor);
  }

  async previewAreaChange(projectId: string, change: AreaChange): Promise<AreaPreview> {
    const project = this.loadProject(projectId);
    const policy = this.loadPolicy(projectId);
    const plan = planAreaChange(policy.codeAreas, change);
    const tracked = await this.trackedFiles(project);
    if (!tracked) return { files: [], total: 0, tierChanges: 0, looser: 0, reason: noCheckoutReason(projectId) };
    const moved = movedFiles(policy, plan.areas, tracked);
    return {
      files: moved.slice(0, AREA_PREVIEW_LIMIT),
      total: moved.length,
      tierChanges: moved.filter((file) => file.direction).length,
      looser: moved.filter((file) => file.direction === "looser").length,
    };
  }

  /** The owner's four area methods: checks, then applies the change under the lock and commits it. */
  private async changeAreas(projectId: string, change: AreaChange, actor: Actor): Promise<Policy> {
    const project = this.loadProject(projectId);
    // Refuse a bad change before reading the checkout; it is checked again under the lock.
    planAreaChange(this.loadPolicy(projectId).codeAreas, change);
    const tracked = await this.trackedFiles(project);
    return this.yard.exclusive(async () => {
      const policy = this.loadPolicy(projectId);
      const applied = this.applyAreaChange(policy, change, actor, this.iso(), tracked);
      if (!applied) return policy;
      this.record({ actor, projectId, action: applied.action, subject: applied.subject, ref: { type: "project", id: projectId }, detail: applied.detail });
      await this.yard.commit(`${applied.action} ${projectId}/${applied.subject} by ${describe(actor)}`);
      return policy;
    });
  }

  /**
   * The helper behind the owner's area methods and accepted `area` items with an action. Plans the
   * change, refuses it while a build, revise or merge job works on a work item whose spec names an
   * area whose files would change area or tier (without a checkout: an area the change names), then
   * saves the policy. A new area with a chosen tier also gets an accepted `tier` item, as `setAreaTier`
   * records one. Returns the policy entry to log, or undefined when nothing would change. Call only
   * while holding the yard's lock; `tracked` is the checkout's files, undefined without one.
   */
  private applyAreaChange(
    policy: Policy,
    change: AreaChange,
    actor: Actor,
    at: string,
    tracked: string[] | undefined,
  ): { action: string; subject: string; detail: string } | undefined {
    const plan = planAreaChange(policy.codeAreas, change);
    if (JSON.stringify(plan.areas) === JSON.stringify(policy.codeAreas)) return undefined;
    const moved = movedFiles(policy, plan.areas, tracked ?? []);
    const affected = tracked ? moved.flatMap((file) => [file.from.areaId, file.to.areaId]).filter((id): id is string => id !== null) : plan.changed;
    this.assertAreasFree(policy.projectId, new Set(affected));

    const before = policy.codeAreas;
    policy.codeAreas = plan.areas;
    this.savePolicy(policy, at);
    const area = plan.areas.find((entry) => entry.id === change.id) ?? before.find((entry) => entry.id === change.id)!;
    if ((change.action === "create" || change.action === "split") && change.tier !== undefined) this.saveStartingTier(policy, area, actor, at);

    const changed = moved.filter((file) => file.direction);
    const shown = changed.slice(0, 20).map((file) => `${file.path} (tier ${file.from.tier} to ${file.to.tier}, ${file.direction})`);
    const more = changed.length > shown.length ? `, and ${changed.length - shown.length} more` : "";
    const tiers = tracked === undefined ? "no checkout to list files" : changed.length === 0 ? "no file changes tier" : `${changed.length} file(s) change tier: ${shown.join(", ")}${more}`;
    const paths = area.paths.join(", ");
    if (change.action === "delete") return { action: "policy.area-removed", subject: area.id, detail: `${area.name} removed (${paths}); ${tiers}` };
    if (change.action === "edit") return { action: "policy.area-updated", subject: area.id, detail: `${area.name}: ${paths}; ${tiers}` };
    const origin = change.action === "split" ? `split from ${change.fromAreaId}, ` : "";
    return { action: "policy.area-added", subject: area.id, detail: `${area.name} (${origin}tier ${area.tierInEffect}): ${paths}; ${tiers}` };
  }

  /** Throws `conflict` while a build, revise or merge job of the project works on a spec naming one of `areaIds`. */
  private assertAreasFree(projectId: string, areaIds: Set<string>): void {
    for (const { job } of this.active.values()) {
      if (job.projectId !== projectId || !["build", "revise", "merge"].includes(job.type)) continue;
      const workItemId = job.params?.workItemId;
      if (typeof workItemId !== "string" || !this.workExists(projectId, workItemId)) continue;
      const named = this.specAreas(projectId, workItemId).filter((id) => areaIds.has(id));
      if (named.length > 0) {
        throw new ShipyardError(
          "conflict",
          `A ${job.type} job (${job.id}) is ${job.status} for work item ${workItemId}, whose spec names ${named.join(", ")}; this change would move files of ${named.length === 1 ? "that area" : "those areas"}. Try again when the job has finished.`,
        );
      }
    }
  }

  /** Records the tier a new area starts at as a `tier` item the deciding person accepted, so it does not count as a starting tier 0. */
  private saveStartingTier(policy: Policy, area: CodeArea, actor: Actor, at: string): void {
    const item: QueueItem = {
      id: this.newId("q", (id) => this.yard.exists("projects", policy.projectId, "queue", `${id}.md`)),
      projectId: policy.projectId,
      kind: "tier",
      title: `${area.name}: starts at tier ${area.tierInEffect}`,
      body: "Chosen when the code area was created.",
      areaId: area.id,
      anchor: { date: at.slice(0, 10) },
      evidence: [],
      payload: { target: { type: "code", areaId: area.id }, from: 0, to: area.tierInEffect },
      status: "accepted",
      tier: tierFor(policy, "tier"),
      proposedBy: actor,
      createdAt: at,
      decision: { by: actor, at, edited: false, mode: "human-web" },
    };
    this.saveItem(item);
    const ref = { type: "item" as const, id: item.id };
    this.record({ actor, projectId: policy.projectId, action: "item.proposed", subject: item.id, ref, detail: `${item.kind}: ${item.title}` });
    this.record({ actor, projectId: policy.projectId, action: "item.accepted", subject: item.id, ref, detail: item.title });
  }

  /** The tracked files of the project's checkout (`git ls-files -z`, the index), or undefined without one. */
  private async trackedFiles(project: Project): Promise<string[] | undefined> {
    const repoPath = project.repo.path;
    if (!repoPath || !path.isAbsolute(repoPath) || !isGitCheckout(repoPath)) return undefined;
    const out = await this.git([...UNATTENDED_GIT, "ls-files", "-z"], { cwd: repoPath, timeoutMs: CHECKOUT_GIT_TIMEOUT_MS });
    // An unmerged path is listed once per stage.
    return [...new Set(out.split("\0").filter((entry) => entry !== ""))];
  }

  /**
   * The tracked files of the checkout in no code area, sorted by path. Each gets the area holding the
   * most tracked files directly in its folder (the first listed in the policy on a tie). Reads only: no lock, no writes.
   */
  async unmappedFiles(projectId: string): Promise<UnmappedFiles> {
    const project = this.loadProject(projectId);
    const tracked = await this.trackedFiles(project);
    if (!tracked) return { files: [], total: 0, reason: noCheckoutReason(projectId) };
    const policy = this.loadPolicy(projectId);
    const counts = new Map<string, Map<string, number>>();
    const unmapped: string[] = [];
    for (const file of tracked) {
      const areaId = matchArea(policy.codeAreas, file)?.area.id;
      if (areaId === undefined) {
        unmapped.push(file);
        continue;
      }
      const folder = path.posix.dirname(file);
      const inFolder = counts.get(folder) ?? new Map<string, number>();
      inFolder.set(areaId, (inFolder.get(areaId) ?? 0) + 1);
      counts.set(folder, inFolder);
    }
    unmapped.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    const files = unmapped.slice(0, UNMAPPED_FILES_LIMIT).map((file) => {
      const inFolder = counts.get(path.posix.dirname(file));
      let best: { id: string; count: number } | undefined;
      for (const area of policy.codeAreas) {
        const count = inFolder?.get(area.id) ?? 0;
        if (count > 0 && (!best || count > best.count)) best = { id: area.id, count };
      }
      return best ? { path: file, suggestedAreaId: best.id } : { path: file };
    });
    return { files, total: unmapped.length };
  }

  /** The body of `tighten`. Call only while holding the yard's lock. */
  private async tightenLocked(projectId: string, target: TierTarget, reason: string, actor: Actor, to?: Tier): Promise<Policy> {
    const { policy, subject } = this.tightenWrite(projectId, target, reason, actor, to);
    if (subject !== undefined) await this.yard.commit(`policy.tightened ${projectId}/${subject} by ${describe(actor)}`);
    return policy;
  }

  /**
   * Tightens and logs `policy.tightened` without committing; `subject` is set when the tier moved.
   * Call only while holding the yard's lock.
   */
  private tightenWrite(projectId: string, target: TierTarget, reason: string, actor: Actor, to?: Tier): { policy: Policy; subject?: string } {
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
      if (next === from) return { policy };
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
      return { policy, subject };
    }
  }

  // ------------------------------------------------------------------ queue

  /** For the owner's API and MCP: a spec over a limit is always refused. */
  async propose(projectId: string, input: ProposeInput, actor: Actor): Promise<QueueItem> {
    return this.proposeItem(projectId, input, actor, {});
  }

  /**
   * The proposal itself. `acceptOverLimit` reaches it only from `JobContext.propose`, after the
   * job's shorten rounds: a spec still over a limit is then stored as written and marked.
   */
  private async proposeItem(projectId: string, input: ProposeInput, actor: Actor, options: SubmitOptions): Promise<QueueItem> {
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
      if ((MEMORY_KINDS as readonly string[]).includes(input.kind)) {
        const change = memoryChangeOf(payload);
        if (change) {
          await this.getMemoryEntry(projectId, input.kind as MemoryKind, change.entryId); // not_found when it is gone
          payload = change;
        }
      }
      let work: WorkItem | undefined;
      let overruns: LengthOverrun[] = [];
      if (input.kind === "change") {
        throw new ShipyardError("forbidden", "A change item cannot be proposed: the shipyard creates it itself when a built change is ready for a decision.");
      }
      if (input.kind === "guide") {
        throw new ShipyardError("forbidden", "A guide item cannot be proposed: only the owner adds or updates a guide, on the Guides page of the web app.");
      }
      if (input.kind === "spec") {
        let spec = checkSpecPayload(payload);
        // Whoever proposes it, a spec's text stays within the limits the owner reads at. Only a
        // job, after its shorten rounds, may hand one over that is still over: it is kept as
        // written, marked, and never accepted automatically.
        overruns = checkSpecLimits(input.body, spec);
        if (overruns.length > 0) {
          if (options.acceptOverLimit !== true) throw new TooLongError(overruns);
          spec = { ...spec, lengthOverruns: overruns };
        }
        // Assumptions stay in every spec while the owner's switch is on. With it off, whoever
        // proposes the spec, each assumption goes to the owner as an open question.
        if (spec.assumptions && assumptionsProblem(this.loadProject(projectId)) !== undefined) {
          spec = assumptionsAsQuestions(spec);
        }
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
        tier: tierFor(policy, input.kind),
        proposedBy: actor,
        ...(input.jobId ? { jobId: input.jobId } : {}),
        createdAt: at,
      };
      // Text over a limit is kept from tier 1: a person sees it before it is accepted.
      if (overruns.length > 0 && item.tier === 1) item.tier = 2;
      const ref = { type: "item" as const, id: item.id };
      this.record({ actor, projectId, action: "item.proposed", subject: item.id, ref, detail: `${item.kind}: ${item.title}` });
      if (overruns.length > 0) {
        this.record({ actor, projectId, action: "item.over-limit", subject: item.id, ref, detail: overruns.map(overrunExcess).join("; ") });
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
      if (work) return this.autoAcceptSpec(policy, item, work);
      return item;
    });
  }

  /**
   * After a spec was proposed and committed: when `automation.acceptTier1Specs` is on, accepts it
   * as the `automation` actor if `autoAcceptProblem` finds nothing, or records on the item, in one
   * line, why not. The check uses the policy in effect, never the tier written in the spec.
   * Call only while holding the yard's lock.
   */
  private async autoAcceptSpec(policy: Policy, item: QueueItem, work: WorkItem): Promise<QueueItem> {
    const project = this.loadProject(item.projectId);
    if (project.automation?.acceptTier1Specs?.enabled !== true) return item;
    const skip = async (reason: string): Promise<QueueItem> => {
      item.autoAcceptSkipped = reason;
      this.saveItem(item);
      await this.yard.commit(`item.auto-accept-skipped ${project.id}/${item.id}`);
      return item;
    };
    const overLimit = (item.payload as Partial<SpecPayload> | undefined)?.lengthOverruns ?? [];
    if (overLimit.length > 0) {
      return skip(`Not accepted automatically: its text is over the length limit (${overLimit.map((overrun) => overrun.field).join(", ")}).`);
    }
    const spec = checkSpecPayload(item.payload);
    const problem = autoAcceptProblem(project, policy, work, spec);
    if (problem !== undefined) return skip(problem);

    const assumed = spec.assumptions?.length ?? 0;
    const at = this.iso();
    const accepted: QueueItem = {
      ...item,
      status: "accepted",
      decision: {
        by: AUTOMATION_ACTOR,
        at,
        edited: false,
        mode: "auto",
        note: `Accepted automatically by the setting "${AUTOMATION_LABELS.acceptTier1Specs}" (automation.acceptTier1Specs): every area it names is at tier 1 in effect and it has no open questions. It carries ${assumed} assumption${assumed === 1 ? "" : "s"} of the shaping agent.`,
      },
    };
    try {
      this.applyAccepted(policy, accepted, "acceptTier1Specs");
    } catch (error) {
      if (!(error instanceof ShipyardError)) throw error;
      return skip(`Not accepted automatically: ${firstLine(error.message)}`);
    }
    this.saveItem(accepted);
    const ref = { type: "item" as const, id: accepted.id };
    this.record({
      actor: AUTOMATION_ACTOR,
      projectId: project.id,
      action: "item.accepted",
      subject: accepted.id,
      ref,
      detail: `auto (automation.acceptTier1Specs): ${accepted.title}`,
    });
    await this.yard.commit(`item.accepted ${project.id}/${accepted.id} by ${describe(AUTOMATION_ACTOR)} (automation.acceptTier1Specs)`);
    // As when the owner accepts a spec: the build starts only if its own switch is on.
    const started = await this.requestAutoStart(project, "build", work.id, "buildOnSpecAccepted");
    if (started && accepted.decision) {
      accepted.decision = { ...accepted.decision, startedJobId: started.id };
      this.saveItem(accepted);
      await this.yard.commit(`item.started-job ${project.id}/${accepted.id} ${started.id}`);
    }
    return accepted;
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

  async readBranchState(projectId: string, itemId: string): Promise<BranchState | undefined> {
    const project = this.loadProject(projectId);
    const read = this.changeAwaitingDecision(projectId, this.loadItem(projectId, itemId));
    if (!read) return undefined;
    // Git and GitHub are read outside the yard's lock; what was found is stored under it.
    const state = await this.workOutBranchState(project, read);
    return this.yard.exclusive(async () => {
      const item = this.loadItem(projectId, itemId);
      const change = this.changeAwaitingDecision(projectId, item);
      // The change moved on meanwhile: what was found describes a head it no longer has.
      if (!change || change.headCommit !== read.headCommit) return undefined;
      let conflict = change.conflict;
      if (state.kind === "conflict" && state.target && state.targetCommit) {
        const found: ChangeConflict = { target: state.target, targetCommit: state.targetCommit, files: state.files, at: state.checkedAt };
        // As after a failed Accept: the same conflict stays as recorded, so one a person must resolve by hand stays theirs.
        if (!conflict || !sameConflict(conflict, found)) conflict = found;
      }
      const stateChanged = !change.branchState || !sameBranchState(change.branchState, state);
      if (!stateChanged && conflict === change.conflict) return change.branchState;
      if (stateChanged) change.branchState = state;
      if (conflict) change.conflict = conflict;
      this.saveChange(projectId, change);
      item.payload = changePayload(change);
      this.saveItem(item);
      await this.yard.commit(`change.branch-state ${projectId}/${change.workItemId} ${change.branchState!.kind}`);
      return change.branchState;
    });
  }

  /** The change a `change` item stands for, while it is pending and its change waits for this item's decision. */
  private changeAwaitingDecision(projectId: string, item: QueueItem): WorkChange | undefined {
    if (item.kind !== "change" || item.status !== "pending") return undefined;
    const workItemId = (item.payload as Partial<ChangePayload> | undefined)?.workItemId;
    const change = typeof workItemId === "string" ? this.changeOf(projectId, workItemId) : undefined;
    return change && change.itemId === item.id && change.next === "decision" ? change : undefined;
  }

  /**
   * The state of a change's branch against its target. Writes nothing in the checkout: refs are read
   * there, and everything else (fetching from GitHub, `merge-tree`) runs in a scratch repository
   * that borrows the checkout's objects and is removed afterwards. Never throws: a failure is `unknown`.
   */
  private async workOutBranchState(project: Project, change: WorkChange): Promise<BranchState> {
    const checkedAt = this.iso();
    const unknown = (reason: string, target?: string): BranchState => clean({ kind: "unknown" as const, files: [], target, reason, checkedAt });
    const repoPath = project.repo.path;
    if (!repoPath || !isGitCheckout(repoPath)) return unknown("The project's checkout is missing.");
    if (!isCommit(change.headCommit)) return unknown("The change has no recorded head commit.");
    const host = change.pr ? this.changeHost : undefined;
    let scratch: string | undefined;
    try {
      scratch = await scratchRepository(repoPath);
      const where = host ? "on GitHub" : "in the checkout";
      const tipOf = async (branch: string): Promise<string> => {
        try {
          const tip = host && change.pr ? await host.fetchBranch(change.pr.repo, scratch!, branch) : await branchTip(repoPath, branch);
          if (!isCommit(tip)) throw new Error(`no commit for ${branch}`);
          return tip;
        } catch (error) {
          throw new Error(
            host ? `The branch ${branch} could not be read from GitHub: ${firstLine(errorText(error))}` : `The branch ${branch} is not in the checkout.`,
          );
        }
      };
      let tip: string;
      try {
        tip = await tipOf(change.branch);
      } catch (error) {
        return unknown(errorText(error));
      }
      if (tip !== change.headCommit) {
        return {
          kind: "changed-outside",
          files: [],
          reason: `The branch ${change.branch} is at ${tip.slice(0, 12)} ${where}, not at ${change.headCommit.slice(0, 12)}, the commit the shipyard recorded.`,
          checkedAt,
        };
      }
      let target: string | undefined;
      try {
        target = await this.mergeTarget(project, repoPath, change.workItemId);
        const targetCommit = await tipOf(target);
        if (await isAncestor(scratch, targetCommit, change.headCommit)) return { kind: "up-to-date", files: [], target, targetCommit, checkedAt };
        const files = await mergeConflicts(scratch, change.headCommit, targetCommit);
        return { kind: files.length > 0 ? "conflict" : "behind", files, target, targetCommit, checkedAt };
      } catch (error) {
        return unknown(firstLine(errorText(error)), target);
      }
    } catch (error) {
      return unknown(`The branch could not be compared: ${firstLine(errorText(error))}`);
    } finally {
      if (scratch) fs.rmSync(scratch, { recursive: true, force: true });
    }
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
    // Accepting a change merges it: that waits for any merge under way, so merges happen one at a time.
    // The merge lock is always taken before the yard's lock, never while holding it.
    if (input.decision === "accept" && this.loadItem(projectId, itemId).kind === "change") {
      return this.withMergeLock(projectId, () => this.decideLocked(projectId, itemId, input, actor));
    }
    return this.decideLocked(projectId, itemId, input, actor);
  }

  /** Runs `fn` once every earlier merge of the project has finished. Never take it while holding the yard's lock. */
  private async withMergeLock<T>(projectId: string, fn: () => Promise<T>): Promise<T> {
    const previous = this.mergeLocks.get(projectId) ?? Promise.resolve();
    const run = previous.then(fn);
    const tail = run.then(
      () => undefined,
      () => undefined,
    );
    this.mergeLocks.set(projectId, tail);
    try {
      return await run;
    } finally {
      if (this.mergeLocks.get(projectId) === tail) this.mergeLocks.delete(projectId);
    }
  }

  private async decideLocked(projectId: string, itemId: string, input: DecideInput, actor: Actor): Promise<QueueItem> {
    if (input.keepBranch !== undefined && typeof input.keepBranch !== "boolean") {
      throw new ShipyardError("invalid", "keepBranch must be true or false.");
    }
    const keepBranch = input.keepBranch === true;
    if (input.confirmChecks !== undefined && typeof input.confirmChecks !== "boolean") {
      throw new ShipyardError("invalid", "confirmChecks must be true or false.");
    }
    // Keeping a branch is the owner's action, in the web app. An agent always gets the plain reject.
    if (keepBranch) ownerOnly(actor, "keep the branch of a rejected change");
    return this.yard.exclusive(async () => {
      const item = this.loadItem(projectId, itemId);
      if (item.status !== "pending") {
        throw new ShipyardError("conflict", `Item ${itemId} was already ${item.status}.`);
      }
      const policy = this.loadPolicy(projectId);
      const permission = this.permission(policy, item, actor);
      if (!permission.allowed) throw new ShipyardError("forbidden", permission.reason);
      if (keepBranch && (input.decision !== "reject" || item.kind !== "change")) {
        throw new ShipyardError("invalid", "A branch can only be kept when a change is rejected.");
      }

      const at = this.iso();
      const mode: "human-web" | "agent-on-instruction" = actor.kind === "human" ? "human-web" : "agent-on-instruction";
      const note = isText(input.note) ? input.note.trim() : undefined;
      const ref = { type: "item" as const, id: item.id };

      if (input.decision === "reject") {
        const changeWorkId = item.kind === "change" ? (item.payload as Partial<ChangePayload> | undefined)?.workItemId : undefined;
        let kept: KeptBranch | undefined;
        if (item.kind === "change") {
          // Close the pull request first: a rejected change must not stay mergeable on GitHub.
          const change = typeof changeWorkId === "string" ? this.changeOf(projectId, changeWorkId) : undefined;
          const current = change && change.itemId === item.id ? change : undefined;
          if (keepBranch) kept = await this.branchToKeep(this.loadProject(projectId), current, at);
          if (current) {
            await this.closePr(current, `Rejected in the Software Shipyard by ${describe(actor)}${note ? `: ${note}` : "."}`, { keepBranch });
          }
        }
        item.status = "rejected";
        item.decision = clean({ by: actor, at, note, edited: false, mode });
        this.saveItem(item);
        this.record({ actor, projectId, action: "item.rejected", subject: item.id, ref, detail: item.title });
        if (item.kind === "spec") this.reopenWorkAfterRejectedSpec(item, actor);
        if (item.kind === "change") this.reopenWorkAfterRejectedChange(item, actor, note);
        if (kept && typeof changeWorkId === "string") {
          const work = this.readWork(projectId, changeWorkId);
          work.keptBranch = kept;
          this.saveWork(work);
          this.record({
            actor,
            projectId,
            action: "change.branch-kept",
            subject: work.id,
            ref: { type: "work", id: work.id },
            detail: `${kept.branch} kept in ${kept.path}${kept.prUrl ? `; ${kept.prUrl} closed` : ""}`,
          });
        }
        await this.yard.commit(`item.rejected ${projectId}/${item.id} by ${describe(actor)}`);
        if (item.kind === "change" && !kept && typeof changeWorkId === "string") {
          await this.removeWorkspace(this.loadProject(projectId), changeWorkId);
          // A branch kept earlier went with the workspace (and with the pull request on GitHub).
          if (this.workExists(projectId, changeWorkId)) {
            const work = this.readWork(projectId, changeWorkId);
            if (work.keptBranch) {
              const branch = work.keptBranch.branch;
              delete work.keptBranch;
              this.saveWork(work);
              this.record({
                actor,
                projectId,
                action: "change.branch-removed",
                subject: work.id,
                ref: { type: "work", id: work.id },
                detail: `The kept branch ${branch} went with the rejected change`,
              });
              await this.yard.commit(`work.kept-branch-removed ${projectId}/${work.id}`);
            }
          }
        }
        if (item.kind === "area" && item.jobId) await this.advanceChain(projectId, item.jobId);
        return item;
      }

      if (item.kind === "change") {
        if (input.editedTitle !== undefined || input.editedBody !== undefined || input.editedPayload !== undefined) {
          throw new ShipyardError("invalid", "A change cannot be edited: accept what was built, or reject it.");
        }
        const project = this.loadProject(projectId);
        const workItemId = (item.payload as Partial<ChangePayload> | undefined)?.workItemId;
        const change = typeof workItemId === "string" ? this.changeOf(projectId, workItemId) : undefined;
        if (!change || change.itemId !== item.id || change.next !== "decision") {
          throw new ShipyardError("conflict", "This change is no longer the one waiting for a decision. It can be rejected.");
        }
        if (input.confirmChecks !== true) await this.refuseUnconfirmedChecks(projectId, item, change);
        else await this.noteAcceptedOnRed(projectId, change);
        const merged: QueueItem = { ...item, status: "accepted", decision: clean({ by: actor, at, note, edited: false, mode }) };
        // A conflict recorded by an earlier attempt does not describe what merges now.
        const recorded = change.conflict;
        delete change.conflict;
        // So does a moved branch recorded by an earlier attempt: the merge records it again if it still holds.
        const movedBefore = change.branchMoved;
        delete change.branchMoved;
        try {
          await this.mergeAndRecord(project, policy, merged, change, actor, "change-review");
        } catch (error) {
          // Read through a widened reference: the `delete` above narrows `change.branchMoved` to undefined,
          // but the merge may have set it again.
          const moved: WorkChange["branchMoved"] = (change as WorkChange).branchMoved;
          if (moved !== undefined) {
            // The branch moved since the review: the item stays pending and offers "I resolved it by hand".
            this.saveChange(projectId, change);
            item.payload = changePayload(change);
            this.saveItem(item);
            this.record({
              actor,
              projectId,
              action: "change.branch-moved",
              subject: change.workItemId,
              ref: { type: "work", id: change.workItemId },
              detail: `${change.branch} is at ${moved.tip.slice(0, 12)} ${moved.where === "github" ? "on GitHub" : "in the checkout"}, reviewed ${moved.reviewedCommit.slice(0, 12)}`,
            });
            await this.yard.commit(`change.branch-moved ${projectId}/${change.workItemId}`);
            throw error;
          }
          if (movedBefore !== undefined) change.branchMoved = movedBefore;
          if (!(error instanceof ShipyardError) || error.code !== "conflict") {
            if (recorded !== undefined) change.conflict = recorded;
            throw error;
          }
          // The target may have moved since the change reached a person: record the conflict, so the
          // owner can ask an agent to resolve it. The item stays pending.
          const conflict = await this.acceptConflict(project, change);
          if (!conflict) {
            if (recorded !== undefined) change.conflict = recorded;
            throw error;
          }
          // Once a person must resolve these conflicts by hand, the same conflict stays theirs.
          const kept: ChangeConflict = recorded !== undefined && recorded.byHand === true && sameConflict(recorded, conflict) ? recorded : conflict;
          change.conflict = kept;
          this.saveChange(projectId, change);
          item.payload = changePayload(change);
          this.saveItem(item);
          const why = `"${conflict.target}" moved since this change was reviewed, and merging it into the change conflicts in ${conflict.files.length} file(s): ${conflict.files.join(", ")}.`;
          this.record({ actor, projectId, action: "change.accept-conflict", subject: change.workItemId, ref: { type: "work", id: change.workItemId }, detail: why });
          await this.yard.commit(`change.accept-conflict ${projectId}/${change.workItemId}`);
          throw new ShipyardError(
            "conflict",
            kept.byHand
              ? `${why} The change was not merged and the checkout was left as it was. The conflicts must be resolved by hand, or the change rejected.`
              : `${why} The change was not merged and the checkout was left as it was. Resolve the conflicts with an agent, or reject the change.`,
          );
        }
        await this.yard.commit(`item.accepted ${projectId}/${merged.id} by ${describe(actor)}`);
        await this.removeWorkspace(project, change.workItemId);
        await this.requestLearn(projectId, change.workItemId);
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
          { ownerReshape: actor.kind === "human" }, // the payload is editable, so an agent cannot restart a reshape
        );
        this.assertProjectFree(projectId, restart.input);
      }
      if (accepted.kind === "spec") {
        const spec = checkSpecPayload(accepted.payload);
        const original = (item.payload as Partial<SpecPayload> | undefined)?.workItemId;
        if (spec.workItemId !== original) {
          throw new ShipyardError("invalid", "A spec cannot be moved to a different work item.");
        }
        // checkSpecPayload drops the core's length mark; it stays when the owner accepts the spec as written.
        const overLimit = (item.payload as Partial<SpecPayload> | undefined)?.lengthOverruns;
        accepted.payload = !edited && Array.isArray(overLimit) && overLimit.length > 0 ? { ...spec, lengthOverruns: overLimit } : spec;
      }
      // Side effects first: if the policy refuses (for example a tier past its cap) the item stays pending.
      const tracked = accepted.kind === "area" ? await this.trackedFiles(this.loadProject(projectId)) : undefined;
      const policyChange = this.applyAccepted(policy, accepted, undefined, tracked);
      this.saveItem(accepted);
      this.record({ actor, projectId, action: "item.accepted", subject: accepted.id, ref, detail: accepted.title });
      if (policyChange) {
        this.record({ actor, projectId, action: policyChange.action, subject: policyChange.subject, ref, detail: policyChange.detail });
      }
      await this.yard.commit(`item.accepted ${projectId}/${accepted.id} by ${describe(actor)}`);
      let started: Job | undefined;
      if (restart) {
        const job = await this.createJob(restart.project, restart.input, actor);
        this.schedule(job, restart.project, restart.handler);
        started = job;
      }
      if (accepted.kind === "spec") {
        // In observe mode agents may not write to the project, so the switch has no effect.
        const project = this.loadProject(projectId);
        if (project.mode.access === "act") {
          started = await this.requestAutoStart(project, "build", (accepted.payload as SpecPayload).workItemId, "buildOnSpecAccepted");
        }
      }
      if (accepted.kind === "area" && accepted.jobId) await this.advanceChain(projectId, accepted.jobId);
      if (started && accepted.decision) {
        // Bookkeeping only: lets the front ends go to the job this decision started.
        accepted.decision = { ...accepted.decision, startedJobId: started.id };
        this.saveItem(accepted);
        await this.yard.commit(`item.started-job ${projectId}/${accepted.id} ${started.id}`);
      }
      return accepted;
    });
  }

  /**
   * The owner answers, discards or reopens one open question of a pending spec. The spec's body and
   * its `openQuestions` stay as they are; the record goes in `item.questions`. Never accepts the
   * spec, whatever `automation.acceptTier1Specs` says.
   */
  async settleSpecQuestion(
    projectId: string,
    itemId: string,
    index: number,
    input: SettleQuestionInput,
    actor: Actor,
  ): Promise<QueueItem> {
    ownerOnly(actor, "answer or discard a spec's open question");
    this.loadProject(projectId);
    if (typeof index !== "number" || !Number.isInteger(index) || index < 0) {
      throw new ShipyardError("invalid", "A question is named by its position in the spec's open questions, counted from 0.");
    }
    if (!input || typeof input !== "object") throw new ShipyardError("invalid", "Say what to do with the question.");
    if (input.state !== "open" && input.state !== "answered" && input.state !== "discarded") {
      throw new ShipyardError("invalid", 'The state must be "open", "answered" or "discarded".');
    }
    if (input.answer !== undefined && typeof input.answer !== "string") throw new ShipyardError("invalid", "The answer must be text.");
    if (input.reason !== undefined && typeof input.reason !== "string") throw new ShipyardError("invalid", "The reason must be text.");
    if (input.state === "answered" && !isText(input.answer)) throw new ShipyardError("invalid", "An answered question needs an answer.");

    return this.yard.exclusive(async () => {
      const item = this.loadItem(projectId, itemId);
      if (item.kind !== "spec") {
        throw new ShipyardError("invalid", `Item ${itemId} is a ${item.kind} item; only a spec has open questions to settle.`);
      }
      if (item.status !== "pending") {
        throw new ShipyardError("conflict", `Spec ${itemId} was already ${item.status}; its questions can no longer change.`);
      }
      const spec = checkSpecPayload(item.payload);
      if (index >= spec.openQuestions.length) {
        throw new ShipyardError("not_found", `Spec ${itemId} has no open question ${index + 1}.`);
      }
      const questions = specQuestions(spec.openQuestions, item.questions);
      const text = questions[index]!.text;
      const at = this.iso();
      const record: SpecQuestion =
        input.state === "answered"
          ? { text, state: "answered", answer: input.answer!.trim(), settledBy: actor, settledAt: at }
          : input.state === "discarded"
            ? clean({ text, state: "discarded" as const, reason: isText(input.reason) ? input.reason.trim() : undefined, settledBy: actor, settledAt: at })
            : { text, state: "open", settledBy: actor, settledAt: at };
      questions[index] = record;
      item.questions = questions;
      this.saveItem(item);
      const action =
        input.state === "answered" ? "item.question-answered" : input.state === "discarded" ? "item.question-discarded" : "item.question-reopened";
      this.record({
        actor,
        projectId,
        action,
        subject: item.id,
        ref: { type: "item", id: item.id },
        detail: `question ${index + 1}: ${firstLine(text)}`,
      });
      await this.yard.commit(`${action} ${projectId}/${item.id} #${index + 1} by ${describe(actor)}`);
      return item;
    });
  }

  /**
   * The owner replaces one assumption of a pending spec with their own answer, or puts the shaping
   * agent's assumption back. The spec's body and its `assumptions` stay as they are; the record goes
   * in `item.assumptionRecords`. Never accepts the spec.
   */
  async settleSpecAssumption(
    projectId: string,
    itemId: string,
    index: number,
    input: SettleAssumptionInput,
    actor: Actor,
  ): Promise<QueueItem> {
    ownerOnly(actor, "replace a spec's assumption");
    this.loadProject(projectId);
    if (typeof index !== "number" || !Number.isInteger(index) || index < 0) {
      throw new ShipyardError("invalid", "An assumption is named by its position in the spec's assumptions, counted from 0.");
    }
    if (!input || typeof input !== "object") throw new ShipyardError("invalid", "Say what to do with the assumption.");
    if (input.state !== "kept" && input.state !== "replaced") {
      throw new ShipyardError("invalid", 'The state must be "kept" or "replaced".');
    }
    if (input.answer !== undefined && typeof input.answer !== "string") throw new ShipyardError("invalid", "The answer must be text.");
    if (input.state === "replaced" && !isText(input.answer)) throw new ShipyardError("invalid", "A replaced assumption needs the owner's answer.");

    return this.yard.exclusive(async () => {
      const item = this.loadItem(projectId, itemId);
      if (item.kind !== "spec") {
        throw new ShipyardError("invalid", `Item ${itemId} is a ${item.kind} item; only a spec has assumptions.`);
      }
      if (item.status !== "pending") {
        throw new ShipyardError("conflict", `Spec ${itemId} was already ${item.status}; its assumptions can no longer change.`);
      }
      const spec = checkSpecPayload(item.payload);
      const records = specAssumptions(spec.assumptions, item.assumptionRecords);
      if (index >= records.length) {
        throw new ShipyardError("not_found", `Spec ${itemId} has no assumption ${index + 1}.`);
      }
      const { question, assumption, reason } = records[index]!;
      const at = this.iso();
      const record: SpecAssumptionRecord =
        input.state === "replaced"
          ? { question, assumption, reason, state: "replaced", answer: input.answer!.trim(), settledBy: actor, settledAt: at }
          : { question, assumption, reason, state: "kept", settledBy: actor, settledAt: at };
      records[index] = record;
      item.assumptionRecords = records;
      this.saveItem(item);
      const action = input.state === "replaced" ? "item.assumption-replaced" : "item.assumption-kept";
      this.record({
        actor,
        projectId,
        action,
        subject: item.id,
        ref: { type: "item", id: item.id },
        detail: `assumption ${index + 1}: ${firstLine(question)}`,
      });
      await this.yard.commit(`${action} ${projectId}/${item.id} #${index + 1} by ${describe(actor)}`);
      return item;
    });
  }

  /**
   * The owner asks for a new draft of a pending spec that folds in the questions they settled and
   * the assumptions they replaced.
   * The item ends as `replaced` (not rejected), the work item goes back to `new`, and a `shape` job
   * starts with `params.redraftOf`. The new draft goes through `propose` like any other.
   */
  async redraftSpec(
    projectId: string,
    itemId: string,
    input: { budgetUsd: number },
    actor: Actor,
  ): Promise<{ item: QueueItem; job: Job }> {
    ownerOnly(actor, "ask for a spec to be redrafted");
    this.loadProject(projectId);
    if (!input || typeof input !== "object") throw new ShipyardError("invalid", "Give the budget of the shape job.");

    const started = await this.yard.exclusive(async () => {
      const item = this.loadItem(projectId, itemId);
      if (item.kind !== "spec") throw new ShipyardError("invalid", `Item ${itemId} is a ${item.kind} item; only a spec can be redrafted.`);
      if (item.status !== "pending") throw new ShipyardError("conflict", `Spec ${itemId} was already ${item.status}.`);
      const spec = checkSpecPayload(item.payload);
      const questions = specQuestions(spec.openQuestions, item.questions);
      const assumptions = specAssumptions(spec.assumptions, item.assumptionRecords);
      const settled =
        questions.filter((question) => question.state !== "open").length +
        assumptions.filter((assumption) => assumption.state === "replaced").length;
      if (settled === 0) {
        throw new ShipyardError(
          "invalid",
          "Answer or discard at least one open question, or replace an assumption, before asking for a redraft.",
        );
      }
      if (!this.workExists(projectId, spec.workItemId)) {
        throw new ShipyardError("invalid", `The spec names a work item that does not exist: "${spec.workItemId}".`);
      }
      const work = this.readWork(projectId, spec.workItemId);
      if (work.status !== "spec-review" || work.specItemId !== item.id) {
        throw new ShipyardError("conflict", `Work item ${work.id} is ${work.status}; this spec is no longer the one under review.`);
      }
      // The shape job must be able to start before anything changes.
      const checked = this.checkJobInput(
        { projectId, type: "shape", budgetUsd: input.budgetUsd, params: { workItemId: work.id, redraftOf: item.id } },
        { shapeFrom: "spec-review" },
      );
      this.assertProjectFree(projectId, checked.input);

      const at = this.iso();
      const ref = { type: "item" as const, id: item.id };
      const decision: NonNullable<QueueItem["decision"]> = {
        by: actor,
        at,
        edited: false,
        mode: "human-web",
        note: "Replaced by a new draft that folds in the owner's answers to its open questions.",
      };
      item.status = "replaced";
      item.questions = questions;
      if (assumptions.length > 0) item.assumptionRecords = assumptions;
      item.decision = decision;
      this.saveItem(item);
      this.record({
        actor,
        projectId,
        action: "item.replaced",
        subject: item.id,
        ref,
        detail: `${item.title}: redraft with ${settled} settled question${settled === 1 ? "" : "s"}`,
      });
      this.moveWork(work, "new", actor);
      await this.yard.commit(`item.replaced ${projectId}/${item.id} by ${describe(actor)}`);
      const job = await this.createJob(checked.project, checked.input, actor, { detail: `redraft of ${item.id}` });
      item.decision = { ...decision, startedJobId: job.id };
      this.saveItem(item);
      await this.yard.commit(`item.started-job ${projectId}/${item.id} ${job.id}`);
      return { item, job, project: checked.project, handler: checked.handler };
    });
    const snapshot = structuredClone(started.job);
    this.schedule(started.job, started.project, started.handler);
    return { item: started.item, job: snapshot };
  }

  /**
   * The owner asks an agent to resolve the conflicts recorded when accepting a change failed, or
   * found by reading its branch state (`readBranchState`) before any Accept. The
   * item ends as `replaced`, and the change goes back to `revise` through the usual send-back; the
   * revision, a new agent review and the merge step follow, and the result comes back as a new item.
   * Past the round limit the change stays with a person, who must resolve the conflicts by hand.
   */
  async resolveChangeConflicts(projectId: string, itemId: string, actor: Actor): Promise<{ item: QueueItem; change: WorkChange; job?: Job }> {
    ownerOnly(actor, "ask an agent to resolve a change's conflicts");
    this.loadProject(projectId);
    return this.withMergeLock(projectId, async () => {
      const result = await this.yard.exclusive(async () => {
        const item = this.loadItem(projectId, itemId);
        if (item.kind !== "change") throw new ShipyardError("conflict", `Item ${itemId} is a ${item.kind} item; only a change has conflicts to resolve.`);
        if (item.status !== "pending") throw new ShipyardError("conflict", `Change ${itemId} was already ${item.status}.`);
        const workItemId = (item.payload as Partial<ChangePayload> | undefined)?.workItemId;
        const change = typeof workItemId === "string" ? this.changeOf(projectId, workItemId) : undefined;
        if (!change || change.itemId !== item.id || change.next !== "decision" || !this.workExists(projectId, change.workItemId)) {
          throw new ShipyardError("conflict", "This change is no longer the one waiting for a decision.");
        }
        const conflict = change.conflict;
        if (!conflict) {
          throw new ShipyardError("conflict", `Change ${itemId} has no recorded conflict. Reading its branch state, or accepting it, finds one when its target branch has moved.`);
        }
        if (conflict.byHand) {
          throw new ShipyardError("conflict", `The conflicts of change ${itemId} must be resolved by hand, or the change rejected.`);
        }
        const project = this.loadProject(projectId);
        if (project.mode.access !== "act") {
          throw new ShipyardError("forbidden", `Project ${project.id} is in observe mode, so its changes do not move.`);
        }
        const work = this.readWork(projectId, change.workItemId);
        if (work.status !== "change-review" || work.changeItemId !== item.id) {
          throw new ShipyardError("conflict", `Work item ${work.id} is ${work.status}; this change is no longer the one under review.`);
        }
        const record = this.buildRecord(projectId, work.id);
        if (!record || !fs.existsSync(record.path)) {
          throw new ShipyardError("conflict", `Work item ${work.id} has no workspace left to resolve the conflicts in. Reject the change and build it again.`);
        }
        const why = `"${conflict.target}" moved since the change was reviewed, and merging it into the change conflicts in ${conflict.files.length} file(s): ${conflict.files.join(", ")}.`;
        const ref = { type: "work" as const, id: work.id };

        if (roundsUsed(change) >= MAX_REVIEW_ROUNDS) {
          // Not sent back: it stays with a person, who resolves the conflicts by hand.
          change.conflict = { ...conflict, byHand: true };
          change.escalated = `${why} The change has already used ${roundsUsed(change)} of ${MAX_REVIEW_ROUNDS} rounds, so no agent is asked to resolve the conflicts. ${BY_HAND}`;
          this.saveChange(projectId, change);
          item.payload = changePayload(change);
          this.saveItem(item);
          this.record({ actor, projectId, action: "change.conflict-by-hand", subject: work.id, ref, detail: change.escalated });
          await this.commentOnPr(change, `**Conflicts to resolve by hand.** ${change.escalated}`);
          await this.yard.commit(`change.conflict-by-hand ${projectId}/${work.id} by ${describe(actor)}`);
          return { item, change, started: undefined };
        }

        const decision: NonNullable<QueueItem["decision"]> = {
          by: actor,
          at: this.iso(),
          edited: false,
          mode: "human-web",
          note: "Replaced: the owner asked an agent to resolve the conflicts with the target branch. The result comes back after a new agent review.",
        };
        item.status = "replaced";
        item.decision = decision;
        this.saveItem(item);
        this.record({ actor, projectId, action: "item.replaced", subject: item.id, ref: { type: "item", id: item.id }, detail: `${item.title}: an agent resolves the conflicts` });
        change.conflict = { ...conflict, resolveRequestedAt: this.iso() };
        this.moveWork(work, "in-review", actor);
        const sentBack: SentBack = { reason: "conflict", at: this.iso(), target: conflict.target, targetCommit: conflict.targetCommit, files: conflict.files, checks: [] };
        // The owner chose this: it does not count as a round.
        await this.sendBack(projectId, work, change, sentBack, `${why} The owner asked an agent to resolve the conflicts.`, actor, { countsAsRound: false });

        // The revise task starts now with what is left of the change's budget, or the change is held.
        const pipeline: Actor = { kind: "system", id: "pipeline", via: "job" };
        const hold = async (reason: string): Promise<undefined> => {
          change.held = reason;
          this.saveChange(projectId, change);
          this.record({ actor: pipeline, projectId, action: "change.held", subject: work.id, ref, detail: reason });
          await this.yard.commit(`change.held ${projectId}/${work.id}`);
          return undefined;
        };
        const handler = this.handlers.get("revise");
        const remaining = Math.max(0, Math.round((change.budgetUsd - change.spentUsd) * 1e6) / 1e6);
        let started: { job: Job; project: Project; handler: JobHandler } | undefined;
        if (!handler) {
          await hold("No handler is installed for the revise task.");
        } else if (handler.usesWorker !== false && remaining < MIN_TASK_BUDGET) {
          await hold(`Out of budget: $${change.spentUsd.toFixed(2)} of $${change.budgetUsd.toFixed(2)} spent. Start the revise task with a new budget to continue.`);
        } else {
          try {
            const checked = this.checkJobInput(
              clean({ projectId, type: "revise" as const, budgetUsd: handler.usesWorker !== false ? remaining : undefined, params: { workItemId: work.id } }),
            );
            const job = await this.createJob(checked.project, checked.input, actor, { manual: false, detail: `resolve the conflicts of ${item.id}` });
            started = { job, project: checked.project, handler: checked.handler };
            item.decision = { ...decision, startedJobId: job.id };
            this.saveItem(item);
            await this.yard.commit(`item.started-job ${projectId}/${item.id} ${job.id}`);
          } catch (error) {
            await hold(`The revise task could not be started: ${errorText(error)} Start the revise task to continue.`);
          }
        }
        return { item, change, started };
      });
      const job = result.started ? structuredClone(result.started.job) : undefined;
      if (result.started) this.schedule(result.started.job, result.started.project, result.started.handler);
      return { item: result.item, change: structuredClone(result.change), ...(job ? { job } : {}) };
    });
  }

  /**
   * "I resolved it by hand": the owner says the change's branch, with commits the shipyard did not
   * make, is ready to look at again. Everything is checked before anything is written: a refusal
   * leaves the change, the item and the worktree as they were. Then the item ends as `replaced`
   * and the adopt task runs the checks on the branch's tip (`checkHandResolution`).
   */
  async resolvedByHand(projectId: string, itemId: string, actor: Actor): Promise<{ item: QueueItem; change: WorkChange; job?: Job }> {
    ownerOnly(actor, "say a change's branch was resolved by hand");
    this.loadProject(projectId);
    return this.withMergeLock(projectId, async () => {
      const result = await this.yard.exclusive(async () => {
        const item = this.loadItem(projectId, itemId);
        if (item.kind !== "change") throw new ShipyardError("conflict", `Item ${itemId} is a ${item.kind} item; only a change has a branch to resolve by hand.`);
        if (item.status !== "pending") throw new ShipyardError("conflict", `Change ${itemId} was already ${item.status}.`);
        const workItemId = (item.payload as Partial<ChangePayload> | undefined)?.workItemId;
        const change = typeof workItemId === "string" ? this.changeOf(projectId, workItemId) : undefined;
        if (!change || change.itemId !== item.id || change.next !== "decision" || !this.workExists(projectId, change.workItemId)) {
          throw new ShipyardError("conflict", "This change is no longer the one waiting for a decision.");
        }
        const project = this.loadProject(projectId);
        if (project.mode.access !== "act") {
          throw new ShipyardError("forbidden", `Project ${project.id} is in observe mode, so its changes do not move.`);
        }
        const work = this.readWork(projectId, change.workItemId);
        if (work.status !== "change-review" || work.changeItemId !== item.id) {
          throw new ShipyardError("conflict", `Work item ${work.id} is ${work.status}; this change is no longer the one under review.`);
        }
        const record = this.buildRecord(projectId, work.id);
        const repoPath = project.repo.path;
        if (!record || !fs.existsSync(record.path) || !repoPath || !isGitCheckout(repoPath)) {
          throw new ShipyardError("conflict", `Work item ${work.id} has no workspace left, so there is no branch to look at. Reject the change.`);
        }
        const pastLimit = roundsUsed(change) >= MAX_REVIEW_ROUNDS;
        if (pastLimit && change.roundLimitWaived) {
          throw new ShipyardError(
            "conflict",
            `The change has used ${roundsUsed(change)} of ${MAX_REVIEW_ROUNDS} review rounds, and the limit was already waived once for commits resolved by hand. Accept or reject it.`,
          );
        }
        const handler = this.handlers.get("adopt");
        if (!handler) throw new ShipyardError("conflict", "No handler is installed for the adopt task, which runs the checks on the branch.");
        this.assertProjectFree(projectId, { type: "adopt", params: { workItemId: work.id } });

        const wt = record.path;
        if (await isMerging(wt)) {
          throw new ShipyardError("conflict", `A merge is under way in the worktree at ${wt}. Finish or abort it, then try again.`);
        }
        const dirty = await repoGit(wt, ["status", "--porcelain", "--untracked-files=no"]);
        if (dirty.trim() !== "") {
          throw new ShipyardError("conflict", `The worktree at ${wt} has uncommitted changes to tracked files. Commit or discard them, then try again.`);
        }
        const local = (await repoGit(wt, ["rev-parse", "HEAD"])).trim();
        let tip = local;
        // Set when the worktree was fast-forwarded: a refusal below puts it back.
        let forwardedFrom: string | undefined;
        if (change.pr && this.changeHost) {
          const remote = await this.changeHost.fetchBranch(change.pr.repo, repoPath, change.branch);
          if (remote !== local) {
            if (await isAncestor(wt, local, remote)) {
              try {
                await repoGit(wt, [...BUILD_GIT, "merge", "--ff-only", "-q", "--no-verify", remote]);
              } catch (error) {
                throw new ShipyardError("conflict", `The worktree could not be fast-forwarded to ${remote.slice(0, 12)} from GitHub: ${firstLine(errorText(error))}`);
              }
              forwardedFrom = local;
              tip = remote;
            } else if (await isAncestor(wt, remote, local)) {
              throw new ShipyardError(
                "conflict",
                `The worktree is ahead of GitHub: the worktree is at ${local.slice(0, 12)}, ${change.branch} on ${change.pr.repo} at ${remote.slice(0, 12)}. Push the worktree's commits to GitHub, or reset the worktree to GitHub's commit, then try again.`,
              );
            } else {
              throw new ShipyardError(
                "conflict",
                `The worktree and GitHub have diverged: the worktree is at ${local.slice(0, 12)}, ${change.branch} on ${change.pr.repo} at ${remote.slice(0, 12)}. Make one a fast-forward of the other by hand, then try again.`,
              );
            }
          }
        }

        let resolution: HandResolution;
        try {
          resolution = await this.checkHandTip(project, change, wt, tip, actor, pastLimit);
        } catch (error) {
          if (forwardedFrom) await repoGit(wt, ["reset", "-q", "--hard", forwardedFrom]).catch(() => undefined);
          throw error;
        }

        // Admissible: from here on the change moves.
        const decision: NonNullable<QueueItem["decision"]> = {
          by: actor,
          at: this.iso(),
          edited: false,
          mode: "human-web",
          note: `Replaced: the owner said the branch was resolved by hand. The shipyard runs the checks on ${tip.slice(0, 12)}; the result comes back after a new agent review.`,
        };
        change.handResolution = resolution;
        delete change.branchMoved;
        delete change.held;
        change.next = "adopt";
        this.saveChange(projectId, change);
        item.status = "replaced";
        item.decision = decision;
        item.payload = changePayload(change);
        this.saveItem(item);
        this.record({ actor, projectId, action: "item.replaced", subject: item.id, ref: { type: "item", id: item.id }, detail: `${item.title}: resolved by hand` });
        this.moveWork(work, "in-review", actor);
        const ref = { type: "work" as const, id: work.id };
        const commitList = resolution.commits.map((commit) => `${commit.sha.slice(0, 12)} by ${commit.author}`).join(", ");
        this.record({
          actor,
          projectId,
          action: "change.resolved-by-hand",
          subject: work.id,
          ref,
          detail: `${resolution.commits.length} commit(s) not written by a shipyard agent, up to ${tip.slice(0, 12)}: ${commitList}${
            pastLimit ? `. The change had used all ${MAX_REVIEW_ROUNDS} review rounds; the limit is waived this once` : ""
          }`,
        });
        await this.commentOnPr(
          change,
          `**Resolved by hand.** ${describe(actor)} said this branch was resolved by hand. ${resolution.commits.length} commit(s) were not written by a shipyard agent. The shipyard runs the checks on \`${tip.slice(0, 12)}\`, then an agent reviews it, and the change comes back to a person.`,
        );
        await this.yard.commit(`change.resolved-by-hand ${projectId}/${work.id} by ${describe(actor)}`);

        // The adopt task starts now; it uses no agent and costs nothing.
        let started: { job: Job; project: Project; handler: JobHandler } | undefined;
        try {
          const checked = this.checkJobInput({ projectId, type: "adopt", params: { workItemId: work.id } });
          const job = await this.createJob(checked.project, checked.input, actor, { manual: false, detail: `check the branch of ${item.id} resolved by hand` });
          started = { job, project: checked.project, handler: checked.handler };
          item.decision = { ...decision, startedJobId: job.id };
          this.saveItem(item);
          await this.yard.commit(`item.started-job ${projectId}/${item.id} ${job.id}`);
        } catch (error) {
          change.held = `The adopt task could not be started: ${errorText(error)} Start the adopt task to continue.`;
          this.saveChange(projectId, change);
          this.record({ actor: { kind: "system", id: "pipeline", via: "job" }, projectId, action: "change.held", subject: work.id, ref, detail: change.held });
          await this.yard.commit(`change.held ${projectId}/${work.id}`);
        }
        return { item, change, started };
      });
      const job = result.started ? structuredClone(result.started.job) : undefined;
      if (result.started) this.schedule(result.started.job, result.started.project, result.started.handler);
      return { item: result.item, change: structuredClone(result.change), ...(job ? { job } : {}) };
    });
  }

  /**
   * The checks of `resolvedByHand` on the branch's tip, which the worktree is at. Throws when the
   * tip cannot be adopted; returns what would be recorded otherwise. Writes nothing.
   */
  private async checkHandTip(project: Project, change: WorkChange, wt: string, tip: string, actor: Actor, pastLimit: boolean): Promise<HandResolution> {
    if (tip === change.headCommit) {
      throw new ShipyardError(
        "conflict",
        `The branch ${change.branch} is still at ${tip.slice(0, 12)}, the commit the shipyard built and reviewed: there is nothing made by hand to look at. Commit the fix to the branch (in the worktree or on GitHub), then try again.`,
      );
    }
    if (!(await isAncestor(wt, change.headCommit, tip))) {
      throw new ShipyardError(
        "conflict",
        `The branch ${change.branch} (now ${tip.slice(0, 12)}) does not contain ${change.headCommit.slice(0, 12)}, the commit the shipyard built and reviewed. Only commits added on top of it can be adopted.`,
      );
    }
    // Counted from where the branch meets its target: a merge of the target into the branch is not part of the change.
    const repoPath = project.repo.path!;
    let baseCommit = change.baseCommit;
    try {
      const target = await this.mergeTarget(project, repoPath, change.workItemId);
      const targetTip =
        change.pr && this.changeHost
          ? await this.changeHost.fetchBranch(change.pr.repo, repoPath, target)
          : (await repoGit(repoPath, ["rev-parse", "--verify", "--quiet", `refs/heads/${target}^{commit}`])).trim();
      const meet = (await repoGit(wt, ["merge-base", tip, targetTip])).trim();
      if (isCommit(meet) && meet !== baseCommit && (await isAncestor(wt, baseCommit, meet))) baseCommit = meet;
    } catch {
      // The recorded base stands.
    }
    const files = classifyPaths(
      this.loadPolicy(project.id),
      await changedPaths(wt, baseCommit, tip),
      this.specAreas(project.id, change.workItemId),
    );
    if (files.length === 0) throw new ShipyardError("conflict", `Nothing on ${change.branch} differs from ${baseCommit.slice(0, 12)}, so there is no change left to look at.`);
    const blocked = files.filter((file) => file.tier === 0);
    if (blocked.length > 0) {
      throw new ShipyardError("forbidden", `The branch touches paths in tier 0 (observe only) areas: ${this.tierZeroText(project.id, blocked)}`);
    }
    const marked = files.filter((file) => file.status !== "deleted" && hasConflictMarkers(path.join(wt, file.path))).map((file) => file.path);
    if (marked.length > 0) {
      throw new ShipyardError("conflict", `These files still have conflict markers: ${marked.join(", ")}. Resolve them, commit, then try again.`);
    }
    const commits = await outsideCommits(wt, change.headCommit, tip);
    return clean({
      at: this.iso(),
      by: actor,
      previousHead: change.headCommit,
      tip,
      baseCommit,
      commits,
      state: "checking" as const,
      pastRoundLimit: pastLimit ? true : undefined,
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
    return this.readEntryOrNotFound(projectId, kind, entryId);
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
      this.retireEntry(entry, reason, actor);
      await this.yard.commit(`memory.retired ${projectId}/${kind}/${entryId} by ${describe(actor)}`);
    });
  }

  /**
   * Deletes an entry, logs `memory.retired` with the reason and, when nobody reviewed the entry,
   * tightens its kind. Commits nothing. Call only while holding the yard's lock.
   */
  private retireEntry(entry: MemoryEntry, reason: string, actor: Actor): void {
    const { projectId, kind, id } = entry;
    this.yard.remove("projects", projectId, "memory", kind, `${id}.md`);
    this.record({
      actor,
      projectId,
      action: "memory.retired",
      subject: `${kind}/${id}`,
      // The file is gone, so link to the item it came from when there is one.
      ref: entry.source.itemId ? { type: "item", id: entry.source.itemId } : { type: "project", id: projectId },
      detail: `${entry.title}: ${reason}`,
    });
    if (entry.acceptance.mode === "auto") {
      // Nobody reviewed this entry and it was wrong: that kind loses a step of autonomy at once.
      this.tightenWrite(
        projectId,
        { type: "knowledge", kind },
        `An automatically accepted entry was retired ("${entry.title}"): ${reason}`,
        { kind: "system", id: "policy", via: "job" },
      );
    }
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

  async getWorkItem(
    projectId: string,
    workItemId: string,
  ): Promise<{ item: WorkItem; spec?: WorkSpec; change?: WorkChange; autoStart?: PendingAutoStart }> {
    this.loadProject(projectId);
    const item = this.loadWork(projectId, workItemId);
    const spec = this.specOf(projectId, workItemId);
    const change = this.changeOf(projectId, workItemId);
    const autoStart = this.loadPending(projectId).find((entry) => entry.workItemId === workItemId);
    const incidentReview = this.incidentReviewOf(projectId, workItemId);
    return { item, ...(spec ? { spec } : {}), ...(change ? { change } : {}), ...(autoStart ? { autoStart } : {}), ...(incidentReview ? { incidentReview } : {}) };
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
    if (input.images !== undefined && (source.type !== "github-issue" || actor.kind !== "system")) {
      throw new ShipyardError("invalid", "Only a job creating a work item from a GitHub issue can give it images.");
    }
    const found = checkIssueImages(input.images);

    return this.yard.exclusive(async () => {
      if (source.type === "github-issue") {
        const repo = source.repo.toLowerCase();
        const existing = this.allWork(projectId).find((item) => {
          const issue = linkedIssue(item);
          return issue !== undefined && issue.repo.toLowerCase() === repo && issue.number === source.number;
        });
        if (existing) {
          throw new ShipyardError("conflict", `Issue ${source.repo}#${source.number} is already work item ${existing.id}.`);
        }
      }
      // Issues already open at the first read of the project's issues are not shaped on arrival.
      let firstRead = false;
      if (actor.kind === "system" && actor.id === "intake" && actor.jobId !== undefined) {
        const items = this.allWork(projectId);
        const earlier = firstReadJobId(items);
        firstRead = earlier === actor.jobId || !items.some((item) => item.createdBy.kind === "system" && item.createdBy.id === "intake");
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
      if (found) Object.assign(item, this.storeImages(item, found));
      this.saveWork(item);
      const skipped = item.skippedImages?.length ? `; ${item.skippedImages.length} image(s) not stored` : "";
      this.record({
        actor,
        projectId,
        action: "work.created",
        subject: item.id,
        ref: { type: "work", id: item.id },
        detail: source.type === "github-issue" ? `${item.title} (${source.repo}#${source.number})${skipped}` : item.title,
      });
      await this.yard.commit(`work.created ${projectId}/${item.id} by ${describe(actor)}`);
      if (!firstRead) {
        const project = this.loadProject(projectId);
        const untrusted = untrustedAuthor(project, item);
        if (untrusted === undefined) await this.requestAutoStart(project, "shape", item.id, "shapeOnArrival");
        else if (project.automation?.shapeOnArrival?.enabled) {
          await this.recordSkipped(projectId, item.id, "shape", "shapeOnArrival", `not shaped automatically: ${untrusted}`);
        }
      }
      return item;
    });
  }

  async createGithubIssue(projectId: string, input: { title: string; body: string; labels?: string[] }, actor: Actor): Promise<{ number: number; url: string }> {
    const project = this.loadProject(projectId);
    if (!input || typeof input !== "object" || !isText(input.title)) throw new ShipyardError("invalid", "An issue needs a title.");
    if (input.body !== undefined && typeof input.body !== "string") throw new ShipyardError("invalid", "The issue body must be text.");
    const labels = this.issueLabels(input.labels, "The issue's labels");
    const host = this.changeHost;
    const repo = this.hostRepo(project);
    if (!host?.createIssue) throw new ShipyardError("conflict", "The shipyard does not write to GitHub here (SHIPYARD_GITHUB_WRITE is off), so it cannot open issues.");
    if (!repo) throw new ShipyardError("conflict", "The project's repo.remote is not a GitHub repository, so there is nowhere to open the issue.");
    // The same rule as comments on issues: in observe mode nothing is written to GitHub.
    if (project.mode.access !== "act") throw new ShipyardError("forbidden", "The project is in observe mode, so the shipyard writes nothing to GitHub. Only the owner can switch it to act.");
    const created = await host.createIssue(repo, { title: input.title.trim(), body: input.body ?? "", ...(labels.length ? { labels } : {}) });
    return this.yard.exclusive(async () => {
      const named = labels.length ? `; labels: ${labels.join(", ")}` : "";
      this.record({ actor, projectId: project.id, action: "issue.created", subject: `${repo}#${created.number}`, detail: `${input.title.trim()} (${created.url})${named}` });
      await this.yard.commit(`issue.created ${project.id} ${repo}#${created.number} by ${describe(actor)}`);
      return created;
    });
  }

  /** Labels for an issue: at most 10, trimmed and without repeats, each 1 to 50 characters with no comma or line break. */
  private issueLabels(raw: unknown, what: string): string[] {
    if (raw === undefined) return [];
    if (!Array.isArray(raw)) throw new ShipyardError("invalid", `${what} must be a list.`);
    if (raw.length > 10) throw new ShipyardError("invalid", "An issue can have at most 10 labels.");
    const labels: string[] = [];
    for (const value of raw) {
      const label = typeof value === "string" ? value.trim() : "";
      // gh splits --label values on commas, and a label name is at most 50 characters on GitHub.
      if (!label || label.length > 50 || /[,\r\n]/.test(label)) throw new ShipyardError("invalid", `"${String(value)}" is not a label: it must be 1 to 50 characters, with no comma or line break.`);
      if (!labels.includes(label)) labels.push(label);
    }
    return labels;
  }

  /**
   * What every chat action on an existing issue needs, checked before anything is written: the
   * same host, remote and mode rules as createGithubIssue, then a read of the number, refused when
   * it is a pull request (those belong to the pipeline).
   */
  private async githubIssueTarget<K extends "commentOnIssue" | "editIssue" | "labelIssue" | "closeIssue" | "reopenIssue">(
    projectId: string,
    number: unknown,
    method: K,
    what: string,
  ) {
    const project = this.loadProject(projectId);
    if (typeof number !== "number" || !Number.isInteger(number) || number < 1) throw new ShipyardError("invalid", `"${String(number)}" is not an issue number.`);
    const host = this.changeHost;
    const repo = this.hostRepo(project);
    if (!host?.[method] || !host.issueKind) throw new ShipyardError("conflict", `The shipyard does not write to GitHub here (SHIPYARD_GITHUB_WRITE is off), so it cannot ${what}.`);
    if (!repo) throw new ShipyardError("conflict", "The project's repo.remote is not a GitHub repository, so there is no issue to change.");
    if (project.mode.access !== "act") throw new ShipyardError("forbidden", "The project is in observe mode, so the shipyard writes nothing to GitHub. Only the owner can switch it to act.");
    const subject = `${repo}#${number}`;
    const issue = await host.issueKind(repo, number);
    if (issue.pullRequest) throw new ShipyardError("invalid", `${subject} is a pull request. Pull requests belong to the pipeline, so the chat does not change them.`);
    const secrets = (this.readSecrets()[project.id] ?? []).map(({ name, value }) => ({ name, value }));
    return {
      project,
      host: host as ChangeHost & Required<Pick<ChangeHost, K>>,
      repo,
      number,
      issue,
      subject,
      hide: (text: string): string => redactSecrets(text, secrets),
    };
  }

  private async recordIssueAction(projectId: string, actor: Actor, action: string, subject: string, detail: string): Promise<void> {
    await this.yard.exclusive(async () => {
      this.record({ actor, projectId, action, subject, detail });
      await this.yard.commit(`${action} ${projectId} ${subject} by ${describe(actor)}`);
    });
  }

  async commentGithubIssue(projectId: string, input: { number: number; body: string }, actor: Actor): Promise<GithubIssueChange> {
    if (!input || typeof input !== "object" || !isText(input.body)) throw new ShipyardError("invalid", "A comment needs text.");
    const target = await this.githubIssueTarget(projectId, input.number, "commentOnIssue", "comment on issues");
    const body = target.hide(input.body);
    await target.host.commentOnIssue(target.repo, target.number, body);
    await this.recordIssueAction(projectId, actor, "issue.commented", target.subject, `comment: ${preview(body)}`);
    return { repo: target.repo, number: target.number };
  }

  async editGithubIssue(projectId: string, input: { number: number; title?: string; body?: string }, actor: Actor): Promise<GithubIssueChange> {
    if (!input || typeof input !== "object") throw new ShipyardError("invalid", "Say which issue to edit.");
    if (input.title !== undefined && !isText(input.title)) throw new ShipyardError("invalid", "An issue's title cannot be empty.");
    if (input.body !== undefined && typeof input.body !== "string") throw new ShipyardError("invalid", "The issue body must be text.");
    if (input.title === undefined && input.body === undefined) throw new ShipyardError("invalid", "Give a new title, a new body or both.");
    const target = await this.githubIssueTarget(projectId, input.number, "editIssue", "edit issues");
    const title = input.title !== undefined ? target.hide(input.title.trim()) : undefined;
    const body = input.body !== undefined ? target.hide(input.body) : undefined;
    await target.host.editIssue(target.repo, target.number, { ...(title !== undefined ? { title } : {}), ...(body !== undefined ? { body } : {}) });
    const changes = [...(title !== undefined ? [`title set to "${title}"`] : []), ...(body !== undefined ? ["body changed"] : [])];
    await this.recordIssueAction(projectId, actor, "issue.edited", target.subject, changes.join("; "));
    const repo = target.repo.toLowerCase();
    const work = this.allWork(projectId).find((item) => item.source.type === "github-issue" && item.source.repo.toLowerCase() === repo && item.source.number === target.number);
    if (!work) return { repo: target.repo, number: target.number };
    const reshape =
      work.status === "spec-review"
        ? " Its pending spec was drafted from the old text. To discard it and reshape from the new text, the owner rejects the spec in the web app, which sends the work item back to new, then reads the issue again from the work item and starts shape."
        : "";
    return {
      repo: target.repo,
      number: target.number,
      note: `${target.subject} is work item ${work.id}, which is ${work.status}. The work item keeps the issue's old text until the owner reads the issue again from the work item in the web app.${reshape}`,
    };
  }

  async labelGithubIssue(projectId: string, input: { number: number; add?: string[]; remove?: string[] }, actor: Actor): Promise<GithubIssueChange> {
    if (!input || typeof input !== "object") throw new ShipyardError("invalid", "Say which issue to label.");
    const add = this.issueLabels(input.add, "Labels to add");
    const remove = this.issueLabels(input.remove, "Labels to remove");
    if (add.length === 0 && remove.length === 0) throw new ShipyardError("invalid", "Give labels to add, to remove or both.");
    const both = add.filter((label) => remove.some((other) => other.toLowerCase() === label.toLowerCase()));
    if (both.length > 0) throw new ShipyardError("invalid", `${both.join(", ")} cannot be both added and removed.`);
    const target = await this.githubIssueTarget(projectId, input.number, "labelIssue", "change issue labels");
    // The same excluded labels as rereadIssue reads; with no GitHub signal for the repository, the default ones.
    const signals = target.project.signals.filter((signal) => signal.kind === "github" && signal.ref.trim().toLowerCase() === target.repo.toLowerCase());
    const excluded = new Set(
      (signals.length > 0 ? signals.flatMap((signal) => signal.excludeLabels ?? DEFAULT_EXCLUDE_LABELS) : DEFAULT_EXCLUDE_LABELS).map((label) => label.trim().toLowerCase()),
    );
    const loosening = remove.filter((label) => excluded.has(label.toLowerCase()));
    if (loosening.length > 0) {
      throw new ShipyardError(
        "forbidden",
        `Removing ${loosening.join(", ")} from ${target.subject} would hand the issue to agents: intake leaves issues with it to people. That stays a person's act: the owner removes the label on the issue's page on GitHub.`,
      );
    }
    await target.host.labelIssue(target.repo, target.number, { add, remove });
    const changes = [...(add.length > 0 ? [`added: ${add.join(", ")}`] : []), ...(remove.length > 0 ? [`removed: ${remove.join(", ")}`] : [])];
    await this.recordIssueAction(projectId, actor, "issue.labelled", target.subject, changes.join("; "));
    return { repo: target.repo, number: target.number };
  }

  async closeGithubIssue(projectId: string, input: { number: number; reason: IssueCloseReason; comment?: string }, actor: Actor): Promise<GithubIssueChange> {
    if (!input || typeof input !== "object" || !ISSUE_CLOSE_REASONS.includes(input.reason)) {
      throw new ShipyardError("invalid", `An issue is closed as ${ISSUE_CLOSE_REASONS.map((reason) => `"${reason}"`).join(" or ")}.`);
    }
    if (input.comment !== undefined && typeof input.comment !== "string") throw new ShipyardError("invalid", "The comment must be text.");
    const target = await this.githubIssueTarget(projectId, input.number, "closeIssue", "close issues");
    if (target.issue.state === "closed") throw new ShipyardError("conflict", `${target.subject} is already closed.`);
    const comment = target.hide(input.comment ?? "");
    await target.host.closeIssue(target.repo, target.number, comment, input.reason);
    await this.recordIssueAction(projectId, actor, "issue.closed", target.subject, `closed as ${input.reason}${comment.trim() ? `, with a comment: ${preview(comment)}` : ""}`);
    return { repo: target.repo, number: target.number };
  }

  async reopenGithubIssue(projectId: string, input: { number: number; comment?: string }, actor: Actor): Promise<GithubIssueChange> {
    if (!input || typeof input !== "object") throw new ShipyardError("invalid", "Say which issue to reopen.");
    if (input.comment !== undefined && typeof input.comment !== "string") throw new ShipyardError("invalid", "The comment must be text.");
    const target = await this.githubIssueTarget(projectId, input.number, "reopenIssue", "reopen issues");
    if (target.issue.state === "open") throw new ShipyardError("conflict", `${target.subject} is already open.`);
    const comment = target.hide(input.comment ?? "");
    await target.host.reopenIssue(target.repo, target.number, comment);
    await this.recordIssueAction(projectId, actor, "issue.reopened", target.subject, `reopened${comment.trim() ? `, with a comment: ${preview(comment)}` : ""}`);
    return { repo: target.repo, number: target.number };
  }

  async readGithub(projectId: string, request: GithubReadRequest, _actor: Actor): Promise<GithubReadResult> {
    const project = this.loadProject(projectId);
    // Not hostRepo: that needs the change host, and reading works when SHIPYARD_GITHUB_WRITE is off. No mode check: nothing is written.
    const repo = githubRepo(project.repo.remote);
    if (!repo) throw new ShipyardError("conflict", "The project has no GitHub repository (its repo.remote is not on GitHub), so there is nothing to read.");
    const reader = this.githubReader;
    if (!reader) throw new ShipyardError("conflict", "This shipyard has no way to read GitHub.");
    if (!request || typeof request !== "object") throw new ShipyardError("invalid", "Say what to read from GitHub.");
    const source = `GitHub, read at ${this.iso()}; not shipyard memory`;
    const secrets = (this.readSecrets()[project.id] ?? []).map(({ name, value }) => ({ name, value }));
    const limits = GITHUB_READ_LIMITS;
    const truncated: string[] = [];
    const list = <T>(items: T[], max: number, name: string): T[] => {
      if (items.length <= max) return items;
      truncated.push(name);
      return items.slice(0, max);
    };
    const text = (value: string, max: number, name: string, fromEnd = false): string => {
      if (value.length <= max) return value;
      truncated.push(name);
      return fromEnd ? value.slice(-max) : value.slice(0, max);
    };
    const limit = (() => {
      const asked = "limit" in request ? request.limit : undefined;
      if (asked === undefined) return limits.defaultItems;
      if (!Number.isInteger(asked) || asked < 1 || asked > limits.maxItems) {
        throw new ShipyardError("invalid", `limit must be a whole number from 1 to ${limits.maxItems}.`);
      }
      return asked;
    })();
    const oneOf = <T extends string>(value: T | undefined, allowed: readonly T[], fallback: T, what: string): T => {
      if (value === undefined) return fallback;
      if (!allowed.includes(value)) throw new ShipyardError("invalid", `${what} must be one of ${allowed.join(", ")}.`);
      return value;
    };
    // One more than the limit is asked for, so a longer list is seen and reported as cut.
    const more = limit + 1;
    // Secrets are hidden before anything is cut, so a cut can never leave part of a value behind.
    const hidden = <T>(value: T): T => redactSecrets(value, secrets);

    let data: GithubReadData;
    switch (request.tool) {
      case "list_pull_requests": {
        const state = oneOf(request.state, ["open", "closed", "merged", "all"] as const, "open", "state");
        data = list(hidden(await reader.listPullRequests(repo, { state, limit: more })), limit, "pullRequests");
        break;
      }
      case "get_pull_request": {
        if (!Number.isInteger(request.number) || request.number < 1) throw new ShipyardError("invalid", "number must be a pull request number.");
        const pr = hidden(await reader.getPullRequest(repo, request.number));
        data = {
          ...pr,
          body: text(pr.body, limits.text, "body"),
          files: list(pr.files, limits.maxItems, "files"),
          reviews: list(pr.reviews, limits.maxItems, "reviews").map((review, i) => ({ ...review, body: text(review.body, limits.comment, `reviews[${i}].body`) })),
          comments: list(pr.comments, limits.maxItems, "comments").map((comment, i) => ({ ...comment, body: text(comment.body, limits.comment, `comments[${i}].body`) })),
          checkResults: list(pr.checkResults, limits.maxItems, "checkResults"),
        };
        break;
      }
      case "list_ci_runs": {
        const status = request.status;
        if (status !== undefined && !GITHUB_RUN_STATUSES.includes(status)) throw new ShipyardError("invalid", `status must be one of ${GITHUB_RUN_STATUSES.join(", ")}.`);
        const runs = await reader.listRuns(repo, { ...(request.branch !== undefined ? { branch: request.branch } : {}), ...(status ? { status } : {}), limit: more });
        data = list(hidden(runs), limit, "runs");
        break;
      }
      case "get_ci_run": {
        const run = hidden(await reader.getRun(repo, request.runId));
        data = {
          ...run,
          jobs: list(run.jobs, limits.maxItems, "jobs"),
          ...(run.failedLog !== undefined ? { failedLog: text(run.failedLog, limits.text, "failedLog", true) } : {}),
        };
        break;
      }
      case "list_issues": {
        const state = oneOf(request.state, ["open", "closed", "all"] as const, "open", "state");
        data = list(hidden(await reader.listIssues(repo, { state, limit: more })), limit, "issues");
        break;
      }
      case "list_commits":
        data = list(hidden(await reader.listCommits(repo, { limit: more })), limit, "commits");
        break;
      default:
        throw new ShipyardError("invalid", "Unknown GitHub read.");
    }
    return { source, truncated, data };
  }

  /**
   * The owner sends a `ready` work item back to shaping with instructions on what to do differently.
   * The item goes back to `new`, every later spec of it waits for the owner (`specNeedsOwner`), and
   * a `shape` job starts with `params.reshape`. The accepted spec stays until a new one is accepted;
   * a `new` item cannot be built, so it authorises nothing meanwhile.
   */
  async reshapeWorkItem(
    projectId: string,
    workItemId: string,
    input: { instructions: string; budgetUsd: number },
    actor: Actor,
  ): Promise<{ item: WorkItem; job: Job }> {
    ownerOnly(actor, "reshape a work item");
    this.loadProject(projectId);
    if (!input || typeof input !== "object" || !isText(input.instructions)) {
      throw new ShipyardError("invalid", "Say what the new spec should do differently.");
    }
    const instructions = input.instructions.trim();

    const started = await this.yard.exclusive(async () => {
      const work = this.loadWork(projectId, workItemId);
      if (work.status !== "ready") {
        throw new ShipyardError("conflict", `Work item ${workItemId} is ${work.status}; only a ready work item can be reshaped.`);
      }
      // The shape job must be able to start before anything changes.
      const checked = this.checkJobInput(
        { projectId, type: "shape", budgetUsd: input.budgetUsd, params: { workItemId: work.id, reshape: instructions } },
        { shapeFrom: "ready", ownerReshape: true },
      );
      this.assertProjectFree(projectId, checked.input);

      // A build waiting to start automatically would build from the spec being replaced.
      const waiting = this.loadPending(projectId);
      const kept = waiting.filter((entry) => entry.workItemId !== work.id);
      if (kept.length !== waiting.length) {
        this.savePending(projectId, kept);
        for (const entry of waiting.filter((candidate) => candidate.workItemId === work.id)) {
          this.record({
            actor,
            projectId,
            action: "automation.cancelled",
            subject: work.id,
            ref: { type: "work", id: work.id },
            detail: `${entry.type} no longer waits to start (${AUTOMATION_LABELS[entry.setting]}): the work item is being reshaped`,
          });
        }
      }
      work.specNeedsOwner = true;
      this.moveWork(work, "new", actor);
      this.record({ actor, projectId, action: "work.reshaped", subject: work.id, ref: { type: "work", id: work.id }, detail: instructions });
      await this.yard.commit(`work.reshaped ${projectId}/${work.id} by ${describe(actor)}`);
      const job = await this.createJob(checked.project, checked.input, actor, { detail: "reshape" });
      return { item: work, job, project: checked.project, handler: checked.handler };
    });
    const snapshot = structuredClone(started.job);
    this.schedule(started.job, started.project, started.handler);
    return { item: started.item, job: snapshot };
  }

  async shapeFirstRead(
    projectId: string,
    input: { workItemIds: string[]; budgetUsd: number },
    actor: Actor,
  ): Promise<{ started: Job[]; waiting: string[] }> {
    ownerOnly(actor, "shape the issues of the first read");
    this.loadProject(projectId);
    if (!input || !Array.isArray(input.workItemIds) || input.workItemIds.length === 0 || !input.workItemIds.every((id) => typeof id === "string")) {
      throw new ShipyardError("invalid", "List the work items to shape.");
    }
    const ids = [...new Set(input.workItemIds)];
    const starts = await this.yard.exclusive(async () => {
      const items = this.allWork(projectId);
      const firstJob = firstReadJobId(items);
      // Every item is checked before any starts.
      const checked = ids.map((id) => {
        const item = items.find((candidate) => candidate.id === id);
        if (!item || firstJob === undefined || item.createdBy.kind !== "system" || item.createdBy.jobId !== firstJob) {
          throw new ShipyardError("invalid", `Work item ${id} did not arrive at the first read of the project's issues.`);
        }
        return this.checkJobInput({ projectId, type: "shape", budgetUsd: input.budgetUsd, params: { workItemId: id } });
      });
      const started: { job: Job; project: Project; handler: JobHandler }[] = [];
      const waiting: string[] = [];
      for (const one of checked) {
        const workItemId = one.input.params!.workItemId as string;
        if (this.projectBusy(projectId, one.input)) {
          await this.waitToStart(projectId, "shape", workItemId, "shapeOnArrival", one.input.budgetUsd, actor);
          waiting.push(workItemId);
        } else {
          const job = await this.createJob(one.project, one.input, actor, { detail: "an issue open at the first read" });
          started.push({ job, project: one.project, handler: one.handler });
        }
      }
      return { started, waiting };
    });
    const snapshots = starts.started.map((start) => structuredClone(start.job));
    for (const start of starts.started) this.schedule(start.job, start.project, start.handler);
    return { started: snapshots, waiting: starts.waiting };
  }

  async dropWorkItem(projectId: string, workItemId: string, input: { reason: string; closeIssue?: boolean }, actor: Actor): Promise<WorkItem> {
    ownerOnly(actor, "drop a work item");
    this.loadProject(projectId);
    if (!input || !isText(input.reason)) throw new ShipyardError("invalid", "Say why the work item is being dropped.");
    const reason = input.reason.trim();
    return this.yard.exclusive(async () => {
      const item = this.loadWork(projectId, workItemId);
      if (item.status === "done") throw new ShipyardError("conflict", `Work item ${workItemId} is done and cannot be dropped.`);
      if (item.status === "incident-review") throw new ShipyardError("conflict", `Work item ${workItemId} is in incident review; skip the review instead.`);
      if (item.status === "dropped") throw new ShipyardError("conflict", `Work item ${workItemId} was already dropped.`);

      const leftovers = await this.releaseWork(projectId, item, actor, {
        note: "work item dropped",
        why: `the work item was dropped by ${describe(actor)}`,
        prComment: `The work item was dropped in the Software Shipyard: ${reason}`,
        event: "the work item was dropped",
      });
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
      this.syncStatusLabel(item, from, "dropped");
      await this.yard.commit(`work.dropped ${projectId}/${item.id} by ${describe(actor)}`);
      if (input.closeIssue === true) {
        await this.closeLinkedIssue(item, actor, `The work item was dropped in the Software Shipyard: ${reason}`, "not planned", {
          closed: "work.issue-closed",
          leftOpen: "work.issue-left-open",
        });
      }
      await this.removeLeftovers(projectId, item, leftovers, actor, "the work item was dropped");
      return item;
    });
  }

  /**
   * Lets go of what a work item has in flight, as dropping it does: a pending spec or change is
   * rejected with `note`, the jobs of its change stop, its pull request closes, and jobs waiting to
   * start for it are cancelled. Returns what `removeLeftovers` removes after the caller's commit.
   * Call only while holding the yard's lock.
   */
  private async releaseWork(
    projectId: string,
    item: WorkItem,
    actor: Actor,
    text: { note: string; why: string; prComment: string; event: string },
  ): Promise<{ hadWorkspace: boolean; keptBranch?: KeptBranch; remoteGone: boolean }> {
    // A spec still waiting for review has nothing left to authorise.
    if (item.specItemId && this.yard.exists("projects", projectId, "queue", `${item.specItemId}.md`)) {
      const spec = this.readItem(projectId, item.specItemId);
      if (spec.status === "pending") {
        const at = this.iso();
        spec.status = "rejected";
        spec.decision = { by: actor, at, note: text.note, edited: false, mode: "human-web" };
        this.saveItem(spec);
        this.record({ actor, projectId, action: "item.rejected", subject: spec.id, ref: { type: "item", id: spec.id }, detail: `${spec.title}: ${text.note}` });
      }
    }
    // A build under way, a change in review, or one waiting for a decision goes with it.
    const live = this.changeOf(projectId, item.id);
    const inFlight = item.status === "building" || item.status === "in-review" || item.status === "change-review";
    if (inFlight) this.stopJobsOf(projectId, item.id, actor, text.why);
    // A branch the owner kept goes too: locally, its worktree, and on GitHub.
    const keptBranch = item.keptBranch;
    let remoteGone = false;
    if (inFlight && live && live.next !== null) {
      // The pull request goes too. If GitHub refuses, the drop still stands and the log says so.
      try {
        await this.closePr(live, text.prComment);
        remoteGone = true;
      } catch (error) {
        this.record({ actor, projectId, action: "change.held", subject: item.id, ref: { type: "work", id: item.id }, detail: errorText(error) });
      }
      live.next = null;
      delete live.held;
      this.saveChange(projectId, live);
    }
    if (item.changeItemId && this.yard.exists("projects", projectId, "queue", `${item.changeItemId}.md`)) {
      const change = this.readItem(projectId, item.changeItemId);
      if (change.status === "pending") {
        change.status = "rejected";
        change.decision = { by: actor, at: this.iso(), note: text.note, edited: false, mode: "human-web" };
        this.saveItem(change);
        this.record({ actor, projectId, action: "item.rejected", subject: change.id, ref: { type: "item", id: change.id }, detail: `${change.title}: ${text.note}` });
      }
    }
    // Anything waiting to start for this item goes with it.
    const waiting = this.loadPending(projectId);
    const kept = waiting.filter((entry) => entry.workItemId !== item.id);
    if (kept.length !== waiting.length) {
      this.savePending(projectId, kept);
      for (const entry of waiting.filter((candidate) => candidate.workItemId === item.id)) {
        this.record({
          actor,
          projectId,
          action: "automation.cancelled",
          subject: item.id,
          ref: { type: "work", id: item.id },
          detail: `${entry.type} no longer waits to start (${AUTOMATION_LABELS[entry.setting]}): ${text.event}`,
        });
      }
    }
    return { hadWorkspace: inFlight || keptBranch !== undefined, ...(keptBranch ? { keptBranch } : {}), remoteGone };
  }

  /** After the commit of `releaseWork`'s caller: removes the workspace and a kept branch, locally and on GitHub. */
  private async removeLeftovers(
    projectId: string,
    item: WorkItem,
    leftovers: { hadWorkspace: boolean; keptBranch?: KeptBranch; remoteGone: boolean },
    actor: Actor,
    event: string,
  ): Promise<void> {
    const { keptBranch } = leftovers;
    if (leftovers.hadWorkspace) await this.removeWorkspace(this.loadProject(projectId), item.id);
    if (item.failedBuild) {
      await this.removeFailedBranch(this.loadProject(projectId), item, actor, event);
      await this.yard.commit(`work.failed-branch-removed ${projectId}/${item.id}`);
    }
    if (!keptBranch) return;
    // The local branch and worktree went above; then the remote branch, unless closing the pull request took it.
    if (!leftovers.remoteGone) await this.deleteKeptRemote(this.loadProject(projectId), item.id, keptBranch, actor);
    delete item.keptBranch;
    this.saveWork(item);
    this.record({
      actor,
      projectId,
      action: "change.branch-removed",
      subject: item.id,
      ref: { type: "work", id: item.id },
      detail: `The kept branch ${keptBranch.branch} and its worktree were removed: ${event}`,
    });
    await this.yard.commit(`work.kept-branch-removed ${projectId}/${item.id}`);
  }

  // -------------------------------------------------------- incident review

  async startIncidentReview(projectId: string, workItemId: string, actor: Actor): Promise<IncidentReview> {
    ownerOnly(actor, "start an incident review");
    this.loadProject(projectId);
    return this.yard.exclusive(async () => {
      const work = this.loadWork(projectId, workItemId);
      if (!isIncident(work)) throw new ShipyardError("conflict", `Work item ${work.id} is not an incident: its issue has no "incident" label.`);
      if (work.status === "done" || work.status === "dropped" || work.status === "incident-review") {
        throw new ShipyardError("conflict", `Work item ${work.id} is ${work.status}; its incident review cannot be started.`);
      }
      // A shape job would go on to propose a spec; the chain's jobs are stopped below, as a drop stops them.
      const busy = [...this.active.values()].find(
        (running) =>
          running.job.projectId === projectId && running.job.params?.workItemId === work.id && !CHAIN_TYPES.includes(running.job.type) && !TERMINAL.includes(running.job.status),
      );
      if (busy) throw new ShipyardError("conflict", `Work item ${work.id} has a ${busy.job.type} job running (${busy.job.id}); wait for it to end or cancel it first.`);
      const event = "its incident review was started without a change";
      const leftovers = await this.releaseWork(projectId, work, actor, {
        note: "incident review started",
        why: `the incident review of the work item was started by ${describe(actor)}`,
        prComment: "The incident review of this work item was started in the Software Shipyard without this change.",
        event,
      });
      const review = this.newIncidentReview(work, actor);
      this.saveIncidentReview(review);
      this.moveWork(work, "incident-review", actor);
      this.record({ actor, projectId, action: "incident.started", subject: work.id, ref: { type: "work", id: work.id }, detail: `${work.title}: started by the owner` });
      await this.yard.commit(`incident.started ${projectId}/${work.id} by ${describe(actor)}`);
      await this.removeLeftovers(projectId, work, leftovers, actor, event);
      return review;
    });
  }

  async editIncidentReview(projectId: string, workItemId: string, input: IncidentEdit, actor: Actor): Promise<IncidentReview> {
    ownerOnly(actor, "edit an incident review");
    this.loadProject(projectId);
    return this.yard.exclusive(async () => {
      const { work, review } = this.openIncidentReview(projectId, workItemId);
      Object.assign(review, withEdit(review, input), { state: "draft", edited: { by: actor, at: this.iso() } });
      this.saveIncidentReview(review);
      this.record({ actor, projectId, action: "incident.edited", subject: work.id, ref: { type: "work", id: work.id }, detail: `${review.whys.length} why(s)` });
      await this.yard.commit(`incident.edited ${projectId}/${work.id} by ${describe(actor)}`);
      return review;
    });
  }

  async acceptIncidentReview(projectId: string, workItemId: string, input: { actions: number[] }, actor: Actor): Promise<IncidentReview> {
    ownerOnly(actor, "accept an incident review");
    this.loadProject(projectId);
    const raw = input?.actions;
    if (!Array.isArray(raw) || raw.some((index) => !Number.isInteger(index) || index < 0) || new Set(raw).size !== raw.length) {
      throw new ShipyardError("invalid", "Say which actions to create, by their positions in the review (none is fine).");
    }
    const chosen = [...raw].sort((a, b) => a - b);
    // A guide's text is read from GitHub before taking the yard's lock, as adding a guide does.
    const fetched = new Map<number, { action: IncidentAction; text: string; commit: string; licence?: string }>();
    for (const index of chosen) {
      const action = this.openIncidentReview(projectId, workItemId).review.actions[index];
      if (action?.kind !== "guide") continue;
      const repo = checkGuideRepo(action.repo);
      const file = checkGuidePath(action.path);
      const source = this.requireGuideSource();
      let commit: string;
      try {
        commit = await source.latestCommit(repo, file);
      } catch (error) {
        throw guideSourceError(error, repo, file);
      }
      fetched.set(index, { action, ...(await this.fetchGuide(source, repo, file, commit)) });
    }

    return this.yard.exclusive(async () => {
      const { work, review } = this.openIncidentReview(projectId, workItemId);
      if (review.whys.length === 0 || !review.summary) throw new ShipyardError("conflict", "This review has no draft yet: draft it, or write what happened and the whys, before accepting.");
      const actions = checkIncidentActions(review.actions);
      const policy = this.loadPolicy(projectId);
      // Everything is checked before anything is written.
      const tiers = new Map<number, TierPayload>();
      for (const index of chosen) {
        const action = actions[index];
        if (!action) throw new ShipyardError("invalid", `The review has no action ${index + 1}.`);
        if (action.kind === "tier") tiers.set(index, this.checkTierPayload(policy, { target: { type: "code", areaId: action.areaId }, to: action.to }));
        if (action.kind === "guide") {
          const got = fetched.get(index);
          if (!got || got.action.repo !== action.repo || got.action.path !== action.path || got.action.role !== action.role) {
            throw new ShipyardError("conflict", `Action ${index + 1} changed while its guide was read; accept again.`);
          }
          await this.refuseGuideAdd(checkGuideRepo(action.repo), checkGuidePath(action.path), checkGuideRole(action.role));
        }
      }
      const at = this.iso();
      const ref = { type: "work" as const, id: work.id };
      const from = `From the incident review of work item \`${work.id}\` ("${work.title}").`;
      const anchor = clean({ commit: work.mergeCommit, date: at.slice(0, 10) });
      const evidence = [work.source.type === "github-issue" ? work.source.url : `work item ${work.id}`];
      const created: NonNullable<NonNullable<IncidentReview["decision"]>["created"]> = [];
      const labels = new Map<number, string>();
      for (const index of chosen) {
        const action = actions[index]!;
        const body = `${action.body ? `${action.body}\n\n` : ""}${from}`;
        if (action.kind === "work") {
          const item: WorkItem = {
            id: this.newId("w", (id) => this.yard.exists("projects", projectId, "work", id)),
            projectId,
            title: action.title,
            intent: body,
            source: { type: "manual" },
            status: "new",
            createdAt: at,
            createdBy: actor,
            updatedAt: at,
          };
          this.saveWork(item);
          this.record({ actor, projectId, action: "work.created", subject: item.id, ref: { type: "work", id: item.id }, detail: `${item.title} (incident review of ${work.id})` });
          created.push({ action: index, type: "work", id: item.id });
          labels.set(index, `work item \`${item.id}\``);
        } else if (action.kind === "guide") {
          const got = fetched.get(index)!;
          const item = await this.guideAddItem(checkGuideRepo(action.repo), checkGuidePath(action.path), checkGuideRole(action.role), got, actor, false);
          created.push({ action: index, type: "guide-item", id: item.id });
          labels.set(index, `guide item \`${item.id}\``);
        } else {
          const kind: ReviewKind = action.kind === "tier" ? "tier" : action.memoryKind!;
          const tier = tiers.get(index);
          const item = this.writeIncidentItem(policy, {
            kind,
            title: action.title,
            body,
            ...(tier ? { payload: tier, areaId: action.areaId } : {}),
            anchor,
            evidence,
            actor,
          });
          created.push({ action: index, type: "item", id: item.id });
          labels.set(index, `review item \`${item.id}\``);
        }
      }
      const memoryEntryId = this.writeIncidentEntry(work, review, labels, actor, at);
      review.state = "accepted";
      review.decision = { by: actor, at, outcome: "accepted", chosen, created, memoryEntryId };
      this.saveIncidentReview(review);
      this.moveWork(work, "done", actor);
      this.record({
        actor,
        projectId,
        action: "incident.accepted",
        subject: work.id,
        ref,
        detail: `incident memory entry ${memoryEntryId}; ${created.length} action(s) created of ${actions.length}`,
      });
      await this.closeIncidentIssue(work, actor, `The incident review was accepted in the Software Shipyard by ${describe(actor)}.`);
      await this.yard.commit(`incident.accepted ${projectId}/${work.id} by ${describe(actor)}`);
      return review;
    });
  }

  async skipIncidentReview(projectId: string, workItemId: string, input: { reason: string }, actor: Actor): Promise<IncidentReview> {
    ownerOnly(actor, "skip an incident review");
    this.loadProject(projectId);
    if (!input || !isText(input.reason)) throw new ShipyardError("invalid", "Say why the incident review is skipped.");
    const reason = input.reason.trim();
    return this.yard.exclusive(async () => {
      const { work, review } = this.openIncidentReview(projectId, workItemId);
      const at = this.iso();
      review.state = "skipped";
      review.decision = { by: actor, at, outcome: "skipped", reason };
      this.saveIncidentReview(review);
      this.moveWork(work, "done", actor);
      this.record({ actor, projectId, action: "incident.skipped", subject: work.id, ref: { type: "work", id: work.id }, detail: reason });
      await this.closeIncidentIssue(work, actor, `The incident review was skipped in the Software Shipyard by ${describe(actor)}: ${reason}`);
      await this.yard.commit(`incident.skipped ${projectId}/${work.id} by ${describe(actor)}`);
      return review;
    });
  }

  /** For the incident-review job: stores its draft. Refused once the review is decided, or when the owner edited it after the job started. */
  private async saveIncidentDraft(job: Job, projectId: string, workItemId: string, draft: IncidentDraft, actor: Actor): Promise<IncidentReview> {
    return this.yard.exclusive(async () => {
      const { work, review } = this.openIncidentReview(projectId, workItemId);
      if (review.edited && review.edited.at > job.createdAt) {
        throw new ShipyardError("conflict", "The owner edited the review while this draft was written; it was not stored. Draft again to use the edits.");
      }
      Object.assign(review, withDraft(review, draft), {
        state: "draft",
        limitation: INCIDENT_LIMITATION,
        drafted: { jobId: job.id, at: this.iso(), by: actor, round: (review.drafted?.round ?? 0) + 1 },
      });
      this.saveIncidentReview(review);
      this.record({ actor, projectId, action: "incident.drafted", subject: work.id, ref: { type: "work", id: work.id }, detail: `${review.whys.length} why(s), round ${review.drafted!.round}` });
      await this.yard.commit(`incident.drafted ${projectId}/${work.id} by ${describe(actor)}`);
      return review;
    });
  }

  /** After a merge: an incident goes to its review, anything else is done. Hold the lock; the caller commits. */
  private finishMerge(work: WorkItem, actor: Actor): void {
    if (!isIncident(work)) {
      this.moveWork(work, "done", actor);
      return;
    }
    this.moveWork(work, "incident-review", actor);
    this.saveIncidentReview(this.newIncidentReview(work, actor));
    this.record({
      actor,
      projectId: work.projectId,
      action: "incident.started",
      subject: work.id,
      ref: { type: "work", id: work.id },
      detail: `${work.title}: its change merged; the issue stays open until the review is accepted or skipped`,
    });
  }

  private newIncidentReview(work: WorkItem, actor: Actor): IncidentReview {
    return { projectId: work.projectId, workItemId: work.id, state: "waiting", summary: "", whys: [], factors: [], actions: [], limitation: INCIDENT_LIMITATION, startedAt: this.iso(), startedBy: actor };
  }

  private incidentReviewOf(projectId: string, workItemId: string): IncidentReview | undefined {
    if (!this.yard.exists("projects", projectId, "work", workItemId, "incident-review.md")) return undefined;
    const { meta, body } = this.yard.readDoc<Omit<IncidentReview, "summary">>("projects", projectId, "work", workItemId, "incident-review.md");
    return { ...meta, summary: body.trim() };
  }

  private saveIncidentReview(review: IncidentReview): void {
    const { summary, ...meta } = review;
    this.yard.writeDoc(clean({ ...meta }), summary, "projects", review.projectId, "work", review.workItemId, "incident-review.md");
  }

  /** The work item in `incident-review` and its open review. */
  private openIncidentReview(projectId: string, workItemId: string): { work: WorkItem; review: IncidentReview } {
    const work = this.loadWork(projectId, workItemId);
    if (work.status !== "incident-review") throw new ShipyardError("conflict", `Work item ${work.id} is ${work.status}, not in incident review.`);
    const review = this.incidentReviewOf(projectId, work.id) ?? this.newIncidentReview(work, work.createdBy);
    if (review.state === "accepted" || review.state === "skipped") throw new ShipyardError("conflict", `The incident review of ${work.id} was already ${review.state}.`);
    return { work, review };
  }

  /** A queue item an accepted review creates, at its kind's tier; a kind at tier 1 is accepted at once, as `proposeItem` does. */
  private writeIncidentItem(
    policy: Policy,
    input: { kind: ReviewKind; title: string; body: string; payload?: TierPayload; areaId?: string; anchor: QueueItem["anchor"]; evidence: string[]; actor: Actor },
  ): QueueItem {
    const projectId = policy.projectId;
    const at = this.iso();
    const item: QueueItem = {
      id: this.newId("q", (id) => this.yard.exists("projects", projectId, "queue", `${id}.md`)),
      projectId,
      kind: input.kind,
      title: input.title,
      body: input.body,
      ...(input.areaId ? { areaId: input.areaId } : {}),
      anchor: input.anchor,
      evidence: input.evidence,
      ...(input.payload ? { payload: input.payload } : {}),
      status: "pending",
      tier: tierFor(policy, input.kind),
      proposedBy: input.actor,
      createdAt: at,
    };
    const ref = { type: "item" as const, id: item.id };
    this.record({ actor: input.actor, projectId, action: "item.proposed", subject: item.id, ref, detail: `${item.kind}: ${item.title}` });
    if (item.tier === 1) {
      const system: Actor = { kind: "system", id: "policy", via: "job" };
      item.status = "accepted";
      item.decision = { by: system, at, edited: false, mode: "auto", note: "Accepted automatically: this kind is at tier 1." };
      this.applyAccepted(policy, item);
      this.record({ actor: system, projectId, action: "item.accepted", subject: item.id, ref, detail: `auto: ${item.title}` });
    }
    this.saveItem(item);
    return item;
  }

  /** The one `incident` memory entry of an accepted review, reviewed by the owner in the web app. Returns its id. */
  private writeIncidentEntry(work: WorkItem, review: IncidentReview, labels: Map<number, string>, actor: Actor, at: string): string {
    const title = `Incident: ${work.title}`;
    const base = slug(title);
    let id = base;
    for (let n = 2; this.yard.exists("projects", work.projectId, "memory", "incident", `${id}.md`); n++) id = `${base}-${n}`;
    const change = this.changeOf(work.projectId, work.id);
    this.saveEntry({
      id,
      projectId: work.projectId,
      kind: "incident",
      title,
      body: incidentMemoryBody(review, work, labels),
      anchor: clean({ commit: work.mergeCommit, date: at.slice(0, 10) }),
      evidence: [
        ...(work.source.type === "github-issue" ? [work.source.url] : []),
        ...(change?.pr ? [change.pr.url] : []),
        `Work item: ${work.id}`,
      ],
      acceptance: { by: actor, at, mode: "human-web", edited: review.edited !== undefined },
      source: clean({ jobId: review.drafted?.jobId, proposedBy: review.drafted?.by ?? actor }),
      createdAt: at,
      updatedAt: at,
    });
    this.record({ actor, projectId: work.projectId, action: "memory.created", subject: id, ref: { type: "memory", id, kind: "incident" }, detail: title });
    return id;
  }

  /** Closes an incident's issue, or logs why it stays open. Never throws: the decision stands either way. */
  private async closeIncidentIssue(work: WorkItem, actor: Actor, comment: string): Promise<void> {
    await this.closeLinkedIssue(work, actor, comment, undefined, { closed: "incident.issue-closed", leftOpen: "incident.issue-left-open" });
  }

  /** Closes the work item's linked issue, or logs why it stays open. Never throws. */
  private async closeLinkedIssue(
    work: WorkItem,
    actor: Actor,
    comment: string,
    reason: IssueCloseReason | undefined,
    actions: { closed: string; leftOpen: string },
  ): Promise<void> {
    const issue = linkedIssue(work);
    if (!issue) return;
    const { repo, number } = issue;
    const ref = { type: "work" as const, id: work.id };
    const host = this.changeHost;
    if (!host?.closeIssue) {
      this.record({ actor, projectId: work.projectId, action: actions.leftOpen, subject: work.id, ref, detail: `${repo}#${number}: the shipyard has no GitHub access to close it` });
      return;
    }
    try {
      await host.closeIssue(repo, number, comment, reason);
      this.record({ actor, projectId: work.projectId, action: actions.closed, subject: work.id, ref, detail: `${repo}#${number}` });
    } catch (error) {
      this.record({ actor, projectId: work.projectId, action: actions.leftOpen, subject: work.id, ref, detail: `${repo}#${number}: ${errorText(error)}` });
    }
  }

  async restorePreview(projectId: string, workItemId: string, actor: Actor): Promise<RestorePreview> {
    ownerOnly(actor, "restore a work item");
    this.loadProject(projectId);
    const item = this.loadWork(projectId, workItemId);
    const { status, spec } = this.restoreTarget(item);
    const preview: RestorePreview = { status, pendingSpec: spec !== undefined };
    const prUrl = this.changeOf(projectId, item.id)?.pr?.url;
    if (prUrl) preview.prUrl = prUrl;
    if (item.source.type === "github-issue") {
      preview.issueState = "unknown";
      if (this.issueSource) {
        try {
          const issue = await this.issueSource.getIssue(item.source.repo, item.source.number);
          preview.issueState = issue.state.toUpperCase() === "OPEN" ? "open" : "closed";
        } catch {
          // The preview only reads: an issue that cannot be read now shows as unknown.
        }
      }
    }
    return preview;
  }

  async restoreWorkItem(projectId: string, workItemId: string, actor: Actor): Promise<WorkItem> {
    ownerOnly(actor, "restore a work item");
    this.loadProject(projectId);
    return this.yard.exclusive(async () => {
      const item = this.loadWork(projectId, workItemId);
      const { status, spec } = this.restoreTarget(item);
      // The spec the drop rejected waits for review again, as it was; no automation accepts it here.
      if (spec) {
        spec.status = "pending";
        delete spec.decision;
        this.saveItem(spec);
      }
      item.status = status;
      delete item.dropReason;
      item.updatedAt = this.iso();
      this.saveWork(item);
      this.record({ actor, projectId, action: "work.restored", subject: item.id, ref: { type: "work", id: item.id }, detail: `dropped -> ${status}` });
      this.syncStatusLabel(item, "dropped", status);
      await this.yard.commit(`work.restored ${projectId}/${item.id} by ${describe(actor)}`);
      return item;
    });
  }

  /** Where a dropped work item goes back to, read from what the drop left behind. */
  private restoreTarget(item: WorkItem): { status: RestorePreview["status"]; spec?: QueueItem } {
    if (item.status !== "dropped") throw new ShipyardError("conflict", `Work item ${item.id} is ${item.status}; only a dropped work item can be restored.`);
    if (item.specItemId && this.yard.exists("projects", item.projectId, "queue", `${item.specItemId}.md`)) {
      const spec = this.readItem(item.projectId, item.specItemId);
      if (spec.status === "rejected" && spec.decision?.note === "work item dropped") return { status: "spec-review", spec };
    }
    return { status: this.specOf(item.projectId, item.id) ? "ready" : "new" };
  }

  async rereadIssue(projectId: string, workItemId: string, actor: Actor): Promise<IssueReread> {
    ownerOnly(actor, "read a work item's issue again");
    const project = this.loadProject(projectId);
    const first = this.loadWork(projectId, workItemId);
    const source = first.source;
    if (source.type !== "github-issue") {
      throw new ShipyardError("invalid", `Work item ${workItemId} did not come from a GitHub issue.`);
    }
    if (first.status === "done" || first.status === "dropped") {
      throw new ShipyardError("conflict", `Work item ${workItemId} is ${first.status}; its issue is not read again.`);
    }
    if (!this.issueSource) throw new ShipyardError("invalid", "This shipyard has no way to read GitHub, so the issue cannot be read again.");
    const where = `${source.repo}#${source.number}`;
    let issue: IssueSnapshot;
    try {
      issue = await this.issueSource.getIssue(source.repo, source.number);
    } catch (error) {
      throw new ShipyardError("conflict", `Issue ${where} could not be read, so the work item is unchanged: ${firstLine(errorText(error))}`);
    }
    if (issue.state.toUpperCase() !== "OPEN") {
      throw new ShipyardError("conflict", `Issue ${where} is ${issue.state.toLowerCase()} on GitHub, so the work item is unchanged.`);
    }

    return this.yard.exclusive(async () => {
      // Read again under the lock: the item may have moved while GitHub answered.
      const item = this.loadWork(projectId, workItemId);
      if (item.source.type !== "github-issue") throw new ShipyardError("conflict", `Work item ${workItemId} changed while its issue was read.`);
      if (item.status === "done" || item.status === "dropped") {
        throw new ShipyardError("conflict", `Work item ${workItemId} is ${item.status}; its issue is not read again.`);
      }
      const before: IssueFields = { title: item.title, intent: item.intent, labels: [...item.source.labels] };
      // The same trimming as createWorkItem.
      const after: IssueFields = { title: issue.title.trim(), intent: trimEnd(issue.body), labels: [...issue.labels] };
      if (!isText(after.title)) throw new ShipyardError("conflict", `Issue ${where} has no title, so the work item is unchanged.`);
      const textChanged = before.title !== after.title || before.intent !== after.intent;
      const labelsChanged = before.labels.length !== after.labels.length || before.labels.some((label, i) => label !== after.labels[i]);
      const beforeImages = item.images ?? [];
      const stored = this.storeImages(item, issue.images ?? { images: [], skipped: [] });
      const added = (stored.images ?? []).filter((image) => !beforeImages.some((old) => old.link === image.link)).map((image) => image.link);
      const removed = beforeImages.filter((old) => !(stored.images ?? []).some((image) => image.link === old.link)).map((image) => image.link);
      const imagesChanged = added.length > 0 || removed.length > 0;
      const skippedChanged = JSON.stringify(item.skippedImages ?? []) !== JSON.stringify(stored.skippedImages ?? []);
      const changed = textChanged || labelsChanged || imagesChanged;
      if (changed || skippedChanged) {
        item.title = after.title;
        item.intent = after.intent;
        item.source = { ...item.source, labels: after.labels };
        delete item.images;
        delete item.skippedImages;
        Object.assign(item, stored);
        item.updatedAt = this.iso();
        this.saveWork(item);
      }
      const repo = source.repo.toLowerCase();
      const exclude = new Set(
        project.signals
          .filter((signal) => signal.kind === "github" && signal.ref.trim().toLowerCase() === repo)
          .flatMap((signal) => signal.excludeLabels ?? DEFAULT_EXCLUDE_LABELS)
          .map((label) => label.trim().toLowerCase()),
      );
      const excludedLabels = after.labels.filter((label) => exclude.has(label.trim().toLowerCase()));
      const changes = [
        ...(before.title !== after.title ? ["title"] : []),
        ...(before.intent !== after.intent ? ["text"] : []),
        ...(labelsChanged ? ["labels"] : []),
        ...(imagesChanged ? [`images (${added.length} added, ${removed.length} removed)`] : []),
      ];
      this.record({
        actor,
        projectId,
        action: "work.issue-reread",
        subject: item.id,
        ref: { type: "work", id: item.id },
        detail: `${where}: ${changes.length > 0 ? `${changes.join(", ")} changed` : "nothing changed"}${
          excludedLabels.length > 0 ? `; now labelled ${excludedLabels.join(", ")}, which intake excludes` : ""
        }`,
      });
      await this.yard.commit(`work.issue-reread ${projectId}/${item.id} by ${describe(actor)}`);
      return {
        item,
        before,
        after,
        changed,
        textChanged,
        canShape: item.status === "new",
        excludedLabels,
        ...(imagesChanged ? { images: { added, removed } } : {}),
      };
    });
  }

  async getProofImage(projectId: string, workItemId: string, jobId: string, file: string): Promise<{ data: Uint8Array; type: ImageType }> {
    this.loadProject(projectId);
    this.loadWork(projectId, workItemId);
    // Only a file the job's set lists: nothing else under `.state` can be reached this way.
    const set = this.changeOf(projectId, workItemId)?.proofs?.find((entry) => entry.jobId === jobId);
    const shot = set?.shots.find((entry) => entry.file === file);
    if (!set || !shot) throw new ShipyardError("not_found", `Work item ${workItemId} has no screenshot "${String(file)}" from job "${String(jobId)}".`);
    return { data: this.yard.readBytes(...proofPath(projectId, workItemId, set.jobId), shot.file), type: shot.type };
  }

  /**
   * Reads the screenshots a build or revise job listed from its proof folder, keeps those within
   * `PROOF_LIMITS` under `.state/` (never committed), and logs each skipped one with the reason.
   * Call only while holding the lock, after the job's state was checked.
   */
  private keepProof(
    job: Job,
    projectId: string,
    workItemId: string,
    commit: string,
    criteria: number,
    input: { proof?: unknown; proofNote?: unknown },
    from: { dir: string } | { reason: string },
  ): ProofSet {
    const set: ProofSet = { jobId: job.id, commit, at: this.iso(), shots: [] };
    if ("reason" in from) return { ...set, note: from.reason, noteBy: "shipyard" };
    const { shots, skipped } = readProof(from.dir, Array.isArray(input.proof) ? input.proof : [], criteria);
    shots.forEach(({ shot, data }) => this.yard.writeBytes(data, ...proofPath(projectId, workItemId, job.id), shot.file));
    if (shots.length > 0) {
      job.log.push({ at: this.iso(), message: `Kept ${shots.length === 1 ? "1 screenshot" : `${shots.length} screenshots`} from the agent's proof folder.` });
    }
    for (const entry of skipped) job.log.push({ at: this.iso(), message: `Skipped the screenshot "${entry.file}": ${entry.reason}.` });
    if (shots.length > 0 || skipped.length > 0) this.saveJob(job);
    const note = typeof input.proofNote === "string" && input.proofNote.trim() ? oneLine(input.proofNote) : undefined;
    return clean({
      ...set,
      shots: shots.map(({ shot }) => shot),
      skipped: skipped.length > 0 ? skipped : undefined,
      ...(shots.length === 0
        ? note
          ? { note, noteBy: "agent" as const }
          : { note: "The building agent kept no screenshot and gave no reason.", noteBy: "shipyard" as const }
        : {}),
    });
  }

  async getWorkImage(projectId: string, workItemId: string, file: string): Promise<{ data: Uint8Array; type: ImageType }> {
    this.loadProject(projectId);
    // Only a file named in the manifest: nothing else under the work item can be reached this way.
    const image = this.loadWork(projectId, workItemId).images?.find((entry) => entry.file === file);
    if (!image) throw new ShipyardError("not_found", `Work item ${workItemId} has no image "${String(file)}".`);
    return { data: this.yard.readBytes("projects", projectId, "work", workItemId, "images", image.file), type: image.type };
  }

  /**
   * Writes an issue's images under the work item and returns its new manifest. An image already
   * stored for a link that could not be read this time is kept: the link is still in the issue.
   * Files no longer in the manifest are deleted (git keeps them). Call only while holding the lock.
   */
  private storeImages(item: WorkItem, found: IssueImages): { images?: WorkImage[]; skippedImages?: SkippedImage[] } {
    const images: WorkImage[] = [];
    const skipped: SkippedImage[] = [];
    for (const image of found.images) {
      if (images.some((entry) => entry.link === image.link)) continue;
      const file = imageFile(image.link, image.type);
      this.yard.writeBytes(image.data, "projects", item.projectId, "work", item.id, "images", file);
      images.push({ file, link: image.link, type: image.type });
    }
    for (const entry of found.skipped) {
      if (images.some((image) => image.link === entry.link) || skipped.some((other) => other.link === entry.link)) continue;
      const kept = item.images?.find((image) => image.link === entry.link);
      if (kept) images.push(kept);
      else skipped.push({ link: entry.link, reason: entry.reason });
    }
    for (const file of this.yard.list("projects", item.projectId, "work", item.id, "images")) {
      if (!images.some((image) => image.file === file)) this.yard.remove("projects", item.projectId, "work", item.id, "images", file);
    }
    return { ...(images.length ? { images } : {}), ...(skipped.length ? { skippedImages: skipped } : {}) };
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
      const branch = `shipyard/${workItemId}`;
      // A branch the owner kept when rejecting the last change: the build continues from it, in a
      // worktree recreated from the branch, and the change is counted from the first build's base.
      let kept = work.keptBranch;
      if (kept) {
        const present = await repoGit(repoPath, ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}^{commit}`]).then(
          () => true,
          () => false,
        );
        if (present) {
          baseCommit = kept.baseCommit;
        } else {
          this.record({
            actor,
            projectId: project.id,
            action: "change.branch-held",
            subject: work.id,
            ref: { type: "work", id: work.id },
            detail: `The kept branch ${branch} is no longer in the checkout; the build starts from "${from}".`,
          });
          delete work.keptBranch;
          kept = undefined;
        }
      }
      await this.removeWorkspace(project, workItemId, { keepBranch: Boolean(kept) });
      const workspace: Workspace = { path: this.worktreePath(project.id, workItemId), branch, baseCommit };
      fs.mkdirSync(path.dirname(workspace.path), { recursive: true });
      try {
        await repoGit(
          repoPath,
          kept
            ? ["worktree", "add", "-q", workspace.path, workspace.branch]
            : ["worktree", "add", "-q", "-b", workspace.branch, workspace.path, baseCommit],
        );
      } catch (error) {
        await this.removeWorkspace(project, workItemId, { keepBranch: Boolean(kept) });
        throw new ShipyardError("invalid", `Could not create the build's worktree: ${errorText(error)}`);
      }
      if (kept) {
        this.record({
          actor,
          projectId: project.id,
          action: "change.branch-continued",
          subject: work.id,
          ref: { type: "work", id: work.id },
          detail: `The build continues from the kept branch ${branch}, counted from ${baseCommit.slice(0, 12)}`,
        });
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
    if ((job.type !== "build" && job.type !== "revise") || job.params?.workItemId !== workItemId) {
      throw new ShipyardError("invalid", "A job can only commit the workspace of the work item it was started for.");
    }
    return this.yard.exclusive(async () => {
      const work = this.loadWork(job.projectId, workItemId);
      const record = this.buildRecord(job.projectId, workItemId);
      const change = job.type === "revise" ? this.changeOf(job.projectId, workItemId) : undefined;
      const open = job.type === "build" ? work.status === "building" : work.status === "in-review" && change?.next === "revise";
      if (!open || !record || !fs.existsSync(record.path)) {
        throw new ShipyardError("conflict", `Work item ${workItemId} has no open workspace.`);
      }
      const wt = record.path;
      // Before staging: anything git ignores here would never be seen in review.
      const status = await repoGit(wt, ["status", "--porcelain=v1", "-z", "--ignored", "--untracked-files=all"]);
      const ignored = status
        .split("\0")
        .filter((entry) => entry.startsWith("!! "))
        .map((entry) => entry.slice(3).replace(/\/$/, ""));
      // A revision after a conflicting update finishes the merge the shipyard redid in the worktree.
      // Conflict markers left in place are never committed.
      const merging = change?.sentBack?.reason === "conflict" && (await isMerging(wt));
      if (merging) {
        const unresolved = change!.sentBack!.files.filter((file) => hasConflictMarkers(path.join(wt, file)));
        if (unresolved.length > 0) {
          throw new ShipyardError("conflict", `These files still have conflict markers, so the revision was not committed: ${unresolved.join(", ")}.`);
        }
      }
      await repoGit(wt, ["add", "-A", "--", "."]);
      const staged = await repoGit(wt, ["diff", "--cached", "--name-only", "-z"]);
      if (staged !== "" || merging) {
        const text = isText(message) ? message.trim() : `Build ${workItemId}`;
        await repoGit(wt, [...BUILD_GIT, "commit", "-q", "--no-verify", "-m", text]);
      }
      const headCommit = (await repoGit(wt, ["rev-parse", "HEAD"])).trim();
      const base = await this.currentBase(record, change, headCommit);
      const files = classifyPaths(
        this.loadPolicy(job.projectId),
        await changedPaths(wt, base, headCommit),
        this.specAreas(job.projectId, workItemId),
      );
      return { headCommit, files, blocked: files.filter((file) => file.tier === 0), ignored };
    });
  }

  /**
   * The base a change's files are counted from. After a conflicting update, once the revision has
   * merged the target in, that target tip is the new base; until then, the recorded one.
   */
  private async currentBase(record: BuildRecord, change: WorkChange | undefined, headCommit: string): Promise<string> {
    const target = change?.next === "revise" && change.sentBack?.reason === "conflict" ? change.sentBack.targetCommit : undefined;
    if (target && target !== record.baseCommit && (await isAncestor(record.path, target, headCommit))) return target;
    return record.baseCommit;
  }

  /** Merges a build's branch into the default branch of the project's checkout. Leaves the checkout as it was on any failure. */
  private async mergeChange(project: Project, repoPath: string, work: WorkItem, payload: ChangePayload, actor: Actor): Promise<string> {
    // With no default branch set, the target is the branch the build started from, not whatever is checked out now.
    const target = await this.mergeTarget(project, repoPath, work.id);
    let tip: string;
    try {
      tip = (await repoGit(repoPath, ["rev-parse", "--verify", "--quiet", `refs/heads/${payload.branch}^{commit}`])).trim();
    } catch {
      throw new ShipyardError("conflict", `The branch ${payload.branch} no longer exists. Reject this change and build the work item again.`);
    }
    if (tip !== payload.headCommit) {
      // Recorded on the change, so the item can offer "I resolved it by hand".
      payload.branchMoved = { where: "local", tip, reviewedCommit: payload.headCommit, at: this.iso() };
      throw new ShipyardError("conflict", branchMovedMessage(`The branch ${payload.branch} changed after this change was proposed`, tip, payload.headCommit));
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

  /**
   * A rejected change sends its work item back to `ready`, so it can be built again. When its spec
   * was accepted automatically, nobody has read that spec: the work item goes back to `new` for a
   * new spec instead, and every later spec of it waits for the owner (`specNeedsOwner`).
   */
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
    const change = this.changeOf(item.projectId, work.id);
    if (change && change.itemId === item.id) {
      change.next = null;
      delete change.held;
      this.saveChange(item.projectId, change);
    }
    if (work.status === "change-review" && work.changeItemId === item.id) {
      if (this.specOf(item.projectId, work.id)?.acceptance.mode === "auto") {
        work.specNeedsOwner = true;
        this.moveWork(work, "new", actor);
      } else {
        this.moveWork(work, "ready", actor);
      }
    }
  }

  /**
   * What a reject that keeps the branch keeps: the change's branch and worktree, as its build
   * recorded them. Throws `conflict` when there is nothing to keep, before anything is closed.
   */
  private async branchToKeep(project: Project, change: WorkChange | undefined, at: string): Promise<KeptBranch> {
    if (!change) {
      throw new ShipyardError("conflict", "This change is no longer the one waiting for a decision, so there is no branch to keep. Reject it without keeping the branch.");
    }
    const record = this.buildRecord(project.id, change.workItemId);
    const repoPath = project.repo.path;
    const gone = new ShipyardError("conflict", "The branch of this change is no longer in the checkout, so it cannot be kept. Reject it without keeping the branch.");
    if (!record || !repoPath || !isGitCheckout(repoPath)) throw gone;
    try {
      await repoGit(repoPath, ["rev-parse", "--verify", "--quiet", `refs/heads/${record.branch}^{commit}`]);
    } catch {
      throw gone;
    }
    return clean({ branch: record.branch, path: record.path, prUrl: change.pr?.url, baseCommit: record.baseCommit, at });
  }

  /**
   * Deletes a kept branch on GitHub, when the project has a pull request host. GitHub refusing is
   * logged and changes nothing else. Call only while holding the yard's lock, after removeWorkspace.
   */
  private async deleteKeptRemote(project: Project, workItemId: string, kept: KeptBranch, actor: Actor): Promise<void> {
    const host = this.changeHost;
    const repo = this.hostRepo(project);
    if (!host || !repo || !kept.prUrl) return;
    const ref = { type: "work" as const, id: workItemId };
    try {
      await host.deleteBranch(repo, kept.branch);
      this.record({ actor, projectId: project.id, action: "change.remote-branch-deleted", subject: workItemId, ref, detail: `${kept.branch} deleted on GitHub` });
    } catch (error) {
      this.record({
        actor,
        projectId: project.id,
        action: "change.branch-held",
        subject: workItemId,
        ref,
        detail: `The kept branch ${kept.branch} could not be deleted on GitHub: ${errorText(error)}`,
      });
    }
  }

  /** Removes a build's worktree and branch (the branch stays with `keepBranch`). Best effort: it never throws. */
  private async removeWorkspace(project: Project, workItemId: string, options: { keepBranch?: boolean } = {}): Promise<void> {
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
      if (!options.keepBranch) await repoGit(repoPath!, ["branch", "-q", "-D", `shipyard/${workItemId}`]).catch(() => undefined);
    }
    try {
      this.yard.remove(".state", "builds", project.id, `${workItemId}.json`);
    } catch {
      // as above
    }
  }

  /**
   * After a build job ended: if its work item is still `building` no change was proposed, so the
   * workspace goes and the item returns to `ready`. When `error` is a `ChecksFailedError` (checks still
   * failing after the repair rounds), the branch is kept, local only, as `failedBuild`.
   * Call only while holding the yard's lock.
   */
  private async abandonBuild(job: Job, actor: Actor, error?: unknown, secrets: readonly { name: string; value: string }[] = []): Promise<void> {
    const workItemId = job.params?.workItemId;
    if (typeof workItemId !== "string" || !this.workExists(job.projectId, workItemId)) return;
    const work = this.readWork(job.projectId, workItemId);
    if (work.status !== "building" && work.status !== "dropped") return;
    if (!this.yard.exists("projects", job.projectId, "project.yaml")) return;
    const project = this.loadProject(job.projectId);
    const checksFailed = work.status === "building" && !work.keptBranch && job.status === "running" && isChecksFailed(error);
    const kept = checksFailed ? await this.keepFailedBranch(project, work, job, error as ChecksFailedError, actor, secrets) : false;
    // A kept branch stays, with whatever the build committed to it; the next build recreates its worktree.
    if (!kept && !(work.status === "building" && work.keptBranch)) await this.removeWorkspace(project, workItemId);
    if (work.status === "building") {
      this.moveWork(work, "ready", actor);
      await this.yard.commit(`work.status ${job.projectId}/${work.id} ready (build ended without a change)`);
    }
  }

  /**
   * For `abandonBuild`: removes the worktree, renames the build's branch to `shipyard/<id>-failed`
   * (local only, never pushed) and records it as `failedBuild`, replacing an earlier one. False, with
   * nothing kept, when the branch cannot be read or renamed; the caller then removes it as usual.
   */
  private async keepFailedBranch(
    project: Project,
    work: WorkItem,
    job: Job,
    error: ChecksFailedError,
    actor: Actor,
    secrets: readonly { name: string; value: string }[],
  ): Promise<boolean> {
    const repoPath = project.repo.path;
    const record = this.buildRecord(project.id, work.id);
    if (!repoPath || !isGitCheckout(repoPath) || !record || !SAFE_ID.test(work.id)) return false;
    const from = `shipyard/${work.id}`;
    const branch = failedBranchName(work.id);
    try {
      const commit = (await repoGit(repoPath, ["rev-parse", "--verify", "--quiet", `refs/heads/${from}^{commit}`])).trim();
      const files = (await changedPaths(repoPath, record.baseCommit, commit).catch(() => [])).map((file) => file.path);
      await this.removeWorkspace(project, work.id, { keepBranch: true });
      await this.removeFailedBranch(project, work, actor, "a later build failed its checks too");
      await repoGit(repoPath, ["branch", "-q", "-M", from, branch]);
      // The record is committed to the yard and pushed with it, so secrets go as they do in the log.
      const first = redactSecrets(error.failed[0] ? { ...error.failed[0] } : undefined, secrets);
      const outputFile = first?.file;
      work.failedBuild = clean({
        branch,
        commit,
        command: first?.command ?? "",
        excerpt: first?.excerpt ?? "",
        jobId: job.id,
        ...(outputFile ? { outputFile } : {}),
        ...(files.length ? { files } : {}),
        at: this.iso(),
      });
      this.saveWork(work);
      this.record({
        actor,
        projectId: project.id,
        action: "change.failed-branch-kept",
        subject: work.id,
        ref: { type: "work", id: work.id },
        detail: `The build's checks still failed (${first?.command ?? "checks"}); its branch is kept locally as ${branch} at ${commit.slice(0, 12)}`,
      });
      return true;
    } catch (failure) {
      job.log.push({ at: this.iso(), message: `Could not keep the failed build's branch: ${errorText(failure)}` });
      return false;
    }
  }

  /**
   * Deletes the local branch of the work item's last failed build and clears `failedBuild`, saving the
   * work item. Does nothing when it has none. Best effort for the branch: the record goes either way.
   * Call only while holding the yard's lock; the caller commits.
   */
  private async removeFailedBranch(project: Project, work: WorkItem, actor: Actor, event: string): Promise<void> {
    const failed = work.failedBuild;
    if (!failed) return;
    const repoPath = project.repo.path;
    // Only the name the shipyard gives, never a branch a damaged record names.
    if (repoPath && isGitCheckout(repoPath) && failed.branch === failedBranchName(work.id)) {
      await repoGit(repoPath, ["branch", "-q", "-D", failed.branch]).catch(() => undefined);
    }
    delete work.failedBuild;
    this.saveWork(work);
    this.record({
      actor,
      projectId: project.id,
      action: "change.failed-branch-removed",
      subject: work.id,
      ref: { type: "work", id: work.id },
      detail: `The failed build's branch ${failed.branch} was removed: ${event}`,
    });
  }

  async removeFailedBuild(projectId: string, workItemId: string, actor: Actor): Promise<WorkItem> {
    ownerOnly(actor, "remove a failed build's branch");
    const project = this.loadProject(projectId);
    return this.yard.exclusive(async () => {
      const work = this.loadWork(projectId, workItemId);
      if (!work.failedBuild) throw new ShipyardError("conflict", `Work item ${work.id} has no failed build to remove.`);
      await this.removeFailedBranch(project, work, actor, `removed by ${describe(actor)}`);
      await this.yard.commit(`work.failed-branch-removed ${projectId}/${work.id} by ${describe(actor)}`);
      return work;
    });
  }

  // --------------------------------------------------------- review pipeline

  /** The stored state of a work item's change, if it was ever built. */
  private changeOf(projectId: string, workItemId: string): WorkChange | undefined {
    if (typeof workItemId !== "string" || !SAFE_ID.test(workItemId)) return undefined;
    if (!this.yard.exists("projects", projectId, "work", workItemId, "change.yaml")) return undefined;
    const change = this.yard.readYaml<WorkChange>("projects", projectId, "work", workItemId, "change.yaml");
    change.files ??= [];
    change.checks ??= [];
    change.outsideSpec ??= [];
    change.reviews ??= [];
    if (change.next === undefined) change.next = null;
    return change;
  }

  private requireChange(projectId: string, workItemId: string): WorkChange {
    const change = this.changeOf(projectId, workItemId);
    if (!change) throw new ShipyardError("not_found", `Work item ${String(workItemId)} has no built change.`);
    return change;
  }

  private saveChange(projectId: string, change: WorkChange): void {
    change.updatedAt = this.iso();
    // An escalation always shows on the card, wherever it was decided.
    if (change.card) {
      const others = change.card.attention.filter((line) => !line.startsWith(ESCALATED_PREFIX));
      const attention = change.escalated ? [`${ESCALATED_PREFIX}${oneLine(change.escalated)}`, ...others] : others;
      change.card = { ...change.card, attention };
    }
    this.yard.writeYaml(clean({ ...change }), "projects", projectId, "work", change.workItemId, "change.yaml");
  }

  /** Throws unless this running job was started for this work item and is of one of the given types. */
  private assertJobFor(job: Job, workItemId: string, types: readonly JobType[], what: string): void {
    if (job.status !== "running") throw new ShipyardError("conflict", `Job ${job.id} is no longer running.`);
    if (!types.includes(job.type) || job.params?.workItemId !== workItemId) {
      throw new ShipyardError("invalid", `Only a ${types.join(" or ")} job started for this work item can ${what}.`);
    }
  }

  private specOf(projectId: string, workItemId: string): WorkSpec | undefined {
    if (!this.yard.exists("projects", projectId, "work", workItemId, "spec.md")) return undefined;
    const { meta, body } = this.yard.readDoc<SpecMeta>("projects", projectId, "work", workItemId, "spec.md");
    return { ...meta, body };
  }

  /** The areas the accepted spec names; `classifyPaths` lets new files inherit from them. */
  private specAreas(projectId: string, workItemId: string): string[] {
    return this.specOf(projectId, workItemId)?.areaIds ?? [];
  }

  private outsideSpec(projectId: string, workItemId: string, files: ChangedFile[]): string[] {
    const specAreas = this.specAreas(projectId, workItemId);
    return [...new Set(files.map((file) => file.areaId ?? "(no area)"))].filter((id) => !specAreas.includes(id));
  }

  /** The project's GitHub repository as `owner/repo`, when there is a host to talk to and the remote is on GitHub. */
  private hostRepo(project: Project): string | undefined {
    return this.changeHost ? githubRepo(project.repo.remote) : undefined;
  }

  /** The branch a change is merged into: the default branch, or the branch its build started from when none is set. */
  private async mergeTarget(project: Project, repoPath: string, workItemId: string): Promise<string> {
    if (project.repo.defaultBranch?.trim()) return this.defaultBranch(project, repoPath);
    return this.buildRecord(project.id, workItemId)?.from ?? (await this.defaultBranch(project, repoPath));
  }

  /** Posts on the pull request. A comment that cannot be posted never stops the work. */
  private async commentOnPr(change: WorkChange, body: string): Promise<void> {
    if (!change.pr || !this.changeHost) return;
    try {
      await this.changeHost.comment(change.pr, body);
    } catch (error) {
      console.warn(`shipyard: could not comment on ${change.pr.url}: ${errorText(error)}`);
    }
  }

  /** Posts the latest screenshots' list on the work item's source issue. A comment that cannot be posted never stops the work. */
  private async commentProofOnIssue(project: Project, work: WorkItem, change: WorkChange): Promise<void> {
    const body = proofIssueComment(work, change.proofs?.at(-1), this.publicUrl);
    if (!body || work.source.type !== "github-issue" || project.mode.access !== "act" || !this.changeHost?.commentOnIssue) return;
    try {
      await this.changeHost.commentOnIssue(work.source.repo, work.source.number, body);
    } catch (error) {
      console.warn(`shipyard: could not comment on ${work.source.url}: ${errorText(error)}`);
    }
  }

  /**
   * Posts the latest screenshots in a comment on the pull request, uploaded by the host. Never
   * throws: what was not posted, and why, goes to the job's log, and the change is not touched.
   */
  private async postProofOnPr(job: Job, change: WorkChange, criteria: readonly string[]): Promise<void> {
    const set = change.proofs?.at(-1);
    const comment = proofPrComment(set, criteria, change.builtWithSecrets === true);
    if (!comment || !set || !change.pr || !this.changeHost) return;
    const note = (message: string) => job.log.push({ at: this.iso(), message });
    try {
      // Captions were redacted when they were submitted; this catches a secret set since.
      const secrets = this.readSecrets()[job.projectId] ?? [];
      const body = redactSecrets(comment.body, secrets);
      if (comment.shots.length === 0) {
        await this.changeHost.comment(change.pr, body);
        return;
      }
      if (!this.changeHost.commentWithImages) throw new NoAttachError("The GitHub host cannot upload pictures.");
      const images = comment.shots.map((shot) => ({
        path: this.yard.path(...proofPath(job.projectId, change.workItemId, set.jobId), shot.file),
        alt: redactSecrets(oneLine(shot.caption), secrets),
      }));
      await this.changeHost.commentWithImages(change.pr, body, images);
      note(`Posted ${comment.shots.length === 1 ? "1 screenshot" : `${comment.shots.length} screenshots`} in a comment on ${change.pr.url}.`);
    } catch (error) {
      if (error instanceof NoAttachError) {
        note(`No screenshot was posted on ${change.pr.url}: ${errorText(error)}`);
        return;
      }
      if (comment.shots.length === 0) note(`The proof comment was not posted on ${change.pr.url}: ${errorText(error)}`);
      for (const shot of comment.shots) note(`The screenshot "${shot.file}" was not posted on ${change.pr.url}: ${errorText(error)}`);
    }
  }

  /** For build and revise: records what was built. Files, tier and outsideSpec are computed here, never taken from the job. */
  private async submitChange(
    job: Job,
    workItemId: string,
    input: { account: string; details?: string; prText?: string; card?: DecisionCardInput; checks: CheckResult[]; proof?: ProofInput[]; proofNote?: string },
    actor: Actor,
    options: SubmitOptions = {},
    /** The job's proof folder, or the shipyard's reason for not asking for screenshots. */
    proofFrom: { dir: string } | { reason: string } = { reason: NO_PROOF_FOLDER },
    /** The job ran with the project's secrets: the change is marked so the owner checks its screenshots. */
    withSecrets = false,
  ): Promise<WorkChange> {
    this.assertJobFor(job, workItemId, ["build", "revise"], "submit its change");
    if (!input || typeof input !== "object" || typeof input.account !== "string") {
      throw new ShipyardError("invalid", "A change needs the builder's account of what it did.");
    }
    if (input.details !== undefined && typeof input.details !== "string") {
      throw new ShipyardError("invalid", "The details of an account must be text.");
    }
    if (input.prText !== undefined && input.prText !== null && typeof input.prText !== "string") {
      throw new ShipyardError("invalid", "The text for the pull request must be text.");
    }
    const checks = checkChecks(input.checks);
    // The agent's own words stay within the limits; the core's facts and lines are added below.
    const first = job.type === "build";
    const account = trimEnd(input.account);
    const agentCard = input.card === undefined || input.card === null ? undefined : checkCardShape(input.card);
    const overruns: LengthOverrun[] = [];
    checkWords(overruns, "account", account, first ? TEXT_LIMITS.builderAccountWords : TEXT_LIMITS.reviserAccountWords);
    const prText = isText(input.prText) ? input.prText.trim() : undefined;
    if (prText) checkWords(overruns, "prText", prText, TEXT_LIMITS.prTextWords);
    if (agentCard) overruns.push(...checkCardLimits(agentCard));
    // After its shorten rounds a job may hand over text still over a limit: it is kept as written and marked.
    if (overruns.length > 0 && options.acceptOverLimit !== true) throw new TooLongError(overruns);
    const details = isText(input.details) ? trimEnd(input.details) : undefined;
    return this.yard.exclusive(async () => {
      const project = this.loadProject(job.projectId);
      if (project.mode.access !== "act") {
        throw new ShipyardError("forbidden", `Project ${project.id} is in observe mode; no change can be submitted.`);
      }
      const work = this.loadWork(project.id, workItemId);
      const record = this.buildRecord(project.id, workItemId);
      const existing = this.changeOf(project.id, workItemId);
      const stateOk = first ? work.status === "building" : work.status === "in-review" && existing?.next === "revise";
      if (!stateOk || !record || !fs.existsSync(record.path)) {
        throw new ShipyardError("conflict", `Work item ${work.id} is ${work.status}; a ${job.type} job cannot submit a change for it now.`);
      }
      const policy = this.loadPolicy(project.id);
      const headCommit = (await repoGit(record.path, ["rev-parse", "HEAD"])).trim();
      if (!first && (await isMerging(record.path))) {
        throw new ShipyardError("conflict", "The merge of the target branch into the change was not finished, so the revision cannot be submitted.");
      }
      // After a conflicting update, the revision merged the target in: its tip is the new base.
      const baseCommit = first ? record.baseCommit : await this.currentBase(record, existing, headCommit);
      const files = classifyPaths(policy, await changedPaths(record.path, baseCommit, headCommit), this.specAreas(project.id, work.id));
      if (files.length === 0) throw new ShipyardError("invalid", "Nothing differs from the base, so there is no change to submit.");
      const blocked = files.filter((file) => file.tier === 0);
      if (blocked.length > 0) {
        throw new ShipyardError(
          "forbidden",
          `The change touches paths in tier 0 (observe only) areas: ${this.tierZeroText(project.id, blocked, policy)}`,
        );
      }
      const outsideSpec = this.outsideSpec(project.id, work.id, files);
      const dependencies = await newDependencies(record.path, baseCommit, headCommit, files).catch(() => ({ added: [], changed: [] }));
      const computedTier = changeTier(files, checks);
      // A new or changed dependency brings code nobody in the shipyard read: it never merges without a person.
      const tier: Tier = computedTier === 1 && dependencies.added.length + dependencies.changed.length > 0 ? 2 : computedTier;
      const tierReasons = submitReasons(files, checks, dependencies);
      const ref = { type: "work" as const, id: work.id };
      const round = first || !existing ? 0 : roundsUsed(existing);
      const spec = this.specOf(project.id, work.id);
      const lines = await lineCounts(record.path, baseCommit, headCommit).catch(() => ({ added: 0, removed: 0 }));
      const card = changeCard(agentCard, {
        facts: {
          files: files.length,
          linesAdded: lines.added,
          linesRemoved: lines.removed,
          tier,
          checksPassed: checks.filter((check) => check.ok).length,
          checksFailed: checks.filter((check) => !check.ok).length,
          checksSkipped: skippedChecks(project.build?.checks ?? [], checks).length,
          outsideSpec,
          round,
        },
        required: requiredAttention({
          files,
          checks,
          configured: project.build?.checks ?? [],
          outsideSpec,
          escalated: first ? undefined : existing?.escalated,
          assumptions: specAssumptions(spec?.assumptions, spec?.assumptionRecords).filter((entry) => entry.state === "kept").length,
          dependencies,
        }),
        first,
      });
      const entry: ChangeAccount = clean({ round, account, details, prText, at: this.iso(), jobId: job.id });
      const proof = this.keepProof(job, project.id, work.id, headCommit, spec?.acceptanceCriteria.length ?? 0, input, proofFrom);
      // The latest account in full, as older readers expect it.
      const latest = details ? `${account}\n\n${details}` : account;
      let change: WorkChange;
      if (first || !existing) {
        change = {
          workItemId: work.id,
          branch: record.branch,
          baseCommit: record.baseCommit,
          headCommit,
          files,
          tier,
          checks,
          outsideSpec,
          reviews: [],
          card,
          ...(overruns.length > 0 ? { lengthOverruns: overruns } : {}),
          ...(tierReasons.length > 0 ? { tierReasons } : {}),
          account: latest,
          accounts: [entry],
          proofs: [proof],
          ...(withSecrets ? { builtWithSecrets: true } : {}),
          next: this.hostRepo(project) ? "open-pr" : "review",
          budgetUsd: job.budgetUsd,
          spentUsd: 0,
          updatedAt: this.iso(),
        };
        this.saveChange(project.id, change);
        this.submitted.add(job.id);
        await this.removeFailedBranch(project, work, actor, "the next build proposed a change");
        this.moveWork(work, "in-review", actor);
        this.record({ actor, projectId: project.id, action: "change.built", subject: work.id, ref, detail: `${files.length} file(s) on ${record.branch}, tier ${tier}` });
      } else {
        const moved = existing.headCommit !== headCommit;
        if (!moved) {
          // Nothing changed, so the change as a whole is what it was: its headline stays, the reviser's bullets are added.
          if (existing.card?.headline) card.headline = existing.card.headline;
          entry.note = "No file changed in this round: the change is the same as after the previous round.";
        }
        if (existing.pr && this.changeHost && moved) {
          await this.changeHost.pushBranch(existing.pr.repo, project.repo.path!, existing.branch);
        }
        if (baseCommit !== record.baseCommit) {
          this.yard.writeJson({ ...record, baseCommit }, ".state", "builds", project.id, `${work.id}.json`);
        }
        const after = existing.sentBack
          ? existing.sentBack.reason === "github-checks"
            ? "the shipyard sent it back (checks failing on GitHub)"
            : `the shipyard sent it back (${existing.sentBack.reason === "conflict" ? "a conflict with" : "checks failing after merging"} \`${existing.sentBack.target}\`)`
          : `review round ${existing.reviews.length}`;
        // Earlier accounts are kept as they were written; this round's is added after them.
        const accounts = [...(existing.accounts ?? []), entry];
        // This job's screenshots are the ones shown; earlier jobs' stay stored, reachable by their job.
        const proofs = [...(existing.proofs ?? []), proof];
        change = { ...existing, baseCommit, headCommit, files, tier, checks, outsideSpec, card, account: latest, accounts, proofs, next: "review" };
        if (withSecrets) change.builtWithSecrets = true;
        // The mark describes the latest round's text only.
        if (overruns.length > 0) change.lengthOverruns = overruns;
        else delete change.lengthOverruns;
        if (tierReasons.length > 0) change.tierReasons = tierReasons;
        else delete change.tierReasons;
        delete change.held;
        // The send-back is answered, and an earlier update no longer describes the head.
        delete change.sentBack;
        delete change.update;
        delete change.githubChecks;
        // So is a conflict the owner asked an agent to resolve, and the branch state read for the old head.
        delete change.conflict;
        delete change.branchState;
        this.saveChange(project.id, change);
        this.record({ actor, projectId: project.id, action: "change.revised", subject: work.id, ref, detail: `${files.length} file(s), now at ${headCommit.slice(0, 12)}, tier ${tier}` });
        // The pull request gets the card, the agent's text for it and a link, not the account.
        // The text was redacted when it was submitted; this catches a secret set since.
        const forPr = prText ? ["", PR_TEXT_HEADING, "", redactSecrets(prText, this.secretsOf(project.id))] : [];
        const summary = [cardMarkdown(card), ...forPr, "", itemLink(this.publicUrl, project.id, work.id)].join("\n");
        await this.commentOnPr(
          change,
          moved
            ? `**Revised** after ${after}. Now at \`${headCommit.slice(0, 12)}\`.\n\n${summary}`
            : `**No revision** after ${after}: the builder changed nothing.\n\n${summary}`,
        );
        // Before the pull request is open, its opening posts them instead.
        if (existing.pr) {
          await this.commentProofOnIssue(project, work, change);
          await this.postProofOnPr(job, change, spec?.acceptanceCriteria ?? []);
        }
      }
      if (overruns.length > 0) {
        this.record({ actor, projectId: project.id, action: "change.over-limit", subject: work.id, ref, detail: overruns.map(overrunExcess).join("; ") });
      }
      await this.yard.commit(`change.${first ? "built" : "revised"} ${project.id}/${work.id} by ${describe(actor)}`);
      return change;
    });
  }

  /** For review and revise: the workspace of a change that is already built. */
  private async getWorkspace(job: Job, workItemId: string, options: { reset?: boolean } = {}): Promise<Workspace> {
    this.assertJobFor(job, workItemId, ["review", "revise"], "use its workspace");
    return this.yard.exclusive(async () => {
      const record = this.buildRecord(job.projectId, workItemId);
      const change = this.changeOf(job.projectId, workItemId);
      if (!record || !change || change.next !== job.type || !fs.existsSync(record.path)) {
        throw new ShipyardError("conflict", `Work item ${workItemId} has no workspace for a ${job.type} job now.`);
      }
      if (options.reset) {
        if (job.type !== "revise") throw new ShipyardError("invalid", "Only a revise job may reset the workspace.");
        // Uncommitted leftovers of a failed attempt go; ignored files (installed dependencies) stay.
        await repoGit(record.path, ["reset", "-q", "--hard", "HEAD"]);
        await repoGit(record.path, ["clean", "-fdq"]);
        // Sent back for a conflict: the shipyard redoes the merge and leaves the conflict markers
        // in place for the agent to resolve. Committing the revision finishes the merge.
        const sentBack = change.sentBack;
        if (sentBack?.reason === "conflict" && !(await isAncestor(record.path, sentBack.targetCommit, "HEAD"))) {
          await repoGit(record.path, [...BUILD_GIT, "merge", "--no-ff", "--no-commit", "--no-verify", "-q", sentBack.targetCommit]).catch(() => undefined);
        }
      }
      return { path: record.path, branch: record.branch, baseCommit: record.baseCommit };
    });
  }

  private async diffBetween(project: Project, base: unknown, head: unknown): Promise<{ diff: string; truncated: boolean; available: boolean }> {
    const gone = { diff: "", truncated: false, available: false };
    const repoPath = project.repo.path;
    if (!isCommit(base) || !isCommit(head) || !repoPath || !isGitCheckout(repoPath)) return gone;
    try {
      await repoGit(repoPath, ["cat-file", "-e", `${base}^{commit}`]);
      await repoGit(repoPath, ["cat-file", "-e", `${head}^{commit}`]);
      const diff = await repoGit(repoPath, ["diff", "--no-color", "--no-ext-diff", "--no-textconv", "-M", base, head]);
      if (diff.length > MAX_DIFF_CHARS) return { diff: diff.slice(0, MAX_DIFF_CHARS), truncated: true, available: true };
      return { diff, truncated: false, available: true };
    } catch {
      return gone;
    }
  }

  async getChangeDiff(projectId: string, itemId: string): Promise<{ diff: string; truncated: boolean; available: boolean }> {
    const project = this.loadProject(projectId);
    const item = this.loadItem(projectId, itemId);
    const payload = item.payload as Partial<ChangePayload> | undefined;
    if (item.kind !== "change" || !payload || !isCommit(payload.baseCommit) || !isCommit(payload.headCommit)) {
      throw new ShipyardError("invalid", `Item ${itemId} is not a change.`);
    }
    return this.diffBetween(project, payload.baseCommit, payload.headCommit);
  }

  async getWorkChangeDiff(projectId: string, workItemId: string): Promise<{ diff: string; truncated: boolean; available: boolean }> {
    const project = this.loadProject(projectId);
    this.loadWork(projectId, workItemId);
    const change = this.requireChange(projectId, workItemId);
    return this.diffBetween(project, change.baseCommit, change.headCommit);
  }

  /** For open-pr: pushes the branch and opens the pull request. */
  private async openPullRequest(job: Job, workItemId: string, actor: Actor): Promise<WorkChange> {
    this.assertJobFor(job, workItemId, ["open-pr"], "open its pull request");
    return this.yard.exclusive(async () => {
      const project = this.loadProject(job.projectId);
      const work = this.loadWork(project.id, workItemId);
      const change = this.requireChange(project.id, workItemId);
      if (work.status !== "in-review" || change.next !== "open-pr") {
        throw new ShipyardError("conflict", `Work item ${work.id} is not waiting for a pull request to be opened.`);
      }
      if (project.mode.access !== "act") {
        throw new ShipyardError("forbidden", `Project ${project.id} is in observe mode; nothing is pushed.`);
      }
      const host = this.changeHost;
      const repo = this.hostRepo(project);
      const repoPath = project.repo.path;
      if (!host || !repo || !repoPath || !isGitCheckout(repoPath)) {
        // Nothing to open: the change goes on without a pull request and will merge locally.
        change.next = "review";
        delete change.held;
        this.saveChange(project.id, change);
        await this.yard.commit(`change.pr-skipped ${project.id}/${work.id}`);
        return change;
      }
      const target = await this.mergeTarget(project, repoPath, work.id);
      const remoteTip = await host.fetchBranch(repo, repoPath, target);
      const onRemote = await repoGit(repoPath, ["merge-base", "--is-ancestor", change.baseCommit, remoteTip]).then(
        () => true,
        () => false,
      );
      if (!onRemote) {
        throw new ShipyardError(
          "conflict",
          `The local branch "${target}" has commits that are not on GitHub (${repo}), so a pull request would include them. Push "${target}" first, then start the open-pr task again.`,
        );
      }
      await host.pushBranch(repo, repoPath, change.branch);
      const spec = this.specOf(project.id, work.id);
      change.pr = await host.openPullRequest(repo, {
        head: change.branch,
        base: target,
        title: work.title,
        // The agent's text was redacted when it was submitted; this catches a secret set since.
        body: redactSecrets(pullRequestBody(work, spec, change, repo, this.publicUrl), this.secretsOf(project.id)),
      });
      change.next = "review";
      delete change.held;
      this.saveChange(project.id, change);
      this.record({ actor, projectId: project.id, action: "change.pr-opened", subject: work.id, ref: { type: "work", id: work.id }, detail: change.pr.url });
      await this.commentProofOnIssue(project, work, change);
      await this.postProofOnPr(job, change, spec?.acceptanceCriteria ?? []);
      await this.yard.commit(`change.pr-opened ${project.id}/${work.id} by ${describe(actor)}`);
      return change;
    });
  }

  /** For review: records the round and decides what comes next. The reviewer never decides whether it passed. */
  private async recordReview(job: Job, workItemId: string, review: ReviewInput, actor: Actor): Promise<WorkChange> {
    this.assertJobFor(job, workItemId, ["review"], "record its review");
    const checked = checkReview(review);
    return this.yard.exclusive(async () => {
      const project = this.loadProject(job.projectId);
      const work = this.loadWork(project.id, workItemId);
      const change = this.requireChange(project.id, workItemId);
      if (work.status !== "in-review" || change.next !== "review") {
        throw new ShipyardError("conflict", `Work item ${work.id} is not waiting for a review.`);
      }
      // A review that skipped some of the spec's acceptance criteria has not verified the change.
      const wanted = this.specOf(project.id, work.id)?.acceptanceCriteria?.length ?? 0;
      const passed = reviewPassed(checked) && checked.criteria.length >= wanted;
      const round: ReviewRound = {
        round: change.reviews.length + 1,
        jobId: job.id,
        at: this.iso(),
        headCommit: change.headCommit,
        passed,
        summary: checked.summary,
        findings: checked.findings,
        criteria: checked.criteria,
      };
      change.reviews.push(round);
      const blocking = round.findings.filter((finding) => finding.severity === "blocking").length;
      // The shipyard's send-backs count as rounds too.
      const sendBacks = change.sendBacks?.length ?? 0;
      // The review of a branch the owner resolved by hand: whatever it found, the change goes back to a person.
      const hand = change.handResolution;
      const handReview = hand?.state === "adopted" && hand.tip === change.headCommit && hand.reviewedAt === undefined;
      if (hand && handReview) {
        change.next = "merge";
        change.handResolution = { ...hand, reviewedAt: this.iso() };
        change.escalated = `${hand.commits.length} commit(s) on the branch were not written by a shipyard agent; ${describe(hand.by)} said the branch was resolved by hand. The agent review of them ${
          passed ? "passed" : `did not pass: ${blocking} blocking finding(s)`
        }. A person has to decide.${
          hand.pastRoundLimit ? ` The change had used all ${MAX_REVIEW_ROUNDS} review rounds; the limit was waived this once because a person did the work.` : ""
        }`;
      } else if (passed) {
        change.next = "merge";
      } else if (roundsUsed(change) < MAX_REVIEW_ROUNDS) {
        change.next = "revise";
      } else {
        change.next = "merge";
        change.escalated = `The agent review did not pass after ${change.reviews.length} rounds${
          sendBacks > 0 ? ` and ${sendBacks} send-back(s) by the shipyard` : ""
        }; ${blocking} blocking finding(s) remain. A person has to decide.`;
      }
      delete change.held;
      this.saveChange(project.id, change);
      this.record({
        actor,
        projectId: project.id,
        action: "change.reviewed",
        subject: work.id,
        ref: { type: "work", id: work.id },
        detail: `round ${round.round}: ${passed ? "passed" : `not passed, ${blocking} blocking finding(s)`}`,
      });
      await this.commentOnPr(change, reviewComment(round, wanted, change.escalated));
      await this.yard.commit(`change.reviewed ${project.id}/${work.id} round ${round.round}`);
      return change;
    });
  }

  private newChangeItem(work: WorkItem, change: WorkChange, tier: Tier, actor: Actor, jobId: string | undefined): QueueItem {
    const at = this.iso();
    return {
      id: this.newId("q", (id) => this.yard.exists("projects", work.projectId, "queue", `${id}.md`)),
      projectId: work.projectId,
      kind: "change",
      title: work.title,
      body: accountsBody(change),
      anchor: { commit: change.headCommit, date: at.slice(0, 10) },
      evidence: [],
      payload: changePayload(change),
      status: "pending",
      tier,
      proposedBy: actor,
      ...(jobId ? { jobId } : {}),
      createdAt: at,
    };
  }

  /**
   * For merge, under the project's merge lock: brings the change up to date with its target
   * branch when that moved (the shipyard's own merge commit, then `check`), then merges when the
   * policy allows it without a person, otherwise hands the change to a person. A conflict or a
   * failing check sends the change back to `revise` instead.
   */
  private async finalizeChange(
    job: Job,
    workItemId: string,
    actor: Actor,
    options: { check?: (workspace: Workspace) => Promise<CheckResult[]> } = {},
  ): Promise<{ merged: boolean; change: WorkChange }> {
    this.assertJobFor(job, workItemId, ["merge"], "finalize its change");
    return this.withMergeLock(job.projectId, async () => {
      const step = await this.yard.exclusive(() => this.updateBeforeMerge(job, workItemId, actor));
      if (step.kind === "done") return step.result;
      if (step.kind === "check") {
        let checks: CheckResult[] = [];
        if (options.check) {
          try {
            checks = await options.check(step.workspace);
          } catch (error) {
            checks = [{ command: "(setup and checks)", ok: false, exitCode: null, durationMs: 0, outputTail: errorText(error).slice(-4000) }];
          }
        }
        const after = await this.yard.exclusive(() => this.recordUpdateChecks(job, workItemId, checks, actor));
        if (after) return after;
      }
      return this.finalizeAfterUpdate(job, workItemId, actor);
    });
  }

  /**
   * The first part of the merge step. When the target branch has moved past the change's base,
   * merges its tip into the change's branch as the shipyard's own commit (never a rebase) and
   * asks for the checks; on a conflict, sends the change back to `revise` (or, past the round
   * limit, to a person). Call only while holding the yard's lock and the merge lock.
   */
  private async updateBeforeMerge(
    job: Job,
    workItemId: string,
    actor: Actor,
  ): Promise<{ kind: "go" } | { kind: "check"; workspace: Workspace } | { kind: "done"; result: { merged: boolean; change: WorkChange } }> {
    this.assertJobFor(job, workItemId, ["merge"], "finalize its change");
    const project = this.loadProject(job.projectId);
    const work = this.loadWork(project.id, workItemId);
    const change = this.requireChange(project.id, workItemId);
    if (work.status !== "in-review" || change.next !== "merge") {
      throw new ShipyardError("conflict", `Work item ${work.id} is not waiting to be merged.`);
    }
    const record = this.buildRecord(project.id, work.id);
    const repoPath = project.repo.path;
    if (project.mode.access !== "act" || !record || !fs.existsSync(record.path) || !repoPath || !isGitCheckout(repoPath)) return { kind: "go" };
    const workspace = (baseCommit: string): Workspace => ({ path: record.path, branch: record.branch, baseCommit });
    // An update made earlier whose checks never finished (the merge task was interrupted): check it now.
    if (change.update && change.update.commit === change.headCommit && change.update.checkedAt === undefined) {
      return { kind: "check", workspace: workspace(record.baseCommit) };
    }
    const head = (await repoGit(record.path, ["rev-parse", "HEAD"])).trim();
    // A branch that moved after the review is not updated; the merge refuses it.
    if (head !== change.headCommit) return { kind: "go" };
    const target = await this.mergeTarget(project, repoPath, work.id);
    let tip: string;
    try {
      tip =
        change.pr && this.changeHost
          ? await this.changeHost.fetchBranch(change.pr.repo, repoPath, target)
          : (await repoGit(repoPath, ["rev-parse", "--verify", "--quiet", `refs/heads/${target}^{commit}`])).trim();
    } catch {
      return { kind: "go" }; // the merge reports what is wrong with the target
    }
    if (tip === change.baseCommit || (await isAncestor(record.path, tip, change.headCommit))) return { kind: "go" };

    const ref = { type: "work" as const, id: work.id };
    const message = `Update ${change.branch} with ${target}\n\nThe shipyard merged ${target} at ${tip.slice(0, 12)} into the change for work item ${work.id} before merging it. This commit was made by the shipyard, not by an agent.`;
    try {
      await repoGit(record.path, [...BUILD_GIT, "merge", "--no-ff", "--no-verify", "-q", "-m", message, tip]);
    } catch (error) {
      const unmerged = await repoGit(record.path, ["diff", "--name-only", "--diff-filter=U", "-z"]).catch(() => "");
      const files = unmerged.split("\0").filter(Boolean);
      // The worktree goes back to the reviewed commit. The revision redoes the merge and resolves it.
      await repoGit(record.path, ["merge", "--abort"]).catch(() => undefined);
      await repoGit(record.path, ["reset", "-q", "--hard", change.headCommit]).catch(() => undefined);
      if (files.length === 0) {
        throw new ShipyardError("conflict", `The change could not be brought up to date with "${target}": ${firstLine(errorText(error))}`);
      }
      const sentBack: SentBack = { reason: "conflict", at: this.iso(), target, targetCommit: tip, files, checks: [] };
      const why = `"${target}" moved since the change was built, and merging it into the change conflicts in ${files.length} file(s): ${files.join(", ")}.`;
      if (roundsUsed(change) + 1 > MAX_REVIEW_ROUNDS) {
        change.escalated = `${why} The change has already used ${roundsUsed(change)} of ${MAX_REVIEW_ROUNDS} rounds, so it is not sent back again. A person has to decide.`;
        this.saveChange(project.id, change);
        this.record({ actor, projectId: project.id, action: "change.update-conflict", subject: work.id, ref, detail: change.escalated });
        await this.yard.commit(`change.update-conflict ${project.id}/${work.id}`);
        return { kind: "go" };
      }
      await this.sendBack(project.id, work, change, sentBack, why, actor);
      return { kind: "done", result: { merged: false, change } };
    }
    const commit = (await repoGit(record.path, ["rev-parse", "HEAD"])).trim();
    // The tip that was merged in is the change's new base, so its files are still its own.
    const reviewedCommit = change.headCommit;
    this.yard.writeJson({ ...record, baseCommit: tip }, ".state", "builds", project.id, `${work.id}.json`);
    const files = classifyPaths(this.loadPolicy(project.id), await changedPaths(record.path, tip, commit), this.specAreas(project.id, work.id));
    change.update = { commit, reviewedCommit, targetCommit: tip, checks: [], at: this.iso() };
    change.baseCommit = tip;
    change.headCommit = commit;
    change.files = files;
    change.outsideSpec = this.outsideSpec(project.id, work.id, files);
    delete change.held;
    delete change.branchState;
    this.saveChange(project.id, change);
    this.record({
      actor,
      projectId: project.id,
      action: "change.updated",
      subject: work.id,
      ref,
      detail: `merged ${target} at ${tip.slice(0, 12)} as ${commit.slice(0, 12)}; the checks run next`,
    });
    await this.yard.commit(`change.updated ${project.id}/${work.id}`);
    return { kind: "check", workspace: workspace(tip) };
  }

  /**
   * After the checks of an update: records them. Passing, the update is pushed to the pull request
   * and the merge goes on (returns undefined). Failing, the change goes back to `revise`, or past
   * the round limit to a person. Call only while holding the yard's lock and the merge lock.
   */
  private async recordUpdateChecks(
    job: Job,
    workItemId: string,
    checks: CheckResult[],
    actor: Actor,
  ): Promise<{ merged: boolean; change: WorkChange } | undefined> {
    this.assertJobFor(job, workItemId, ["merge"], "record the checks of its update");
    const project = this.loadProject(job.projectId);
    const work = this.loadWork(project.id, workItemId);
    const change = this.requireChange(project.id, workItemId);
    const update = change.update;
    if (work.status !== "in-review" || change.next !== "merge" || !update || update.commit !== change.headCommit) {
      throw new ShipyardError("conflict", `Work item ${work.id} is not waiting for the checks of an update.`);
    }
    const checked = checkChecks(checks);
    update.checks = checked;
    update.checkedAt = this.iso();
    change.checks = checked;
    const failed = checked.filter((check) => !check.ok);
    const ref = { type: "work" as const, id: work.id };
    const target = await this.mergeTarget(project, project.repo.path ?? "", work.id).catch(() => "the target branch");
    if (failed.length > 0) {
      const why = `"${target}" moved since the change was built, and after the shipyard merged it into the change ${failed.length} of ${checked.length} setup or check command(s) failed: ${failed
        .map((check) => `\`${check.command}\``)
        .join(", ")}.`;
      if (roundsUsed(change) + 1 <= MAX_REVIEW_ROUNDS) {
        const sentBack: SentBack = { reason: "checks", at: this.iso(), target, targetCommit: update.targetCommit, files: [], checks: failed };
        await this.sendBack(project.id, work, change, sentBack, why, actor);
        return { merged: false, change };
      }
      change.escalated = `${why} The change has already used ${roundsUsed(change)} of ${MAX_REVIEW_ROUNDS} rounds, so it is not sent back again. A person has to decide.`;
    }
    // The pull request shows the update before anyone merges it.
    if (change.pr && this.changeHost && project.repo.path) {
      await this.changeHost.pushBranch(change.pr.repo, project.repo.path, change.branch);
    }
    this.saveChange(project.id, change);
    this.record({
      actor,
      projectId: project.id,
      action: failed.length > 0 ? "change.update-failed" : "change.update-checked",
      subject: work.id,
      ref,
      detail: failed.length > 0 ? change.escalated : checked.length > 0 ? `${checked.length} check(s) passed on ${update.commit.slice(0, 12)}` : `no checks ran on ${update.commit.slice(0, 12)}`,
    });
    await this.commentOnPr(
      change,
      `**Brought up to date** by the shipyard: \`${target}\` at \`${update.targetCommit.slice(0, 12)}\` was merged into this branch as \`${update.commit.slice(0, 12)}\`. ${
        checked.length === 0 ? "No checks ran on it." : failed.length === 0 ? `${checked.length} check(s) passed on it.` : `${failed.length} check(s) failed on it.`
      }`,
    );
    await this.yard.commit(`change.update-checked ${project.id}/${work.id}`);
    return undefined;
  }

  /**
   * Sends a change back to `revise` because of the shipyard's update, not a review. It counts as a
   * round, unless the owner asked for it (`countsAsRound: false`). Call only while holding the yard's lock.
   */
  private async sendBack(
    projectId: string,
    work: WorkItem,
    change: WorkChange,
    sentBack: SentBack,
    why: string,
    actor: Actor,
    options: { countsAsRound?: boolean } = {},
  ): Promise<void> {
    change.sentBack = sentBack;
    if (options.countsAsRound !== false) change.sendBacks = [...(change.sendBacks ?? []), sentBack];
    change.next = "revise";
    delete change.held;
    this.saveChange(projectId, change);
    this.record({ actor, projectId, action: "change.sent-back", subject: work.id, ref: { type: "work", id: work.id }, detail: why });
    await this.commentOnPr(change, `**Sent back for revision** by the shipyard. ${why}\n\nA revision follows, then the agent review again.`);
    await this.yard.commit(`change.sent-back ${projectId}/${work.id}`);
  }

  /**
   * True only when the last passed review covers the commit just before the shipyard's own update
   * commit, the update is the change's head (nothing came after it), its checks ran and passed,
   * and git confirms the commit is exactly the clean merge of the reviewed commit and the target.
   */
  private async coveredByUpdate(project: Project, change: WorkChange, last: ReviewRound): Promise<boolean> {
    const update = change.update;
    if (!update || !last.passed || update.commit !== change.headCommit || last.headCommit !== update.reviewedCommit) return false;
    if (update.checkedAt === undefined || update.checks.length === 0 || !update.checks.every((check) => check.ok)) return false;
    const repoPath = project.repo.path;
    if (!repoPath || !isGitCheckout(repoPath)) return false;
    try {
      const parents = (await repoGit(repoPath, ["rev-list", "--parents", "-n", "1", update.commit])).trim().split(" ");
      if (parents.length !== 3 || parents[1] !== update.reviewedCommit || parents[2] !== update.targetCommit) return false;
      const tree = (await repoGit(repoPath, ["rev-parse", `${update.commit}^{tree}`])).trim();
      const clean = (await repoGit(repoPath, ["merge-tree", "--write-tree", update.reviewedCommit, update.targetCommit])).trim().split("\n")[0];
      return tree !== "" && tree === clean;
    } catch {
      return false;
    }
  }

  /**
   * After accepting a change failed: whether merging the tip of its target branch into the change's
   * head conflicts, and in which files. With a pull request, the target is fetched from GitHub first.
   * Undefined when it merges cleanly or anything is in the way of finding out. Writes nothing.
   */
  private async acceptConflict(project: Project, change: WorkChange): Promise<ChangeConflict | undefined> {
    const repoPath = project.repo.path;
    if (!repoPath || !isGitCheckout(repoPath) || !isCommit(change.headCommit)) return undefined;
    try {
      const target = await this.mergeTarget(project, repoPath, change.workItemId);
      const tip =
        change.pr && this.changeHost
          ? await this.changeHost.fetchBranch(change.pr.repo, repoPath, target)
          : (await repoGit(repoPath, ["rev-parse", "--verify", "--quiet", `refs/heads/${target}^{commit}`])).trim();
      if (!isCommit(tip)) return undefined;
      const files = await mergeConflicts(repoPath, change.headCommit, tip);
      if (files.length === 0) return undefined;
      return { target, targetCommit: tip, files, at: this.iso() };
    } catch {
      return undefined;
    }
  }

  /** The last part of the merge step: merges or hands the change to a person. Takes the yard's lock. */
  private async finalizeAfterUpdate(job: Job, workItemId: string, actor: Actor): Promise<{ merged: boolean; change: WorkChange }> {
    return this.yard.exclusive(async () => {
      this.assertJobFor(job, workItemId, ["merge"], "finalize its change");
      const project = this.loadProject(job.projectId);
      const work = this.loadWork(project.id, workItemId);
      const change = this.requireChange(project.id, workItemId);
      if (work.status !== "in-review" || change.next !== "merge") {
        throw new ShipyardError("conflict", `Work item ${work.id} is not waiting to be merged.`);
      }
      // A moved branch recorded earlier does not describe this head; a merge below records it again if it still holds.
      delete change.branchMoved;
      const policy = this.loadPolicy(project.id);
      const now = classifyPaths(
        policy,
        change.files.map((file) => ({ path: file.path, status: file.status })),
        this.specAreas(project.id, work.id),
      );
      const blockedNow = now.some((file) => file.tier === 0);
      const current = changeTier(now, change.checks);
      let tier: Tier = RESTRICTIVENESS[current] > RESTRICTIVENESS[change.tier] ? current : change.tier;
      const last = change.reviews[change.reviews.length - 1];
      // Reviewed: a passed review of exactly this commit, or of the commit just before the
      // shipyard's own clean, checked update commit when that is all that came after it.
      const reviewed =
        last !== undefined && last.passed === true && (last.headCommit === change.headCommit || (await this.coveredByUpdate(project, change, last)));
      // Why a change tier 1 by its files waits: every rule that holds is recorded, even after an earlier one raised the tier.
      const byFiles = tier1BesidesUnmapped(now);
      const reasons: TierReason[] = [...(byFiles?.reasons ?? [])];
      if (byFiles && changeTier(byFiles.rest, change.checks) !== 1) reasons.push(checksReason(change.checks));
      if (byFiles) reasons.push(...sinceSubmit(change.tierReasons));
      // Without a passed review of exactly this commit, or once escalated, a person decides.
      if (tier === 1 && (change.escalated !== undefined || !reviewed)) tier = 2;
      if (byFiles && !reviewed) reasons.push({ code: "not-reviewed", text: "no agent review has passed for this exact commit" });
      if (byFiles && change.escalated !== undefined) reasons.push({ code: "escalated", text: `it was escalated to a person: ${oneLine(change.escalated)}` });
      // An account or card stored over the length limit is kept from tier 1: a person reads it first.
      if (tier === 1 && (change.lengthOverruns?.length ?? 0) > 0) tier = 2;
      if (byFiles && (change.lengthOverruns?.length ?? 0) > 0) {
        const fields = change.lengthOverruns!.map((overrun) => `\`${overrun.field}\``).join(", ");
        reasons.push({ code: "length-overrun", text: `part of its account was stored over the length limit: ${fields}` });
      }
      // Commits no shipyard agent wrote never merge without a person.
      if (tier === 1 && (change.outsideCommits?.length ?? 0) > 0) tier = 2;
      if (byFiles && (change.outsideCommits?.length ?? 0) > 0) reasons.push(outsideCommitsReason(change.outsideCommits!.length));
      const outsideSpec = this.outsideSpec(project.id, work.id, now);
      // A spec nobody read authorises tier 1 work and nothing more; unnamed tier 1 areas are only listed in outsideSpec.
      if (this.specOf(project.id, work.id)?.acceptance.mode === "auto") {
        const beyond: string[] = [];
        const notTier1 = [...new Set(now.filter((file) => file.tier !== 1).map((file) => `${file.areaId ?? "(no area)"} at tier ${file.tier}`))];
        if (notTier1.length > 0) beyond.push(`it touches paths not at tier 1: ${notTier1.join(", ")}`);
        if (beyond.length > 0) {
          if (RESTRICTIVENESS[tier] < RESTRICTIVENESS[2]) tier = 2;
          const hold = `The spec was accepted automatically (automation.acceptTier1Specs), and this change goes beyond it: ${beyond.join("; ")}. It does not merge without a person.`;
          if (!change.escalated?.includes(hold)) change.escalated = change.escalated ? `${change.escalated} ${hold}` : hold;
          if (byFiles) reasons.push({ code: "beyond-auto-spec", text: `its spec was accepted automatically and the change goes beyond it: ${beyond.join("; ")}` });
        }
      }
      if (blockedNow) tier = 3;
      // Before merging on its own, the checks GitHub runs on the pull request must pass.
      if (tier === 1 && project.mode.access === "act") {
        const gate = await this.githubChecksGate(project, work, change, actor);
        if (gate === "wait" || gate === "sent-back") return { merged: false, change };
        if (gate === "escalated") {
          tier = 2;
          if (byFiles) reasons.push({ code: "escalated", text: `it was escalated to a person: ${oneLine(change.escalated ?? "")}` });
        }
      }
      change.files = now;
      change.tier = tier;
      if (reasons.length > 0) change.tierReasons = reasons;
      else delete change.tierReasons;
      change.outsideSpec = outsideSpec;
      const item = this.newChangeItem(work, change, tier, actor, job.id);
      const ref = { type: "item" as const, id: item.id };

      if (tier === 1 && project.mode.access === "act") {
        const system: Actor = { kind: "system", id: "policy", via: "job", jobId: job.id };
        const decision = {
          by: system,
          at: this.iso(),
          edited: false,
          mode: "auto" as const,
          note: "Merged automatically: every path it touches is at tier 1, the checks passed and the agent review passed.",
        };
        try {
          this.record({ actor, projectId: project.id, action: "item.proposed", subject: item.id, ref, detail: `change: ${item.title}` });
          await this.mergeAndRecord(project, policy, { ...item, status: "accepted", decision }, change, system, "in-review");
          await this.yard.commit(`item.accepted ${project.id}/${item.id} by ${describe(system)} (auto)`);
          await this.removeWorkspace(project, work.id);
          // The merge job still holds this work item, so the learn job waits for it to end.
          await this.requestLearn(project.id, work.id);
          return { merged: true, change };
        } catch (error) {
          if (!(error instanceof ShipyardError)) throw error;
          change.held = `Not merged automatically: ${error.message}`;
          this.record({ actor: system, projectId: project.id, action: "change.held", subject: work.id, ref: { type: "work", id: work.id }, detail: change.held });
        }
      } else {
        this.record({ actor, projectId: project.id, action: "item.proposed", subject: item.id, ref, detail: `change: ${item.title}` });
      }

      change.itemId = item.id;
      change.next = "decision";
      item.payload = changePayload(change);
      this.saveItem(item);
      this.saveChange(project.id, change);
      work.changeItemId = item.id;
      this.moveWork(work, "change-review", actor);
      await this.commentOnPr(
        change,
        [
          `**Ready for a person.** ${whoAccepts(blockedNow ? 0 : tier)}`,
          ...(change.escalated ? ["", change.escalated] : []),
          ...(change.held ? ["", change.held] : []),
          "",
          "The decision is taken in the Software Shipyard's review queue, which merges this pull request when the change is accepted.",
        ].join("\n"),
      );
      await this.yard.commit(`item.proposed ${project.id}/${item.id} by ${describe(actor)}`);
      return { merged: false, change };
    });
  }

  /**
   * The checks GitHub reports for a change's head commit, before it merges on its own. Running (or
   * none reported yet, within the grace period): stores `githubChecks.waitingSince` and keeps
   * `next: "merge"`; the merge job ends and the schedule's tick starts it again. Past the limit, or
   * failed at the round limit: escalated. Failed: sent back to `revise`. Passed or none: "go". A host
   * that cannot read checks reports none. Call only while holding the yard's lock. Mutates `change`.
   */
  private async githubChecksGate(project: Project, work: WorkItem, change: WorkChange, actor: Actor): Promise<"go" | "wait" | "sent-back" | "escalated"> {
    const host = this.changeHost;
    const pr = change.pr;
    if (!pr || !host?.getChecks) return "go";
    const ref = { type: "work" as const, id: work.id };
    const earlier = change.githubChecks?.headCommit === change.headCommit ? change.githubChecks : undefined;
    // From the push: the update's checks (which push it) or the latest account (a build or revision, pushed then).
    const pushed = change.update?.commit === change.headCommit ? change.update.checkedAt : change.accounts?.at(-1)?.at;
    const since = earlier?.waitingSince ?? pushed ?? this.iso();
    const elapsed = this.now().getTime() - Date.parse(since);
    let checks: GithubCheck[] = [];
    let unreadable: string | undefined;
    try {
      const read = await host.getChecks(pr);
      // Checks of another commit (GitHub has not seen the push yet) say nothing about this one.
      if (read.headCommit === change.headCommit) checks = read.checks;
    } catch (error) {
      unreadable = errorText(error);
    }
    const names = (list: GithubCheck[]) => list.map((check) => `\`${check.name}\``).join(", ");
    const failed = checks.filter((check) => check.state === "failed");
    const running = checks.filter((check) => check.state === "running");

    if (failed.length > 0) {
      for (const check of failed) {
        if (!host.failedLog) break;
        try {
          const tail = await host.failedLog(pr, check);
          if (tail?.trim()) check.logTail = tail;
        } catch (error) {
          check.logTail = `(The failed log could not be read: ${errorText(error)})`;
        }
      }
      change.githubChecks = { headCommit: change.headCommit, checks };
      await this.recordPrRuns(project, work, change, failed);
      const why = `${failed.length} of ${checks.length} check(s) on GitHub failed on ${change.headCommit.slice(0, 12)}: ${names(failed)}.`;
      this.record({ actor, projectId: project.id, action: "change.github-checks-failed", subject: work.id, ref, detail: why });
      if (roundsUsed(change) + 1 > MAX_REVIEW_ROUNDS) {
        change.escalated = `${why} The change has already used ${roundsUsed(change)} of ${MAX_REVIEW_ROUNDS} rounds, so it is not sent back again. A person has to decide.`;
        return "escalated";
      }
      const target = await this.mergeTarget(project, project.repo.path ?? "", work.id).catch(() => "the target branch");
      const sentBack: SentBack = { reason: "github-checks", at: this.iso(), target, targetCommit: change.headCommit, files: [], checks: [], githubChecks: failed };
      await this.sendBack(project.id, work, change, sentBack, why, actor);
      return "sent-back";
    }
    if (running.length === 0 && unreadable === undefined && (checks.length > 0 || elapsed >= GITHUB_CHECKS_GRACE_MS)) {
      change.githubChecks = { headCommit: change.headCommit, checks };
      if (checks.length > 0) {
        this.record({
          actor,
          projectId: project.id,
          action: "change.github-checks-passed",
          subject: work.id,
          ref,
          detail: `${checks.length} check(s) passed on GitHub on ${change.headCommit.slice(0, 12)}: ${names(checks)}`,
        });
      }
      return "go";
    }
    if (elapsed > GITHUB_CHECKS_LIMIT_MS) {
      const minutes = GITHUB_CHECKS_LIMIT_MS / 60_000;
      change.githubChecks = { headCommit: change.headCommit, checks };
      change.escalated = running.length
        ? `${running.length} check(s) on GitHub did not finish within ${minutes} minutes of the push: ${names(running)}. The change was not merged. A person has to decide.`
        : `The checks on GitHub could not be read within ${minutes} minutes of the push: ${unreadable ?? "none were reported"} The change was not merged. A person has to decide.`;
      return "escalated";
    }
    const waiting: GithubChecksState = { headCommit: change.headCommit, checks, waitingSince: since };
    if (JSON.stringify(waiting) !== JSON.stringify(change.githubChecks)) {
      change.githubChecks = waiting;
      this.saveChange(project.id, change);
      await this.yard.commit(`change.github-checks-waiting ${project.id}/${work.id}`);
    }
    return "wait";
  }

  /**
   * When the owner (or an agent) accepts a change: refuses while checks on GitHub for its head commit
   * failed or are still running, naming them, unless `confirmChecks` was given. Checks that cannot be
   * read do not stop the accept. Call only while holding the yard's lock.
   */
  private async refuseUnconfirmedChecks(projectId: string, item: QueueItem, change: WorkChange): Promise<void> {
    const host = this.changeHost;
    if (!change.pr || !host?.getChecks) return;
    const read = await host.getChecks(change.pr).catch(() => undefined);
    if (!read || read.headCommit !== change.headCommit) return;
    change.githubChecks = { headCommit: read.headCommit, checks: read.checks };
    const failed = read.checks.filter((check) => check.state === "failed").map((check) => `\`${check.name}\``);
    const running = read.checks.filter((check) => check.state === "running").map((check) => `\`${check.name}\``);
    if (failed.length === 0 && running.length === 0) return;
    this.saveChange(projectId, change);
    item.payload = changePayload(change);
    this.saveItem(item);
    await this.yard.commit(`change.github-checks ${projectId}/${change.workItemId}`);
    const parts = [...(failed.length ? [`failed: ${failed.join(", ")}`] : []), ...(running.length ? [`still running: ${running.join(", ")}`] : [])];
    throw new ShipyardError(
      "conflict",
      `Checks on GitHub for ${change.pr.url} ${parts.join("; ")}. Nothing was merged. Confirm to merge it anyway (confirmChecks).`,
    );
  }

  /**
   * Merges an accepted change and writes every record of it. Everything is checked before the
   * merge. A local merge is undone if recording fails; a merge on GitHub cannot be undone, but
   * then the item stays pending and the next attempt finds the pull request merged and records
   * it. Call only while holding the yard's lock. Mutates `change`.
   */
  private async mergeAndRecord(
    project: Project,
    policy: Policy,
    accepted: QueueItem,
    change: WorkChange,
    actor: Actor,
    expected: "in-review" | "change-review",
  ): Promise<void> {
    if (project.mode.access !== "act") {
      throw new ShipyardError("forbidden", `Project ${project.id} is in observe mode; a change cannot be merged. It can be rejected.`);
    }
    const blocked = classifyPaths(policy, change.files, this.specAreas(project.id, change.workItemId)).filter((file) => file.tier === 0);
    if (blocked.length > 0) {
      throw new ShipyardError(
        "forbidden",
        `This change touches paths that are now tier 0 (observe only) and cannot be accepted: ${blocked.map((file) => file.path).join(", ")}. It can be rejected.`,
      );
    }
    if (!this.workExists(project.id, change.workItemId)) {
      throw new ShipyardError("conflict", `The work item of this change no longer exists: "${change.workItemId}".`);
    }
    const work = this.readWork(project.id, change.workItemId);
    const inPlace = expected === "change-review" ? work.status === "change-review" && work.changeItemId === accepted.id : work.status === "in-review";
    if (!inPlace) {
      throw new ShipyardError("conflict", `Work item ${work.id} is ${work.status}; this change is no longer the one under review.`);
    }
    const repoPath = project.repo.path;
    if (!repoPath || !isGitCheckout(repoPath)) {
      throw new ShipyardError("conflict", "The project's checkout is missing, so the change cannot be merged.");
    }

    let mergeCommit: string;
    let where: string;
    let undo: (() => Promise<void>) | undefined;
    // A kept branch is the branch being merged now. Merging on GitHub deletes it there; the callers
    // remove it locally with the workspace.
    const kept = work.keptBranch;
    let remoteGone = false;
    const host = this.changeHost;
    if (change.pr && host) {
      const pr = change.pr;
      const target = await this.mergeTarget(project, repoPath, work.id);
      const state = await host.getState(pr);
      if (state.state === "closed") {
        throw new ShipyardError("conflict", `The pull request ${pr.url} was closed on GitHub without merging. Reject this change, or reopen the pull request and accept again.`);
      }
      if (state.state === "merged") {
        mergeCommit = state.mergeCommit ?? change.headCommit;
      } else {
        // What merges must be exactly what was reviewed.
        const tip = await host.fetchBranch(pr.repo, repoPath, change.branch);
        if (tip !== change.headCommit) {
          change.branchMoved = { where: "github", tip, reviewedCommit: change.headCommit, at: this.iso() };
          throw new ShipyardError("conflict", branchMovedMessage(`The branch of ${pr.url} changed on GitHub after it was reviewed`, tip, change.headCommit));
        }
        mergeCommit = (
          await host.merge(pr, {
            title: `Merge ${change.branch}: ${work.title}`,
            body: `Work item ${work.id}. Accepted by ${describe(actor)}${accepted.decision?.mode === "auto" ? " (automatically; no person reviewed it)" : ""}.`,
          })
        ).mergeCommit;
        remoteGone = true;
      }
      const note = await this.fastForwardAfterMerge(pr.repo, repoPath, target);
      where = `${pr.url} merged as ${mergeCommit.slice(0, 12)}${note ? `; ${note}` : ""}`;
    } else {
      const before = (await repoGit(repoPath, ["rev-parse", "HEAD"])).trim();
      mergeCommit = await this.mergeChange(project, repoPath, work, change, actor);
      undo = async () => {
        await repoGit(repoPath, ["reset", "-q", "--hard", before]).catch(() => undefined);
      };
      where = `${change.branch} merged as ${mergeCommit.slice(0, 12)}`;
    }

    try {
      accepted.payload = changePayload(change);
      this.saveItem(accepted);
      work.changeItemId = accepted.id;
      work.mergeCommit = mergeCommit;
      delete work.keptBranch;
      this.finishMerge(work, actor);
      change.itemId = accepted.id;
      change.next = null;
      delete change.held;
      this.saveChange(project.id, change);
      const mode = accepted.decision?.mode;
      this.record({
        actor,
        projectId: project.id,
        action: "item.accepted",
        subject: accepted.id,
        ref: { type: "item", id: accepted.id },
        detail: mode === "auto" ? `auto: ${accepted.title}` : accepted.title,
      });
      this.record({
        actor,
        projectId: project.id,
        action: mode === "outside" ? "change.merged-outside" : "change.merged",
        subject: work.id,
        ref: { type: "work", id: work.id },
        detail: `${where} (${change.files.length} file(s), tier ${accepted.tier})`,
      });
      this.mapNewFiles(project.id, policy, change);
      this.checkBugSignal(project.id);
      if (project.automation?.watchDefaultBranch === true) this.startCiWatch(project.id, work.id, mergeCommit);
    } catch (error) {
      await undo?.();
      throw error;
    }
    if (kept && !remoteGone) await this.deleteKeptRemote(project, work.id, kept, actor);
  }

  /**
   * After a merge: adds the exact path of each new file to an area, so later changes to it are not
   * governed as tier 3. An `inherited` file goes to the area it inherited; any other added or renamed
   * file still in no area goes to `no-mapped`, created at tier 1 when missing (an existing one keeps its
   * tier). Never widens or removes a pattern and creates no queue item: the owner chose this exception
   * to "loosening always needs the owner". Saves the policy and logs; the caller commits. Hold the lock.
   */
  private mapNewFiles(projectId: string, policy: Policy, change: WorkChange): void {
    const additions = new Map<string, string[]>();
    for (const file of classifyPaths(policy, change.files, this.specAreas(projectId, change.workItemId))) {
      if (file.status !== "added" && file.status !== "renamed") continue;
      const areaId = file.inherited ? file.areaId : file.areaId === null ? NO_MAPPED_AREA : null;
      if (!areaId) continue;
      if (policy.codeAreas.find((area) => area.id === areaId)?.paths.includes(file.path)) continue;
      const paths = additions.get(areaId) ?? [];
      if (!paths.includes(file.path)) paths.push(file.path);
      additions.set(areaId, paths);
    }
    if (additions.size === 0) return;
    const actor: Actor = { kind: "system", id: "policy", via: "job" };
    const ref = { type: "work" as const, id: change.workItemId };
    for (const [areaId, paths] of additions) {
      let area = policy.codeAreas.find((entry) => entry.id === areaId);
      const existed = area !== undefined;
      if (!area) {
        area = { id: areaId, name: "no mapped", paths: [], description: "New files no area covered, mapped automatically after a merge.", tierInEffect: 1 };
        policy.codeAreas.push(area);
      }
      area.paths.push(...paths);
      this.record({
        actor,
        projectId,
        action: existed ? "policy.area-updated" : "policy.area-added",
        subject: areaId,
        ref,
        detail: `${area.name}: mapped ${paths.join(", ")} after a merge (tier ${area.tierInEffect})`,
      });
    }
    this.savePolicy(policy, this.iso());
  }

  /**
   * After a merge: for each tier 1 or 2 code area whose merged bugs reach the threshold, proposes one
   * owner-only `tier` item raising it by one, and, independently, a `hotspot` entry. Counts are read from
   * the yard's records each time (see `mergedBugs`). For each kind, only bugs merged after the area's
   * latest decided bug-signal item of that kind count, and none is proposed within `quietDays` of a
   * rejection of that kind. While a tier item is pending no other is made; a pending hotspot is rewritten
   * with the new bugs instead. Never throws: it runs inside the merge, which a failure here must not undo.
   * Writes and logs; the caller commits. Hold the lock.
   */
  private checkBugSignal(projectId: string): void {
    try {
      const { windowDays, threshold, quietDays } = this.readShipyardSettings().bugSignal;
      const now = this.now().getTime();
      const policy = this.loadPolicy(projectId);
      const queue = this.allItems(projectId);
      const bugs = this.mergedBugs(projectId, queue);
      for (const area of policy.codeAreas) {
        // Tier 3 cannot go higher; raising tier 0 by one would loosen it.
        if (area.tierInEffect !== 1 && area.tierInEffect !== 2) continue;
        /** The area's bug-signal items of `kind` and the bugs merged since the last decided one, or undefined within the quiet period. */
        const due = (kind: "tier" | "hotspot") => {
          const signals = queue.filter((item) => isBugSignalItem(item, kind) && item.areaId === area.id);
          const pending = signals.find((item) => item.status === "pending");
          const decided = signals.flatMap((item) => (item.decision ? [{ at: Date.parse(item.decision.at), rejected: item.status === "rejected" }] : []));
          const lastRejected = Math.max(...decided.filter((d) => d.rejected).map((d) => d.at));
          if (!pending && now - lastRejected < quietDays * DAY_MS) return undefined;
          const since = Math.max(now - windowDays * DAY_MS, ...decided.map((d) => d.at));
          const counted = bugs.filter((bug) => bug.areas.includes(area.id) && bug.at > since && bug.at <= now).map((bug) => bug.evidence);
          const count = counted.reduce((total, bug) => total + bug.weight, 0);
          return count < threshold ? undefined : { pending, counted, count };
        };
        const tier = due("tier");
        if (tier && !tier.pending) this.proposeBugSignalTier(policy, area, tier.counted, tier.count, windowDays);
        const hotspot = due("hotspot");
        if (hotspot) this.writeBugSignalHotspot(policy, area, hotspot.counted, hotspot.count, windowDays, hotspot.pending);
      }
    } catch (error) {
      console.warn(`shipyard: the bug signal of ${projectId} failed: ${errorText(error)}`);
    }
  }

  /** Done work items from a `bug` or `incident` issue whose change item was decided, with the areas their change touched. */
  private mergedBugs(projectId: string, queue: QueueItem[]): { at: number; areas: string[]; evidence: BugEvidence }[] {
    const decidedAt = new Map(queue.flatMap((item) => (item.kind === "change" && item.decision ? [[item.id, item.decision.at] as const] : [])));
    return this.allWork(projectId).flatMap((work) => {
      const weight = bugWeight(work);
      const mergedAt = work.changeItemId ? decidedAt.get(work.changeItemId) : undefined;
      if ((work.status !== "done" && work.status !== "incident-review") || weight === 0 || mergedAt === undefined) return [];
      const areas = [...new Set((this.changeOf(projectId, work.id)?.files ?? []).flatMap((file) => (file.areaId ? [file.areaId] : [])))];
      const evidence: BugEvidence = clean({
        workItemId: work.id,
        title: work.title,
        issueUrl: work.source.type === "github-issue" ? work.source.url : undefined,
        mergeCommit: work.mergeCommit,
        mergedAt,
        weight,
      });
      return [{ at: Date.parse(mergedAt), areas, evidence }];
    });
  }

  /** Writes the bug signal's `tier` item for `area`. */
  private proposeBugSignalTier(policy: Policy, area: CodeArea, bugs: BugEvidence[], count: number, windowDays: number): void {
    const at = this.iso();
    const from = area.tierInEffect;
    const to = (from + 1) as Tier;
    const text = bugSignalText(area, bugs, count, windowDays);
    this.proposeBugSignalItem(policy, {
      id: this.newId("q", (id) => this.yard.exists("projects", policy.projectId, "queue", `${id}.md`)),
      projectId: policy.projectId,
      kind: "tier",
      title: `${area.name}: tier ${from} to ${to} after ${count} bugs`,
      body: `${text.counted}:\n\n${text.lines}\n\nAccepting raises the area to tier ${to}. Rejecting changes nothing.`,
      areaId: area.id,
      anchor: { date: at.slice(0, 10) },
      evidence: text.evidence,
      payload: { target: { type: "code", areaId: area.id }, from, to, bugs },
      status: "pending",
      tier: tierFor(policy, "tier"),
      proposedBy: BUG_SIGNAL_ACTOR,
      createdAt: at,
    });
  }

  /** The bug signal's `hotspot` item for `area`: the bugs counted, with their dates. */
  private writeBugSignalHotspot(policy: Policy, area: CodeArea, bugs: BugEvidence[], count: number, windowDays: number, pending?: QueueItem): void {
    const text = bugSignalText(area, bugs, count, windowDays);
    const dates = bugs.map((bug) => bug.mergedAt.slice(0, 10)).sort();
    const title = `${area.name}: ${count} bugs in ${windowDays} days`;
    const body = `${text.counted}, from ${dates[0]} to ${dates[dates.length - 1]}:\n\n${text.lines}`;
    this.writeHotspot(policy, area, { title, body, evidence: text.evidence }, BUG_SIGNAL_ACTOR, pending);
  }

  /**
   * Writes a signal's `hotspot` item for `area` at the knowledge policy's tier, proposed by `actor`, or
   * rewrites `pending`, the signal's pending one, with the new text and evidence. An unchanged item is
   * left alone. Shared by the bug signal and the default-branch watch.
   */
  private writeHotspot(policy: Policy, area: CodeArea, text: { title: string; body: string; evidence: string[] }, actor: Actor, pending?: QueueItem): void {
    const { title, body, evidence } = text;
    if (pending) {
      if (pending.title === title && pending.body === body) return;
      Object.assign(pending, { title, body, evidence });
      this.saveItem(pending);
      const ref = { type: "item" as const, id: pending.id };
      this.record({ actor, projectId: policy.projectId, action: "item.updated", subject: pending.id, ref, detail: `hotspot: ${title}` });
      return;
    }
    const at = this.iso();
    this.proposeBugSignalItem(policy, {
      id: this.newId("q", (id) => this.yard.exists("projects", policy.projectId, "queue", `${id}.md`)),
      projectId: policy.projectId,
      kind: "hotspot",
      title,
      body,
      areaId: area.id,
      anchor: { date: at.slice(0, 10) },
      evidence,
      status: "pending",
      tier: tierFor(policy, "hotspot"),
      proposedBy: actor,
      createdAt: at,
    });
  }

  /** Logs and saves a new signal item as its `proposedBy`, accepting it at once when its kind is at tier 1. */
  private proposeBugSignalItem(policy: Policy, item: QueueItem): void {
    const actor = item.proposedBy;
    const ref = { type: "item" as const, id: item.id };
    this.record({ actor, projectId: item.projectId, action: "item.proposed", subject: item.id, ref, detail: `${item.kind}: ${item.title}` });
    if (item.tier === 1) {
      // As `proposeItem` does: a kind at tier 1 is accepted at once.
      item.status = "accepted";
      item.decision = { by: actor, at: item.createdAt, edited: false, mode: "auto", note: "Accepted automatically: this kind is at tier 1." };
      this.applyAccepted(policy, item);
      this.record({ actor, projectId: item.projectId, action: "item.accepted", subject: item.id, ref, detail: `auto: ${item.title}` });
    }
    this.saveItem(item);
  }

  // ------------------------------------------------------ default-branch watch

  async listCiWatches(projectId: string): Promise<CiWatch[]> {
    this.loadProject(projectId);
    return this.ciWatches(projectId);
  }

  /** The project's watch records, oldest merge first. */
  private ciWatches(projectId: string): CiWatch[] {
    return this.yard
      .list("projects", projectId, "ci-watch")
      .filter((file) => file.endsWith(".yaml"))
      .map((file) => this.yard.readYaml<CiWatch>("projects", projectId, "ci-watch", file))
      .sort((a, b) => a.mergedAt.localeCompare(b.mergedAt));
  }

  private saveCiWatch(watch: CiWatch): void {
    this.yard.writeYaml(clean({ ...watch }), "projects", watch.projectId, "ci-watch", `${watch.commit}.yaml`);
  }

  /** After a merge with `automation.watchDefaultBranch` on: the watch record the schedule's tick reads runs for. Hold the lock; the caller commits. */
  private startCiWatch(projectId: string, workItemId: string, commit: string): void {
    // The commit names the file: only a commit id is taken.
    if (!/^[0-9a-f]{7,64}$/i.test(commit)) {
      console.warn(`shipyard: not watching the default branch after ${workItemId}: "${commit}" is not a commit id`);
      return;
    }
    // Runs the scheduled watch already recorded for this commit are kept, so they are not recorded again.
    const recorded = this.yard.exists("projects", projectId, "ci-watch", `${commit}.yaml`)
      ? this.yard.readYaml<CiWatch>("projects", projectId, "ci-watch", `${commit}.yaml`).runs
      : [];
    this.saveCiWatch({ projectId, workItemId, commit, mergedAt: this.iso(), runs: recorded });
  }

  /** The project's secrets, to hide in text read from CI. */
  private secretsOf(projectId: string): { name: string; value: string }[] {
    return (this.readSecrets()[projectId] ?? []).map(({ name, value }) => ({ name, value }));
  }

  /**
   * The default-branch watch's tick: for each project with `automation.watchDefaultBranch` on, reads the
   * runs of every watched merge commit that has not finished, records each finished run once, and acts
   * on the red ones. Reads GitHub outside the yard's lock. Never throws.
   */
  private async recheckMergeRuns(): Promise<void> {
    const reader = this.githubReader;
    if (!reader) return;
    let projects: Project[] = [];
    try {
      projects = await this.listProjects();
    } catch (error) {
      console.warn(`shipyard: the default-branch watch could not list projects: ${errorText(error)}`);
    }
    for (const project of projects) {
      const repo = githubRepo(project.repo.remote);
      if (project.automation?.watchDefaultBranch !== true || !repo) continue;
      try {
        await this.watchMergeRuns(project, repo, reader);
      } catch (error) {
        console.warn(`shipyard: the default-branch watch of ${project.id} failed: ${errorText(error)}`);
      }
    }
  }

  private async watchMergeRuns(project: Project, repo: string, reader: GithubReader): Promise<void> {
    const open = this.ciWatches(project.id).filter((watch) => !watch.finishedAt);
    if (open.length === 0) return;
    const branch = project.repo.defaultBranch;
    const listed = await reader.listRuns(repo, { ...(branch ? { branch } : {}), limit: CI_WATCH_RUNS });
    const secrets = this.secretsOf(project.id);
    // A cancelled run (a later push superseded it) is neither red nor green: it is not recorded or classified.
    const ofCommit = (watch: CiWatch) => listed.filter((run) => sameCommit(run.commit, watch.commit));
    const cancelled = (run: GithubRun) => run.status === "completed" && runCancelled(run.conclusion);
    const runsOf = (watch: CiWatch) => ofCommit(watch).filter((run) => !cancelled(run));
    const details = new Map<string, GithubRunDetail>();
    for (const watch of open) {
      for (const run of runsOf(watch)) {
        if (run.status !== "completed" || runPassed(run.conclusion) || watch.runs.some((seen) => seen.id === run.id)) continue;
        details.set(run.id, redactSecrets(await reader.getRun(repo, run.id), secrets));
      }
    }
    await this.yard.exclusive(async () => {
      let changed = false;
      for (const { commit } of open) {
        if (!this.yard.exists("projects", project.id, "ci-watch", `${commit}.yaml`)) continue;
        const watch = this.yard.readYaml<CiWatch>("projects", project.id, "ci-watch", `${commit}.yaml`);
        if (watch.finishedAt) continue;
        const runs = runsOf(watch);
        let touched = false;
        for (const run of runs) {
          if (run.status !== "completed" || watch.runs.some((seen) => seen.id === run.id)) continue;
          const detail = details.get(run.id);
          if (runPassed(run.conclusion)) {
            watch.runs.push({ id: run.id, url: run.url, workflow: run.workflow, commit: run.commit, at: run.createdAt, conclusion: run.conclusion, failedJobs: [], evidence: [] });
          } else if (detail) {
            await this.recordRedRun(project, watch, detail, runs);
          } else continue;
          touched = true;
        }
        const finished = runs.length > 0 && runs.every((run) => run.status === "completed" && watch.runs.some((seen) => seen.id === run.id));
        if (finished) {
          watch.finishedAt = this.iso();
          if (watch.runs.every((run) => runPassed(run.conclusion))) watch.greenAt = watch.finishedAt;
          touched = true;
        } else if (runs.length === 0 && ofCommit(watch).some(cancelled)) {
          // Every run was cancelled: finished with no verdict, so no `greenAt`.
          watch.finishedAt = this.iso();
          touched = true;
        } else if (this.now().getTime() - Date.parse(watch.mergedAt) > CI_WATCH_LIMIT_MS) {
          watch.finishedAt = this.iso();
          touched = true;
          this.record({
            actor: CI_WATCH_ACTOR,
            projectId: project.id,
            action: "ci-watch.stopped",
            ...watchSubject(project.id, watch),
            detail: `stopped reading the runs of ${watch.commit.slice(0, 12)}: ${runs.length === 0 ? "none appeared" : "they did not finish"} within ${CI_WATCH_LIMIT_MS / 3_600_000} hours of the merge`,
          });
        }
        if (touched) {
          this.saveCiWatch(watch);
          changed = true;
        }
      }
      if (changed) await this.yard.commit(`ci-watch ${project.id}`);
    });
  }

  /**
   * The scheduled default-branch watch's turn (`schedule.watch`): unless proposals of the watch are still
   * undecided, lists the default branch's runs and records each new finished one, red or green, through
   * the after-merge watch's path. A run already in any watch record, or of a commit whose after-merge
   * watch is open, is left out. Reads GitHub outside the yard's lock. Never throws.
   */
  private async scheduledWatch(project: Project, everyMinutes: number): Promise<void> {
    const reader = this.githubReader;
    const repo = githubRepo(project.repo.remote);
    if (!reader || !repo) return;
    const setting = `schedule.watch, every ${everyMinutes} minutes`;
    try {
      const undecided = this.undecidedWatchProposals(project.id);
      if (undecided.length > 0) {
        await this.yard.exclusive(async () => {
          this.record({
            actor: SCHEDULER_ACTOR,
            projectId: project.id,
            action: "schedule.skipped",
            subject: project.id,
            ref: { type: "project", id: project.id },
            detail: `the default-branch watch did not run (${setting}): proposals from the previous watch are undecided: ${undecided.join(", ")}`,
          });
          await this.yard.commit(`schedule.skipped ${project.id} watch`);
        });
        return;
      }
      const branch = project.repo.defaultBranch;
      const listed = await reader.listRuns(repo, { ...(branch ? { branch } : {}), limit: CI_WATCH_RUNS });
      const finished = listed.filter((run) => run.status === "completed" && !runCancelled(run.conclusion));
      const isNew = (run: GithubRun, records: CiWatch[]) =>
        !records.some((watch) => watch.runs.some((seen) => seen.id === run.id) || (!watch.finishedAt && sameCommit(run.commit, watch.commit)));
      const fresh = finished.filter((run) => isNew(run, this.ciWatches(project.id))).sort((a, b) => a.createdAt.localeCompare(b.createdAt));
      if (fresh.length === 0) {
        // In the server log only: a turn that found nothing leaves no activity line or commit.
        console.info(`shipyard: the default-branch watch of ${project.id} skipped its turn (${setting}): no new finished run`);
        return;
      }
      const secrets = this.secretsOf(project.id);
      const details = new Map<string, GithubRunDetail>();
      for (const run of fresh) {
        if (!runPassed(run.conclusion)) details.set(run.id, redactSecrets(await reader.getRun(repo, run.id), secrets));
      }
      await this.yard.exclusive(async () => {
        let changed = false;
        for (const run of fresh) {
          // Read again under the lock: a merge may have started an after-merge watch meanwhile.
          const records = this.ciWatches(project.id);
          if (!isNew(run, records)) continue;
          const record = records.find((watch) => sameCommit(watch.commit, run.commit));
          // The commit names the file: only a commit id is taken.
          if (!record && !/^[0-9a-f]{7,64}$/i.test(run.commit)) continue;
          const watch: CiWatch = record ?? { projectId: project.id, commit: run.commit, mergedAt: run.createdAt, runs: [], finishedAt: this.iso() };
          if (runPassed(run.conclusion)) {
            watch.runs.push({ id: run.id, url: run.url, workflow: run.workflow, commit: run.commit, at: run.createdAt, conclusion: run.conclusion, failedJobs: [], evidence: [] });
          } else {
            const detail = details.get(run.id);
            if (!detail) continue;
            await this.recordRedRun(project, watch, detail, finished.filter((other) => sameCommit(other.commit, run.commit)), false);
          }
          this.saveCiWatch(watch);
          changed = true;
        }
        if (changed) await this.yard.commit(`ci-watch ${project.id} (schedule.watch)`);
      });
    } catch (error) {
      console.warn(`shipyard: the scheduled default-branch watch of ${project.id} failed: ${errorText(error)}`);
    }
  }

  /** Proposals of the watch still waiting for the owner: work items it created still `new`, and its pending hotspots. */
  private undecidedWatchProposals(projectId: string): string[] {
    const byWatch = (actor: Actor) => actor.kind === "system" && actor.id === CI_WATCH_ACTOR.id;
    return [
      ...this.allWork(projectId).filter((work) => work.status === "new" && byWatch(work.createdBy)).map((work) => `work item ${work.id}`),
      ...this.allItems(projectId).filter((item) => item.kind === "hotspot" && item.status === "pending" && byWatch(item.proposedBy)).map((item) => `hotspot ${item.id}`),
    ];
  }

  /**
   * Classifies a finished red run of `watch`, adds it, logs it and acts on it. Hold the lock; the caller saves and commits. Mutates `watch`.
   * `afterMerge` false (the scheduled watch): the run is never taken as the first red one after a merge.
   */
  private async recordRedRun(project: Project, watch: CiWatch, detail: GithubRunDetail, sameCommitRuns: GithubRun[], afterMerge = true): Promise<void> {
    const others = this.ciWatches(project.id).filter((other) => other.commit !== watch.commit);
    // Pull requests' runs say nothing about the default branch: they are left out of what a main run is compared with.
    const earlierRed = watchedRuns([...others, watch]).filter((run) => run.class !== undefined && !run.source && run.at < detail.createdAt);
    // A merge that finished with no runs (all cancelled, or none appeared) says nothing: compare with the one before it.
    const before = others.filter((other) => other.pr === undefined && other.mergedAt < watch.mergedAt && !(other.finishedAt && other.runs.length === 0)).at(-1);
    const firstRedAfterMerge = afterMerge && !watch.runs.some((run) => run.class !== undefined && !run.source) && (before === undefined || before.greenAt !== undefined);
    const merged = watch.workItemId;
    const result = classifyRun(detail, { sameCommit: sameCommitRuns, earlierRed, firstRedAfterMerge, merged: { workItemId: merged ?? "", commit: watch.commit } });
    const failedJobs = detail.jobs.filter((job) => job.conclusion !== "" && !runPassed(job.conclusion) && !runCancelled(job.conclusion)).map((job) => job.name);
    const run: WatchedRun = clean({
      id: detail.id,
      url: detail.url,
      workflow: detail.workflow,
      commit: detail.commit,
      at: detail.createdAt,
      conclusion: detail.conclusion,
      failedJobs,
      signature: result.signature,
      class: result.class,
      evidence: result.evidence,
    });
    watch.runs.push(run);
    this.record({ actor: CI_WATCH_ACTOR, projectId: project.id, action: "ci-watch.red", ...watchSubject(project.id, watch), detail: redRunDetail(run) });
    if (run.class === "broken" && !watch.incidentWorkItemId && merged !== undefined) {
      watch.incidentWorkItemId = (await this.openBrokenIncident(project, { ...watch, workItemId: merged }, run)).id;
    } else if (run.class !== "flaky" && watch.incidentWorkItemId && this.workExists(project.id, watch.incidentWorkItemId)) {
      // A later red run of a reported commit is never classed broken (it is not the first): any run not likely flaky counts.
      const incident = this.readWork(project.id, watch.incidentWorkItemId);
      const comment = [`Another CI run on \`${watch.commit.slice(0, 12)}\` failed: ${run.url}`, "", "Evidence:", "", ...run.evidence.map((line) => `- ${oneLine(line)}`)].join("\n");
      await this.commentWatchIssue(project, incident, comment, [run]);
    }
    if (run.class === "flaky" && run.signature) await this.actOnFlakyPattern(project, run.signature.key, watchedRuns([...others, watch]));
  }

  /**
   * A work item made by the watch, logged, then its GitHub issue opened and linked (see `openWatchIssue`).
   * A linked item without an excluded label is shaped on arrival like any new item; one with no issue
   * waits for the owner. Hold the lock; the caller commits.
   */
  private async createWatchWork(project: Project, title: string, intent: string, source: CiWatchSource): Promise<WorkItem> {
    const projectId = project.id;
    const at = this.iso();
    const item: WorkItem = {
      id: this.newId("w", (id) => this.yard.exists("projects", projectId, "work", id)),
      projectId,
      title,
      intent,
      source,
      status: "new",
      createdAt: at,
      createdBy: CI_WATCH_ACTOR,
      updatedAt: at,
    };
    this.saveWork(item);
    this.record({ actor: CI_WATCH_ACTOR, projectId, action: "work.created", subject: item.id, ref: { type: "work", id: item.id }, detail: title });
    const opened = await this.openWatchIssue(project, item, source);
    if (opened && !opened.forPeople) {
      await this.yard.commit(`work.created ${projectId}/${item.id} by ${describe(CI_WATCH_ACTOR)}`);
      await this.requestAutoStart(project, "shape", item.id, "shapeOnArrival");
    }
    return item;
  }

  /** Why the watch cannot write to the project's GitHub issues, or its repository and host when it can. Reads the project as it is now. */
  private watchIssueAccess(projectId: string): { reason: string } | { project: Project; repo: string; host: ChangeHost } {
    const project = this.loadProject(projectId);
    const repo = githubRepo(project.repo.remote);
    const host = this.changeHost;
    if (!repo) return { reason: "the project's repo.remote is not a GitHub repository" };
    if (!host?.createIssue || !host.commentOnIssue) return { reason: "the shipyard does not write to GitHub here (SHIPYARD_GITHUB_WRITE is off)" };
    if (project.mode.access !== "act") return { reason: "the project is in observe mode, so the shipyard writes nothing to GitHub" };
    return { project, repo, host };
  }

  /**
   * Opens the GitHub issue of a watch's work item, with its title and intent (secrets hidden), labelled
   * `ci-watch`, `incident` for a broken branch, and the project's excluded labels for a flaky pattern
   * with `automation.watchIssuesForPeople` on; then links it on the item. Without GitHub access, or when
   * opening fails, the item stays unlinked and `ci-watch.no-issue` says why. Never throws. Hold the lock.
   */
  private async openWatchIssue(project: Project, item: WorkItem, source: CiWatchSource): Promise<{ forPeople: boolean } | undefined> {
    const ref = { type: "work" as const, id: item.id };
    const noIssue = (reason: string) =>
      this.record({ actor: CI_WATCH_ACTOR, projectId: project.id, action: "ci-watch.no-issue", subject: item.id, ref, detail: `no GitHub issue for work item ${item.id}: ${reason}` });
    const access = this.watchIssueAccess(project.id);
    if ("reason" in access) {
      noIssue(access.reason);
      return undefined;
    }
    const { repo, host } = access;
    const forPeople = source.kind === "flaky" && access.project.automation?.watchIssuesForPeople === true ? this.excludedLabels(access.project, repo) : [];
    const labels = [...new Set(["ci-watch", ...(source.kind === "broken" ? ["incident"] : []), ...forPeople])];
    const secrets = this.secretsOf(project.id);
    const title = redactSecrets(item.title, secrets);
    const body = redactSecrets(`${item.intent}\n\nOpened by the Software Shipyard's CI watch for work item \`${item.id}\`.`, secrets);
    try {
      const created = await host.createIssue!(repo, { title, body, labels });
      source.issue = { repo, number: created.number, url: created.url };
      item.updatedAt = this.iso();
      this.saveWork(item);
      this.record({ actor: CI_WATCH_ACTOR, projectId: project.id, action: "issue.created", subject: `${repo}#${created.number}`, ref, detail: `${title} (${created.url}); labels: ${labels.join(", ")}` });
      return { forPeople: forPeople.length > 0 };
    } catch (error) {
      noIssue(`opening it on ${repo} failed: ${redactSecrets(errorText(error), secrets)}`);
      return undefined;
    }
  }

  /**
   * Comments on the issue of an open watch work item about runs it does not list yet, then adds them to its
   * `source.runs`. Nothing for an item that is decided, has no issue, or already lists every run; a comment
   * that cannot be written leaves the runs out, with `ci-watch.no-comment` saying why. Never throws. Hold the lock.
   */
  private async commentWatchIssue(project: Project, work: WorkItem, text: string, runs: WatchedRun[]): Promise<void> {
    const source = work.source;
    if (source.type !== "ci-watch" || !source.issue || work.status === "done" || work.status === "dropped") return;
    const fresh = runs.filter((run) => !source.runs.includes(run.url));
    if (fresh.length === 0) return;
    const { repo, number } = source.issue;
    const ref = { type: "work" as const, id: work.id };
    const access = this.watchIssueAccess(project.id);
    const secrets = this.secretsOf(project.id);
    try {
      if ("reason" in access) throw new Error(access.reason);
      const body = redactSecrets(text, secrets);
      await access.host.commentOnIssue!(repo, number, body);
      source.runs = [...source.runs, ...fresh.map((run) => run.url)];
      work.updatedAt = this.iso();
      this.saveWork(work);
      this.record({ actor: CI_WATCH_ACTOR, projectId: project.id, action: "issue.commented", subject: `${repo}#${number}`, ref, detail: `comment: ${preview(body)}` });
    } catch (error) {
      this.record({ actor: CI_WATCH_ACTOR, projectId: project.id, action: "ci-watch.no-comment", subject: work.id, ref, detail: `no comment on ${repo}#${number}: ${redactSecrets(errorText(error), secrets)}` });
    }
  }

  /** The excluded labels of the project's GitHub signals for `repo`, as configured; the default ones with no such signal. */
  private excludedLabels(project: Project, repo: string): string[] {
    const signals = project.signals.filter((signal) => signal.kind === "github" && signal.ref.trim().toLowerCase() === repo.toLowerCase());
    const labels = signals.length > 0 ? signals.flatMap((signal) => signal.excludeLabels ?? DEFAULT_EXCLUDE_LABELS) : DEFAULT_EXCLUDE_LABELS;
    return labels.map((label) => label.trim()).filter(Boolean);
  }

  /** The incident for a default branch broken by a merged change, naming that change and its commit. */
  private openBrokenIncident(project: Project, watch: CiWatch & { workItemId: string }, run: WatchedRun): Promise<WorkItem> {
    const merged = this.workExists(project.id, watch.workItemId) ? this.readWork(project.id, watch.workItemId).title : undefined;
    const named = `work item ${watch.workItemId}${merged ? ` ("${oneLine(merged)}")` : ""}`;
    const intent = [
      `The CI run ${run.url} on the default branch failed after the shipyard merged ${named} as \`${watch.commit.slice(0, 12)}\`. The watch classified it likely broken by that change.`,
      "",
      "Evidence:",
      "",
      ...run.evidence.map((line) => `- ${oneLine(line)}`),
      "",
      `CI runs: ${run.url}`,
    ].join("\n");
    return this.createWatchWork(project, `Default branch broken after merging ${watch.workItemId} (${watch.commit.slice(0, 12)})`, intent, {
      type: "ci-watch",
      kind: "broken",
      runs: [run.url],
    });
  }

  /**
   * After a likely-flaky run of pattern `key`: once the pattern's runs since its last decided hotspot reach
   * `automation.flakyRepeats`, writes its hotspot in the `run` area through the shared hotspot writer (a
   * pending one is rewritten), and, once its runs since its last improvement item reach the same number
   * and none is open, one improvement work item. Flaky runs count in no bug signal. Hold the lock.
   */
  private async actOnFlakyPattern(project: Project, key: string, runs: WatchedRun[]): Promise<void> {
    const pattern = groupPatterns(runs).find((entry) => entry.key === key);
    if (!pattern) return;
    const repeats = project.automation?.flakyRepeats ?? FLAKY_REPEATS_DEFAULT;
    const ref = { type: "project" as const, id: project.id };
    const runLine = (run: WatchedRun) =>
      `- ${run.url} on ${run.commit.slice(0, 12)} (${runSource(run)}), ${run.at.slice(0, 10)}${run.failedJobs.length ? ` (${run.failedJobs.join(", ")})` : ""}${run.signature?.tests.length ? `: ${run.signature.tests.join(", ")}` : ""}`;

    // One pending hotspot per pattern, found by its title.
    const prefix = `Flaky CI pattern ${key}`;
    const hotspots = this.allItems(project.id).filter(
      (item) => item.kind === "hotspot" && item.proposedBy.kind === "system" && item.proposedBy.id === CI_WATCH_ACTOR.id && item.title.startsWith(`${prefix}:`),
    );
    const pending = hotspots.find((item) => item.status === "pending");
    const decidedAt = Math.max(...hotspots.flatMap((item) => (item.decision ? [Date.parse(item.decision.at)] : [])));
    const counted = pattern.runs.filter((run) => Date.parse(run.at) > decidedAt);
    if (pending || counted.length >= repeats) {
      const policy = this.loadPolicy(project.id);
      const area = policy.codeAreas.find((entry) => entry.id === CI_WATCH_AREA);
      if (!area) {
        this.record({
          actor: CI_WATCH_ACTOR,
          projectId: project.id,
          action: "ci-watch.no-hotspot",
          subject: key,
          ref,
          detail: `no hotspot for the flaky pattern ${key} (${counted.length} runs): the code area "${CI_WATCH_AREA}" does not exist. The owner creates it; the watch never uses another area.`,
        });
      } else {
        const text = {
          title: `${prefix}: ${counted.length} likely-flaky runs`,
          body: [
            `${counted.length} red CI runs failed with the same cause, ${key}, and were classified likely flaky:`,
            "",
            ...counted.map(runLine),
            "",
            "Flaky runs do not count as bugs in any area's bug signal.",
          ].join("\n"),
          evidence: counted.map((run) => run.url),
        };
        this.writeHotspot(policy, area, text, CI_WATCH_ACTOR, pending);
      }
    }

    const improvements = this.allWork(project.id).filter((work) => work.source.type === "ci-watch" && work.source.kind === "flaky" && work.source.pattern === key);
    const open = improvements.find((work) => work.status !== "done" && work.status !== "dropped");
    if (open) {
      // Runs since the improvement before it that the open one does not list yet: once enough, a comment on its issue.
      const before = Math.max(...improvements.filter((work) => work !== open).map((work) => Date.parse(work.createdAt)));
      const listed = open.source.type === "ci-watch" ? open.source.runs : [];
      const fresh = pattern.runs.filter((run) => Date.parse(run.at) > before && !listed.includes(run.url));
      if (fresh.length >= repeats) {
        const comment = [`${fresh.length} more CI runs failed with ${key}, each classified likely flaky:`, "", ...fresh.map(runLine)].join("\n");
        await this.commentWatchIssue(project, open, comment, fresh);
      }
      return;
    }
    const since = Math.max(...improvements.map((work) => Date.parse(work.createdAt)));
    const repeated = pattern.runs.filter((run) => Date.parse(run.at) > since);
    if (repeated.length < repeats) return;
    const intent = [
      `The same failure, ${key}, made ${repeated.length} CI runs red, each classified likely flaky.`,
      "",
      "Intent: find why it is slow or unstable; raising a time limit or adding retries needs a stated reason.",
      "",
      "CI runs:",
      "",
      ...repeated.map(runLine),
    ].join("\n");
    await this.createWatchWork(project, `Find why CI fails intermittently: ${key}`, intent, { type: "ci-watch", kind: "flaky", runs: repeated.map((run) => run.url), pattern: key });
  }

  /**
   * When a person accepts a change with `confirmChecks` over failed checks on GitHub: records them as
   * `acceptedOnRed`, with the known flaky pattern their logs match, if any, and adds that line to the
   * card. Checks that cannot be read change nothing. Hold the lock; the merge saves the change. Mutates `change`.
   */
  private async noteAcceptedOnRed(projectId: string, change: WorkChange): Promise<void> {
    const host = this.changeHost;
    if (!change.pr || !host?.getChecks) return;
    const read = await host.getChecks(change.pr).catch(() => undefined);
    if (!read || read.headCommit !== change.headCommit) return;
    const failed = read.checks.filter((check) => check.state === "failed");
    if (failed.length === 0) return;
    await this.recordPrRuns(this.loadProject(projectId), this.readWork(projectId, change.workItemId), change, failed);
    const secrets = this.secretsOf(projectId);
    const signatures: string[] = [];
    for (const check of failed) {
      const log = check.logTail ?? (host.failedLog ? await host.failedLog(change.pr, check).catch(() => undefined) : undefined);
      const key = signatureOf(redactSecrets(log ?? "", secrets))?.key;
      if (key && !signatures.includes(key)) signatures.push(key);
    }
    const known = groupPatterns(watchedRuns(this.ciWatches(projectId))).map((pattern) => pattern.key);
    const red: AcceptedOnRed = clean({ at: this.iso(), checks: failed.map(({ name, url }) => ({ name, url })), signatures, pattern: signatures.find((key) => known.includes(key)) });
    change.acceptedOnRed = red;
    change.githubChecks = { headCommit: read.headCommit, checks: read.checks };
    if (change.card) change.card = { ...change.card, attention: [...change.card.attention, acceptedOnRedLine(red)] };
  }

  /**
   * When failed checks of a pull request the shipyard opened (on a `shipyard/` branch) are read, with
   * `automation.watchDefaultBranch` on: reads each failed check's run once, and the other runs of its
   * branch once, and stores a run only when it is flaky by evidence that does not depend on the change
   * (`prFlaky`), marked with its source, then acts on its pattern. Other red runs are not recorded: a red
   * pull request is normal before a revise. A run already in any record is skipped. Never throws.
   * Hold the lock; the caller commits.
   */
  private async recordPrRuns(project: Project, work: WorkItem, change: WorkChange, checks: GithubCheck[]): Promise<void> {
    const reader = this.githubReader;
    const pr = change.pr;
    if (!reader || !pr || project.automation?.watchDefaultBranch !== true || !change.branch.startsWith("shipyard/")) return;
    const recorded = new Set(watchedRuns(this.ciWatches(project.id)).map((run) => run.id));
    const ids = [...new Set(checks.filter((check) => check.state === "failed").flatMap((check) => actionsRunId(pr.repo, check.url) ?? []))].filter((id) => !recorded.has(id));
    if (ids.length === 0) return;
    try {
      const secrets = this.secretsOf(project.id);
      const ofBranch = await reader.listRuns(pr.repo, { branch: change.branch, limit: CI_WATCH_RUNS });
      for (const id of ids) {
        const detail = redactSecrets(await reader.getRun(pr.repo, id), secrets);
        if (detail.status !== "completed" || runPassed(detail.conclusion) || runCancelled(detail.conclusion)) continue;
        const result = classifyRun(detail, {
          sameCommit: ofBranch.filter((run) => sameCommit(run.commit, detail.commit)),
          earlierRed: [],
          firstRedAfterMerge: false,
          merged: { workItemId: work.id, commit: detail.commit },
        });
        // The commit names the file: only a commit id is taken.
        if (!prFlaky(result) || !/^[0-9a-f]{7,64}$/i.test(detail.commit)) continue;
        const run: WatchedRun = clean({
          id: detail.id,
          url: detail.url,
          workflow: detail.workflow,
          commit: detail.commit,
          at: detail.createdAt,
          conclusion: detail.conclusion,
          failedJobs: detail.jobs.filter((job) => job.conclusion !== "" && !runPassed(job.conclusion) && !runCancelled(job.conclusion)).map((job) => job.name),
          signature: result.signature,
          class: result.class,
          evidence: result.evidence,
          source: { type: "pr" as const, pr: pr.number, workItemId: work.id },
        });
        const watch: CiWatch = this.ciWatches(project.id).find((entry) => sameCommit(entry.commit, detail.commit)) ?? {
          projectId: project.id,
          commit: detail.commit,
          mergedAt: detail.createdAt,
          runs: [],
          pr: pr.number,
          finishedAt: this.iso(),
        };
        watch.runs.push(run);
        this.saveCiWatch(watch);
        this.record({ actor: CI_WATCH_ACTOR, projectId: project.id, action: "ci-watch.red", subject: work.id, ref: { type: "work", id: work.id }, detail: redRunDetail(run) });
        if (result.signature) await this.actOnFlakyPattern(project, result.signature.key, watchedRuns(this.ciWatches(project.id)));
      }
    } catch (error) {
      console.warn(`shipyard: the runs of ${pr.url} could not be read for the CI watch: ${errorText(error)}`);
    }
  }

  /** After a merge on GitHub: fast-forwards the local default branch when that is safe. Returns why not, if not. */
  private async fastForwardAfterMerge(repo: string, repoPath: string, target: string): Promise<string | undefined> {
    const host = this.changeHost;
    if (!host) return undefined;
    try {
      const tip = await host.fetchBranch(repo, repoPath, target);
      let current = "";
      try {
        current = (await repoGit(repoPath, ["symbolic-ref", "--short", "HEAD"])).trim();
      } catch {
        // detached HEAD
      }
      if (current !== target) return `the local checkout is on ${current ? `"${current}"` : "no branch"}, so its "${target}" was not updated`;
      const dirty = await repoGit(repoPath, ["status", "--porcelain", "--untracked-files=no"]);
      if (dirty.trim() !== "") return `the local checkout has uncommitted changes, so it was not updated`;
      await repoGit(repoPath, [...BUILD_GIT, "merge", "--ff-only", "-q", "--no-verify", tip]);
      return undefined;
    } catch (error) {
      return `the local checkout could not be updated (${firstLine(errorText(error))})`;
    }
  }

  /**
   * Closes the pull request of a change that will not be merged. Throws `conflict` when it
   * turns out to be merged already, or when GitHub refuses and it is still open. With `keepBranch`
   * the remote branch stays.
   */
  private async closePr(change: WorkChange, comment: string, options: { keepBranch?: boolean } = {}): Promise<void> {
    const host = this.changeHost;
    if (!change.pr || !host) return;
    try {
      await host.close(change.pr, comment, options.keepBranch ? { keepBranch: true } : {});
    } catch (error) {
      let state: "open" | "merged" | "closed" | undefined;
      try {
        state = (await host.getState(change.pr)).state;
      } catch {
        // keep the first error
      }
      if (state === "closed") return;
      if (state === "merged") {
        throw new ShipyardError("conflict", `The pull request ${change.pr.url} was already merged on GitHub. Use "Check GitHub" so the shipyard records it.`);
      }
      throw new ShipyardError("conflict", `The pull request ${change.pr.url} could not be closed: ${errorText(error)}`);
    }
  }

  /** For intake: records pull requests that were merged or closed on GitHub, outside the shipyard. */
  private async syncPullRequests(job: Job): Promise<{ merged: string[]; closed: string[] }> {
    const result = { merged: [] as string[], closed: [] as string[] };
    const host = this.changeHost;
    if (!host) return result;
    const projectId = job.projectId;
    const system: Actor = { kind: "system", id: "github", via: "job", jobId: job.id };
    for (const candidate of this.allWork(projectId)) {
      // A change still waiting for a decision on an open pull request: its branch state is read again below.
      const waiting: { itemId?: string } = {};
      await this.yard.exclusive(async () => {
        if (!this.workExists(projectId, candidate.id)) return;
        const work = this.readWork(projectId, candidate.id);
        const change = this.changeOf(projectId, work.id);
        if (!change || !change.pr || change.next === null) return;
        if (work.status !== "in-review" && work.status !== "change-review") return;
        let state: { state: "open" | "merged" | "closed"; mergeCommit?: string };
        try {
          state = await host.getState(change.pr);
        } catch (error) {
          job.log.push({ at: this.iso(), message: `Could not read ${change.pr.url}: ${errorText(error)}` });
          return;
        }
        if (state.state === "open") {
          if (change.next === "decision" && change.itemId) waiting.itemId = change.itemId;
          return;
        }
        const project = this.loadProject(projectId);
        this.stopJobsOf(projectId, work.id, system, "its pull request was decided on GitHub", job.id);
        const at = this.iso();
        const pending =
          change.itemId && this.yard.exists("projects", projectId, "queue", `${change.itemId}.md`)
            ? this.readItem(projectId, change.itemId)
            : undefined;
        const ref = { type: "work" as const, id: work.id };

        if (state.state === "merged") {
          const item = pending && pending.status === "pending" ? pending : this.newChangeItem(work, change, change.tier, system, job.id);
          const mergeCommit = state.mergeCommit ?? change.headCommit;
          item.status = "accepted";
          item.decision = { by: system, at, edited: false, mode: "outside", note: `The pull request was merged on GitHub, not through the shipyard.` };
          change.itemId = item.id;
          change.next = null;
          delete change.held;
          item.payload = changePayload(change);
          this.saveItem(item);
          this.saveChange(projectId, change);
          work.changeItemId = item.id;
          work.mergeCommit = mergeCommit;
          const kept = work.keptBranch;
          delete work.keptBranch;
          this.finishMerge(work, system);
          const repoPath = project.repo.path;
          let note: string | undefined;
          if (repoPath && isGitCheckout(repoPath)) {
            note = await this.fastForwardAfterMerge(change.pr.repo, repoPath, await this.mergeTarget(project, repoPath, work.id).catch(() => "main"));
          }
          this.record({ actor: system, projectId, action: "item.accepted", subject: item.id, ref: { type: "item", id: item.id }, detail: `outside: ${item.title}` });
          this.record({
            actor: system,
            projectId,
            action: "change.merged-outside",
            subject: work.id,
            ref,
            detail: `${change.pr.url} was merged on GitHub as ${mergeCommit.slice(0, 12)}${note ? `; ${note}` : ""}`,
          });
          this.mapNewFiles(projectId, this.loadPolicy(projectId), change);
          this.checkBugSignal(projectId);
          await this.yard.commit(`change.merged-outside ${projectId}/${work.id}`);
          await this.removeWorkspace(project, work.id);
          if (kept) {
            await this.deleteKeptRemote(project, work.id, kept, system);
            await this.yard.commit(`work.kept-branch-removed ${projectId}/${work.id}`);
          }
          await this.requestLearn(projectId, work.id);
          result.merged.push(work.id);
          return;
        }

        if (pending && pending.status === "pending") {
          pending.status = "rejected";
          pending.decision = { by: system, at, edited: false, mode: "outside", note: "The pull request was closed on GitHub without merging." };
          this.saveItem(pending);
          this.record({ actor: system, projectId, action: "item.rejected", subject: pending.id, ref: { type: "item", id: pending.id }, detail: `outside: ${pending.title}` });
        }
        change.next = null;
        delete change.held;
        this.saveChange(projectId, change);
        this.record({ actor: system, projectId, action: "change.closed-outside", subject: work.id, ref, detail: `${change.pr.url} was closed on GitHub without merging` });
        // The local branch goes with the workspace below, so a branch kept earlier is no longer kept.
        delete work.keptBranch;
        this.moveWork(work, "ready", system);
        await this.yard.commit(`change.closed-outside ${projectId}/${work.id}`);
        await this.removeWorkspace(project, work.id);
        result.closed.push(work.id);
      });
      // Outside the yard's lock, which reading the state takes itself to store what it found.
      const itemId = waiting.itemId;
      if (itemId !== undefined) {
        try {
          const branch = await this.readBranchState(projectId, itemId);
          if (branch) job.log.push({ at: this.iso(), message: `Branch state of ${itemId}: ${branch.kind}${branch.reason ? ` (${branch.reason})` : ""}` });
        } catch (error) {
          job.log.push({ at: this.iso(), message: `Could not read the branch state of ${itemId}: ${errorText(error)}` });
        }
      }
    }
    return result;
  }

  /** Cancels the running jobs of one work item. Call only while holding the yard's lock. */
  private stopJobsOf(projectId: string, workItemId: string, actor: Actor, why: string, exceptJobId?: string): void {
    for (const running of this.active.values()) {
      const job = running.job;
      if (job.id === exceptJobId || job.projectId !== projectId || job.params?.workItemId !== workItemId) continue;
      if (!CHAIN_TYPES.includes(job.type) || TERMINAL.includes(job.status)) continue;
      job.status = "cancelled";
      job.finishedAt = this.iso();
      job.log.push({ at: job.finishedAt, message: `Cancelled: ${why}.` });
      this.saveJob(job);
      running.controller.abort();
      this.record({ actor, projectId, action: "job.cancelled", subject: job.id, ref: { type: "job", id: job.id }, detail: why });
    }
  }

  /**
   * After a job of the chain ended: adds its cost to the change, and either starts the next
   * task or says why the chain stopped. Runs while the ended job still holds the project's
   * slot, so nothing else can slip in between two tasks.
   */
  private async afterChainJob(job: Job, project: Project): Promise<void> {
    const workItemId = job.params?.workItemId;
    if (typeof workItemId !== "string") return;
    let start: { job: Job; project: Project; handler: JobHandler } | undefined;
    await this.yard.exclusive(async () => {
      if (!this.workExists(project.id, workItemId)) return;
      const change = this.changeOf(project.id, workItemId);
      // A build that never submitted has no change of its own; an older record is not its business.
      const own = job.type === "build" ? this.submitted.delete(job.id) : true;
      if (!change || !own) return;
      if (job.spentUsd > 0) change.spentUsd = Math.round((change.spentUsd + job.spentUsd) * 1e6) / 1e6;
      const ref = { type: "work" as const, id: workItemId };
      const pipeline: Actor = { kind: "system", id: "pipeline", via: "job", jobId: job.id };
      const hold = (reason: string): void => {
        change.held = reason;
        this.record({ actor: pipeline, projectId: project.id, action: "change.held", subject: workItemId, ref, detail: reason });
      };

      if (
        job.type === "adopt" &&
        change.next === "adopt" &&
        change.handResolution?.state === "checking" &&
        this.readWork(project.id, workItemId).status === "in-review"
      ) {
        // The adopt task ended without recording its checks: the head stays as it was, and the change goes back to a person.
        const how = job.status === "succeeded" ? "ended without recording the checks" : job.status === "cancelled" ? "was cancelled" : "failed";
        await this.handBackHandResolution(project.id, change, job, `The adopt task ${how}${job.error ? `: ${job.error}` : "."}`, [], pipeline);
      } else if (job.type === "merge" && job.status === "succeeded" && change.next === "merge" && change.githubChecks?.waitingSince) {
        // The merge waits for checks on GitHub without holding a slot: the schedule's tick starts it again.
      } else if (change.next !== null && change.next !== "decision") {
        const next = change.next;
        if (job.status !== "succeeded") {
          const how = job.status === "cancelled" ? "was cancelled" : job.status === "stopped-budget" ? "reached its budget" : "failed";
          const unresolved = await this.unresolvedConflicts(project, job, change);
          if (unresolved.length > 0) {
            await this.handBackConflicts(project.id, change, job, unresolved, pipeline);
          } else {
            hold(`The ${job.type} task ${how}${job.error ? `: ${job.error}` : "."} Next: ${next}.`);
          }
        } else {
          const handler = this.handlers.get(next);
          const current = this.loadProject(project.id);
          const remaining = Math.max(0, Math.round((change.budgetUsd - change.spentUsd) * 1e6) / 1e6);
          if (!handler) {
            hold(`No handler is installed for the ${next} task.`);
          } else if (handler.usesWorker !== false && remaining < MIN_TASK_BUDGET) {
            hold(`Out of budget: $${change.spentUsd.toFixed(2)} of $${change.budgetUsd.toFixed(2)} spent. Start the ${next} task with a new budget to continue.`);
          } else {
            try {
              delete change.held;
              this.saveChange(project.id, change);
              const checked = this.checkJobInput(
                clean({ projectId: project.id, type: next, budgetUsd: handler.usesWorker !== false ? remaining : undefined, params: { workItemId } }),
              );
              const created = await this.createJob(current, checked.input, pipeline, { after: job.id, manual: false });
              start = { job: created, project: current, handler };
            } catch (error) {
              hold(`The ${next} task could not be started: ${errorText(error)}`);
            }
          }
        }
      }
      this.saveChange(project.id, change);
      await this.yard.commit(`change.chain ${project.id}/${workItemId} after ${job.type}`);
    });
    if (start) this.schedule(start.job, start.project, start.handler);
  }

  /**
   * After a revise task the owner asked for to resolve a change's conflicts failed: the conflicting
   * files that still have conflict markers in the workspace. Empty in every other case.
   */
  private async unresolvedConflicts(project: Project, job: Job, change: WorkChange): Promise<string[]> {
    const sentBack = change.sentBack;
    if (job.type !== "revise" || job.status !== "failed" || change.next !== "revise") return [];
    if (!sentBack || sentBack.reason !== "conflict" || !change.conflict?.resolveRequestedAt) return [];
    const record = this.buildRecord(project.id, change.workItemId);
    if (!record || !fs.existsSync(record.path) || !(await isMerging(record.path))) return [];
    const worktree = record.path;
    return sentBack.files.filter((file) => hasConflictMarkers(path.join(worktree, file)));
  }

  /**
   * The agent could not resolve the conflicts the owner asked it to: the workspace goes back to the
   * change's head and the change comes back to a person as a new item, saying the conflicts must be
   * resolved by hand. Call only while holding the yard's lock.
   */
  private async handBackConflicts(projectId: string, change: WorkChange, job: Job, unresolved: string[], actor: Actor): Promise<void> {
    const work = this.readWork(projectId, change.workItemId);
    const record = this.buildRecord(projectId, work.id);
    if (record && fs.existsSync(record.path)) {
      await repoGit(record.path, ["merge", "--abort"]).catch(() => undefined);
      await repoGit(record.path, ["reset", "-q", "--hard", change.headCommit]).catch(() => undefined);
    }
    const target = change.sentBack?.target ?? change.conflict?.target ?? "the target branch";
    if (change.conflict) change.conflict = { ...change.conflict, byHand: true };
    change.escalated = `The agent could not resolve the conflicts with "${target}": ${unresolved.join(", ")} still had conflict markers, so its revision was not committed. ${BY_HAND}`;
    delete change.sentBack;
    delete change.held;
    // It comes to a person, whatever its tier.
    const tier: Tier = RESTRICTIVENESS[change.tier] < RESTRICTIVENESS[2] ? 2 : change.tier;
    change.tier = tier;
    if (allTier1(change.files)) {
      const reason = `the agent could not resolve its conflicts with "${target}": ${unresolved.join(", ")}`;
      change.tierReasons = withReason(sinceSubmit(change.tierReasons), { code: "conflict-by-hand", text: reason });
    }
    const item = this.newChangeItem(work, change, tier, actor, job.id);
    change.itemId = item.id;
    change.next = "decision";
    item.payload = changePayload(change);
    this.saveItem(item);
    this.saveChange(projectId, change);
    work.changeItemId = item.id;
    this.moveWork(work, "change-review", actor);
    const ref = { type: "work" as const, id: work.id };
    this.record({ actor, projectId, action: "item.proposed", subject: item.id, ref: { type: "item", id: item.id }, detail: `change: ${item.title}` });
    this.record({ actor, projectId, action: "change.conflict-by-hand", subject: work.id, ref, detail: change.escalated });
    await this.commentOnPr(change, `**Conflicts to resolve by hand.** ${change.escalated}`);
  }

  /**
   * For adopt: runs `check` on the worktree, at the tip the owner resolved by hand, and records the
   * result. Passing, the tip becomes the change's head and the agent review is next. Failing, the
   * change keeps its head and comes back to a person (`handBackHandResolution`).
   */
  private async checkHandResolution(
    job: Job,
    workItemId: string,
    actor: Actor,
    options: { check?: (workspace: Workspace) => Promise<CheckResult[]> } = {},
  ): Promise<WorkChange> {
    this.assertJobFor(job, workItemId, ["adopt"], "check a branch resolved by hand");
    const state = (): { project: Project; work: WorkItem; change: WorkChange; record: BuildRecord; hand: HandResolution } => {
      const project = this.loadProject(job.projectId);
      const work = this.loadWork(project.id, workItemId);
      const change = this.requireChange(project.id, workItemId);
      const record = this.buildRecord(project.id, workItemId);
      const hand = change.handResolution;
      if (work.status !== "in-review" || change.next !== "adopt" || hand?.state !== "checking" || !record || !fs.existsSync(record.path)) {
        throw new ShipyardError("conflict", `Work item ${work.id} is not waiting for the checks of a branch resolved by hand.`);
      }
      return { project, work, change, record, hand };
    };
    const workspace = await this.yard.exclusive(async () => {
      const { record, hand } = state();
      const head = (await repoGit(record.path, ["rev-parse", "HEAD"])).trim();
      if (head !== hand.tip) {
        throw new ShipyardError("conflict", `The worktree moved to ${head.slice(0, 12)} after the owner's request, which was for ${hand.tip.slice(0, 12)}. Nothing was adopted.`);
      }
      return { path: record.path, branch: record.branch, baseCommit: hand.baseCommit };
    });
    let checks: CheckResult[] = [];
    if (options.check) {
      try {
        checks = await options.check(workspace);
      } catch (error) {
        checks = [{ command: "(setup and checks)", ok: false, exitCode: null, durationMs: 0, outputTail: errorText(error).slice(-4000) }];
      }
    }
    return this.yard.exclusive(async () => {
      const { project, work, change, record, hand } = state();
      const checked = checkChecks(checks);
      const failed = checked.filter((check) => !check.ok);
      const tip = hand.tip.slice(0, 12);
      if (failed.length > 0) {
        await this.handBackHandResolution(
          project.id,
          change,
          job,
          `${failed.length} of ${checked.length} setup or check command(s) failed on ${tip}: ${failed.map((check) => `\`${check.command}\``).join(", ")}.`,
          checked,
          actor,
        );
        await this.yard.commit(`change.hand-resolution-failed ${project.id}/${work.id}`);
        return change;
      }
      const head = (await repoGit(record.path, ["rev-parse", "HEAD"])).trim();
      const files = classifyPaths(
        this.loadPolicy(project.id),
        await changedPaths(record.path, hand.baseCommit, hand.tip),
        this.specAreas(project.id, work.id),
      );
      const blocked = files.filter((file) => file.tier === 0);
      if (head !== hand.tip || blocked.length > 0) {
        const why =
          head !== hand.tip
            ? `The worktree moved to ${head.slice(0, 12)} while the checks ran on ${tip}.`
            : `The branch touches paths that are now in tier 0 (observe only) areas: ${this.tierZeroText(project.id, blocked)}`;
        await this.handBackHandResolution(project.id, change, job, why, checked, actor);
        await this.yard.commit(`change.hand-resolution-failed ${project.id}/${work.id}`);
        return change;
      }
      if (hand.baseCommit !== record.baseCommit) {
        this.yard.writeJson({ ...record, baseCommit: hand.baseCommit }, ".state", "builds", project.id, `${work.id}.json`);
      }
      const outsideSpec = this.outsideSpec(project.id, work.id, files);
      const computed = changeTier(files, checked);
      const tier: Tier = RESTRICTIVENESS[computed] < RESTRICTIVENESS[2] ? 2 : computed;
      change.baseCommit = hand.baseCommit;
      change.headCommit = hand.tip;
      change.files = files;
      change.outsideSpec = outsideSpec;
      change.checks = checked;
      change.tier = tier;
      change.outsideCommits = [...(change.outsideCommits ?? []), ...hand.commits];
      if (allTier1(files)) change.tierReasons = withReason(change.tierReasons, outsideCommitsReason(change.outsideCommits.length));
      change.handResolution = { ...hand, state: "adopted", checks: checked, checkedAt: this.iso() };
      if (hand.pastRoundLimit) change.roundLimitWaived = true;
      if (change.card) {
        const lines = await lineCounts(record.path, hand.baseCommit, hand.tip).catch(() => ({ added: 0, removed: 0 }));
        const note = `${OUTSIDE_PREFIX}${change.outsideCommits.length} commit(s) on the branch were not written by a shipyard agent.`;
        change.card = {
          ...change.card,
          attention: [note, ...change.card.attention.filter((line) => !line.startsWith(OUTSIDE_PREFIX))],
          facts: {
            ...change.card.facts,
            round: change.card.facts?.round ?? roundsUsed(change),
            files: files.length,
            linesAdded: lines.added,
            linesRemoved: lines.removed,
            tier,
            checksPassed: checked.length,
            checksFailed: 0,
            checksSkipped: skippedChecks(project.build?.checks ?? [], checked).length,
            outsideSpec,
          },
        };
      }
      // An earlier update, conflict, send-back or branch state does not describe this head.
      delete change.update;
      delete change.conflict;
      delete change.branchState;
      delete change.sentBack;
      delete change.branchMoved;
      delete change.held;
      change.next = "review";
      this.saveChange(project.id, change);
      this.record({
        actor,
        projectId: project.id,
        action: "change.adopted",
        subject: work.id,
        ref: { type: "work", id: work.id },
        detail: `${hand.commits.length} commit(s) resolved by hand adopted; now at ${tip}, ${files.length} file(s), tier ${tier}; ${
          checked.length > 0 ? `${checked.length} check(s) passed` : "no checks ran"
        }`,
      });
      await this.commentOnPr(
        change,
        `**Checked.** ${checked.length > 0 ? `${checked.length} check(s) passed` : "No checks ran"} on \`${tip}\`, which is now the change's head. An agent reviews it next.`,
      );
      await this.yard.commit(`change.adopted ${project.id}/${work.id}`);
      return change;
    });
  }

  /**
   * The branch resolved by hand was not adopted: the worktree goes back to the change's head, and
   * the change comes back to a person as a new item, which shows why. Call only while holding the
   * yard's lock; the caller commits.
   */
  private async handBackHandResolution(projectId: string, change: WorkChange, job: Job, failure: string, checks: CheckResult[], actor: Actor): Promise<void> {
    const work = this.readWork(projectId, change.workItemId);
    const record = this.buildRecord(projectId, work.id);
    const hand = change.handResolution;
    if (record && fs.existsSync(record.path)) {
      await repoGit(record.path, ["merge", "--abort"]).catch(() => undefined);
      await repoGit(record.path, ["reset", "-q", "--hard", change.headCommit]).catch(() => undefined);
    }
    const restored = hand
      ? ` The change keeps ${change.headCommit.slice(0, 12)} as its head, and its worktree was reset to it; the commits made by hand are still in git, up to ${hand.tip}.`
      : "";
    if (hand) change.handResolution = { ...hand, state: "failed", failure: `${failure}${restored}`, checks, checkedAt: this.iso() };
    delete change.held;
    // It comes to a person, whatever its tier.
    const tier: Tier = RESTRICTIVENESS[change.tier] < RESTRICTIVENESS[2] ? 2 : change.tier;
    change.tier = tier;
    if (allTier1(change.files)) {
      const reason = `the branch resolved by hand was not adopted: ${oneLine(failure)}`;
      change.tierReasons = withReason(sinceSubmit(change.tierReasons), { code: "hand-resolution-failed", text: reason });
    }
    const item = this.newChangeItem(work, change, tier, actor, job.id);
    change.itemId = item.id;
    change.next = "decision";
    item.payload = changePayload(change);
    this.saveItem(item);
    this.saveChange(projectId, change);
    work.changeItemId = item.id;
    this.moveWork(work, "change-review", actor);
    if (!job.itemIds.includes(item.id)) {
      job.itemIds.push(item.id);
      this.saveJob(job);
    }
    const ref = { type: "work" as const, id: work.id };
    this.record({ actor, projectId, action: "item.proposed", subject: item.id, ref: { type: "item", id: item.id }, detail: `change: ${item.title}` });
    this.record({ actor, projectId, action: "change.hand-resolution-failed", subject: work.id, ref, detail: `${failure}${restored}` });
    await this.commentOnPr(change, `**Not adopted.** ${failure}${restored}`);
  }

  // ------------------------------------------------------------------- chat

  async sendChat(projectId: string, message: string, actor: Actor, onEvent?: (event: ChatEvent) => void, conversationId?: string): Promise<ChatTurn> {
    ownerOnly(actor, "chat with a project's agent");
    const project = this.loadProject(projectId);
    if (!isText(message)) throw new ShipyardError("invalid", "Write a message.");
    const cwd = project.repo.path;
    if (!cwd || !path.isAbsolute(cwd) || !fs.existsSync(cwd)) {
      throw new ShipyardError("invalid", "The chat reads the project's checkout, and repo.path is not an existing local checkout.");
    }
    const busy = () => {
      if (this.chats.has(project.id)) throw new ShipyardError("conflict", "The agent is still answering the last message. Wait for the reply, or cancel it.");
    };
    busy();
    // A new conversation starts a new session; an earlier one continues the newest session among its turns.
    let resume: string | undefined;
    if (conversationId !== undefined) {
      const earlier = (await this.listChat(project.id)).filter((turn) => turn.conversationId === conversationId);
      if (earlier.length === 0) throw new ShipyardError("not_found", `No conversation "${conversationId}" in this project's chat.`);
      resume = earlier.findLast((turn) => turn.sessionId)?.sessionId;
    }
    busy(); // again: another message may have started a turn while the history was read
    const taken = new Set(this.storedTurns(project.id).map((turn) => turn.id));
    const id = this.newId("chat", (id) => taken.has(id));
    const turn: ChatTurn = { id, projectId: project.id, conversationId: conversationId ?? id, message: message.trim(), status: "running", spentUsd: 0, createdAt: this.iso() };
    this.saveTurn(turn);
    const controller = new AbortController();
    const emit = (event: ChatEvent) => {
      try {
        onEvent?.(event);
      } catch {
        // A listener that went away (a closed page) never stops the turn.
      }
    };
    const ended = this.runChatTurn(turn, cwd, resume, controller.signal, emit);
    this.chats.set(project.id, { turn, controller, ended });
    return { ...turn };
  }

  async listChat(projectId: string): Promise<ChatTurn[]> {
    const project = this.loadProject(projectId);
    const fromJobs: ChatTurn[] = (await this.listJobs({ projectId: project.id }))
      .filter((job) => job.type === "chat")
      .map((job) =>
        clean({
          id: job.id,
          projectId: job.projectId,
          message: typeof job.params?.["message"] === "string" ? job.params["message"] : "",
          reply: job.chat?.reply,
          status: job.status,
          spentUsd: job.spentUsd,
          error: job.error,
          createdAt: job.createdAt,
          finishedAt: job.finishedAt,
          sessionId: job.chat?.sessionId,
        }),
      )
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
    const running = this.chats.get(project.id)?.turn;
    // Turns come in the order their first line was written, which cannot tie; their ids end in random letters.
    const turns = this.storedTurns(project.id).map((turn) => (turn.id === running?.id ? { ...running } : turn));
    // A stable sort: a tie keeps old jobs first and turns in file order.
    const all = [...fromJobs, ...turns].sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    // Turns and chat jobs from before conversations are one conversation, named after the oldest turn. Nothing is rewritten.
    const first = all[0]?.id;
    return all.map((turn) => (turn.conversationId || !first ? turn : { ...turn, conversationId: first }));
  }

  async cancelChat(projectId: string, actor: Actor): Promise<ChatTurn> {
    ownerOnly(actor, "cancel a chat turn");
    const project = this.loadProject(projectId);
    const running = this.chats.get(project.id);
    if (!running) throw new ShipyardError("conflict", "No chat turn is running in this project.");
    running.controller.abort();
    return running.ended;
  }

  /** Runs one turn to its end and stores how it ended. Never rejects. */
  private async runChatTurn(turn: ChatTurn, cwd: string, resume: string | undefined, signal: AbortSignal, emit: (event: ChatEvent) => void): Promise<ChatTurn> {
    let text = "";
    try {
      const result = await this.worker.run({
        instructions: chatInstructions(turn.message),
        cwd,
        access: "read-only",
        session: resume ? { resume } : {},
        // The agent acts for this project only, as any MCP agent would: its actions are recorded, the turn is not.
        ...(this.chatTools ? { tools: { name: CHAT_TOOL_SERVER, instance: this.chatTools(this, turn.projectId) } } : {}),
        outputSchema: {},
        // No spending cap: only the turn limit and the owner's cancel stop a turn. Its cost is recorded.
        budgetUsd: Infinity,
        maxTurns: 50,
        onProgress: (message) => emit({ type: "progress", message }),
        onText: (piece) => {
          text += piece;
          turn.reply = text;
          emit({ type: "text", text: piece });
        },
        signal,
      });
      turn.spentUsd = result.costUsd;
      if (result.sessionId) turn.sessionId = result.sessionId;
      if (typeof result.output === "string" && result.output.trim() !== "") {
        turn.reply = result.output;
        turn.status = "succeeded";
      } else {
        delete turn.reply;
        turn.status = "failed";
        turn.error = "The agent finished without a reply.";
      }
    } catch (error) {
      delete turn.reply;
      if (error instanceof WorkerError) turn.spentUsd = error.costUsd;
      turn.status = signal.aborted ? "cancelled" : "failed";
      turn.error = signal.aborted ? "Cancelled by the owner." : errorText(error);
    }
    turn.finishedAt = this.iso();
    try {
      this.saveTurn(turn);
    } catch (error) {
      console.warn(`shipyard: could not save chat turn ${turn.id}: ${errorText(error)}`);
    }
    this.chats.delete(turn.projectId);
    const ended = { ...turn };
    emit({ type: "done", turn: ended });
    return ended;
  }

  /** The project's stored turns, oldest line first: the last line of each id is that turn. A damaged line is skipped. */
  private storedTurns(projectId: string): ChatTurn[] {
    const byId = new Map<string, ChatTurn>();
    for (const line of this.yard.readLines(".state", "chat", `${projectId}.jsonl`)) {
      try {
        const turn = JSON.parse(line) as ChatTurn;
        if (turn && typeof turn.id === "string") byId.set(turn.id, turn);
      } catch {
        continue;
      }
    }
    return [...byId.values()];
  }

  /** Appends the turn as it is now. Under `.state/`, so no turn reaches the yard's history. */
  private saveTurn(turn: ChatTurn): void {
    this.yard.appendLine(JSON.stringify(clean({ ...turn })), ".state", "chat", `${turn.projectId}.jsonl`);
  }

  // ------------------------------------------------------------------- jobs

  async startJob(input: StartJobInput, actor: Actor): Promise<Job> {
    // Adopting commits no shipyard agent wrote is the owner's call: no agent starts it, through MCP or otherwise.
    if (input && typeof input === "object" && input.type === "adopt") ownerOnly(actor, "start the adopt task");
    const { project, handler, input: checked, thenPolicy } = this.checkJobInput(input, { ownerChain: actor.kind === "human" && actor.via === "web" });
    const job = await this.yard.exclusive(async () => {
      const created = await this.createJob(project, checked, actor, thenPolicy ? { detail: `then the policy pass, budget $${thenPolicy.budgetUsd}` } : {});
      if (thenPolicy) {
        const chain: PolicyChain = { mapJobId: created.id, projectId: project.id, budgetUsd: thenPolicy.budgetUsd, state: "pending", requestedAt: created.createdAt };
        this.saveChains(project.id, [...this.loadChains(project.id), chain]);
      }
      return created;
    });
    const snapshot = this.withChain(structuredClone(job));
    this.schedule(job, project, handler);
    return snapshot;
  }

  /**
   * Validates a job request without starting anything, and settles its budget. `shapeFrom` is the
   * status a shape job's work item must be in: `new`, except for a redraft, which checks it while
   * the item is still in `spec-review` and moves it to `new` itself. `ownerReshape` allows a shape
   * job's `params.reshape`, which only the owner may write. `ownerChain` allows a map pass's
   * `params.thenPolicy`, which only the owner may write: it is returned apart, not in `params`.
   */
  private checkJobInput(
    input: StartJobInput,
    options: { shapeFrom?: WorkStatus; ownerReshape?: boolean; ownerChain?: boolean } = {},
  ): { project: Project; handler: JobHandler; input: CheckedJobInput; thenPolicy?: { budgetUsd: number } } {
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
      // The worker follows params.reshape as the owner's words, so only the owner may set it.
      if (input.params?.reshape !== undefined && !options.ownerReshape) {
        throw new ShipyardError("forbidden", "Only the owner can reshape a work item, from the web app.");
      }
      const work = this.readWork(project.id, workItemId);
      if (work.status !== (options.shapeFrom ?? "new")) {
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
    if (input.type === "learn") {
      const workItemId = input.params?.workItemId;
      if (typeof workItemId !== "string" || !this.workExists(project.id, workItemId)) {
        throw new ShipyardError("invalid", "A learn job needs params.workItemId naming a work item of this project.");
      }
      const problem = this.learnProblem(project.id, this.readWork(project.id, workItemId));
      if (problem) throw new ShipyardError("conflict", problem);
    }
    if (input.type === "incident-review") {
      const workItemId = input.params?.workItemId;
      if (typeof workItemId !== "string" || !this.workExists(project.id, workItemId)) {
        throw new ShipyardError("invalid", "An incident-review job needs params.workItemId naming a work item of this project.");
      }
      this.openIncidentReview(project.id, workItemId);
    }
    if ((CHANGE_TASKS as readonly string[]).includes(input.type)) {
      const workItemId = input.params?.workItemId;
      if (typeof workItemId !== "string" || !this.workExists(project.id, workItemId)) {
        throw new ShipyardError("invalid", `A ${input.type} job needs params.workItemId naming a work item of this project.`);
      }
      if (project.mode.access !== "act") {
        throw new ShipyardError(
          "forbidden",
          `Project ${project.id} is in observe mode, so its changes do not move. The owner can switch its access to "act" under Edit project in the web app.`,
        );
      }
      const change = this.changeOf(project.id, workItemId);
      if (!change) throw new ShipyardError("conflict", `Work item ${workItemId} has no built change; build it first.`);
      if (change.next !== input.type) {
        const next =
          change.next === null ? "nothing: the change is finished" : change.next === "decision" ? "a person's decision in the review queue" : `the ${change.next} task`;
        throw new ShipyardError("conflict", `The ${input.type} task cannot run now for work item ${workItemId}. What comes next is ${next}.`);
      }
    }
    let params = input.params;
    let thenPolicy: { budgetUsd: number } | undefined;
    if (params?.thenPolicy !== undefined) {
      if (input.type !== "relearn-map") throw new ShipyardError("invalid", "Only a relearn-map job can take params.thenPolicy.");
      // A second paid job starts only on the owner's own choice: nothing an agent starts may chain one.
      if (!options.ownerChain) throw new ShipyardError("forbidden", "Only the owner can have the policy pass follow the map pass, in the web app.");
      const budget = (params.thenPolicy as { budgetUsd?: unknown } | null)?.budgetUsd;
      if (typeof budget !== "number" || !Number.isFinite(budget) || budget <= 0) {
        throw new ShipyardError("invalid", "params.thenPolicy.budgetUsd must be a number of US dollars greater than 0.");
      }
      thenPolicy = { budgetUsd: budget };
      const { thenPolicy: _chain, ...rest } = params;
      params = Object.keys(rest).length > 0 ? rest : undefined;
    }
    return {
      project,
      handler,
      input: clean({ projectId: project.id, type: input.type, budgetUsd, params }),
      ...(thenPolicy ? { thenPolicy } : {}),
    };
  }

  /**
   * Why a learn job cannot run for this work item, or undefined when it can. It needs a merged
   * change and something the owner said while settling the work: an answered or discarded open
   * question or a replaced assumption of the accepted spec, or a note on a rejected spec or change.
   */
  private learnProblem(projectId: string, work: WorkItem): string | undefined {
    // An incident's review does not hold back learning from what the owner said while settling it.
    if ((work.status !== "done" && work.status !== "incident-review") || !work.mergeCommit) {
      return `Work item ${work.id} is ${work.status}${work.status === "done" || work.status === "incident-review" ? " without a recorded merge" : ""}; only a work item whose change was merged can be learned from.`;
    }
    const spec = this.specOf(projectId, work.id);
    if (!spec) return `Work item ${work.id} has no accepted spec to learn from.`;
    const settled = specQuestions(spec.openQuestions ?? [], spec.questions).some(
      (question) => question.state === "answered" || question.state === "discarded",
    );
    const replaced = specAssumptions(spec.assumptions, spec.assumptionRecords).some((record) => record.state === "replaced");
    if (settled || replaced || this.rejectionNotes(projectId, work.id).length > 0) return undefined;
    return `Work item ${work.id} has nothing the owner said to learn from: its accepted spec has no answered or discarded question and no replaced assumption, and no rejected spec or change of it carries a note.`;
  }

  /** The notes people left when they rejected a spec or a change of this work item, oldest first. */
  private rejectionNotes(projectId: string, workItemId: string): QueueItem[] {
    const found: QueueItem[] = [];
    for (const file of this.yard.list("projects", projectId, "queue")) {
      if (!file.endsWith(".md")) continue;
      const item = this.readItem(projectId, file.slice(0, -3));
      if (item.status !== "rejected" || (item.kind !== "spec" && item.kind !== "change")) continue;
      if ((item.payload as { workItemId?: unknown } | undefined)?.workItemId !== workItemId) continue;
      if (item.decision?.by.kind !== "human" || !isText(item.decision.note)) continue;
      found.push(item);
    }
    return found.sort((a, b) => (a.decision?.at ?? "").localeCompare(b.decision?.at ?? ""));
  }

  /**
   * After a merge was recorded and committed: asks for the learn job when `automation.learnAfterMerge`
   * is on. A work item with nothing to learn from starts nothing (logged as skipped). Never throws.
   */
  private async requestLearn(projectId: string, workItemId: string): Promise<void> {
    try {
      const project = this.loadProject(projectId);
      if (!project.automation?.learnAfterMerge?.enabled) return;
      await this.requestAutoStart(project, "learn", workItemId, "learnAfterMerge");
    } catch (error) {
      console.warn(`shipyard: could not ask for the learn job of ${workItemId}: ${errorText(error)}`);
    }
  }

  /**
   * Why a job cannot take a slot of its project now, or undefined when it can. A project runs at
   * most `concurrency` jobs at once (default 1); a work item has at most one job, and each
   * project-wide job type at most one, whatever the setting. A cancelled job keeps its slot until
   * its handler has actually returned. `exceptJobId` is the job a chained task follows: the
   * task takes over that job's slot, so the project being full does not stop it.
   */
  private slotProblem(projectId: string, input?: { type: JobType; params?: Record<string, unknown> }, exceptJobId?: string): string | undefined {
    const others = [...this.active.values()].filter((running) => running.job.projectId === projectId && running.job.id !== exceptJobId);
    const state = (job: Job): string => (job.status === "cancelled" ? "was cancelled and is still stopping" : "is running");
    if (exceptJobId === undefined) {
      const limit = concurrencyOf(this.loadProject(projectId));
      if (others.length >= limit) {
        if (limit === 1 && others.length === 1) {
          const job = others[0]!.job;
          return `Project ${projectId} already has a job that ${state(job)} (${job.id}).`;
        }
        return `Project ${projectId} already has ${others.length} jobs running, as many as its jobs at a time allow (${limit}): ${others
          .map((running) => running.job.id)
          .join(", ")}.`;
      }
    }
    if (!input) return undefined;
    const workItemId = input.params?.workItemId;
    if (typeof workItemId === "string") {
      const same = others.find((running) => running.job.params?.workItemId === workItemId);
      if (same) return `Work item ${workItemId} already has a ${same.job.type} job that ${state(same.job)} (${same.job.id}).`;
      return undefined;
    }
    const sameType = others.find((running) => running.job.type === input.type && typeof running.job.params?.workItemId !== "string");
    if (sameType) return `Project ${projectId} already has a ${input.type} job that ${state(sameType.job)} (${sameType.job.id}).`;
    return undefined;
  }

  private assertProjectFree(projectId: string, input?: { type: JobType; params?: Record<string, unknown> }, exceptJobId?: string): void {
    const problem = this.slotProblem(projectId, input, exceptJobId);
    if (problem) throw new ShipyardError("conflict", problem);
  }

  /** True when this job could not start now. */
  private projectBusy(projectId: string, input?: { type: JobType; params?: Record<string, unknown> }): boolean {
    return this.slotProblem(projectId, input) !== undefined;
  }

  /**
   * An automation setting asks for a job. Starts it at once when the project is free; otherwise it
   * waits in the project's pending list. Call only while holding the yard's lock, after the action
   * that triggered it was committed. It never throws: that action stands whatever happens here.
   * Returns the job it started at once, or undefined when nothing started now.
   */
  private async requestAutoStart(
    project: Project,
    type: "build" | "shape" | "learn",
    workItemId: string,
    setting: AutomationSetting,
  ): Promise<Job | undefined> {
    const automation = project.automation?.[setting];
    if (!automation?.enabled) return undefined;
    try {
      const checked = this.checkJobInput({ projectId: project.id, type, budgetUsd: automation.budgetUsd, params: { workItemId } });
      if (this.projectBusy(project.id, checked.input)) {
        await this.waitToStart(project.id, type, workItemId, setting, automation.budgetUsd, AUTOMATION_ACTOR);
        return undefined;
      }
      const job = await this.createJob(checked.project, checked.input, AUTOMATION_ACTOR, { detail: automaticDetail(setting) });
      this.schedule(job, checked.project, checked.handler);
      return job;
    } catch (error) {
      await this.recordSkipped(project.id, workItemId, type, setting, error);
      return undefined;
    }
  }

  /**
   * Puts a start in the project's pending list, unless the same start already waits there; it
   * runs when the project is free (see `startPending`). Call only while holding the yard's lock.
   */
  private async waitToStart(
    projectId: string,
    type: PendingAutoStart["type"],
    workItemId: string,
    setting: AutomationSetting,
    budgetUsd: number,
    actor: Actor,
  ): Promise<void> {
    const pending = this.loadPending(projectId);
    if (pending.some((entry) => entry.workItemId === workItemId && entry.type === type)) return;
    const work = this.readWork(projectId, workItemId);
    pending.push({ projectId, workItemId, type, setting, budgetUsd, requestedAt: this.iso(), workCreatedAt: work.createdAt });
    this.savePending(projectId, pending);
    this.record({
      actor,
      projectId,
      action: "automation.waiting",
      subject: workItemId,
      ref: { type: "work", id: workItemId },
      detail: `${type} waits for the project to be free (${AUTOMATION_LABELS[setting]}, budget $${budgetUsd})`,
    });
    await this.yard.commit(`automation.waiting ${projectId}/${workItemId} ${type}`);
  }

  /**
   * Starts waiting automatic starts of a project, oldest work item first, until its slots are
   * full. A start whose work item still has a job keeps waiting. A start that can no longer run
   * is dropped and logged. Never rejects.
   */
  private async startPending(projectId: string): Promise<void> {
    try {
      const starts: { job: Job; project: Project; handler: JobHandler }[] = [];
      await this.yard.exclusive(async () => {
        if (!PROJECT_ID.test(projectId) || !this.yard.exists("projects", projectId, "project.yaml")) return;
        const waiting = this.loadPending(projectId);
        const kept: PendingAutoStart[] = [];
        for (let index = 0; index < waiting.length; index++) {
          const next = waiting[index]!;
          if (this.projectBusy(projectId)) {
            kept.push(...waiting.slice(index));
            break;
          }
          if (this.projectBusy(projectId, { type: next.type, params: { workItemId: next.workItemId } })) {
            kept.push(next);
            continue;
          }
          this.savePending(projectId, [...kept, ...waiting.slice(index + 1)]);
          try {
            const checked = this.checkJobInput({
              projectId,
              type: next.type,
              budgetUsd: next.budgetUsd,
              params: { workItemId: next.workItemId },
            });
            const job = await this.createJob(checked.project, checked.input, AUTOMATION_ACTOR, { detail: automaticDetail(next.setting) });
            starts.push({ job, project: checked.project, handler: checked.handler });
          } catch (error) {
            await this.recordSkipped(projectId, next.workItemId, next.type, next.setting, error);
          }
        }
        this.savePending(projectId, kept);
        for (const chain of this.loadChains(projectId)) {
          if (chain.state !== "due") continue;
          if (this.projectBusy(projectId)) break;
          const start = await this.startChain(chain);
          if (start) starts.push(start);
        }
      });
      for (const start of starts) this.schedule(start.job, start.project, start.handler);
    } catch (error) {
      console.warn(`shipyard: could not start a waiting automatic job of ${projectId}: ${errorText(error)}`);
    }
  }

  /** Logs an automatic start that could not run. Call only while holding the yard's lock. Never throws. */
  private async recordSkipped(
    projectId: string,
    workItemId: string,
    type: JobType,
    setting: AutomationSetting,
    error: unknown,
  ): Promise<void> {
    try {
      this.record({
        actor: AUTOMATION_ACTOR,
        projectId,
        action: "automation.skipped",
        subject: workItemId,
        ref: { type: "work", id: workItemId },
        detail: `${type} was not started (${AUTOMATION_LABELS[setting]}): ${errorText(error)}`,
      });
      await this.yard.commit(`automation.skipped ${projectId}/${workItemId} ${type}`);
    } catch (recordError) {
      console.warn(`shipyard: could not log a skipped automatic ${type} of ${workItemId}: ${errorText(recordError)}`);
    }
  }

  /** The project's waiting automatic starts, oldest work item first. Job state, kept under `.state/`. */
  private loadPending(projectId: string): PendingAutoStart[] {
    if (!this.yard.exists(".state", "automation", `${projectId}.json`)) return [];
    try {
      const list = this.yard.readJson<PendingAutoStart[]>(".state", "automation", `${projectId}.json`);
      if (!Array.isArray(list)) return [];
      // Array.prototype.sort is stable: equal times keep the order they were requested in.
      return list.sort((a, b) => String(a.workCreatedAt ?? "").localeCompare(String(b.workCreatedAt ?? "")));
    } catch {
      return [];
    }
  }

  private savePending(projectId: string, list: PendingAutoStart[]): void {
    if (list.length === 0) this.yard.remove(".state", "automation", `${projectId}.json`);
    else this.yard.writeJson(list, ".state", "automation", `${projectId}.json`);
  }

  // ----------------------------------------------------------- policy chain

  /**
   * Moves a map pass's policy chain on, after one of its areas was decided or it ended. Acts only
   * on a pending chain of a finished map pass whose areas are all decided. Call only while holding
   * the yard's lock, after the action that triggered it was committed. Never throws: that action
   * stands whatever happens here.
   */
  private async advanceChain(projectId: string, mapJobId: string): Promise<void> {
    try {
      const chain = this.loadChains(projectId).find((one) => one.mapJobId === mapJobId);
      if (!chain || chain.state !== "pending") return;
      const job = await this.getJob(mapJobId);
      if (!TERMINAL.includes(job.status)) return;
      if (job.status === "failed" || job.status === "cancelled") {
        await this.skipChain(chain, `the map pass ${job.status === "failed" ? "failed" : "was cancelled"}`);
        return;
      }
      const areas = job.itemIds.flatMap((id) => {
        if (!this.yard.exists("projects", projectId, "queue", `${id}.md`)) return [];
        const item = this.readItem(projectId, id);
        return item.kind === "area" ? [item] : [];
      });
      if (areas.length === 0) {
        await this.skipChain(chain, "the map pass proposed no code area");
        return;
      }
      if (areas.some((item) => item.status === "pending")) return;
      if (this.loadPolicy(projectId).codeAreas.length === 0) {
        await this.skipChain(chain, "every code area the map pass proposed was rejected, and the project has no confirmed code area");
        return;
      }
      chain.state = "due";
      this.saveChain(chain);
      const start = await this.startChain(chain, true);
      if (start) this.schedule(start.job, start.project, start.handler);
    } catch (error) {
      console.warn(`shipyard: could not move on the policy chain of ${mapJobId}: ${errorText(error)}`);
    }
  }

  /**
   * Starts the policy pass of a due chain when the project has a free slot; otherwise it stays due
   * (logged as waiting when `announceWait`). A policy pass already running, or a start that cannot
   * run, skips it. Returns the job to schedule. Call only while holding the yard's lock. Never throws.
   */
  private async startChain(chain: PolicyChain, announceWait = false): Promise<{ job: Job; project: Project; handler: JobHandler } | undefined> {
    const { projectId, mapJobId } = chain;
    try {
      const running = [...this.active.values()].find(
        (one) => one.job.projectId === projectId && one.job.type === "relearn-policy" && !TERMINAL.includes(one.job.status),
      );
      if (running) {
        await this.skipChain(chain, `a policy pass is already running (${running.job.id})`);
        return undefined;
      }
      const checked = this.checkJobInput({ projectId, type: "relearn-policy", budgetUsd: chain.budgetUsd, params: { followsJobId: mapJobId } });
      if (this.projectBusy(projectId, checked.input)) {
        if (announceWait) {
          this.record({
            actor: AUTOMATION_ACTOR,
            projectId,
            action: "automation.waiting",
            subject: mapJobId,
            ref: { type: "job", id: mapJobId },
            detail: `relearn-policy waits for the project to be free (after the map pass ${mapJobId}, budget $${chain.budgetUsd})`,
          });
          await this.yard.commit(`automation.waiting ${projectId}/${mapJobId} relearn-policy`);
        }
        return undefined;
      }
      const job = await this.createJob(checked.project, checked.input, AUTOMATION_ACTOR, {
        detail: `started on the owner's choice when starting the map pass ${mapJobId}`,
      });
      chain.state = "started";
      chain.policyJobId = job.id;
      this.saveChain(chain);
      return { job, project: checked.project, handler: checked.handler };
    } catch (error) {
      await this.skipChain(chain, errorText(error));
      return undefined;
    }
  }

  /** Marks the chain skipped and logs why. Call only while holding the yard's lock. Never throws. */
  private async skipChain(chain: PolicyChain, reason: string): Promise<void> {
    try {
      chain.state = "skipped";
      chain.reason = reason;
      this.saveChain(chain);
      this.record({
        actor: AUTOMATION_ACTOR,
        projectId: chain.projectId,
        action: "automation.skipped",
        subject: chain.mapJobId,
        ref: { type: "job", id: chain.mapJobId },
        detail: `relearn-policy was not started after the map pass ${chain.mapJobId}: ${reason}`,
      });
      await this.yard.commit(`automation.skipped ${chain.projectId}/${chain.mapJobId} relearn-policy`);
    } catch (error) {
      console.warn(`shipyard: could not skip the policy chain of ${chain.mapJobId}: ${errorText(error)}`);
    }
  }

  /** The project's policy chains, oldest first. Job state, kept under `.state/`. */
  private loadChains(projectId: string): PolicyChain[] {
    if (!this.yard.exists(".state", "chains", `${projectId}.json`)) return [];
    try {
      const list = this.yard.readJson<PolicyChain[]>(".state", "chains", `${projectId}.json`);
      return Array.isArray(list) ? list : [];
    } catch {
      return [];
    }
  }

  private saveChains(projectId: string, list: PolicyChain[]): void {
    if (list.length === 0) this.yard.remove(".state", "chains", `${projectId}.json`);
    else this.yard.writeJson(list, ".state", "chains", `${projectId}.json`);
  }

  private saveChain(chain: PolicyChain): void {
    this.saveChains(
      chain.projectId,
      this.loadChains(chain.projectId).map((one) => (one.mapJobId === chain.mapJobId ? chain : one)),
    );
  }

  /** The job with its policy chain shown, if it has one. `chains` are its project's, when already loaded. */
  private withChain(job: Job, chains?: PolicyChain[]): Job {
    if (job.type !== "relearn-map") return job;
    const chain = (chains ?? this.loadChains(job.projectId)).find((one) => one.mapJobId === job.id);
    if (!chain) return job;
    return { ...job, chain: clean({ budgetUsd: chain.budgetUsd, state: chain.state, policyJobId: chain.policyJobId, reason: chain.reason }) };
  }

  /** Stores a queued job and takes the project's slot. Call only while holding the yard's lock. */
  private async createJob(
    project: Project,
    input: CheckedJobInput,
    actor: Actor,
    options: { after?: string; manual?: boolean; detail?: string; deferRecord?: boolean } = {},
  ): Promise<Job> {
    // A chained task takes over the slot of the job that just ended (`after`).
    this.assertProjectFree(project.id, input, options.after);
    if (options.manual !== false && (CHANGE_TASKS as readonly string[]).includes(input.type)) {
      // Started by hand: this is how a held or failed step is resumed. Its budget is added to the change's.
      const workItemId = input.params?.workItemId;
      const change = typeof workItemId === "string" ? this.changeOf(project.id, workItemId) : undefined;
      if (change) {
        if (input.budgetUsd > 0) change.budgetUsd = Math.round((change.budgetUsd + input.budgetUsd) * 1e6) / 1e6;
        delete change.held;
        this.saveChange(project.id, change);
      }
    }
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
    const start: Omit<Activity, "at"> = {
      actor,
      projectId: project.id,
      action: "job.started",
      subject: created.id,
      ref: { type: "job", id: created.id },
      detail:
        (created.budgetUsd > 0 ? `${created.type}, budget $${created.budgetUsd}` : `${created.type}, no cost`) +
        (options.detail ? `, ${options.detail}` : ""),
    };
    if (options.deferRecord) {
      // finishJob writes this line, or drops it with the job file when the run found nothing.
      this.heldStarts.set(created.id, clean({ at: this.iso(), ...start }));
      return created;
    }
    try {
      this.record(start);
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
    const run = new Promise<void>((resolve) => setImmediate(resolve))
      .then(() => this.runJob(job, project, handler))
      .catch((error: unknown) => {
        console.warn(`shipyard: job ${job.id} ended unexpectedly: ${errorText(error)}`);
        this.active.delete(job.id);
      })
      .finally(() => this.running.delete(run));
    this.running.add(run);
  }

  async getJob(jobId: string): Promise<Job> {
    const running = this.active.get(jobId);
    if (running) return this.withChain(structuredClone(running.job));
    if (!/^[a-z0-9-]+$/.test(jobId) || !this.yard.exists(".state", "jobs", `${jobId}.json`)) {
      throw new ShipyardError("not_found", `No job "${jobId}".`);
    }
    return this.withChain(this.yard.readJson<Job>(".state", "jobs", `${jobId}.json`));
  }

  async listJobs(filter: { projectId?: string } = {}): Promise<Job[]> {
    const jobs: Job[] = [];
    const chains = new Map<string, PolicyChain[]>();
    for (const file of this.yard.list(".state", "jobs")) {
      if (!file.endsWith(".json")) continue;
      const id = file.slice(0, -5);
      const running = this.active.get(id);
      const job = running ? structuredClone(running.job) : this.yard.readJson<Job>(".state", "jobs", file);
      if (filter.projectId && job.projectId !== filter.projectId) continue;
      if (job.type === "relearn-map" && !chains.has(job.projectId)) chains.set(job.projectId, this.loadChains(job.projectId));
      jobs.push(job.type === "relearn-map" ? this.withChain(job, chains.get(job.projectId)) : job);
    }
    return jobs.sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id));
  }

  async getJobTranscript(jobId: string, options: { offset?: number; limit?: number } = {}): Promise<JobTranscript> {
    const job = await this.getJob(jobId); // checks the id, so the file name is safe
    const file = transcriptFile(job.id);
    if (!this.yard.exists(...file)) {
      // The flag is set on the first write and never cleared: a flagged job without a file lost it to retention.
      return { available: false, reason: job.hasTranscript ? "removed" : "not-recorded" };
    }
    const offset = Number.isFinite(options.offset) && options.offset! > 0 ? Math.floor(options.offset!) : 0;
    const limit =
      Number.isFinite(options.limit) && options.limit! > 0
        ? Math.min(Math.floor(options.limit!), MAX_TRANSCRIPT_PAGE)
        : DEFAULT_TRANSCRIPT_PAGE;
    let lines: string[];
    try {
      lines = this.yard.readLines(...file);
    } catch {
      // Something unreadable sits at the path (for example a directory): answer "unavailable", not a server error.
      return { available: false, reason: job.hasTranscript ? "removed" : "not-recorded" };
    }
    const messages: TranscriptLine[] = [];
    for (const line of lines.slice(offset, offset + limit)) {
      try {
        messages.push(JSON.parse(line) as TranscriptLine);
      } catch {
        // A damaged line (for example the last one, cut by a crash) must not hide the rest.
      }
    }
    return { available: true, total: lines.length, offset, messages };
  }

  async getJobOutput(jobId: string, index: number): Promise<JobOutputText> {
    const job = await this.getJob(jobId); // checks the id
    const entry = Number.isInteger(index) && index >= 0 ? job.outputs?.[index] : undefined;
    // The name is checked too, so a damaged record cannot point outside the job's own files.
    if (!entry || !new RegExp(`^${job.id}\\.output-\\d+\\.txt$`).test(entry.file)) {
      throw new ShipyardError("not_found", `Job ${job.id} has no kept output ${index}.`);
    }
    const { command, file } = entry;
    try {
      return { available: true, command, file, text: fs.readFileSync(this.yard.path(".state", "jobs", file), "utf8") };
    } catch {
      return { available: false, command, file };
    }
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
      this.writeHeldStart(job.id);
      this.record({ actor, projectId: job.projectId, action: "job.cancelled", subject: job.id, ref: { type: "job", id: job.id } });
      await this.yard.commit(`job.cancelled ${job.projectId}/${job.id} by ${describe(actor)}`);
      return structuredClone(job);
    });
  }

  async cancelChain(jobId: string, actor: Actor): Promise<Job> {
    ownerOnly(actor, "cancel the policy pass that follows a map pass");
    const existing = await this.getJob(jobId);
    return this.yard.exclusive(async () => {
      const chain = this.loadChains(existing.projectId).find((one) => one.mapJobId === jobId);
      if (!chain) throw new ShipyardError("conflict", `Job ${jobId} starts no policy pass after it.`);
      if (chain.state !== "pending" && chain.state !== "due") {
        throw new ShipyardError("conflict", `The policy pass after job ${jobId} was already ${chain.state}.`);
      }
      chain.state = "cancelled";
      this.saveChain(chain);
      this.record({
        actor,
        projectId: chain.projectId,
        action: "automation.cancelled",
        subject: jobId,
        ref: { type: "job", id: jobId },
        detail: `relearn-policy will not start after the map pass ${jobId}`,
      });
      await this.yard.commit(`automation.cancelled ${chain.projectId}/${jobId} relearn-policy by ${describe(actor)}`);
      return this.getJob(jobId);
    });
  }

  // --------------------------------------------------------------- activity

  async listActivity(filter: ActivityFilter = {}): Promise<Activity[]> {
    const limit = filter.limit && filter.limit > 0 ? Math.floor(filter.limit) : DEFAULT_ACTIVITY_LIMIT;
    const offset = filter.offset && filter.offset > 0 ? Math.floor(filter.offset) : 0;
    const all: Activity[] = [];
    for (const line of this.yard.readLines("activity.jsonl")) {
      try {
        all.push(JSON.parse(line) as Activity);
      } catch {
        // A damaged line must not hide the rest of the log.
      }
    }
    const filtered = filter.projectId ? all.filter((entry) => entry.projectId === filter.projectId) : all;
    return filtered.reverse().slice(offset, offset + limit);
  }

  // ----------------------------------------------------------------- guides
  //
  // Guides belong to the yard: `guides/<id>.md` (the text, with the rest in front matter) and
  // their review items in `guides/queue/`. Every change goes through a `guide` item that only the
  // owner can decide in the web app, and git keeps every earlier version.

  async listGuides(): Promise<Guide[]> {
    return this.yard
      .list("guides")
      .filter((file) => file.endsWith(".md") && SAFE_ID.test(file.slice(0, -3)))
      .map((file) => this.readGuide(file.slice(0, -3)));
  }

  async getGuide(guideId: string): Promise<Guide> {
    return this.loadGuide(guideId);
  }

  async listGuideItems(filter: { status?: QueueStatus } = {}): Promise<QueueItem[]> {
    const items: QueueItem[] = [];
    for (const file of this.yard.list("guides", "queue")) {
      if (!file.endsWith(".md")) continue;
      const item = this.readGuideItem(file.slice(0, -3));
      if (filter.status && item.status !== filter.status) continue;
      items.push(item);
    }
    return items.sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id));
  }

  async getGuideItem(itemId: string): Promise<QueueItem> {
    return this.loadGuideItem(itemId);
  }

  async addGuide(input: AddGuideInput, actor: Actor): Promise<QueueItem> {
    ownerOnly(actor, "add a guide");
    if (!input || typeof input !== "object") throw new ShipyardError("invalid", "Give the repository, the file and the role of the guide.");
    const repo = checkGuideRepo(input.repo);
    const file = checkGuidePath(input.path);
    const role = checkGuideRole(input.role);
    const requested = input.commit === undefined || input.commit === "" ? undefined : checkGuideCommit(input.commit);
    const source = this.requireGuideSource();
    // The network is read before taking the yard's lock, so a slow GitHub never blocks anything else.
    let commit = requested;
    if (commit === undefined) {
      try {
        commit = await source.latestCommit(repo, file);
      } catch (error) {
        throw guideSourceError(error, repo, file);
      }
    }
    const fetched = await this.fetchGuide(source, repo, file, commit);
    return this.yard.exclusive(() => this.guideAddItem(repo, file, role, fetched, actor, true));
  }

  /** The `guide` item adding a fetched file. Hold the lock; without `commit` the caller commits. */
  private async guideAddItem(
    repo: string,
    file: string,
    role: GuideRole,
    fetched: { text: string; commit: string; licence?: string },
    actor: Actor,
    commit: boolean,
  ): Promise<QueueItem> {
    const { guides, pending } = await this.refuseGuideAdd(repo, file, role);
    const taken = new Set([...guides.map((guide) => guide.id), ...pending.map((payload) => payload.guideId)]);
    const title = guideTitle(fetched.text, file);
    const base = slug(title);
    let id = base;
    for (let n = 2; taken.has(id); n++) id = `${base}-${n}`;
    const payload: GuidePayload = clean({
      action: "add" as const,
      guideId: id,
      title,
      repo,
      path: file,
      role,
      commit: fetched.commit,
      licence: fetched.licence,
      text: fetched.text,
    });
    return this.proposeGuideItem(payload, `Add the ${role} guide "${title}"`, fetched.text, actor, commit);
  }

  /** Throws when the file is already a guide of this role, or waits to be added as one. Returns the guides and pending adds read. */
  private async refuseGuideAdd(repo: string, file: string, role: GuideRole): Promise<{ guides: Guide[]; pending: GuidePayload[] }> {
    const guides = await this.listGuides();
    const same = guides.find((guide) => sameFile(guide, repo, file) && guide.role === role);
    if (same) {
      throw new ShipyardError("conflict", `${repo}/${file} is already the ${role} guide "${same.id}". Check it for an update instead.`);
    }
    const pending = (await this.listGuideItems({ status: "pending" })).map((item) => item.payload as GuidePayload);
    if (pending.some((payload) => payload.action === "add" && sameFile(payload, repo, file) && payload.role === role)) {
      throw new ShipyardError("conflict", `A ${role} guide from ${repo}/${file} is already waiting for your review.`);
    }
    return { guides, pending };
  }

  async checkGuideUpdate(guideId: string, actor: Actor): Promise<{ item?: QueueItem; message: string }> {
    ownerOnly(actor, "check a guide for an update");
    const pinned = this.loadGuide(guideId);
    const source = this.requireGuideSource();
    let latest: string;
    try {
      latest = await source.latestCommit(pinned.repo, pinned.path);
    } catch (error) {
      throw guideSourceError(error, pinned.repo, pinned.path);
    }
    const unchanged = (guide: Guide) => ({
      message: `Nothing changed: the latest commit that changed ${guide.path} in ${guide.repo} is the pinned one, ${shortSha(guide.commit)}. No item was created.`,
    });
    if (latest === pinned.commit) return unchanged(pinned);
    const fetched = await this.fetchGuide(source, pinned.repo, pinned.path, latest);

    return this.yard.exclusive(async () => {
      // Read again under the lock: the owner may have accepted another version meanwhile.
      const guide = this.loadGuide(guideId);
      if (fetched.commit === guide.commit) return unchanged(guide);
      const waiting = (await this.listGuideItems({ status: "pending" })).find((item) => {
        const payload = item.payload as GuidePayload;
        return payload.action === "update" && payload.guideId === guide.id && payload.commit === fetched.commit;
      });
      if (waiting) {
        return { item: waiting, message: `An update of "${guide.title}" to commit ${shortSha(fetched.commit)} is already waiting for your review.` };
      }
      const diff = textDiff(guide.path, guide.text, fetched.text);
      const payload: GuidePayload = clean({
        action: "update" as const,
        guideId: guide.id,
        title: guide.title,
        repo: guide.repo,
        path: guide.path,
        role: guide.role,
        commit: fetched.commit,
        licence: fetched.licence,
        text: fetched.text,
        previousCommit: guide.commit,
        diff,
      });
      const fence = codeFence(diff);
      const body = [
        `The pinned text is at commit \`${guide.commit}\`. The latest commit that changed \`${guide.path}\` is \`${fetched.commit}\`. The difference:`,
        "",
        `${fence}diff`,
        diff,
        fence,
      ].join("\n");
      const item = await this.proposeGuideItem(payload, `Update the ${guide.role} guide "${guide.title}"`, body, actor);
      return {
        item,
        message: `${guide.path} changed: commit ${shortSha(fetched.commit)} is newer than the pinned ${shortSha(guide.commit)}. The new version waits for your review.`,
      };
    });
  }

  async decideGuideItem(
    itemId: string,
    input: { decision: "accept" | "reject"; note?: string },
    actor: Actor,
  ): Promise<QueueItem> {
    if (!input || (input.decision !== "accept" && input.decision !== "reject")) {
      throw new ShipyardError("invalid", 'The decision must be "accept" or "reject".');
    }
    return this.yard.exclusive(async () => {
      const item = this.loadGuideItem(itemId);
      if (item.status !== "pending") throw new ShipyardError("conflict", `Item ${itemId} was already ${item.status}.`);
      // A guide item is at tier 3 whatever the policy says: only the owner, in the web app.
      const permission = this.permission(YARD_POLICY, item, actor);
      if (!permission.allowed) throw new ShipyardError("forbidden", permission.reason);

      const at = this.iso();
      const note = isText(input.note) ? input.note.trim() : undefined;
      const decision = clean({ by: actor, at, note, edited: false, mode: "human-web" as const });
      if (input.decision === "reject") {
        item.status = "rejected";
        item.decision = decision;
        this.saveItem(item);
        this.record({ actor, action: "item.rejected", subject: item.id, detail: item.title });
        await this.yard.commit(`item.rejected guides/${item.id} by ${describe(actor)}`);
        return item;
      }

      const payload = checkGuidePayload(item.payload);
      const version: GuideVersion = { commit: payload.commit, acceptedBy: actor, acceptedAt: at, itemId: item.id };
      let guide: Guide;
      if (payload.action === "add") {
        if (this.guideExists(payload.guideId)) {
          throw new ShipyardError("conflict", `A guide "${payload.guideId}" already exists. This item can only be rejected.`);
        }
        guide = clean({
          id: payload.guideId,
          title: payload.title,
          repo: payload.repo,
          path: payload.path,
          commit: payload.commit,
          licence: payload.licence,
          role: payload.role,
          text: payload.text,
          acceptedBy: actor,
          acceptedAt: at,
          versions: [version],
        });
      } else {
        if (!this.guideExists(payload.guideId)) {
          throw new ShipyardError("conflict", `The guide "${payload.guideId}" was removed. This update can only be rejected.`);
        }
        const current = this.readGuide(payload.guideId);
        if (current.commit !== payload.previousCommit) {
          throw new ShipyardError(
            "conflict",
            `The guide "${current.id}" is no longer pinned to ${shortSha(payload.previousCommit ?? "")}. This update can only be rejected; check for an update again.`,
          );
        }
        const { licence: _old, ...rest } = current;
        guide = clean({
          ...rest,
          commit: payload.commit,
          licence: payload.licence,
          text: payload.text,
          acceptedBy: actor,
          acceptedAt: at,
          versions: [...current.versions, version],
        });
      }
      this.saveGuide(guide);
      item.status = "accepted";
      item.decision = decision;
      this.saveItem(item);
      this.record({ actor, action: "item.accepted", subject: item.id, detail: item.title });
      this.record({
        actor,
        action: payload.action === "add" ? "guide.added" : "guide.updated",
        subject: guide.id,
        detail: `${guide.title}: ${guide.repo}/${guide.path} at ${shortSha(guide.commit)}`,
      });
      await this.yard.commit(`guide.${payload.action === "add" ? "added" : "updated"} ${guide.id} by ${describe(actor)}`);
      return item;
    });
  }

  async removeGuide(guideId: string, actor: Actor): Promise<void> {
    ownerOnly(actor, "remove a guide");
    await this.yard.exclusive(async () => {
      const guide = this.loadGuide(guideId);
      this.yard.remove("guides", `${guide.id}.md`);
      const from: string[] = [];
      for (const project of await this.listProjects()) {
        const before = project.guides;
        if (!before || !GUIDE_ROLES.some((role) => before[role]?.includes(guide.id))) continue;
        const stripped: ProjectGuides = {};
        for (const role of GUIDE_ROLES) stripped[role] = (before[role] ?? []).filter((id) => id !== guide.id);
        const next = cleanGuides(stripped);
        if (next) project.guides = next;
        else delete project.guides;
        this.yard.writeYaml(project, "projects", project.id, "project.yaml");
        from.push(project.id);
        this.record({
          actor,
          projectId: project.id,
          action: "project.updated",
          subject: project.id,
          ref: { type: "project", id: project.id },
          detail: `guides: "${guide.id}" removed with the guide`,
        });
      }
      this.record({
        actor,
        action: "guide.removed",
        subject: guide.id,
        detail: `${guide.title}${from.length ? `; also removed from ${from.join(", ")}` : ""}`,
      });
      await this.yard.commit(`guide.removed ${guide.id} by ${describe(actor)}`);
    });
  }

  async setProjectGuides(projectId: string, guides: ProjectGuides, actor: Actor): Promise<Project> {
    ownerOnly(actor, "choose a project's guides");
    this.loadProject(projectId);
    if (!guides || typeof guides !== "object" || Array.isArray(guides)) {
      throw new ShipyardError("invalid", "Give the project's guides per role: build and review.");
    }
    for (const key of Object.keys(guides)) {
      if (!(GUIDE_ROLES as readonly string[]).includes(key)) {
        throw new ShipyardError("invalid", `"${key}" is not a guide role. Use build or review.`);
      }
    }
    return this.yard.exclusive(async () => {
      const chosen: ProjectGuides = {};
      for (const role of GUIDE_ROLES) {
        const ids: unknown = guides[role];
        if (ids === undefined) continue;
        if (!Array.isArray(ids) || !ids.every((id) => typeof id === "string")) {
          throw new ShipyardError("invalid", `The ${role} guides must be a list of guide ids.`);
        }
        if (new Set(ids).size !== ids.length) throw new ShipyardError("invalid", `A ${role} guide is named twice.`);
        for (const id of ids as string[]) {
          if (!this.guideExists(id)) throw new ShipyardError("invalid", `No guide "${id}" in the yard.`);
          const guide = this.readGuide(id);
          if (guide.role !== role) {
            throw new ShipyardError("invalid", `"${id}" is a ${guide.role} guide; it cannot be turned on for ${role} agents.`);
          }
        }
        chosen[role] = [...(ids as string[])];
      }
      const next = cleanGuides(chosen);
      const project = this.loadProject(projectId);
      if (JSON.stringify(next ?? null) === JSON.stringify(project.guides ?? null)) return project;
      if (next) project.guides = next;
      else delete project.guides;
      this.yard.writeYaml(project, "projects", projectId, "project.yaml");
      this.record({
        actor,
        projectId,
        action: "project.updated",
        subject: projectId,
        ref: { type: "project", id: projectId },
        detail: `guides: ${GUIDE_ROLES.map((role) => `${role}: ${next?.[role]?.join(", ") || "none"}`).join("; ")}`,
      });
      await this.yard.commit(`project.updated ${projectId} by ${describe(actor)}`);
      return project;
    });
  }

  /** The guides the project turned on for this job type's role, in order. Missing guides are skipped. */
  private guidesFor(projectId: string, type: JobType): Guide[] {
    const role = guideRoleOf(type);
    if (!role) return [];
    const ids = this.loadProject(projectId).guides?.[role] ?? [];
    return ids
      .filter((id) => this.guideExists(id))
      .map((id) => this.readGuide(id))
      .filter((guide) => guide.role === role);
  }

  private requireGuideSource(): GuideSource {
    if (!this.guideSource) throw new ShipyardError("invalid", "This shipyard has no way to read GitHub, so guides cannot be fetched.");
    return this.guideSource;
  }

  /** Reads the file and checks its text. Call without holding the yard's lock. */
  private async fetchGuide(
    source: GuideSource,
    repo: string,
    file: string,
    commit: string,
  ): Promise<{ text: string; commit: string; licence?: string }> {
    let fetched: { text: string; commit: string; licence?: string };
    try {
      fetched = await source.getFile(repo, file, commit);
    } catch (error) {
      throw guideSourceError(error, repo, file, commit);
    }
    const at = isCommit(fetched?.commit) ? fetched.commit : commit;
    const text = trimEnd(String(fetched?.text ?? "").replace(/\r\n/g, "\n"));
    if (text.trim() === "") throw new ShipyardError("invalid", `${file} in ${repo} at commit ${shortSha(at)} is empty, so it cannot be a guide.`);
    if (text.length > MAX_GUIDE_CHARS) {
      throw new ShipyardError(
        "invalid",
        `${file} in ${repo} at commit ${shortSha(at)} is too large: ${text.length.toLocaleString("en")} characters, over the limit of ${MAX_GUIDE_CHARS.toLocaleString("en")} for a guide's text.`,
      );
    }
    const licence = typeof fetched.licence === "string" && fetched.licence.trim() ? fetched.licence.trim() : undefined;
    return { text, commit: at, ...(licence ? { licence } : {}) };
  }

  /** Creates a pending `guide` item. Call only while holding the yard's lock. */
  private async proposeGuideItem(payload: GuidePayload, title: string, body: string, actor: Actor, commit = true): Promise<QueueItem> {
    const at = this.iso();
    const item: QueueItem = {
      id: this.newId("q", (id) => this.yard.exists("guides", "queue", `${id}.md`)),
      projectId: "",
      kind: "guide",
      title,
      body,
      anchor: { commit: payload.commit, date: at.slice(0, 10) },
      evidence: [githubFileUrl(payload.repo, payload.commit, payload.path)],
      payload,
      status: "pending",
      tier: tierFor(YARD_POLICY, "guide"),
      proposedBy: actor,
      createdAt: at,
    };
    this.saveItem(item);
    this.record({ actor, action: "item.proposed", subject: item.id, detail: `guide: ${item.title}` });
    if (commit) await this.yard.commit(`item.proposed guides/${item.id} by ${describe(actor)}`);
    return item;
  }

  private guideExists(guideId: string): boolean {
    return typeof guideId === "string" && SAFE_ID.test(guideId) && this.yard.exists("guides", `${guideId}.md`);
  }

  private loadGuide(guideId: string): Guide {
    if (!this.guideExists(guideId)) throw new ShipyardError("not_found", `No guide "${String(guideId)}" in the yard.`);
    return this.readGuide(guideId);
  }

  private readGuide(guideId: string): Guide {
    const { meta, body } = this.yard.readDoc<Omit<Guide, "text">>("guides", `${guideId}.md`);
    return { ...meta, versions: meta.versions ?? [], text: body };
  }

  private saveGuide(guide: Guide): void {
    const { text, ...meta } = guide;
    this.yard.writeDoc(clean({ ...meta }), text, "guides", `${guide.id}.md`);
  }

  private loadGuideItem(itemId: string): QueueItem {
    if (typeof itemId !== "string" || !SAFE_ID.test(itemId) || !this.yard.exists("guides", "queue", `${itemId}.md`)) {
      throw new ShipyardError("not_found", `No guide item "${String(itemId)}".`);
    }
    return this.readGuideItem(itemId);
  }

  private readGuideItem(itemId: string): QueueItem {
    const { meta, body } = this.yard.readDoc<QueueMeta>("guides", "queue", `${itemId}.md`);
    return { ...meta, projectId: "", evidence: meta.evidence ?? [], body };
  }

  // ------------------------------------------------------------ shipyard settings

  // ---------------------------------------------------------------- secrets
  // Values live in `.state/secrets.json`, never in a commit, a log line or a response.

  async listSecrets(projectId: string, actor: Actor): Promise<ProjectSecret[]> {
    ownerOnly(actor, "see a project's secrets");
    this.loadProject(projectId);
    return (this.readSecrets()[projectId] ?? []).map(({ name, setAt }) => ({ name, setAt }));
  }

  async setSecret(projectId: string, input: { name: string; value: string; replace?: boolean }, actor: Actor): Promise<ProjectSecret> {
    ownerOnly(actor, "set a project's secrets");
    const name = typeof input?.name === "string" ? input.name : "";
    if (!SECRET_NAME.test(name)) {
      throw new ShipyardError("invalid", "A secret's name is an environment variable name: capital letters, digits and underscores, not starting with a digit.");
    }
    if (RESERVED_SECRET_PREFIX.test(name) || RESERVED_SECRET_NAMES.has(name)) {
      throw new ShipyardError("invalid", `${name} is a name the shipyard or the worker uses for itself. Choose another name.`);
    }
    const value = input.value;
    if (typeof value !== "string" || value.length < SECRET_LIMITS.minValue || value.length > SECRET_LIMITS.maxValue) {
      throw new ShipyardError(
        "invalid",
        `A secret's value must be ${SECRET_LIMITS.minValue} to ${SECRET_LIMITS.maxValue} characters long, so that hiding it in stored text cannot damage ordinary words.`,
      );
    }
    return this.yard.exclusive(async () => {
      const project = this.loadProject(projectId);
      if (project.sandbox?.enabled !== true) {
        throw new ShipyardError("conflict", "Secrets need the project's sandbox: turn it on first. Only sandboxed commands get them.");
      }
      const all = this.readSecrets();
      const list = all[projectId] ?? [];
      const index = list.findIndex((entry) => entry.name === name);
      if (index >= 0 && input.replace !== true) throw new ShipyardError("conflict", `The project already has a secret named ${name}.`);
      if (index < 0 && input.replace === true) throw new ShipyardError("not_found", `The project has no secret named ${name}.`);
      if (index < 0 && list.length >= SECRET_LIMITS.perProject) {
        throw new ShipyardError("invalid", `A project can have at most ${SECRET_LIMITS.perProject} secrets. Remove one first.`);
      }
      const entry = { name, value, setAt: this.iso() };
      all[projectId] = index < 0 ? [...list, entry] : list.map((one, at) => (at === index ? entry : one));
      this.writeSecrets(all);
      const action = index < 0 ? "project.secret-added" : "project.secret-replaced";
      this.record({ actor, projectId, action, subject: projectId, ref: { type: "project", id: projectId }, detail: name });
      await this.yard.commit(`${action} ${projectId} ${name} by ${describe(actor)}`);
      return { name, setAt: entry.setAt };
    });
  }

  async removeSecret(projectId: string, name: string, actor: Actor): Promise<void> {
    ownerOnly(actor, "remove a project's secrets");
    this.loadProject(projectId);
    await this.yard.exclusive(async () => {
      const all = this.readSecrets();
      const list = all[projectId] ?? [];
      if (!list.some((entry) => entry.name === name)) throw new ShipyardError("not_found", `The project has no secret named ${String(name)}.`);
      const rest = list.filter((entry) => entry.name !== name);
      if (rest.length) all[projectId] = rest;
      else delete all[projectId];
      this.writeSecrets(all);
      this.record({ actor, projectId, action: "project.secret-removed", subject: projectId, ref: { type: "project", id: projectId }, detail: name });
      await this.yard.commit(`project.secret-removed ${projectId} ${name} by ${describe(actor)}`);
    });
  }

  /** `.state/secrets.json`; a missing file means none. A malformed file is an error and is never replaced. */
  private readSecrets(): Record<string, StoredSecret[]> {
    const file = this.yard.path(...SECRETS_FILE);
    let raw: string;
    try {
      raw = fs.readFileSync(file, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
      throw error;
    }
    try {
      const parsed: unknown = JSON.parse(raw);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed as Record<string, StoredSecret[]>;
    } catch {
      // reported below
    }
    throw new Error(`${file} is not a valid secrets file. Fix it or delete it.`);
  }

  /** Written like `.state/tokens.json`: readable by its owner only (mode 0600). */
  private writeSecrets(all: Record<string, StoredSecret[]>): void {
    const file = this.yard.path(...SECRETS_FILE);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(all, null, 2) + "\n", { mode: 0o600 });
    fs.chmodSync(file, 0o600);
  }

  async getShipyardSettings(): Promise<ShipyardSettings> {
    return this.readShipyardSettings();
  }

  private readShipyardSettings(): ShipyardSettings {
    if (!this.yard.exists(SHIPYARD_FILE)) return { allowedDomains: [], skills: [], bugSignal: { ...BUG_SIGNAL_DEFAULTS } };
    const settings = this.yard.readYaml<{ allowedDomains?: unknown; skills?: unknown; bugSignal?: unknown } | null>(SHIPYARD_FILE);
    // A hand-edited file gets the same checks as the owner's input: a bad entry fails the job, never widens the sandbox.
    return { allowedDomains: checkDomains(settings?.allowedDomains), skills: checkSkills(settings?.skills), bugSignal: bugSignalSettings(settings?.bugSignal) };
  }

  /**
   * Writes `shipyard.yaml`, leaving `skills` out while there are none, as files written before it had them.
   * `bugSignal` is kept as the file has it: it is only ever set by hand.
   */
  private writeShipyardSettings(settings: ShipyardSettings): void {
    const bugSignal = this.yard.exists(SHIPYARD_FILE) ? this.yard.readYaml<{ bugSignal?: unknown } | null>(SHIPYARD_FILE)?.bugSignal : undefined;
    this.yard.writeYaml(
      {
        allowedDomains: settings.allowedDomains,
        ...(settings.skills.length ? { skills: settings.skills } : {}),
        ...(bugSignal !== undefined ? { bugSignal } : {}),
      },
      SHIPYARD_FILE,
    );
  }

  async setShipyardHosts(domains: string[], actor: Actor): Promise<ShipyardSettings> {
    ownerOnly(actor, "change the shipyard's allowed hosts");
    const next = checkDomains(domains);
    return this.yard.exclusive(async () => {
      const current = await this.getShipyardSettings();
      const before = current.allowedDomains;
      const added = next.filter((domain) => !before.includes(domain));
      const removed = before.filter((domain) => !next.includes(domain));
      if (JSON.stringify(before) === JSON.stringify(next)) return current;
      const settings: ShipyardSettings = { ...current, allowedDomains: next };
      this.writeShipyardSettings(settings);
      this.record({
        actor,
        action: "shipyard.hosts-updated",
        subject: "shipyard",
        detail: [added.length ? `added ${added.join(", ")}` : "", removed.length ? `removed ${removed.join(", ")}` : ""]
          .filter(Boolean)
          .join("; ") || "reordered",
      });
      await this.yard.commit(`shipyard.hosts-updated by ${describe(actor)}`);
      return settings;
    });
  }

  async setShipyardSkills(skills: EnabledSkill[], actor: Actor): Promise<ShipyardSettings> {
    ownerOnly(actor, "change the shipyard's skills");
    const next = checkSkills(skills);
    // The always-loaded text per role, measured as installed now; a skill not installed counts 0 (it is skipped at job time).
    const installed = findSkills(this.claudeDir);
    for (const role of SKILL_ROLES) {
      const total = next
        .filter((skill) => skill.always && skill.roles.includes(role))
        .reduce((sum, skill) => sum + (installed.find((one) => one.name === skill.name && one.source === skill.source)?.size ?? 0), 0);
      if (total > MAX_ALWAYS_SKILL_CHARS) {
        throw new ShipyardError(
          "invalid",
          `The skills always loaded for ${role} total ${total} characters, over the limit of ${MAX_ALWAYS_SKILL_CHARS}. Mark fewer of them always loaded.`,
        );
      }
    }
    return this.yard.exclusive(async () => {
      const current = await this.getShipyardSettings();
      if (JSON.stringify(current.skills) === JSON.stringify(next)) return current;
      const settings: ShipyardSettings = { ...current, skills: next };
      this.writeShipyardSettings(settings);
      this.record({
        actor,
        action: "shipyard.skills-updated",
        subject: "shipyard",
        detail: next.length
          ? next.map((skill) => `${skill.name} (${skill.source}): ${skill.roles.join(", ")}${skill.always ? " (always loaded)" : ""}`).join("; ")
          : "none",
      });
      await this.yard.commit(`shipyard.skills-updated by ${describe(actor)}`);
      return settings;
    });
  }

  async listInstalledSkills(actor: Actor): Promise<InstalledSkill[]> {
    ownerOnly(actor, "list the installed skills");
    return findSkills(this.claudeDir).map(({ name, description, source, size, refs }) => ({ name, description, source, size, refs }));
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
    // Folders of images and skills copied for this job's agents, removed when it ends.
    const staged: string[] = [];
    try {
      if (job.status !== "queued") return; // cancelled before it started
      const { controller } = running;
      job.status = "running";
      job.startedAt = this.iso();
      // The guides this job's agents get, as they are now: a change made later reaches only later jobs.
      const guides = this.guidesFor(project.id, job.type);
      if (guides.length > 0) job.guides = guides.map((guide) => ({ id: guide.id, commit: guide.commit }));
      this.saveJob(job);

      const actor: Actor = { kind: "system", id: job.type, via: "job", jobId: job.id };
      // Read when the job starts, as other project settings are: only build and revise, only with the sandbox on.
      const secrets =
        (job.type === "build" || job.type === "revise") && project.sandbox?.enabled === true
          ? (this.readSecrets()[project.id] ?? []).map(({ name, value }) => ({ name, value }))
          : [];
      // The transcript is kept under `.state/`, which the yard's .gitignore leaves out of every commit.
      let transcriptWarned = false;
      const writeTranscript = (line: TranscriptLine) => {
        try {
          this.yard.appendLine(JSON.stringify(redactSecrets(line, secrets)), ...transcriptFile(job.id));
          if (!job.hasTranscript) {
            job.hasTranscript = true;
            this.saveJob(job);
          }
        } catch (error) {
          // A transcript is never worth failing the job for. One warning is enough for the whole run.
          if (transcriptWarned) return;
          transcriptWarned = true;
          try {
            job.log.push({ at: this.iso(), message: `Warning: could not write the transcript: ${errorText(error)}` });
            this.saveJob(job);
          } catch {
            // Saving the job is retried when it ends.
          }
        }
      };
      // Read for each job, so a change to the shipyard's hosts reaches the next job without a restart.
      const shipyard = await this.getShipyardSettings();
      const log = (text: string) => {
        job.log.push({ at: this.iso(), message: redactSecrets(text, secrets) });
        this.saveJob(job);
      };
      // Build and revise agents keep screenshots only with a browser that can start: sandbox and local sockets on.
      let proofFrom: { dir: string } | { reason: string } =
        project.sandbox?.enabled !== true ? { reason: NO_PROOF_SANDBOX } : project.sandbox.localSockets !== true ? { reason: NO_PROOF_SOCKETS } : { dir: path.join(PROOF_ROOT, job.id) };
      if ((job.type === "build" || job.type === "revise") && "dir" in proofFrom) {
        try {
          fs.mkdirSync(proofFrom.dir, { recursive: true });
          staged.push(proofFrom.dir);
        } catch (error) {
          proofFrom = { reason: `The proof folder could not be created (${errorText(error)}), so the building agent was not asked for screenshots.` };
        }
      }
      // The HOME of the job's sandboxed commands: empty, shared by them, removed when the job ends.
      let sandboxHome: string | undefined;
      if (SANDBOX_HOME_JOBS.has(job.type) && project.sandbox?.enabled === true) {
        sandboxHome = path.join(SANDBOX_HOME_ROOT, job.id);
        fs.rmSync(sandboxHome, { recursive: true, force: true });
        fs.mkdirSync(sandboxHome, { recursive: true, mode: 0o700 });
        staged.push(sandboxHome);
      }
      let outputDir: string | undefined;
      const ctx: JobContext = {
        job,
        // The folders writePaths may not overlap, checked again when the sandbox is built; never stored.
        project: project.sandbox ? { ...project, sandbox: { ...project.sandbox, writeRefused: await this.sandboxWriteRefused() } } : project,
        ...((job.type === "build" || job.type === "revise") && "dir" in proofFrom ? { proofDir: proofFrom.dir } : {}),
        ...(sandboxHome ? { sandboxHome } : {}),
        ...(job.type === "intake" ? clean({ lastLeftForLabel: this.readIntakeStates()[project.id]?.leftForLabel }) : {}),
        allowedDomains: [...new Set([...shipyard.allowedDomains, ...(project.sandbox?.allowedDomains ?? [])])],
        ...(secrets.length > 0 ? { secrets } : {}),
        policy: this.loadPolicy(project.id),
        startingTierAreaIds: () => startingTierAreaIds(this.loadPolicy(project.id), this.allItems(project.id)),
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
        log,
        transcript: {
          startTask: (name: string) => writeTranscript({ at: this.iso(), kind: "task", task: String(name) }),
          append: (message: unknown) => writeTranscript({ at: this.iso(), kind: "message", message }),
        },
        propose: async (input: ProposeInput, options?: SubmitOptions) => {
          if (job.status !== "running") throw new ShipyardError("conflict", `Job ${job.id} is no longer running.`);
          const item = await this.proposeItem(project.id, { ...input, jobId: job.id }, actor, { acceptOverLimit: options?.acceptOverLimit === true });
          job.itemIds.push(item.id);
          this.saveJob(job);
          return item;
        },
        listMemory: (filter) => this.listMemory(project.id, filter),
        markMemoryChecked: async (kind: MemoryKind, entryId: string, commit: string) => {
          if (job.status !== "running") throw new ShipyardError("conflict", `Job ${job.id} is no longer running.`);
          checkMemoryKind(kind);
          if (typeof commit !== "string" || !/^[0-9a-f]{7,64}$/.test(commit)) throw new ShipyardError("invalid", "A checked commit is a hex commit id.");
          await this.yard.exclusive(async () => {
            const entry = this.readEntryOrNotFound(project.id, kind, entryId);
            // Only `checked` changes: acceptance and updatedAt say how and when the text was accepted.
            this.saveEntry({ ...entry, checked: { commit, at: this.iso(), jobId: job.id } });
            await this.yard.commit(`memory.checked ${project.id}/${kind}/${entryId} by ${describe(actor)}`);
          });
        },
        listQueue: (filter) => this.listQueue({ ...filter, projectId: project.id }),
        listWorkItems: (filter) => this.listWorkItems(project.id, filter),
        getWorkItem: (workItemId) => this.getWorkItem(project.id, workItemId),
        saveIncidentDraft: (workItemId, draft) => this.saveIncidentDraft(job, project.id, workItemId, draft, actor),
        stageImages: async (workItemId): Promise<StagedImage[]> => {
          const images = this.loadWork(project.id, workItemId).images ?? [];
          if (images.length === 0) return [];
          // Outside the yard and every checkout: the agent reads a copy, and nothing can reach a change.
          const dir = fs.mkdtempSync(path.join(os.tmpdir(), "shipyard-images-"));
          staged.push(dir);
          return images.map((image) => {
            const target = path.join(dir, image.file);
            fs.writeFileSync(target, this.yard.readBytes("projects", project.id, "work", workItemId, "images", image.file));
            return { path: target, link: image.link };
          });
        },
        saveOutput: (command: string, output: string) => {
          try {
            const outputs = (job.outputs ??= []);
            const file = outputFileName(job.id, outputs.length + 1);
            // Under `.state/`, like the transcript: never committed, and pruned with it.
            this.yard.writeBytes(Buffer.from(redactSecrets(String(output), secrets), "utf8"), ".state", "jobs", file);
            outputs.push({ command: redactSecrets(String(command), secrets), file });
            this.saveJob(job);
          } catch (error) {
            log(`Could not keep the output of ${command}: ${errorText(error)}`);
            return undefined;
          }
          const file = job.outputs!.at(-1)!.file;
          try {
            // Like the images: a copy outside the yard and every checkout, which the agent may only read.
            if (!outputDir) {
              outputDir = fs.mkdtempSync(path.join(os.tmpdir(), "shipyard-output-"));
              staged.push(outputDir);
            }
            const copy = path.join(outputDir, file);
            fs.copyFileSync(this.yard.path(".state", "jobs", file), copy);
            return { file, staged: copy };
          } catch (error) {
            log(`Could not copy the output of ${command} for the agent: ${errorText(error)}`);
            return { file };
          }
        },
        stageProof: async (workItemId): Promise<StagedProof[]> => {
          const change = this.changeOf(project.id, workItemId);
          const set = change?.proofs?.at(-1);
          // Only screenshots of the commit under review: older ones show code that is no longer there.
          if (!change || !set || set.commit !== change.headCommit || set.shots.length === 0) return [];
          const dir = fs.mkdtempSync(path.join(os.tmpdir(), "shipyard-proof-"));
          staged.push(dir);
          return set.shots.map(({ file, type: _type, ...shot }) => {
            const target = path.join(dir, file);
            fs.writeFileSync(target, this.yard.readBytes(...proofPath(project.id, workItemId, set.jobId), file));
            return { path: target, ...shot };
          });
        },
        stageSkills: async (role: SkillRole): Promise<StagedSkills | undefined> => {
          const enabled = shipyard.skills.filter((skill) => skill.roles.includes(role));
          if (enabled.length === 0) return undefined;
          const installed = findSkills(this.claudeDir);
          const found: { skill: EnabledSkill; dir: string; description: string }[] = [];
          for (const skill of enabled) {
            const match = installed.find((one) => one.name === skill.name && one.source === skill.source);
            if (match) found.push({ skill, dir: match.dir, description: match.description });
            else log(`Skipped the skill "${skill.name}" from ${skill.source}: it is enabled for ${role} but no longer installed.`);
          }
          if (found.length === 0) return undefined;
          // Like the images: a copy outside the yard and every checkout, laid out as a local plugin with skills only.
          const dir = fs.mkdtempSync(path.join(os.tmpdir(), "shipyard-skills-"));
          staged.push(dir);
          fs.mkdirSync(path.join(dir, ".claude-plugin"));
          fs.writeFileSync(
            path.join(dir, ".claude-plugin", "plugin.json"),
            `${JSON.stringify({ name: SKILLS_PLUGIN, version: "1.0.0", description: "The skills the shipyard's owner enabled for this job." }, null, 2)}\n`,
          );
          const records: StagedSkillRecord[] = [];
          const always: NonNullable<StagedSkills["always"]> = [];
          const descriptions: Record<string, string> = {};
          let alwaysChars = 0;
          for (const { skill, dir: from, description } of found) {
            const target = path.join(dir, "skills", skill.name);
            try {
              copySkill(from, target);
            } catch (error) {
              fs.rmSync(target, { recursive: true, force: true });
              log(`Skipped the skill "${skill.name}" from ${skill.source}: it could not be copied (${errorText(error)}).`);
              continue;
            }
            const record: StagedSkillRecord = { name: skill.name, source: skill.source, hash: hashSkill(target), loaded: false };
            records.push(record);
            if (description) descriptions[skill.name] = description;
            if (!skill.always) continue;
            // In settings order up to the limit; a skill that no longer fits stays offered only.
            let text: string;
            try {
              text = skillBody(fs.readFileSync(path.join(target, "SKILL.md"), "utf8"));
            } catch (error) {
              log(`Did not always load the skill "${skill.name}": its SKILL.md could not be read (${errorText(error)}). It is offered only.`);
              continue;
            }
            if (alwaysChars + text.length > MAX_ALWAYS_SKILL_CHARS) {
              log(`Did not always load the skill "${skill.name}": it would take the always-loaded text for ${role} over ${MAX_ALWAYS_SKILL_CHARS} characters. It is offered only.`);
              continue;
            }
            alwaysChars += text.length;
            always.push({ name: skill.name, dir: target, text });
            record.loaded = true;
            record.loadedBy = "shipyard";
          }
          if (records.length === 0) return undefined;
          job.skills = records;
          log(`Gave the agent ${records.length === 1 ? "1 skill" : `${records.length} skills`} for ${role}: ${records.map((r) => r.name).join(", ")}`);
          if (always.length) log(`Always loaded for ${role}: ${always.map((one) => one.name).join(", ")}`);
          return { path: dir, names: records.map((record) => record.name), role, descriptions, ...(always.length ? { always } : {}) };
        },
        markSkillsLoaded: (names: readonly string[]) => {
          const marked = (job.skills ?? []).filter((record) => names.includes(record.name) && record.loaded !== true);
          if (marked.length === 0) return;
          for (const record of marked) record.loaded = true;
          this.saveJob(job);
        },
        projectYardDir: path.join(this.yard.root, "projects", project.id),
        createWorkItem: (input) => this.createWorkItem(project.id, input, actor),
        setWorkStatus: (workItemId, status) => this.setWorkStatus(project.id, workItemId, status, actor),
        setProposedTier: (areaId, tier, evidence) => this.setProposedTier(project.id, areaId, tier, evidence, actor),
        openWorkspace: (workItemId) => this.openWorkspace(job, workItemId, actor),
        commitWorkspace: (workItemId, message) => this.commitWorkspace(job, workItemId, message),
        getWorkspace: (workItemId, options) => this.getWorkspace(job, workItemId, options),
        submitChange: (workItemId, input, options) =>
          this.submitChange(job, workItemId, redactSecrets(input, secrets), actor, { acceptOverLimit: options?.acceptOverLimit === true }, proofFrom, secrets.length > 0),
        getChange: async (workItemId) => this.requireChange(project.id, workItemId),
        getChangeDiff: (workItemId) => this.getWorkChangeDiff(project.id, workItemId),
        openPullRequest: (workItemId) => this.openPullRequest(job, workItemId, actor),
        recordReview: (workItemId, review) => this.recordReview(job, workItemId, review, actor),
        checkHandResolution: (workItemId, options) => this.checkHandResolution(job, workItemId, actor, options),
        finalizeChange: async (workItemId, options) => {
          const result = await this.finalizeChange(job, workItemId, actor, options);
          if (result.change.itemId && !job.itemIds.includes(result.change.itemId)) {
            job.itemIds.push(result.change.itemId);
            this.saveJob(job);
          }
          return result;
        },
        syncPullRequests: () => this.syncPullRequests(job),
        signal: controller.signal,
        ...(guides.length > 0 ? { guides } : {}),
      };

      let outcome: { status: JobStatus; summary?: string; error?: string; foundNothing?: true; leftForLabel?: string[]; checkedCommit?: string };
      let failure: unknown;
      try {
        const { summary, foundNothing, leftForLabel, checkedCommit } = await handler.run(ctx);
        outcome = {
          status: "succeeded",
          summary,
          ...(foundNothing === true ? { foundNothing } : {}),
          ...(leftForLabel ? { leftForLabel } : {}),
          ...(checkedCommit ? { checkedCommit } : {}),
        };
      } catch (error) {
        failure = error;
        outcome = { status: isBudgetStop(error) ? "stopped-budget" : "failed", error: errorText(error) };
      }
      outcome = redactSecrets(outcome, secrets);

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
          await this.yard.exclusive(() => this.abandonBuild(job, actor, failure, secrets));
        } catch (cleanupError) {
          job.log.push({ at: this.iso(), message: `Could not clean up the build's workspace: ${errorText(cleanupError)}` });
        }
      }
      await this.finishJob(job, outcome.status, outcome);
      if (job.type === "relearn-map") {
        // Its slot is still taken here: a due chain starts from startPending below.
        await this.yard.exclusive(() => this.advanceChain(job.projectId, job.id));
      }
      if (CHAIN_TYPES.includes(job.type)) {
        try {
          await this.afterChainJob(job, project);
        } catch (chainError) {
          console.warn(`shipyard: could not continue the chain after job ${job.id}: ${errorText(chainError)}`);
        }
      }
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
        // A job that ended leaving no record stays without a file.
        if (!this.unrecorded.delete(job.id)) this.saveJob(job);
      } catch (error) {
        console.warn(`shipyard: could not save job ${job.id}: ${errorText(error)}`);
      }
      this.heldStarts.delete(job.id);
      this.active.delete(job.id);
      for (const dir of staged) fs.rmSync(dir, { recursive: true, force: true });
      this.pruneTranscripts(job.projectId);
      // The slot is free. A chained task started above already holds it again and keeps priority.
      void this.startPending(job.projectId);
    }
  }

  /**
   * Keeps the transcripts of the project's `TRANSCRIPT_KEEP` newest jobs that have one (by
   * `createdAt`) and deletes the other transcript files; the same for kept command outputs
   * (`Job.outputs`). Job records, logs and results are not touched. Never throws: a failed deletion is a warning.
   */
  private pruneTranscripts(projectId: string): void {
    try {
      const flagged: Job[] = [];
      const withOutputs: Job[] = [];
      for (const file of this.yard.list(".state", "jobs")) {
        if (!file.endsWith(".json")) continue;
        const id = file.slice(0, -5);
        let job: Job;
        try {
          job = this.active.get(id)?.job ?? this.yard.readJson<Job>(".state", "jobs", file);
        } catch {
          continue; // a damaged record is left alone
        }
        if (job.projectId === projectId && job.hasTranscript) flagged.push(job);
        if (job.projectId === projectId && job.outputs?.length) withOutputs.push(job);
      }
      withOutputs.sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id));
      for (const job of withOutputs.slice(TRANSCRIPT_KEEP)) {
        if (this.active.has(job.id)) continue;
        for (const { file } of job.outputs ?? []) {
          if (!file.startsWith(`${job.id}.output-`) || !this.yard.exists(".state", "jobs", file)) continue;
          try {
            this.yard.remove(".state", "jobs", file);
          } catch (error) {
            console.warn(`shipyard: could not delete the kept output ${file}: ${errorText(error)}`);
          }
        }
      }
      flagged.sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id));
      for (const job of flagged.slice(TRANSCRIPT_KEEP)) {
        if (this.active.has(job.id)) continue; // never delete what a running job is writing
        const file = transcriptFile(job.id);
        if (!this.yard.exists(...file)) continue;
        try {
          this.yard.remove(...file);
        } catch (error) {
          console.warn(`shipyard: could not delete the transcript of job ${job.id}: ${errorText(error)}`);
        }
      }
    } catch (error) {
      console.warn(`shipyard: could not apply the transcript limit for project ${projectId}: ${errorText(error)}`);
    }
  }

  private async finishJob(
    job: Job,
    status: JobStatus,
    result: { summary?: string; error?: string; foundNothing?: true; leftForLabel?: string[]; checkedCommit?: string },
  ): Promise<void> {
    await this.yard.exclusive(async () => {
      if (TERMINAL.includes(job.status)) return; // cancelled while it ran
      const leaveNoRecord = this.heldStarts.has(job.id) && status === "succeeded" && result.foundNothing === true;
      if (leaveNoRecord) {
        // A deferred run that found nothing: no job file, no activity line, no commit.
        this.heldStarts.delete(job.id);
        this.unrecorded.add(job.id);
        this.yard.remove(".state", "jobs", `${job.id}.json`);
      } else {
        // Log and commit first, so a caller that sees the final status also sees the record.
        this.writeHeldStart(job.id);
        this.record({
          actor: { kind: "system", id: job.type, via: "job", jobId: job.id },
          projectId: job.projectId,
          action: `job.${status}`,
          subject: job.id,
          ref: { type: "job", id: job.id },
          detail: result.summary ?? result.error,
        });
        await this.yard.commit(`job.${status} ${job.projectId}/${job.id}`);
      }
      job.status = status;
      job.finishedAt = this.iso();
      if (result.summary !== undefined) job.summary = result.summary;
      if (result.error !== undefined) job.error = result.error;
      if (!leaveNoRecord) this.saveJob(job);
      if (job.type === "intake") {
        // A run that returns no set (failed, no signal) keeps the previous one, so the next run does not count it as changed.
        const leftForLabel = result.leftForLabel ?? this.readIntakeStates()[job.projectId]?.leftForLabel;
        this.saveIntakeState(job.projectId, clean({ at: job.finishedAt, status, summary: result.summary ?? result.error, leftForLabel }));
      }
      if (job.type === "recheck-areas" && status === "succeeded" && result.checkedCommit) {
        this.saveRecheckState(job.projectId, { commit: result.checkedCommit, at: job.finishedAt });
      }
    });
  }

  // ---------------------------------------------------------- recheck state
  //
  // The commit each project's last successful area recheck checked: `.state/recheck-areas.json`,
  // keyed by project id. Runtime state, never committed.

  private readRecheckStates(): Record<string, RecheckAreasState> {
    if (!this.yard.exists(".state", "recheck-areas.json")) return {};
    try {
      return this.yard.readJson<Record<string, RecheckAreasState>>(".state", "recheck-areas.json");
    } catch {
      return {}; // a damaged file is replaced by the next run
    }
  }

  /** Call only while holding the yard's lock. Never throws: the run's own record matters more. */
  private saveRecheckState(projectId: string, state: RecheckAreasState): void {
    try {
      this.yard.writeJson({ ...this.readRecheckStates(), [projectId]: state }, ".state", "recheck-areas.json");
    } catch (error) {
      console.warn(`shipyard: could not save the area recheck state of ${projectId}: ${errorText(error)}`);
    }
  }

  /** Appends the held-back `job.started` line of a deferred job, if it still has one. The caller commits. */
  private writeHeldStart(jobId: string): void {
    const start = this.heldStarts.get(jobId);
    if (!start) return;
    this.heldStarts.delete(jobId);
    this.yard.appendLine(JSON.stringify(start), "activity.jsonl");
  }

  // ----------------------------------------------------------- intake state
  //
  // When each project's issues were last read, and with what result: `.state/intake.json`, keyed
  // by project id. Runtime state, never committed; written for every finished intake run.

  private readIntakeStates(): Record<string, IntakeState> {
    if (!this.yard.exists(".state", "intake.json")) return {};
    try {
      return this.yard.readJson<Record<string, IntakeState>>(".state", "intake.json");
    } catch {
      return {}; // a damaged file is replaced by the next run
    }
  }

  /** Call only while holding the yard's lock. Never throws: the run's own record matters more. */
  private saveIntakeState(projectId: string, state: IntakeState): void {
    try {
      this.yard.writeJson({ ...this.readIntakeStates(), [projectId]: state }, ".state", "intake.json");
    } catch (error) {
      console.warn(`shipyard: could not save the intake state of ${projectId}: ${errorText(error)}`);
    }
  }

  /** When the project's issues were last read, and with what result. Undefined before the first finished run. */
  async getIntakeState(projectId: string): Promise<IntakeState | undefined> {
    const project = this.loadProject(projectId);
    const state = this.readIntakeStates()[project.id];
    if (!state) return undefined;
    // The stored set is for the next intake run only; the API does not show it.
    const { leftForLabel: _set, ...shown } = state;
    return shown;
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
      autoAcceptSkipped: item.autoAcceptSkipped,
      questions: item.questions,
      assumptionRecords: item.assumptionRecords,
      decision: item.decision,
    });
    // A guide item belongs to the yard, not to a project.
    const folder = item.kind === "guide" ? ["guides", "queue"] : ["projects", item.projectId, "queue"];
    this.yard.writeDoc(meta, item.body, ...folder, `${item.id}.md`);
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
      supersedes: entry.supersedes,
      supersededBy: entry.supersededBy,
      checked: entry.checked,
      createdAt: entry.createdAt,
      updatedAt: entry.updatedAt,
    });
    this.yard.writeDoc(meta, entry.body, "projects", entry.projectId, "memory", entry.kind, `${entry.id}.md`);
  }

  /** A free id for a new entry, from its title. */
  private newEntryId(projectId: string, kind: MemoryKind, title: string): string {
    const base = slug(title);
    let id = base;
    for (let n = 2; this.yard.exists("projects", projectId, "memory", kind, `${id}.md`); n++) {
      id = `${base}-${n}`;
    }
    return id;
  }

  private readEntryOrNotFound(projectId: string, kind: MemoryKind, entryId: string): MemoryEntry {
    if (!SAFE_ID.test(entryId) || !this.yard.exists("projects", projectId, "memory", kind, `${entryId}.md`)) {
      throw new ShipyardError("not_found", `No ${kind} entry "${entryId}" in project ${projectId}.`);
    }
    return this.readEntry(projectId, kind, entryId);
  }

  private recordMemoryUpdated(entry: MemoryEntry, actor: Actor, detail: string): void {
    this.record({
      actor,
      projectId: entry.projectId,
      action: "memory.updated",
      subject: `${entry.kind}/${entry.id}`,
      ref: { type: "memory", id: entry.id, kind: entry.kind },
      detail,
    });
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

  /** Every queue item of a project, in no particular order. */
  private allItems(projectId: string): QueueItem[] {
    return this.yard
      .list("projects", projectId, "queue")
      .filter((file) => file.endsWith(".md"))
      .map((file) => this.readItem(projectId, file.slice(0, -3)));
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
      specNeedsOwner: item.specNeedsOwner,
      keptBranch: item.keptBranch,
      failedBuild: item.failedBuild,
      images: item.images,
      skippedImages: item.skippedImages,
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
    this.syncStatusLabel(item, from, status);
  }

  /**
   * Swaps the status label on the work item's issue, in the background: the status change never
   * waits for it, and a failure is only a warning. Calls for one item run in order.
   */
  private syncStatusLabel(work: WorkItem, from: WorkStatus, to: WorkStatus): void {
    const add = STATUS_LABELS[to];
    const remove = STATUS_LABELS[from];
    const issue = linkedIssue(work);
    const host = this.changeHost;
    if (add === remove || !issue || !host?.labelIssue) return;
    if (this.loadProject(work.projectId).mode.access !== "act") return;
    const input = { add: add ? [add] : [], remove: remove ? [remove] : [] };
    const key = `${work.projectId}/${work.id}`;
    const next = (this.labelChains.get(key) ?? Promise.resolve())
      .then(() => host.labelIssue!(issue.repo, issue.number, input))
      .catch((error: unknown) => console.warn(`shipyard: could not set the status label on ${issue.url}: ${errorText(error)}`));
    this.labelChains.set(key, next);
    void next.then(() => {
      if (this.labelChains.get(key) === next) this.labelChains.delete(key);
    });
  }

  private assertSpecOpen(work: WorkItem): void {
    if (work.status === "dropped") throw new ShipyardError("conflict", `Work item ${work.id} was dropped.`);
    if (work.status === "incident-review") throw new ShipyardError("conflict", `Work item ${work.id} is in incident review; it takes no spec.`);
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
    const workItemId = (item.payload as Partial<ChangePayload> | undefined)?.workItemId;
    const current =
      item.kind === "change"
        ? currentChangeTier(policy, item, typeof workItemId === "string" ? this.specAreas(item.projectId, workItemId) : [])
        : tierFor(policy, item.kind);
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
        : item.kind === "guide"
          ? "a guide's text becomes part of agents' instructions"
          : item.kind === "change"
            ? `it touches paths governed by tier ${tier}`
            : `${item.kind} items are at tier ${tier}`;
    return { allowed: false, reason: `Only the owner can decide this, in the web app: ${why}.` };
  }

  /**
   * Applies what accepting an item means. Throws before writing anything if
   * the policy refuses. Returns a description when the policy changed. `setting` names the
   * automation setting that accepted the item, when one did.
   */
  private applyAccepted(
    policy: Policy,
    item: QueueItem,
    setting?: AutomationSetting,
    tracked?: string[],
  ): { action: string; subject: string; detail: string } | undefined {
    const decision = item.decision;
    if (!decision) throw new Error("applyAccepted needs a decided item");

    if ((MEMORY_KINDS as readonly string[]).includes(item.kind)) {
      const kind = item.kind as MemoryKind;
      const change = memoryChangeOf(item.payload);
      // Checked again now: the entry may have gone since the proposal. Nothing is written then.
      const old = change ? this.readEntryOrNotFound(item.projectId, kind, change.entryId) : undefined;
      if (change?.action === "retire" && old) {
        this.retireEntry(old, change.reason ?? "", decision.by);
        return undefined;
      }
      const fresh = {
        title: item.title,
        body: item.body,
        anchor: item.anchor,
        evidence: item.evidence,
        // `outside` only ever applies to changes, never to memory.
        acceptance: { by: decision.by, at: decision.at, mode: decision.mode === "outside" ? ("human-web" as const) : decision.mode, edited: decision.edited },
        source: clean({ itemId: item.id, jobId: item.jobId, proposedBy: item.proposedBy }),
        updatedAt: decision.at,
      };
      if (old && kind !== "decision") {
        // An update rewrites the entry in place, keeping its id, creation date and, unless named, its area.
        // Its new anchor replaces the last recheck, so `checked` goes.
        const entry: MemoryEntry = { ...old, ...fresh, checked: undefined, ...(item.areaId ? { areaId: item.areaId } : {}) };
        this.saveEntry(entry);
        this.recordMemoryUpdated(entry, decision.by, entry.title);
        return undefined;
      }
      const areaId = item.areaId ?? old?.areaId;
      const entry: MemoryEntry = clean({
        id: this.newEntryId(item.projectId, kind, item.title),
        projectId: item.projectId,
        kind,
        ...fresh,
        areaId,
        // A decision is never rewritten: the new one supersedes it, and the old one stays.
        supersedes: old?.id,
        createdAt: decision.at,
      });
      this.saveEntry(entry);
      if (old) {
        this.saveEntry({ ...old, supersededBy: entry.id, updatedAt: decision.at });
        this.recordMemoryUpdated(old, decision.by, `superseded by ${entry.id}: ${entry.title}`);
      }
      return undefined;
    }

    if (item.kind === "area") {
      const payload = checkAreaPayload(item.payload);
      const change = areaChangeOf(payload);
      if (change) {
        // A proposal with an action is checked again now, against the policy and jobs of the moment.
        const applied = this.applyAreaChange(policy, change, decision.by, decision.at, tracked);
        if (!applied) throw new ShipyardError("conflict", "This area change would change nothing in the policy as it is now. Reject it instead.");
        return applied;
      }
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
      // The owner's answers go with the spec, so the builder and the reviewer get them.
      const questions = specQuestions(payload.openQuestions, item.questions);
      // And the assumptions the owner replaced, which reach them as answers.
      const assumptionRecords = specAssumptions(payload.assumptions, item.assumptionRecords);
      // The mark stays with the spec as written; an owner's edit may have shortened it, so it goes then.
      const overLimit = decision.edited ? [] : ((item.payload as Partial<SpecPayload> | undefined)?.lengthOverruns ?? []);
      const spec: WorkSpec = {
        ...payload,
        ...(Array.isArray(overLimit) && overLimit.length > 0 ? { lengthOverruns: overLimit } : {}),
        body: item.body,
        anchor: item.anchor,
        acceptance: clean({ by: decision.by, at: decision.at, edited: decision.edited, mode: decision.mode, setting }),
        source: clean({ itemId: item.id, jobId: item.jobId }),
        ...(questions.some((question) => question.state !== "open") ? { questions } : {}),
        ...(assumptionRecords.some((record) => record.state === "replaced") ? { assumptionRecords } : {}),
      };
      const { body, ...meta } = spec;
      this.yard.writeDoc({ title: item.title, ...meta }, body, "projects", item.projectId, "work", work.id, "spec.md");
      this.moveWork(work, "ready", decision.by);
      return undefined;
    }

    return undefined; // drift: nothing beyond the status yet. budget: decideQueueItem starts the new job.
  }

  /** The areas and paths of a change refused for tier 0 paths, pointing to the policy pass for areas at their starting tier. */
  private tierZeroText(projectId: string, blocked: ChangedFile[], policy: Policy = this.loadPolicy(projectId)): string {
    return tierZeroDetail(policy, blocked, startingTierAreaIds(policy, this.allItems(projectId)));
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

/** Text sent to GitHub, as one line of at most 120 characters for an activity entry. */
function preview(text: string): string {
  const flat = oneLine(text);
  return flat.length > 120 ? `${flat.slice(0, 119)}…` : flat;
}

function isBugSignalItem(item: QueueItem, kind: "tier" | "hotspot"): boolean {
  return item.kind === kind && item.proposedBy.kind === "system" && item.proposedBy.id === BUG_SIGNAL_ACTOR.id;
}

/** The parts the bug signal's tier and hotspot items share: the count sentence, one line per bug, and the evidence. */
function bugSignalText(area: CodeArea, bugs: BugEvidence[], count: number, windowDays: number): { counted: string; lines: string; evidence: string[] } {
  return {
    counted: `${count} bug${count === 1 ? " was" : "s were"} merged in ${area.name} (${area.id}) in the last ${windowDays} days`,
    lines: bugs
      .map(
        (bug) =>
          `- ${bug.title} (work item ${bug.workItemId}${bug.issueUrl ? `, ${bug.issueUrl}` : ""}), merged${bug.mergeCommit ? ` as ${bug.mergeCommit.slice(0, 12)}` : ""} on ${bug.mergedAt.slice(0, 10)}${bug.weight === 2 ? " (incident, counts 2)" : ""}`,
      )
      .join("\n"),
    evidence: bugs.map((bug) => bug.issueUrl ?? `work item ${bug.workItemId}`),
  };
}

function noCheckoutReason(projectId: string): string {
  return `Project ${projectId} has no local git checkout (repo.path) to read.`;
}

/** The files whose area or tier differs between the policy's areas and `after`, sorted by path. */
function movedFiles(policy: Policy, after: CodeArea[], tracked: readonly string[]): AreaFileChange[] {
  const next: Policy = { ...policy, codeAreas: after };
  const moved: AreaFileChange[] = [];
  for (const file of [...tracked].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))) {
    const from = governingTier(policy, file);
    const to = governingTier(next, file);
    if (from.areaId === to.areaId && from.tier === to.tier) continue;
    moved.push(from.tier === to.tier ? { path: file, from, to } : { path: file, from, to, direction: isLoosening(from.tier, to.tier) ? "looser" : "tighter" });
  }
  return moved;
}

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

/** True while a merge is under way in the worktree (MERGE_HEAD exists). */
function isMerging(worktree: string): Promise<boolean> {
  return repoGit(worktree, ["rev-parse", "-q", "--verify", "MERGE_HEAD"]).then(
    () => true,
    () => false,
  );
}

/** True when a file still has a line git writes to mark a conflict. */
function hasConflictMarkers(file: string): boolean {
  try {
    const stat = fs.statSync(file);
    if (!stat.isFile() || stat.size > 20_000_000) return false;
    return /^(<{7}|>{7})( |$)/m.test(fs.readFileSync(file, "utf8"));
  } catch {
    return false;
  }
}

/** True when `ancestor` is reachable from `descendant` (or is it). */
function isAncestor(cwd: string, ancestor: string, descendant: string): Promise<boolean> {
  return repoGit(cwd, ["merge-base", "--is-ancestor", ancestor, descendant]).then(
    () => true,
    () => false,
  );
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
function currentChangeTier(policy: Policy, item: QueueItem, specAreaIds: readonly string[]): Tier {
  const payload = item.payload as Partial<ChangePayload> | undefined;
  if (!payload || !Array.isArray(payload.files) || payload.files.length === 0) return 3;
  const files = classifyPaths(
    policy,
    payload.files.map((file) => ({ path: String(file.path), status: file.status })),
    specAreaIds,
  );
  if (files.some((file) => file.tier === 0)) return 0;
  return changeTier(files, Array.isArray(payload.checks) ? payload.checks : []);
}

/** The part of a change that goes on its review item. */
function changePayload(change: WorkChange): ChangePayload {
  return clean({
    workItemId: change.workItemId,
    branch: change.branch,
    baseCommit: change.baseCommit,
    headCommit: change.headCommit,
    files: change.files,
    tier: change.tier,
    checks: change.checks,
    outsideSpec: change.outsideSpec,
    pr: change.pr,
    reviews: change.reviews,
    escalated: change.escalated,
    update: change.update,
    conflict: change.conflict,
    branchState: change.branchState,
    branchMoved: change.branchMoved,
    outsideCommits: change.outsideCommits,
    handResolution: change.handResolution,
    card: change.card,
    lengthOverruns: change.lengthOverruns,
    tierReasons: change.tierReasons,
    githubChecks: change.githubChecks,
    acceptedOnRed: change.acceptedOnRed,
  });
}

/** Why accepting failed when a change's branch moved since its review, and what the owner can do. */
function branchMovedMessage(what: string, tip: string, reviewed: string): string {
  return `${what} (now ${tip.slice(0, 12)}, reviewed ${reviewed.slice(0, 12)}). If you resolved it by hand, choose "I resolved it by hand": the shipyard runs the checks on the new commits and has them reviewed, then the change comes back to you. Otherwise reject the change.`;
}

/** The commits in `from..to`, oldest first, with their author's name and subject. */
async function outsideCommits(cwd: string, from: string, to: string): Promise<OutsideCommit[]> {
  const out = await repoGit(cwd, ["log", "--reverse", "--no-color", "--format=%H%x1f%an%x1f%s%x1e", `${from}..${to}`]);
  return out
    .split("\x1e")
    .map((entry) => entry.trim())
    .filter((entry) => entry !== "")
    .map((entry) => {
      const [sha = "", author = "", subject = ""] = entry.split("\x1f");
      return { sha, author, subject };
    });
}

/** What a change's `escalated` ends with when a person must resolve its conflicts. */
const BY_HAND = "A person must resolve the conflicts by hand, or reject the change.";

/** True when two recorded conflicts are against the same target tip, in the same files. */
function sameConflict(a: ChangeConflict, b: ChangeConflict): boolean {
  return a.target === b.target && a.targetCommit === b.targetCommit && a.files.join("\0") === b.files.join("\0");
}

/**
 * The files that conflict when `theirs` is merged into `ours`, with `git merge-tree`: nothing is
 * written to any branch, index or worktree. Empty when they merge cleanly. Rejects on any other error.
 */
function mergeConflicts(cwd: string, ours: string, theirs: string): Promise<string[]> {
  return new Promise((resolve, reject) => {
    execFile(
      "git",
      ["-C", cwd, "-c", "core.quotePath=false", "merge-tree", "--write-tree", ours, theirs],
      { maxBuffer: 64 * 1024 * 1024, env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } },
      (error, stdout, stderr) => {
        if (!error) return resolve([]);
        // Exit status 1 means conflicts: the tree, then one line per conflicted stage, then a blank line.
        if ((error as { code?: unknown }).code !== 1) return reject(new Error(`${stderr || error.message}`.trim()));
        const files: string[] = [];
        for (const line of stdout.split("\n").slice(1)) {
          if (line === "") break;
          const tab = line.indexOf("\t");
          const file = tab >= 0 ? line.slice(tab + 1) : line;
          if (file && !files.includes(file)) files.push(file);
        }
        if (files.length === 0) return reject(new Error(`${stderr || "git merge-tree reported a conflict without files"}`.trim()));
        resolve(files);
      },
    );
  });
}

/** True when two branch states say the same thing, whenever they were found. */
function sameBranchState(a: BranchState, b: BranchState): boolean {
  return (
    a.kind === b.kind &&
    a.target === b.target &&
    a.targetCommit === b.targetCommit &&
    a.reason === b.reason &&
    a.files.join("\0") === b.files.join("\0")
  );
}

/** The tip of a local branch of the checkout. Only reads. */
async function branchTip(repoPath: string, branch: string): Promise<string> {
  return (await repoGit(repoPath, ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}^{commit}`])).trim();
}

/**
 * A bare repository in the system's temporary directory that borrows the checkout's objects (git
 * alternates): what is fetched or written there (FETCH_HEAD, fetched commits, merge-tree's trees)
 * never reaches the checkout. The caller removes it.
 */
async function scratchRepository(repoPath: string): Promise<string> {
  const objects = path.resolve(repoPath, (await repoGit(repoPath, ["rev-parse", "--git-path", "objects"])).trim());
  // A repository in another object format cannot read the checkout's objects (SHA-1 vs SHA-256).
  const format = (await repoGit(repoPath, ["rev-parse", "--show-object-format"])).trim();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "shipyard-branch-state-"));
  try {
    await repoGit(dir, ["init", "-q", "--bare", `--object-format=${format}`]);
    fs.mkdirSync(path.join(dir, "objects", "info"), { recursive: true });
    fs.writeFileSync(path.join(dir, "objects", "info", "alternates"), `${objects}\n`);
    return dir;
  } catch (error) {
    fs.rmSync(dir, { recursive: true, force: true });
    throw error;
  }
}

/** Whether two commit ids name the same commit, either possibly shortened. */
function sameCommit(a: string, b: string): boolean {
  const [x, y] = [a.toLowerCase(), b.toLowerCase()];
  return Math.min(x.length, y.length) >= 7 && (x.startsWith(y) || y.startsWith(x));
}

/** What a watch's log line is about: its merged work item, or, for a commit the shipyard did not merge, the commit in the project. */
function watchSubject(projectId: string, watch: CiWatch): { subject: string; ref: NonNullable<Activity["ref"]> } {
  return watch.workItemId !== undefined
    ? { subject: watch.workItemId, ref: { type: "work", id: watch.workItemId } }
    : { subject: watch.commit, ref: { type: "project", id: projectId } };
}

/** `owner/repo` for a GitHub remote, or undefined for anything else. */
function githubRepo(remote: string | undefined): string | undefined {
  if (typeof remote !== "string") return undefined;
  const match = /^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?\/?$/.exec(remote.trim());
  if (!match) return undefined;
  const repo = `${match[1]}/${match[2]}`;
  return match[1] === "." || match[1] === ".." || match[2] === "." || match[2] === ".." ? undefined : repo;
}

/** Lines added and removed between two commits. Binary files count as none. */
async function lineCounts(cwd: string, base: string, head: string): Promise<{ added: number; removed: number }> {
  const out = await repoGit(cwd, ["diff", "--numstat", "-M", "--no-ext-diff", base, head]);
  let added = 0;
  let removed = 0;
  for (const line of out.split("\n")) {
    const [plus, minus] = line.split("\t");
    if (plus && /^\d+$/.test(plus)) added += Number(plus);
    if (minus && /^\d+$/.test(minus)) removed += Number(minus);
  }
  return { added, removed };
}

const DEPENDENCY_LISTS = ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"] as const;

/**
 * Packages a change adds to the dependency lists of a `package.json` (a name in one of the lists at
 * `head` that was in none of them at `base`), and packages whose version specifier it alters in a
 * list. Lockfiles and other manifests are not looked at.
 */
async function newDependencies(
  cwd: string,
  base: string,
  head: string,
  files: ChangedFile[],
): Promise<{ added: string[]; changed: string[] }> {
  const added: string[] = [];
  const changed: string[] = [];
  for (const file of files) {
    if (file.status === "deleted" || !(file.path === "package.json" || file.path.endsWith("/package.json"))) continue;
    const after = await jsonAt(cwd, head, file.path);
    if (!after) continue;
    const before = await jsonAt(cwd, base, file.path);
    const beforeLists = DEPENDENCY_LISTS.map((list) => objectOf(before?.[list]));
    for (const [index, list] of DEPENDENCY_LISTS.entries()) {
      const was = beforeLists[index]!;
      for (const [name, spec] of Object.entries(objectOf(after[list]))) {
        // Same list at base first; a package moved from another list is compared with its spec there.
        const prior = Object.hasOwn(was, name) ? [was[name]] : beforeLists.filter((other) => Object.hasOwn(other, name)).map((other) => other[name]);
        if (prior.length === 0) added.push(`\`${name}\` in \`${file.path}\``);
        else if (!prior.some((old) => JSON.stringify(old) === JSON.stringify(spec))) {
          changed.push(`\`${name}\` (\`${String(prior[0])}\` to \`${String(spec)}\`) in \`${file.path}\``);
        }
      }
    }
  }
  return { added: [...new Set(added)], changed: [...new Set(changed)] };
}

/** A JSON object stored at `file` in `commit`, or undefined when there is none. */
async function jsonAt(cwd: string, commit: string, file: string): Promise<Record<string, unknown> | undefined> {
  try {
    return objectOf(JSON.parse(await repoGit(cwd, ["show", `${commit}:${file}`])));
  } catch {
    return undefined;
  }
}

function objectOf(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

/**
 * Why `automation.acceptTier1Specs` may not accept this spec, in one line, or undefined when it may.
 * Computed from the project and the policy in effect; the spec's own `tier` field is not trusted.
 */
function autoAcceptProblem(project: Project, policy: Policy, work: WorkItem, spec: SpecPayload): string | undefined {
  const not = "Not accepted automatically:";
  if (project.mode.access !== "act") return `${not} the project is in observe mode.`;
  if (work.specNeedsOwner === true) {
    return `${not} the owner reshaped this work item, or rejected a change built from an automatically accepted spec of it, so its specs wait for the owner.`;
  }
  const untrusted = untrustedAuthor(project, work);
  if (untrusted !== undefined) return `${not} ${untrusted}; its specs wait for the owner.`;
  if (spec.openQuestions.length > 0) {
    return `${not} the spec has ${spec.openQuestions.length} open question${spec.openQuestions.length === 1 ? "" : "s"}.`;
  }
  if (spec.areaIds.length === 0) return `${not} the spec names no code area.`;
  const unknown = spec.areaIds.filter((id) => !policy.codeAreas.some((area) => area.id === id));
  if (unknown.length > 0) return `${not} the spec names areas that do not exist: ${unknown.join(", ")}.`;
  const other = policy.codeAreas.filter((area) => spec.areaIds.includes(area.id) && area.tierInEffect !== 1);
  if (other.length > 0) {
    return `${not} not every area it names is at tier 1 (${other.map((area) => `${area.id} is at tier ${area.tierInEffect}`).join(", ")}).`;
  }
  return undefined;
}

/**
 * Why a work item may not start work by itself, in words, or undefined when it may. Only items
 * from a GitHub issue are checked, against the `trustedAuthors` of the github signal of their
 * repository; with no list every author is trusted. A missing or deleted (`ghost`) author is not.
 */
function untrustedAuthor(project: Project, work: WorkItem): string | undefined {
  if (work.source.type !== "github-issue") return undefined;
  const repo = work.source.repo.toLowerCase();
  const signal = project.signals.find((candidate) => candidate.kind === "github" && candidate.ref.toLowerCase() === repo && candidate.trustedAuthors);
  if (!signal?.trustedAuthors) return undefined;
  const author = work.source.author?.toLowerCase();
  if (!author) return "the issue's author is unknown, so not a trusted author";
  if (author === "ghost" || !signal.trustedAuthors.includes(author)) return `@${work.source.author} is not a trusted author`;
  return undefined;
}

/**
 * Why a spec may not keep its assumptions, or undefined when it may: only `automation.assumeInTier1`
 * decides. The tiers of the spec's areas do not matter: a spec above tier 1 is read by the owner anyway.
 */
function assumptionsProblem(project: Project): string | undefined {
  if (project.automation?.assumeInTier1?.enabled !== true) return "the setting automation.assumeInTier1 is off";
  return undefined;
}

/** The spec with each assumption turned into an open question that carries the agent's proposal. */
function assumptionsAsQuestions(spec: SpecPayload): SpecPayload {
  const { assumptions, ...rest } = spec;
  if (!assumptions || assumptions.length === 0) return rest;
  return { ...rest, openQuestions: [...rest.openQuestions, ...assumptions.map(assumptionQuestion)] };
}

/** Where the secrets' values are kept: under `.state/`, which the yard's .gitignore leaves out of every commit. */
const SECRETS_FILE = [".state", "secrets.json"];
interface StoredSecret {
  name: string;
  value: string;
  setAt: string;
}
/** The shipyard-wide settings, at the root of the yard. */
const SHIPYARD_FILE = "shipyard.yaml";

/** Minutes in a day, for schedules set in days. */
const DAY_MINUTES = 1440;

/** Whole minutes since 1970-01-01 UTC. */
function minuteOf(date: Date): number {
  return Math.floor(date.getTime() / 60_000);
}

/** True when a project's scheduled turn falls in a minute after `from`, up to and including `to`. */
function turnBetween(projectId: string, everyMinutes: number, from: number, to: number): boolean {
  const offset = scheduleOffset(projectId, everyMinutes);
  const first = from + 1 + ((((offset - (from + 1)) % everyMinutes) + everyMinutes) % everyMinutes);
  return first <= to;
}

/** A project's jobs at a time, as stored: absent or damaged means 1. */
function concurrencyOf(project: Project): number {
  const value = project.concurrency;
  return typeof value === "number" && Number.isInteger(value) && value >= MIN_CONCURRENCY && value <= MAX_CONCURRENCY
    ? value
    : MIN_CONCURRENCY;
}

/** What the `job.started` entry of an automatic job says about the setting that started it. */
function automaticDetail(setting: AutomationSetting): string {
  return `started automatically by the setting "${AUTOMATION_LABELS[setting]}" (automation.${setting})`;
}

/** A stored image's file name: fixed by its link, so a reread finds the same file. */
function imageFile(link: string, type: ImageType): string {
  return `${createHash("sha256").update(link).digest("hex").slice(0, 16)}.${IMAGE_EXTENSIONS[type]}`;
}

/** Where a job's kept screenshots are, under the yard's ignored `.state` folder. */
function proofPath(projectId: string, workItemId: string, jobId: string): string[] {
  return [".state", "proof", projectId, workItemId, jobId];
}

/** The jobs that run sandboxed commands (an agent's shell, or the project's setup and checks), and so get a scratch home. */
const SANDBOX_HOME_JOBS = new Set(["build", "revise", "merge", "adopt"]);

function ownerOnly(actor: Actor, what: string): void {
  if (actor.kind !== "human" || actor.via !== "web") {
    throw new ShipyardError("forbidden", `Only the owner can ${what}, in the web app.`);
  }
}

function targetLabel(target: TierTarget): string {
  return target.type === "code" ? `code:${target.areaId}` : `knowledge:${target.kind satisfies KnowledgeKind}`;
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

function isChecksFailed(error: unknown): error is ChecksFailedError {
  return error instanceof ChecksFailedError || (error instanceof Error && error.name === "ChecksFailedError" && Array.isArray((error as ChecksFailedError).failed));
}

/** The local-only name of a work item's failed build branch. The next build recreates `shipyard/<id>`. */
function failedBranchName(workItemId: string): string {
  return `shipyard/${workItemId}-failed`;
}

function isBudgetStop(error: unknown): boolean {
  return error instanceof BudgetStop || (error instanceof Error && error.name === "BudgetStop");
}

/** The name, under `.state/jobs/`, of a job's `n`th kept command output (1 first). */
function outputFileName(jobId: string, n: number): string {
  return `${jobId}.output-${n}.txt`;
}

/** The yard-relative parts of a job's transcript file. Under `.state/`, so never committed. */
function transcriptFile(jobId: string): string[] {
  return [".state", "jobs", `${jobId}.transcript.jsonl`];
}
