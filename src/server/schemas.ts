import path from "node:path";
import { z } from "zod";
import { FLAKY_REPEATS_MAX, GUIDE_ROLES, INCIDENT_ACTION_KINDS, JOB_TYPES, MAX_INCIDENT_WHYS, MEMORY_KINDS, MAX_CONCURRENCY, MIN_CONCURRENCY, MIN_SCHEDULE_MINUTES, SKILL_ROLES, WORK_STATUSES } from "../core/types.js";

/**
 * Input shapes shared by the web API and the MCP layer. They check form only
 * (types, required fields, an `owner/repo` reference); the rules live in the core.
 */

export const GITHUB_REPO_PATTERN = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

export const personSchema = z.object({ name: z.string().min(1), role: z.string().optional() });

export const ownerSchema = z.object({ name: z.string().min(1), contact: z.string().optional() });

export const repoSchema = z.object({
  path: z
    .string()
    .refine((value) => path.isAbsolute(value), "must be an absolute path")
    .optional(),
  remote: z.string().optional(),
  defaultBranch: z.string().optional(),
});

export const signalSchema = z
  .object({
    kind: z.enum(["jira", "sentry", "github", "other"]),
    ref: z.string().trim().min(1),
    note: z.string().optional(),
    excludeLabels: z.array(z.string().trim().min(1)).optional(),
    /** Owner only; the core cleans the names and refuses anyone else. */
    trustedAuthors: z.array(z.string()).optional(),
  })
  .superRefine((signal, ctx) => {
    if (signal.kind === "github" && !GITHUB_REPO_PATTERN.test(signal.ref)) {
      ctx.addIssue({ code: "custom", path: ["ref"], message: 'a github signal must be "owner/repo"' });
    }
    if (signal.kind !== "github" && signal.excludeLabels !== undefined) {
      ctx.addIssue({ code: "custom", path: ["excludeLabels"], message: "only a github signal has excluded labels" });
    }
    if (signal.kind !== "github" && signal.trustedAuthors !== undefined) {
      ctx.addIssue({ code: "custom", path: ["trustedAuthors"], message: "only a github signal has trusted authors" });
    }
  });

export const modeSchema = z.object({
  storage: z.enum(["overlay", "in-repo"]).optional(),
  access: z.enum(["observe", "act"]).optional(),
});

/** Form only. The core holds the rules (who may set them); see `BuildConfig`. */
const buildCommandsSchema = z.array(z.string().trim().min(1)).max(10);
export const buildSchema = z.strictObject({ setup: buildCommandsSchema, checks: buildCommandsSchema });

/** Form only; the core checks it again and decides who may set it. A switch that is on needs a budget > 0. */
const automationSwitchSchema = z
  .strictObject({ enabled: z.boolean(), budgetUsd: z.number().nonnegative() })
  .refine((value) => !value.enabled || value.budgetUsd > 0, {
    message: "a switch that is on needs a budget greater than 0",
    path: ["budgetUsd"],
  });
/** A switch that starts no job: it keeps the same shape, but its budget is ignored and may be 0. */
const budgetlessSwitchSchema = z.strictObject({ enabled: z.boolean(), budgetUsd: z.number().nonnegative() });
export const automationSchema = z.strictObject({
  buildOnSpecAccepted: automationSwitchSchema.optional(),
  shapeOnArrival: automationSwitchSchema.optional(),
  acceptTier1Specs: budgetlessSwitchSchema.optional(),
  assumeInTier1: budgetlessSwitchSchema.optional(),
  learnAfterMerge: automationSwitchSchema.optional(),
  // The watch only reads, so it has no budget.
  watchDefaultBranch: z.boolean().optional(),
  flakyRepeats: z.number().int().min(1).max(FLAKY_REPEATS_MAX).optional(),
  watchIssuesForPeople: z.boolean().optional(),
});

/** Form only; the core checks it again and decides who may set it. Only intake, watch and recheckAreas can be scheduled. */
const scheduleEntrySchema = z.strictObject({ enabled: z.boolean(), everyMinutes: z.number().int().min(MIN_SCHEDULE_MINUTES) });
export const scheduleSchema = z.strictObject({
  intake: scheduleEntrySchema.optional(),
  watch: scheduleEntrySchema.optional(),
  recheckAreas: z.strictObject({ enabled: z.boolean(), everyDays: z.number().int().min(1), budgetUsd: z.number().positive() }).optional(),
});

export const createProjectSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  description: z.string().optional(),
  owner: ownerSchema,
  people: z.array(personSchema).optional(),
  repo: repoSchema.optional(),
  signals: z.array(signalSchema).optional(),
  mode: modeSchema.optional(),
  entry: z.enum(["shape", "relearn"]),
  build: buildSchema.optional(),
  automation: automationSchema.optional(),
});

/** Unknown keys (such as `id` or `entry`) are refused: they cannot be changed. */
export const updateProjectSchema = z
  .strictObject({
    name: z.string().trim().min(1).optional(),
    description: z.string().optional(),
    owner: ownerSchema.optional(),
    people: z.array(personSchema).optional(),
    repo: repoSchema.optional(),
    signals: z.array(signalSchema).optional(),
    mode: modeSchema.optional(),
    build: buildSchema.optional(),
    automation: automationSchema.optional(),
    /** Jobs at a time. Form only; the core checks it again and decides who may set it. */
    concurrency: z.number().int().min(MIN_CONCURRENCY).max(MAX_CONCURRENCY).optional(),
    /** When the shipyard checks the project's signals by itself. */
    schedule: scheduleSchema.optional(),
    /** The sandboxed shell of build and revise agents. Form only; the core checks the hosts and folders and decides who may set it. */
    sandbox: z.strictObject({ enabled: z.boolean(), allowedDomains: z.array(z.string()), localSockets: z.boolean().optional(), macosCertificateService: z.boolean().optional(), localPorts: z.boolean().optional(), readPaths: z.array(z.string()).optional(), writePaths: z.array(z.string()).optional() }).optional(),
    /** Hides or shows the project page's Getting started list. */
    gettingStartedHidden: z.boolean().optional(),
  })
  .refine((value) => Object.values(value).some((v) => v !== undefined), "give at least one field to change");

export const jobParamsSchema = z.record(z.string(), z.unknown());

/** Whether a budget is needed depends on the job type; the core decides. */
export const startJobSchema = z.object({
  type: z.enum(JOB_TYPES),
  budgetUsd: z.number().nonnegative().optional(),
  params: jobParamsSchema.optional(),
});

/** One turn of a project's chat; without `conversationId` it starts a new conversation. The core checks both again; a turn has no budget. */
export const chatMessageSchema = z.strictObject({ message: z.string().trim().min(1), conversationId: z.string().min(1).optional() });

export const createWorkItemSchema = z.strictObject({
  title: z.string().trim().min(1),
  intent: z.string().trim().min(1),
});

export const dropWorkItemSchema = z.object({ reason: z.string().trim().min(1), closeIssue: z.boolean().optional() });

/** The owner's instructions and the budget of the shape job a reshape starts. The core checks them again. */
export const shapeFirstReadSchema = z.strictObject({ workItemIds: z.array(z.string().min(1)).min(1), budgetUsd: z.number().positive() });
export const reshapeWorkItemSchema = z.strictObject({ instructions: z.string().trim().min(1), budgetUsd: z.number().positive() });

/** Form only: the core decides who may settle a question, and when. An answer is needed to answer. */
export const settleQuestionSchema = z
  .strictObject({
    state: z.enum(["open", "answered", "discarded"]),
    answer: z.string().optional(),
    reason: z.string().optional(),
  })
  .refine((value) => value.state !== "answered" || (value.answer ?? "").trim() !== "", {
    message: "an answered question needs an answer",
    path: ["answer"],
  });

/** Form only: the core decides who may replace an assumption, and when. An answer is needed to replace one. */
export const settleAssumptionSchema = z
  .strictObject({
    state: z.enum(["kept", "replaced"]),
    answer: z.string().optional(),
  })
  .refine((value) => value.state !== "replaced" || (value.answer ?? "").trim() !== "", {
    message: "a replaced assumption needs an answer",
    path: ["answer"],
  });

/** The position of a question (or an assumption) in the spec's list, counted from 0. */
export const questionIndexSchema = z.coerce.number().int().min(0);

/** The budget of the shape job a redraft starts. The core checks it again. */
export const redraftSpecSchema = z.strictObject({ budgetUsd: z.number().positive() });

/** Form only: the core checks each action's fields again, and keeps who answered each why. */
const incidentActionSchema = z.strictObject({
  kind: z.enum(INCIDENT_ACTION_KINDS),
  title: z.string().trim().min(1),
  body: z.string(),
  areaId: z.string().optional(),
  to: z.union([z.literal(0), z.literal(1), z.literal(2), z.literal(3)]).optional(),
  memoryKind: z.enum(MEMORY_KINDS).optional(),
  repo: z.string().optional(),
  path: z.string().optional(),
  role: z.enum(GUIDE_ROLES).optional(),
});

/** The owner's edits of an incident review. */
export const incidentEditSchema = z.strictObject({
  summary: z.string(),
  whys: z
    .array(
      z.strictObject({
        id: z.string().optional(),
        question: z.string().trim().min(1),
        answer: z.string().trim().min(1),
        evidence: z.array(z.string().trim().min(1)),
        confirmed: z.boolean().optional(),
      }),
    )
    .max(MAX_INCIDENT_WHYS),
  factors: z.array(z.string().trim().min(1)),
  actions: z.array(incidentActionSchema),
});

/** The positions of the review's actions the owner chose to create. */
export const incidentAcceptSchema = z.strictObject({ actions: z.array(z.number().int().min(0)) });

/** Skipping a review needs a reason. */
export const incidentSkipSchema = z.strictObject({ reason: z.string().trim().min(1) });

export const workQuerySchema = z.object({ status: z.enum(WORK_STATUSES).optional() });

/** Form only: the core checks the repository, the path and the commit again, and decides who may add a guide. */
export const addGuideSchema = z.strictObject({
  repo: z.string().trim().regex(GITHUB_REPO_PATTERN, 'must be "owner/repo"'),
  path: z.string().trim().min(1),
  role: z.enum(GUIDE_ROLES),
  commit: z.string().trim().optional(),
});

/** A project's guides per role, in order. The whole setting is replaced; a role left out means none. */
export const projectGuidesSchema = z.strictObject({
  build: z.array(z.string().min(1)).optional(),
  review: z.array(z.string().min(1)).optional(),
});

/**
 * Form only: the core checks each host and skill again (a skill's name, and no two entries sharing a
 * name and a role or source), and decides who may change the shipyard's settings. Without `skills`
 * the skills are left as they are.
 */
export const shipyardSettingsSchema = z.strictObject({
  allowedDomains: z.array(z.string()),
  skills: z
    .array(z.strictObject({ name: z.string().min(1), source: z.string().min(1), roles: z.array(z.enum(SKILL_ROLES)).min(1), always: z.boolean().optional() }))
    .optional(),
});

export const guideDecisionSchema = z.strictObject({
  decision: z.enum(["accept", "reject"]),
  note: z.string().optional(),
});

/** Form only: the core checks the name, the value's length and the limits, and decides who may set a secret. */
export const setSecretSchema = z.strictObject({
  value: z.string(),
  /** true replaces the value of a secret that exists; otherwise a name in use is refused. */
  replace: z.boolean().optional(),
});
