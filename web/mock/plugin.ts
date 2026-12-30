/**
 * A small in-memory stand-in for the shipyard HTTP API, for developing the web
 * app without the server. Loaded only when SHIPYARD_MOCK=1 (see
 * vite.config.ts); never part of the production build.
 *
 *   npm run dev:mock        dev server with the mock
 *   npm run preview:mock    the built app with the mock
 *
 * Owner token: "mock-token". Set SHIPYARD_MOCK_EMPTY=1 to start with no data. Add
 * `?mockStage=<stage>` to a page's address to see Lantern Notes at one stage of a first run
 * (first-project.ts), with the clock frozen for `npm run docs:screenshots`.
 * It follows docs/contract.md closely enough to exercise the UI; the real
 * rules live in src/core.
 */
import { readFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import path from "node:path";
import type { Connect, Plugin } from "vite";
import { governingTier } from "../../src/core/paths";
import { planAreaChange } from "../../src/core/validate";
import type {
  Activity,
  Actor,
  AreaChange,
  AreaPayload,
  CodeArea,
  BudgetPayload,
  ChangePayload,
  ChangedFile,
  ChatEvent,
  ChatTurn,
  CreateProjectInput,
  DecideInput,
  ErrorCode,
  Job,
  JobTranscript,
  JobType,
  MemoryEntry,
  MemoryKind,
  Permission,
  Policy,
  Project,
  QueueItem,
  ReviewRound,
  SettleAssumptionInput,
  SettleQuestionInput,
  SpecAssumptionRecord,
  SpecPayload,
  SpecQuestion,
  Tier,
  TierPayload,
  TranscriptLine,
  UpdateProjectInput,
  WorkChange,
  WorkItem,
} from "../../src/core/types";
import { computeMetrics } from "../../src/server/metrics";
import { seed, setupChecks, setupProjectChecks, type MockState } from "./fixtures.ts";
import { FIRST_PROJECT_FILES, FIRST_PROJECT_ID, PROOF_SVG, STAGE_NOW, firstProjectState, isStage, type Stage } from "./first-project.ts";

/**
 * A made-up transcript for a job that used a worker and has started: the shape the fake worker
 * writes, plus a long tool result to show the "show all" control. Jobs that ran no agent have none.
 */
function mockTranscript(j: Job, offset: number, limit: number): JobTranscript {
  if (j.budgetUsd <= 0 || j.status === "queued") return { available: false, reason: "not-recorded" };
  const at = j.startedAt ?? j.createdAt;
  const listing = Array.from({ length: 30 }, (_, i) => `src/module-${i + 1}.ts`).join("\n");
  const lines: TranscriptLine[] = [
    { at, kind: "task", task: `${j.type} (mock)` },
    { at, kind: "message", message: { type: "assistant", message: { content: [{ type: "text", text: "Mock: I will look at the layout first." }] } } },
    { at, kind: "message", message: { type: "assistant", message: { content: [{ type: "tool_use", id: "t1", name: "Glob", input: { pattern: "src/**/*.ts" } }] } } },
    { at, kind: "message", message: { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "t1", content: listing }] } } },
    { at, kind: "message", message: { type: "assistant", message: { content: [{ type: "text", text: "Mock: that is enough to answer." }] } } },
  ];
  if (j.status !== "running") {
    lines.push({ at, kind: "message", message: { type: "result", subtype: j.status === "succeeded" ? "success" : "error_during_execution", total_cost_usd: j.spentUsd } });
  }
  return { available: true, total: lines.length, offset, messages: lines.slice(offset, offset + limit) };
}

export const MOCK_TOKEN = "mock-token";
const OWNER: Actor = { kind: "human", id: "owner", via: "web" };
const MEMORY_KINDS: MemoryKind[] = ["system-map", "decision", "incident", "hotspot", "open-question"];

/** The invented checkouts' tracked files: paperboat has a few, lantern more than the limit. */
const MOCK_TRACKED: Record<string, string[]> = {
  paperboat: ["README.md", "package.json", "scripts/seed.ts", "scripts/what?.sh", "web/admin/index.ts", "web/schemas.ts", "web/storefront/index.ts"],
  lantern: ["CHANGELOG.md", "README.md", "docs/guide.md", ...Array.from({ length: 520 }, (_, i) => `app/legacy/f${String(i).padStart(3, "0")}.ts`)],
  // Register a project with one of these ids to see the Getting started list: harbor and jetty have code, mooring none.
  harbor: ["README.md", "package.json", "src/index.ts"],
  mooring: ["README.md", "LICENSE", ".gitignore"],
  jetty: ["README.md", "src/main.ts"],
  [FIRST_PROJECT_ID]: FIRST_PROJECT_FILES,
};

/** How restrictive a tier is, as in the core. */
const RANK: Record<Policy["codeAreas"][number]["tierInEffect"], number> = { 0: 4, 3: 3, 2: 2, 1: 1 };

class HttpError extends Error {
  constructor(
    public status: number,
    public code: ErrorCode,
    message: string,
  ) {
    super(message);
  }
}

const notFound = (what: string) => new HttpError(404, "not_found", `${what} was not found.`);

function slug(text: string): string {
  return (
    text
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 60) || "entry"
  );
}

function rand(): string {
  return Math.random().toString(36).slice(2, 8).padEnd(6, "0");
}

/** `now` freezes the clock and `signedIn` starts with every setup check passed: both for a `?mockStage=` stage. */
function createApi(state: MockState, options: { now?: string; signedIn?: boolean } = {}) {
  const now = () => options.now ?? new Date().toISOString();
  const log = (a: Omit<Activity, "at">) => state.activity.unshift({ at: now(), ...a });

  const project = (id: string): Project => {
    const p = state.projects.find((x) => x.id === id);
    if (!p) throw notFound(`Project “${id}”`);
    return p;
  };
  const policy = (id: string): Policy => {
    project(id);
    return state.policies[id]!;
  };
  const item = (projectId: string, itemId: string): QueueItem => {
    project(projectId);
    const i = state.queue.find((x) => x.projectId === projectId && x.id === itemId);
    if (!i) throw notFound(`Item “${itemId}”`);
    return i;
  };
  const job = (id: string): Job => {
    const j = state.jobs.find((x) => x.id === id);
    if (!j) throw notFound(`Job “${id}”`);
    return j;
  };
  const workItem = (projectId: string, id: string): WorkItem => {
    project(projectId);
    const w = state.work.find((x) => x.projectId === projectId && x.id === id);
    if (!w) throw notFound(`Work item “${id}”`);
    return w;
  };
  const setWorkStatus = (w: WorkItem, status: WorkItem["status"], actor: Actor) => {
    const from = w.status;
    w.status = status;
    w.updatedAt = now();
    log({ actor, projectId: w.projectId, action: "work.status", subject: w.id, detail: `${from} -> ${status}`, ref: { type: "work", id: w.id } });
  };
  const counts = (projectId: string) => ({
    pending: state.queue.filter((i) => i.projectId === projectId && i.status === "pending").length,
    memory: (state.memory[projectId] ?? []).length,
    work: state.work.filter((w) => w.projectId === projectId && w.status !== "done" && w.status !== "dropped").length,
  });
  const permission = (i: QueueItem): Permission =>
    i.status !== "pending"
      ? { allowed: false, reason: `this item is already ${i.status}.` }
      : { allowed: true, reason: i.tier === 3 ? "Tier 3: the owner decides in the web app." : "Tier 2: the owner may decide." };

  // Not chat: its turns are not jobs any more (see `chatTurns`).
  const JOB_TYPES: JobType[] = ["relearn-map", "relearn-policy", "intake", "shape", "build", "open-pr", "review", "revise", "merge", "learn"];
  /** The tasks of a built change. Each runs only when it is the change's `next`. */
  const CHAIN: JobType[] = ["open-pr", "review", "revise", "merge"];
  const FREE: JobType[] = ["intake", "open-pr", "merge"];
  const PIPELINE: Actor = { kind: "system", id: "pipeline", via: "job" };
  const MAX_REVIEW_ROUNDS = 3;
  const usd = (n: number) => `$${n.toFixed(2)}`;
  const githubRepo = (p: Project): string | undefined =>
    /^(?:https:\/\/github\.com\/|git@github\.com:)([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+?)(?:\.git)?\/?$/.exec(p.repo.remote ?? "")?.[1];

  /** Removes a build's pretend worktree and branch: its diff can no longer be shown. */
  const discardBranch = (changeItemId: string | undefined, workItemId?: string) => {
    if (changeItemId) delete state.diffs[changeItemId];
    if (workItemId) delete state.diffs[workItemId];
  };

  function startJob(
    projectId: string,
    type: JobType,
    budgetUsd: number | undefined,
    params?: Record<string, unknown>,
    by: Actor = OWNER,
  ): Job {
    const p = project(projectId);
    if (!JOB_TYPES.includes(type)) throw new HttpError(400, "invalid", "Unknown job type.");
    const free = FREE.includes(type);
    const capped = !free;
    if (capped && !(typeof budgetUsd === "number" && budgetUsd > 0)) throw new HttpError(400, "invalid", "The budget must be above zero.");
    if (!free && !p.repo.path) throw new HttpError(400, "invalid", "This project has no local checkout path.");
    if (state.jobs.some((j) => j.projectId === projectId && (j.status === "queued" || j.status === "running"))) {
      throw new HttpError(409, "conflict", "A job is already running for this project.");
    }
    if (type === "shape") {
      const id = params?.workItemId;
      if (typeof id !== "string") throw new HttpError(400, "invalid", "shape needs params.workItemId.");
      if (workItem(projectId, id).status !== "new") throw new HttpError(409, "conflict", "Only a new work item can be shaped.");
    }
    if (type === "build") {
      const id = params?.workItemId;
      if (typeof id !== "string") throw new HttpError(400, "invalid", "build needs params.workItemId.");
      const w = workItem(projectId, id);
      if (w.status !== "ready" || !state.specs[w.id]) throw new HttpError(409, "conflict", "Only a work item that is ready, with an accepted spec, can be built.");
      if (p.mode.access !== "act") {
        throw new HttpError(403, "forbidden", "This project is observe-only, so agents may not write to it. Edit the project and switch its access to act to allow building.");
      }
    }
    if (CHAIN.includes(type)) {
      const id = params?.workItemId;
      if (typeof id !== "string") throw new HttpError(400, "invalid", `${type} needs params.workItemId.`);
      workItem(projectId, id);
      const change = state.changes[id];
      if (!change || change.next !== type) {
        const next = change?.next;
        throw new HttpError(
          409,
          "conflict",
          `This change is not waiting for ${type}. ${next === "decision" ? "It is waiting for a person's decision." : next ? `Its next task is ${next}.` : "It has no next task."}`,
        );
      }
      // Started by hand: this is how a held or failed step is resumed. The budget given is added to the change's.
      if (by.kind === "human") {
        if (!free) change.budgetUsd += budgetUsd as number;
        delete change.held;
      }
    }
    const created: Job = {
      id: `job-mock-${rand()}`,
      projectId,
      type,
      status: "queued",
      budgetUsd: capped ? (budgetUsd as number) : 0,
      spentUsd: 0,
      worker: free ? "none" : "fake",
      startedBy: by,
      createdAt: now(),
      itemIds: [],
      log: [{ at: now(), message: "Job queued." }],
    };
    // shortcut: the mock keeps the policy chain on the job and never fires it.
    const thenPolicy = (params?.thenPolicy as { budgetUsd?: number } | undefined)?.budgetUsd;
    if (typeof thenPolicy === "number") {
      created.chain = { budgetUsd: thenPolicy, state: "pending" };
      const { thenPolicy: _chain, ...rest } = params!;
      params = Object.keys(rest).length > 0 ? rest : undefined;
    }
    if (params) created.params = params;
    state.jobs.unshift(created);
    log({ actor: by, projectId, action: "job.started", subject: created.id, ...(by === PIPELINE ? { detail: `${type}, started by the chain` } : {}), ref: { type: "job", id: created.id } });
    if (type === "intake") simulateIntake(created);
    else if (type === "shape") simulateShape(created);
    else if (type === "build") simulateBuild(created);
    else if (type === "open-pr") simulateOpenPr(created);
    else if (type === "review") simulateReview(created);
    else if (type === "revise") simulateRevise(created);
    else if (type === "merge") simulateMerge(created);
    else if (type === "relearn-policy") simulatePolicy(created);
    else simulateJob(created);
    return created;
  }

  function finish(j: Job, summary: string) {
    j.status = "succeeded";
    j.finishedAt = now();
    j.summary = summary;
    j.log.push({ at: now(), message: "Done." });
    log({ actor: { kind: "system", id: j.type, via: "job", jobId: j.id }, projectId: j.projectId, action: "job.succeeded", subject: j.id, ref: { type: "job", id: j.id } });
  }

  function later(j: Job, delay: number, step: () => void) {
    setTimeout(() => {
      if (j.status === "queued" || j.status === "running") step();
    }, delay);
  }

  /** The chat's turns, which are not jobs. The history also lists the chat jobs from before turns. */
  const chatTurns: ChatTurn[] = [];
  /** The project's chat, oldest first, each turn with its conversation, as `listChat` gives it. */
  function listChat(projectId: string): ChatTurn[] {
    const fromJobs: ChatTurn[] = state.jobs
      .filter((j) => j.projectId === projectId && j.type === "chat")
      .map((j) => ({
        id: j.id,
        projectId: j.projectId,
        message: String(j.params?.message ?? ""),
        ...(j.chat ? { reply: j.chat.reply, sessionId: j.chat.sessionId } : {}),
        status: j.status,
        spentUsd: j.spentUsd,
        ...(j.error ? { error: j.error } : {}),
        createdAt: j.createdAt,
      }));
    const all = [...fromJobs, ...chatTurns.filter((t) => t.projectId === projectId)].sort((x, y) => x.createdAt.localeCompare(y.createdAt));
    // Old chat jobs, without a conversation, are the first one.
    return all.map((t) => (t.conversationId ? t : { ...t, conversationId: all[0]!.id }));
  }

  /**
   * A turn: it reads two files, writes a canned reply a few words at a time, then ends. It goes on
   * when the page is closed; only cancel stops it.
   */
  function simulateChat(turn: ChatTurn): MockStream {
    const listeners = new Set<(event: ChatEvent) => void>();
    const emit = (event: ChatEvent) => listeners.forEach((listener) => listener(event));
    const words = `Mock reply to: "${turn.message}". The reader keeps its settings in \`app/reader/settings.ts\`. No model read your message.`.split(" ");
    const steps: (() => void)[] = [
      () => emit({ type: "progress", message: "Reading README.md" }),
      () => emit({ type: "progress", message: "Reading app/reader/settings.ts" }),
      ...words.map((word, i) => () => {
        const text = i === 0 ? word : ` ${word}`;
        turn.reply = (turn.reply ?? "") + text;
        emit({ type: "text", text });
      }),
      () => {
        Object.assign(turn, { status: "succeeded", spentUsd: 0.04, finishedAt: now(), sessionId: "mock-session" });
        emit({ type: "done", turn: { ...turn } });
      },
    ];
    let index = 0;
    const tick = () => {
      if (turn.status !== "running") return emit({ type: "done", turn: { ...turn } });
      steps[index++]!();
      if (index < steps.length) setTimeout(tick, index < 3 ? 900 : 120);
    };
    setTimeout(tick, 300);
    return new MockStream((listener) => listeners.add(listener));
  }

  function simulateIntake(j: Job) {
    const actor: Actor = { kind: "system", id: "intake", via: "job", jobId: j.id };
    later(j, 300, () => ((j.status = "running"), (j.startedAt = now())));
    later(j, 900, () => {
      const p = project(j.projectId);
      // A repository the mock's gh login cannot read, to show a failed check.
      const locked = p.signals.find((x) => x.kind === "github" && x.ref === "sample/locked");
      if (locked) return fail(j, `gh could not read ${locked.ref}: HTTP 404: Not Found`);
      let created = 0;
      let skipped = 0;
      let known = 0;
      for (const signal of p.signals.filter((x) => x.kind === "github")) {
        const exclude = (signal.excludeLabels ?? ["human-needed"]).map((l) => l.toLowerCase());
        for (const issue of state.issues.filter((i) => i.repo === signal.ref)) {
          if (issue.labels.some((l) => exclude.includes(l.toLowerCase()))) {
            skipped++;
            continue;
          }
          if (state.work.some((w) => w.source.type === "github-issue" && w.source.repo === issue.repo && w.source.number === issue.number)) {
            known++;
            continue;
          }
          const w: WorkItem = {
            id: `w-mock-${rand()}`,
            projectId: j.projectId,
            title: issue.title,
            intent: issue.body,
            source: { type: "github-issue", repo: issue.repo, number: issue.number, url: `https://github.com/${issue.repo}/issues/${issue.number}`, labels: issue.labels, author: issue.author },
            status: "new",
            createdAt: now(),
            createdBy: actor,
            updatedAt: now(),
          };
          state.work.unshift(w);
          created++;
          j.log.push({ at: now(), message: `New work item from #${issue.number}: ${issue.title}` });
          log({ actor, projectId: j.projectId, action: "work.created", subject: w.id, detail: w.title, ref: { type: "work", id: w.id } });
        }
      }
      finish(
        j,
        `${p.signals.some((x) => x.kind === "github") ? `Created ${created} work ${created === 1 ? "item" : "items"}. Skipped ${skipped} for a label. ${known} already known.` : "No GitHub signal, so no issues were read."} No pull request was merged or closed on GitHub.`,
      );
    });
  }

  function simulateShape(j: Job) {
    const actor: Actor = { kind: "system", id: "shape", via: "job", jobId: j.id };
    const w = workItem(j.projectId, j.params!.workItemId as string);
    setWorkStatus(w, "shaping", actor);
    later(j, 500, () => ((j.status = "running"), (j.startedAt = now()), j.log.push({ at: now(), message: "Worker started (mock)." })));
    later(j, 1500, () => ((j.spentUsd = 0.3), j.log.push({ at: now(), message: "Reading the memory and the code." })));
    later(j, 3000, () => {
      const pol = state.policies[j.projectId]!;
      const areaIds = pol.codeAreas.slice(0, 1).map((a) => a.id);
      const payload: SpecPayload = {
        workItemId: w.id,
        acceptanceCriteria: [`The change described in “${w.title}” is visible to a customer.`, "Existing behaviour is unchanged when the new option is not used."],
        areaIds,
        tier: areaIds.length > 0 ? pol.codeAreas[0]!.tierInEffect : null,
        openQuestions: ["Is there a fixed price for this, or does it vary?"],
        outOfScope: ["Changes to the warehouse system"],
        memoryRefs: [{ kind: "system-map", id: "storefront-overview", why: "The change starts in the storefront app." }],
      };
      const spec: QueueItem = {
        id: `q-mock-${rand()}`,
        projectId: j.projectId,
        kind: "spec",
        title: `Spec: ${w.title}`,
        body: `## What changes\n\n${w.title}.\n\n## How\n\nA small change in the storefront, behind the existing checkout flow.`,
        anchor: { commit: "9f3c2ab71d0e4c55a1b2c3d4e5f60718293a4b5c", date: now() },
        evidence: ["web/storefront/src/checkout/Checkout.tsx"],
        payload,
        status: "pending",
        tier: 3,
        proposedBy: actor,
        jobId: j.id,
        createdAt: now(),
      };
      // The mock's spec always has an open question, so the switch never accepts it.
      if (state.projects.find((x) => x.id === j.projectId)?.automation?.acceptTier1Specs?.enabled) {
        spec.autoAcceptSkipped = "Not accepted automatically: the spec has 1 open question.";
      }
      state.queue.unshift(spec);
      j.itemIds.push(spec.id);
      j.spentUsd = 0.71;
      w.specItemId = spec.id;
      setWorkStatus(w, "spec-review", actor);
      finish(j, "Drafted a spec with 2 acceptance criteria touching 1 area.");
    });
  }

  function fail(j: Job, error: string) {
    j.status = "failed";
    j.finishedAt = now();
    j.error = error;
    j.log.push({ at: now(), message: error });
    if (CHAIN.includes(j.type)) settle(j);
    log({ actor: { kind: "system", id: j.type, via: "job", jobId: j.id }, projectId: j.projectId, action: "job.failed", subject: j.id, ref: { type: "job", id: j.id } });
  }

  /**
   * A pretend build: one failed check, a second round, then a change item. The files land in the
   * first area the spec names, so the governing tier follows the policy as it is now.
   */
  function simulateBuild(j: Job) {
    const actor: Actor = { kind: "system", id: "build", via: "job", jobId: j.id };
    const w = workItem(j.projectId, j.params!.workItemId as string);
    const p = project(j.projectId);
    const branch = `shipyard/${w.id}`;
    setWorkStatus(w, "building", actor);
    const say = (message: string) => j.log.push({ at: now(), message });
    later(j, 500, () => ((j.status = "running"), (j.startedAt = now()), say(`Created a worktree on branch ${branch}.`), say("Worker started with write access to the worktree only.")));
    later(j, 2000, () => ((j.spentUsd = 0.9), say("Worker finished. Committed 2 files.")));
    later(j, 3000, () => say(`Setup: ${(p.build?.setup ?? []).join(", ") || "no setup commands"}.`));
    later(j, 4000, () => {
      const first = p.build?.checks[0];
      if (first) say(`Check failed: ${first} (exit code 2). Round 2: gave the failing output back to the agent.`);
      else say("No check commands are configured.");
    });
    later(j, 5500, () => ((j.spentUsd = 1.6), say("Worker finished. Committed 1 more file.")));
    later(j, 7000, () => {
      const pol = state.policies[j.projectId]!;
      const spec = state.specs[w.id]!;
      const area = pol.codeAreas.find((a) => spec.areaIds.includes(a.id)) ?? pol.codeAreas[0];
      const dir = area ? area.paths[0]!.replace(/\/?\*\*.*$/, "") : "misc";
      const tier = area ? area.tierInEffect : 3;
      const files: ChangedFile[] = [
        { path: `${dir}/${slug(w.title)}.ts`, status: "added", areaId: area?.id ?? null, tier },
        { path: `${dir}/index.ts`, status: "modified", areaId: area?.id ?? null, tier },
      ];
      if (tier === 0) {
        setWorkStatus(w, "ready", actor);
        fail(j, `The change touches ${files[0]!.path}, which is in the tier 0 area "${area!.id}" (observe only). The branch was removed.`);
        return;
      }
      const checks = (p.build?.checks ?? []).map((command) => ({ command, ok: true, exitCode: 0, durationMs: 4200, outputTail: `> ${command}\n\nAll good (mock).\n` }));
      const governing = tier === 1 && checks.length === 0 ? 2 : tier;
      const payload: ChangePayload = {
        workItemId: w.id,
        branch,
        baseCommit: "9f3c2ab71d0e4c55a1b2c3d4e5f60718293a4b5c",
        headCommit: "0a1b2c3d4e5f60718293a4b5c6d7e8f901234567",
        files,
        tier: governing,
        checks,
        outsideSpec: [],
        reviews: [],
      };
      const rejected = state.queue.find((i) => i.projectId === j.projectId && i.id === w.changeItemId && i.status === "rejected");
      const account = [
        "## What I did",
        "",
        `Implemented “${w.title}” in ${files.length} files.`,
        "",
        "## Acceptance criteria",
        "",
        ...spec.acceptanceCriteria.map((c) => `- **Met.** *${c}* Covered by the new code (mock).`),
        "",
        "## Notes",
        "",
        "- The first check run failed; I fixed it and the second run passed.",
        ...(rejected?.decision?.note ? [`- The earlier change was rejected with the note “${rejected.decision.note}”; this build takes it into account.`] : []),
      ].join("\n");
      state.diffs[w.id] = [
        `diff --git a/${files[0]!.path} b/${files[0]!.path}`,
        "new file mode 100644",
        "--- /dev/null",
        `+++ b/${files[0]!.path}`,
        "@@ -0,0 +1,3 @@",
        `+// ${w.title}`,
        "+export function run(): void {",
        "+}",
        `diff --git a/${files[1]!.path} b/${files[1]!.path}`,
        `--- a/${files[1]!.path}`,
        `+++ b/${files[1]!.path}`,
        "@@ -1,2 +1,3 @@",
        " export * from \"./existing\";",
        `+export * from "./${slug(w.title)}";`,
        " // end",
        "",
      ].join("\n");
      j.spentUsd = 1.74;
      // The first submitChange: the change now exists, with one budget for everything up to the merge.
      state.changes[w.id] = {
        ...payload,
        account,
        next: githubRepo(p) ? "open-pr" : "review",
        budgetUsd: j.budgetUsd,
        spentUsd: 0,
        updatedAt: now(),
      };
      delete w.changeItemId;
      setWorkStatus(w, "in-review", actor);
      say(`Checks passed. Recorded the change. Governing tier ${governing}.`);
      finish(j, `Built “${w.title}”: ${files.length} files changed, ${checks.length} ${checks.length === 1 ? "check" : "checks"} passed, governing tier ${governing}.`);
      settle(j);
    });
  }

  /** The `ChangePayload` part of a change: what a review item carries. */
  function payloadOf(c: WorkChange): ChangePayload {
    const { account: _a, next: _n, itemId: _i, budgetUsd: _b, spentUsd: _s, held: _h, updatedAt: _u, ...payload } = c;
    return payload;
  }

  /** A chain job ended: its cost goes on the change, and when it succeeded the next task starts by itself. */
  function settle(j: Job) {
    const id = j.params?.workItemId as string;
    const change = state.changes[id];
    if (!change) return;
    change.spentUsd = Math.round((change.spentUsd + j.spentUsd) * 100) / 100;
    change.updatedAt = now();
    if (j.status !== "succeeded") {
      if (j.type !== "build") change.held = j.error ?? `The ${j.type} task was ${j.status}.`;
      return;
    }
    const next = change.next;
    if (next === null || next === "decision") return;
    const free = FREE.includes(next);
    const left = Math.round((change.budgetUsd - change.spentUsd) * 100) / 100;
    if (!free && left < 0.1) {
      change.held = `Only ${usd(Math.max(0, left))} of this change's ${usd(change.budgetUsd)} budget is left, which is less than the $0.10 a task needs. Start the task with more budget to carry on.`;
      log({ actor: PIPELINE, projectId: j.projectId, action: "change.held", subject: id, detail: `Out of budget before ${next}.`, ref: { type: "work", id } });
      return;
    }
    startJob(j.projectId, next, free ? undefined : left, { workItemId: id }, PIPELINE);
  }

  function simulateOpenPr(j: Job) {
    const w = workItem(j.projectId, j.params!.workItemId as string);
    const change = state.changes[w.id]!;
    const repo = githubRepo(project(j.projectId))!;
    later(j, 400, () => ((j.status = "running"), (j.startedAt = now()), j.log.push({ at: now(), message: `Checked that ${change.baseCommit.slice(0, 10)} is on GitHub's default branch.` })));
    later(j, 1400, () => {
      const number = 20 + Object.values(state.changes).filter((c) => c.pr).length;
      change.pr = { repo, number, url: `https://github.com/${repo}/pull/${number}` };
      change.next = "review";
      j.log.push({ at: now(), message: `Pushed ${change.branch}.` });
      finish(j, `Pushed ${change.branch} and opened pull request #${number}: ${change.pr.url}`);
      settle(j);
    });
  }

  /**
   * A pretend review. The first round of a change asks for one fix and the next passes, so the
   * loop can be seen. A work item whose title contains "[fail]" never passes, to see an escalation.
   */
  function simulateReview(j: Job) {
    const w = workItem(j.projectId, j.params!.workItemId as string);
    const change = state.changes[w.id]!;
    const spec = state.specs[w.id];
    later(j, 400, () => ((j.status = "running"), (j.startedAt = now()), j.log.push({ at: now(), message: "Worker started with read-only access to the worktree. It is not given the builder's account." })));
    later(j, 1500, () => ((j.spentUsd = 0.2), j.log.push({ at: now(), message: `The reviewer is reading ${change.files[0]?.path ?? "the diff"}.` })));
    later(j, 3000, () => {
      j.spentUsd = Math.min(0.4, j.budgetUsd);
      const number = change.reviews.length + 1;
      const fails = w.title.includes("[fail]") || number === 1;
      const criteria = (spec?.acceptanceCriteria ?? []).map((criterion, i) => ({
        criterion,
        met: !(fails && i === 0),
        evidence: fails && i === 0 ? "See the blocking finding." : "Found in the changed files (mock).",
      }));
      const round: ReviewRound = {
        round: number,
        jobId: j.id,
        at: now(),
        headCommit: change.headCommit,
        passed: !fails,
        summary: fails
          ? "Most of the spec is covered. One case the first criterion needs is not handled."
          : "The earlier finding is dealt with and every criterion holds.",
        findings: fails
          ? [
              {
                severity: "blocking",
                title: "An empty input is not handled",
                detail: `\`run\` in ${change.files[0]?.path ?? "the new file"} does nothing when there is no input, so the first criterion is not met in that case.`,
                ...(change.files[0] ? { file: change.files[0].path, line: 2 } : {}),
              },
              { severity: "suggestion", title: "The new file has no comment saying what it is for", detail: "A one-line comment would help the next reader." },
            ]
          : [],
        criteria,
      };
      change.reviews.push(round);
      if (round.passed) change.next = "merge";
      else if (change.reviews.length < MAX_REVIEW_ROUNDS) change.next = "revise";
      else {
        change.next = "merge";
        change.escalated = `${change.reviews.length} review rounds ran and 1 blocking finding remains.`;
      }
      j.log.push({ at: now(), message: change.pr ? `Posted the review on pull request #${change.pr.number}.` : "Recorded the review." });
      finish(j, `Round ${number}: ${round.passed ? "passed. No findings" : "changes requested. 1 blocking finding, 1 suggestion"}, ${criteria.filter((c) => c.met).length} of ${criteria.length} criteria met.`);
      settle(j);
    });
  }

  function simulateRevise(j: Job) {
    const w = workItem(j.projectId, j.params!.workItemId as string);
    const change = state.changes[w.id]!;
    later(j, 400, () => ((j.status = "running"), (j.startedAt = now()), j.log.push({ at: now(), message: "Worker started with write access to the worktree only. Given the last round's findings." })));
    later(j, 1800, () => ((j.spentUsd = 0.35), j.log.push({ at: now(), message: "Worker finished. Committed 1 file." })));
    later(j, 3200, () => {
      j.spentUsd = Math.min(0.6, j.budgetUsd);
      const round = change.reviews.length;
      change.headCommit = `${rand()}${rand()}${rand()}0a1b2c3d4e5f60718293a4b5c6d7e8f9`.replace(/[^0-9a-f]/g, "c").slice(0, 40);
      change.account += `\n\n## Answer to review round ${round}\n\n- **Fixed.** *An empty input is not handled.* \`run\` now returns early with a clear result; a test covers it.\n- **Taken.** Added the comment the reviewer suggested.`;
      change.next = "review";
      if (state.diffs[w.id]) state.diffs[w.id] = state.diffs[w.id]!.replace("+export function run(): void {", "+export function run(input?: string): void {\n+  if (!input) return;");
      j.log.push({ at: now(), message: "Checks passed." });
      if (change.pr) j.log.push({ at: now(), message: `Pushed to pull request #${change.pr.number} and commented on what changed.` });
      finish(j, `Applied 1 blocking finding and 1 suggestion from round ${round}. Checks passed.${change.pr ? ` Pushed to pull request #${change.pr.number}.` : ""}`);
      settle(j);
    });
  }

  /** The merge task: merge when the policy allows it without a person, otherwise hand the change to a person. */
  function simulateMerge(j: Job) {
    const actor: Actor = { kind: "system", id: "merge", via: "job", jobId: j.id };
    const w = workItem(j.projectId, j.params!.workItemId as string);
    const change = state.changes[w.id]!;
    later(j, 400, () => ((j.status = "running"), (j.startedAt = now())));
    later(j, 1200, () => {
      const last = change.reviews.at(-1);
      const auto = change.tier === 1 && !change.escalated && !!last && last.passed && last.headCommit === change.headCommit;
      const tier: Tier = change.escalated && change.tier === 1 ? 2 : change.tier;
      const i: QueueItem = {
        id: `q-mock-${rand()}`,
        projectId: j.projectId,
        kind: "change",
        title: w.title,
        body: change.account,
        anchor: { commit: change.baseCommit, date: now() },
        evidence: [],
        payload: payloadOf(change),
        status: "pending",
        tier,
        proposedBy: actor,
        jobId: j.id,
        createdAt: now(),
      };
      state.queue.unshift(i);
      if (state.diffs[w.id]) state.diffs[i.id] = state.diffs[w.id]!;
      j.itemIds.push(i.id);
      change.itemId = i.id;
      w.changeItemId = i.id;
      if (auto) {
        merge(i, w, { kind: "system", id: "auto-accept", via: "job" }, "auto");
        finish(j, `Governing tier 1, the checks passed and the review passed: merged ${change.pr ? `pull request #${change.pr.number}` : "into the local checkout"} without waiting for a person.`);
      } else {
        change.next = "decision";
        setWorkStatus(w, "change-review", actor);
        finish(
          j,
          `${change.escalated ? `${change.escalated} So a person decides, whatever the tier. ` : ""}Governing tier ${tier}: ${tier === 3 ? "only the owner, in the web app" : "the owner, here or by instructing an agent"}. The change is in the review queue${change.pr ? ", and the pull request says so" : ""}.`,
        );
      }
      settle(j);
    });
  }

  function merge(i: QueueItem, w: WorkItem, by: Actor, mode: NonNullable<QueueItem["decision"]>["mode"]) {
    w.mergeCommit = "f60718293a4b5c6d7e8f90123456789ab0c1d2e3";
    const change = state.changes[w.id];
    if (change) {
      change.next = null;
      change.updatedAt = now();
    }
    setWorkStatus(w, "done", by);
    i.status = "accepted";
    i.decision = { by, at: now(), edited: false, mode };
    log({ actor: by, projectId: i.projectId, action: "change.merged", subject: w.id, detail: w.title, ref: { type: "work", id: w.id } });
  }

  function simulatePolicy(j: Job) {
    const actor: Actor = { kind: "system", id: "relearn-policy", via: "job", jobId: j.id };
    later(j, 500, () => ((j.status = "running"), (j.startedAt = now()), j.log.push({ at: now(), message: "Gathering change history for each area." })));
    later(j, 2200, () => {
      const pol = state.policies[j.projectId]!;
      let proposed = 0;
      for (const area of pol.codeAreas) {
        const hasPending = state.queue.some(
          (i) => i.projectId === j.projectId && i.kind === "tier" && i.status === "pending" && (i.payload as TierPayload).target.type === "code" && i.areaId === area.id,
        );
        if (hasPending || area.tierInEffect === 2) continue;
        area.proposedTier = 2;
        area.proposedEvidence = ["Tests exist beside these paths", "A mistake here is easy to undo"];
        const tierItem: QueueItem = {
          id: `q-mock-${rand()}`,
          projectId: j.projectId,
          kind: "tier",
          title: `Tier for ${area.name}`,
          body: `${area.name} has tests and a mistake is easy to undo, so the policy pass suggests tier 2: an agent proposes and a person approves.`,
          anchor: { commit: "9f3c2ab71d0e4c55a1b2c3d4e5f60718293a4b5c", date: now() },
          evidence: area.proposedEvidence,
          payload: { target: { type: "code", areaId: area.id }, from: area.tierInEffect, to: 2 },
          status: "pending",
          tier: 3,
          areaId: area.id,
          proposedBy: actor,
          jobId: j.id,
          createdAt: now(),
        };
        state.queue.unshift(tierItem);
        j.itemIds.push(tierItem.id);
        proposed++;
      }
      j.spentUsd = 0.44;
      finish(j, proposed === 0 ? "Every confirmed area already has a tier proposal waiting." : `Proposed a tier for ${proposed} ${proposed === 1 ? "area" : "areas"}.`);
    });
  }

  function simulateJob(j: Job) {
    const steps: [number, () => void][] = [
      [600, () => ((j.status = "running"), (j.startedAt = now()), j.log.push({ at: now(), message: "Worker started (mock)." }))],
      [1800, () => ((j.spentUsd = 0.42), j.log.push({ at: now(), message: "Reading the repository layout." }))],
      [3200, () => ((j.spentUsd = 0.97), j.log.push({ at: now(), message: "Grouping folders into areas." }))],
      [
        4600,
        () => {
          const payload: AreaPayload = {
            id: "notifications",
            name: "Notifications",
            paths: ["services/notify/**"],
            description: "Email and push messages sent to customers.",
          };
          const base = {
            projectId: j.projectId,
            anchor: { commit: "9f3c2ab71d0e4c55a1b2c3d4e5f60718293a4b5c", date: now() },
            status: "pending" as const,
            proposedBy: { kind: "system", id: "relearn-map", via: "job", jobId: j.id } as Actor,
            jobId: j.id,
            createdAt: now(),
          };
          const area: QueueItem = {
            ...base,
            id: `q-mock-${rand()}`,
            kind: "area",
            title: "Area: Notifications",
            body: "Messages to customers are sent from one service, separate from ordering.",
            evidence: ["services/notify/src/index.ts", "services/notify/README.md"],
            payload,
            tier: 3,
          };
          const map: QueueItem = {
            ...base,
            id: `q-mock-${rand()}`,
            kind: "system-map",
            title: "Notifications: how messages are sent",
            body: "## What it is\n\nA small service that sends **email** and **push** messages.\n\n- Entry point: `services/notify/src/index.ts`\n- External services: an email provider and a push gateway",
            areaId: "notifications",
            evidence: ["services/notify/src/index.ts"],
            tier: 2,
          };
          state.queue.unshift(map, area);
          j.itemIds.push(area.id, map.id);
          j.spentUsd = 1.31;
          j.status = "succeeded";
          j.finishedAt = now();
          j.summary = "Found 1 new area and proposed 2 items for review.";
          j.log.push({ at: now(), message: "Proposed 2 items. Done." });
          log({ actor: OWNER, projectId: j.projectId, action: "job.succeeded", subject: j.id, ref: { type: "job", id: j.id } });
        },
      ],
    ];
    for (const [delay, step] of steps) {
      setTimeout(() => {
        if (j.status === "queued" || j.status === "running") step();
      }, delay);
    }
  }

  function decide(i: QueueItem, input: DecideInput): QueueItem {
    if (i.status !== "pending") throw new HttpError(409, "conflict", `This item is already ${i.status}.`);
    if (input.decision !== "accept" && input.decision !== "reject") {
      throw new HttpError(400, "invalid", "decision must be accept or reject.");
    }
    if (i.kind === "change") {
      const p = i.payload as ChangePayload;
      const w = workItem(i.projectId, p.workItemId);
      if (input.editedTitle !== undefined || input.editedBody !== undefined || input.editedPayload !== undefined) {
        throw new HttpError(400, "invalid", "A change cannot be edited. Accept what was built or reject it.");
      }
      if (input.decision === "accept") {
        const pol = state.policies[i.projectId]!;
        const blocked = p.files.find((f) => pol.codeAreas.find((a) => a.id === f.areaId)?.tierInEffect === 0);
        if (blocked) throw new HttpError(403, "forbidden", `This change touches ${blocked.path}, which is now in a tier 0 area (observe only). It cannot be accepted; reject it instead.`);
        const dirty = state.dirtyCheckoutFor.indexOf(i.id);
        if (dirty >= 0) {
          // The pretend checkout is clean on the next try.
          state.dirtyCheckoutFor.splice(dirty, 1);
          const pr = project(i.projectId);
          throw new HttpError(
            409,
            "conflict",
            `The checkout at ${pr.repo.path} has uncommitted changes to tracked files:\n  M app/reader/ReaderView.tsx\n  M package.json\nCommit or stash them, make sure the checkout is on ${pr.repo.defaultBranch ?? "its default branch"}, then accept again. Nothing was merged.`,
          );
        }
        merge(i, w, OWNER, "human-web");
        if (input.note) i.decision!.note = input.note;
      } else {
        discardBranch(i.id, w.id);
        if (state.changes[w.id]) state.changes[w.id]!.next = null;
        setWorkStatus(w, "ready", OWNER);
        i.status = "rejected";
        i.decision = { by: OWNER, at: now(), edited: false, mode: "human-web" };
        if (input.note) i.decision.note = input.note;
        log({ actor: OWNER, projectId: i.projectId, action: "change.rejected", subject: w.id, detail: w.title, ref: { type: "work", id: w.id } });
      }
      return i;
    }
    const edited =
      input.decision === "accept" &&
      (input.editedTitle !== undefined || input.editedBody !== undefined || input.editedPayload !== undefined);
    let started: Job | undefined;
    if (input.decision === "accept") {
      if (input.editedTitle !== undefined) i.title = input.editedTitle;
      if (input.editedBody !== undefined) i.body = input.editedBody;
      if (input.editedPayload !== undefined) i.payload = input.editedPayload;
      const pol = state.policies[i.projectId]!;
      if ((MEMORY_KINDS as string[]).includes(i.kind)) {
        const list = (state.memory[i.projectId] ??= []);
        let id = slug(i.title);
        for (let n = 2; list.some((e) => e.id === id && e.kind === i.kind); n++) id = `${slug(i.title)}-${n}`;
        const entry: MemoryEntry = {
          id,
          projectId: i.projectId,
          kind: i.kind as MemoryKind,
          title: i.title,
          body: i.body,
          anchor: i.anchor,
          evidence: i.evidence,
          acceptance: { by: OWNER, at: now(), mode: "human-web", edited },
          source: { itemId: i.id, proposedBy: i.proposedBy },
          createdAt: now(),
          updatedAt: now(),
        };
        if (i.areaId) entry.areaId = i.areaId;
        if (i.jobId) entry.source.jobId = i.jobId;
        list.unshift(entry);
      } else if (i.kind === "area") {
        const p = i.payload as AreaPayload;
        const existing = pol.codeAreas.find((a) => a.id === p.id);
        if (existing) Object.assign(existing, { name: p.name, paths: p.paths, description: p.description });
        else pol.codeAreas.push({ ...p, tierInEffect: 0 });
        pol.updatedAt = now();
        log({ actor: OWNER, projectId: i.projectId, action: existing ? "policy.area-updated" : "policy.area-added", subject: p.id, detail: p.name });
      } else if (i.kind === "tier") {
        const p = i.payload as TierPayload;
        if (p.target.type === "code") {
          const targetId = p.target.areaId;
          const a = pol.codeAreas.find((x) => x.id === targetId);
          if (a) a.tierInEffect = p.to;
        } else {
          const targetKind = p.target.kind;
          const k = pol.knowledgeAreas.find((x) => x.kind === targetKind);
          if (k) {
            if (p.to === 0 || p.to < k.cap) throw new HttpError(400, "invalid", `This kind can't go looser than tier ${k.cap}.`);
            k.tierInEffect = p.to;
          }
        }
        pol.updatedAt = now();
        log({ actor: OWNER, projectId: i.projectId, action: p.to !== 0 && (p.from === 0 || p.to < p.from) ? "policy.loosened" : "policy.tier-changed", subject: p.target.type === "code" ? p.target.areaId : p.target.kind, detail: `Tier ${p.from} to tier ${p.to}.` });
      } else if (i.kind === "budget") {
        const p = i.payload as BudgetPayload | undefined;
        // Checked before the status changes, so a refused start leaves the item pending.
        if (p && typeof p.budgetUsd === "number") started = startJob(i.projectId, p.type, p.budgetUsd);
      } else if (i.kind === "spec") {
        const p = i.payload as SpecPayload;
        const w = workItem(i.projectId, p.workItemId);
        if (w.status !== "spec-review") throw new HttpError(409, "conflict", "This work item is not waiting for a spec review.");
        const questions = questionsOf(i);
        state.specs[w.id] = {
          ...p,
          body: i.body,
          anchor: i.anchor,
          acceptance: { by: OWNER, at: now(), edited },
          source: i.jobId ? { itemId: i.id, jobId: i.jobId } : { itemId: i.id },
          ...(questions.some((x) => x.state !== "open") ? { questions } : {}),
        };
        setWorkStatus(w, "ready", OWNER);
      }
    } else if (i.kind === "spec") {
      const w = state.work.find((x) => x.projectId === i.projectId && x.id === (i.payload as SpecPayload).workItemId);
      if (w && w.status === "spec-review") setWorkStatus(w, "new", OWNER);
    }
    i.status = input.decision === "accept" ? "accepted" : "rejected";
    i.decision = { by: OWNER, at: now(), edited, mode: "human-web" };
    if (input.note) i.decision.note = input.note;
    if (started) i.decision.startedJobId = started.id;
    log({ actor: OWNER, projectId: i.projectId, action: `item.${i.status}`, subject: i.id, detail: i.title, ref: { type: "item", id: i.id } });
    return i;
  }

  /** The open questions of a spec item, one record each, as the core keeps them. */
  function questionsOf(i: QueueItem): SpecQuestion[] {
    const open = (i.payload as Partial<SpecPayload> | undefined)?.openQuestions ?? [];
    return open.map((text, n): SpecQuestion => {
      const record = i.questions?.[n];
      return record && record.text === text ? record : { text, state: "open" };
    });
  }

  function settleQuestion(i: QueueItem, index: number, input: SettleQuestionInput): QueueItem {
    if (i.kind !== "spec") throw new HttpError(400, "invalid", "Only a spec has open questions to settle.");
    if (i.status !== "pending") throw new HttpError(409, "conflict", `This spec was already ${i.status}; its questions can no longer change.`);
    const questions = questionsOf(i);
    if (!Number.isInteger(index) || index < 0) throw new HttpError(400, "invalid", "The question's position must be a whole number from 0.");
    if (index >= questions.length) throw notFound(`Open question ${index + 1}`);
    if (input?.state !== "open" && input?.state !== "answered" && input?.state !== "discarded") {
      throw new HttpError(400, "invalid", 'The state must be "open", "answered" or "discarded".');
    }
    if (input.state === "answered" && !input.answer?.trim()) throw new HttpError(400, "invalid", "An answered question needs an answer.");
    const text = questions[index]!.text;
    const record: SpecQuestion = { text, state: input.state, settledBy: OWNER, settledAt: now() };
    if (input.state === "answered") record.answer = input.answer!.trim();
    if (input.state === "discarded" && input.reason?.trim()) record.reason = input.reason.trim();
    questions[index] = record;
    i.questions = questions;
    const action = input.state === "answered" ? "item.question-answered" : input.state === "discarded" ? "item.question-discarded" : "item.question-reopened";
    log({ actor: OWNER, projectId: i.projectId, action, subject: i.id, detail: `question ${index + 1}: ${text}`, ref: { type: "item", id: i.id } });
    return i;
  }

  /** The assumptions of a spec item, one record each, as the core keeps them. */
  function assumptionsOf(i: QueueItem): SpecAssumptionRecord[] {
    const list = (i.payload as Partial<SpecPayload> | undefined)?.assumptions ?? [];
    return list.map((entry, n): SpecAssumptionRecord => {
      const record = i.assumptionRecords?.[n];
      const base = { question: entry.question, assumption: entry.assumption, reason: entry.reason };
      return record && record.question === entry.question && record.assumption === entry.assumption
        ? { ...record, ...base }
        : { ...base, state: "kept" };
    });
  }

  function settleAssumption(i: QueueItem, index: number, input: SettleAssumptionInput): QueueItem {
    if (i.kind !== "spec") throw new HttpError(400, "invalid", "Only a spec has assumptions.");
    if (i.status !== "pending") throw new HttpError(409, "conflict", `This spec was already ${i.status}; its assumptions can no longer change.`);
    const records = assumptionsOf(i);
    if (!Number.isInteger(index) || index < 0) throw new HttpError(400, "invalid", "The assumption's position must be a whole number from 0.");
    if (index >= records.length) throw notFound(`Assumption ${index + 1}`);
    if (input?.state !== "kept" && input?.state !== "replaced") {
      throw new HttpError(400, "invalid", 'The state must be "kept" or "replaced".');
    }
    if (input.state === "replaced" && !input.answer?.trim()) throw new HttpError(400, "invalid", "A replaced assumption needs an answer.");
    const { question, assumption, reason } = records[index]!;
    const record: SpecAssumptionRecord = { question, assumption, reason, state: input.state, settledBy: OWNER, settledAt: now() };
    if (input.state === "replaced") record.answer = input.answer!.trim();
    records[index] = record;
    i.assumptionRecords = records;
    const action = input.state === "replaced" ? "item.assumption-replaced" : "item.assumption-kept";
    log({ actor: OWNER, projectId: i.projectId, action, subject: i.id, detail: `assumption ${index + 1}: ${question}`, ref: { type: "item", id: i.id } });
    return i;
  }

  /** The owner asks an agent to resolve the conflicts recorded on a pending change. Simplified: no round limit. */
  function resolveConflicts(i: QueueItem): { item: QueueItem; change: WorkChange; job?: Job } {
    if (i.kind !== "change") throw new HttpError(409, "conflict", "Only a change has conflicts to resolve.");
    if (i.status !== "pending") throw new HttpError(409, "conflict", `This change was already ${i.status}.`);
    const payload = i.payload as ChangePayload | undefined;
    const conflict = payload?.conflict;
    if (!payload || !conflict || conflict.byHand) throw new HttpError(409, "conflict", "This change has no conflict an agent can be asked to resolve.");
    const w = workItem(i.projectId, payload.workItemId);
    const change = state.changes[w.id];
    if (!change) throw new HttpError(409, "conflict", "This work item has no built change.");
    i.status = "replaced";
    const decision: NonNullable<QueueItem["decision"]> = {
      by: OWNER,
      at: now(),
      edited: false,
      mode: "human-web",
      note: "Replaced: the owner asked an agent to resolve the conflicts.",
    };
    i.decision = decision;
    log({ actor: OWNER, projectId: i.projectId, action: "item.replaced", subject: i.id, detail: i.title, ref: { type: "item", id: i.id } });
    change.next = "revise";
    change.conflict = { ...conflict, resolveRequestedAt: now() };
    change.sentBack = { reason: "conflict", at: now(), target: conflict.target, targetCommit: conflict.targetCommit, files: conflict.files, checks: [] };
    setWorkStatus(w, "in-review", OWNER);
    log({ actor: OWNER, projectId: i.projectId, action: "change.sent-back", subject: w.id, detail: `Conflicts with ${conflict.target}: ${conflict.files.join(", ")}`, ref: { type: "work", id: w.id } });
    try {
      const job = startJob(i.projectId, "revise", Math.max(0.1, change.budgetUsd - change.spentUsd), { workItemId: w.id }, PIPELINE);
      decision.startedJobId = job.id;
      return { item: i, change, job };
    } catch (error) {
      change.held = `The revise task could not be started: ${error instanceof Error ? error.message : String(error)}`;
      return { item: i, change };
    }
  }

  function redraft(i: QueueItem, input: { budgetUsd?: number }): { item: QueueItem; job: Job } {
    if (i.kind !== "spec") throw new HttpError(400, "invalid", "Only a spec can be redrafted.");
    if (i.status !== "pending") throw new HttpError(409, "conflict", `This spec was already ${i.status}.`);
    const questions = questionsOf(i);
    if (!questions.some((x) => x.state !== "open") && !assumptionsOf(i).some((x) => x.state === "replaced")) {
      throw new HttpError(400, "invalid", "Answer or discard at least one open question, or replace an assumption, before asking for a redraft.");
    }
    const w = workItem(i.projectId, (i.payload as SpecPayload).workItemId);
    if (w.status !== "spec-review") throw new HttpError(409, "conflict", "This work item is not waiting for a spec review.");
    setWorkStatus(w, "new", OWNER);
    let job: Job;
    try {
      job = startJob(i.projectId, "shape", input?.budgetUsd, { workItemId: w.id, redraftOf: i.id });
    } catch (error) {
      setWorkStatus(w, "spec-review", OWNER);
      throw error;
    }
    i.status = "replaced";
    i.questions = questions;
    i.decision = {
      by: OWNER,
      at: now(),
      edited: false,
      mode: "human-web",
      note: "Replaced by a new draft that folds in the owner's answers to its open questions.",
      startedJobId: job.id,
    };
    log({ actor: OWNER, projectId: i.projectId, action: "item.replaced", subject: i.id, detail: i.title, ref: { type: "item", id: i.id } });
    return { item: i, job };
  }

  /** Work items whose issue was already read again: their pretend edit is in. */
  const reread = new Set<string>();

  /** The shipyard's hosts, as in `shipyard.yaml`. */
  let shipyardHosts: string[] = [];
  /** Project secrets by project id, as in `.state/secrets.json`. The mock never sends a value back either. */
  const secrets: Record<string, { name: string; value: string; setAt: string }[]> = {
    lantern: [{ name: "LANTERN_TEST_API_KEY", value: "mock-value-123", setAt: "2026-12-04T16:20:00.000Z" }],
  };
  /** The shipyard's enabled skills, as in `shipyard.yaml`; one is no longer installed. */
  let shipyardSkills: { name: string; source: string; roles: string[]; always?: boolean }[] = [
    { name: "old-checklist", source: "user", roles: ["review"] },
    { name: "code-review", source: "review-kit@acme", roles: ["review"], always: true },
  ];
  // code-review, always loaded for review, points to pdf, which is not enabled for review: the page shows a note.
  const installedSkills = [
    { name: "pdf", description: "Reads and fills PDF forms.", source: "user", size: 4210, refs: [] },
    { name: "shaping", description: "Turns a rough idea into a small, testable spec.", source: "user", size: 9875, refs: ["code-review"] },
    { name: "code-review", description: "Reviews a change against its spec.", source: "review-kit@acme", size: 31500, refs: ["pdf", "code-review", "npm"] },
  ];

  /** The setup check as the server keeps it in memory. gh is signed out until the owner presses Check again. */
  let ghSignedIn = options.signedIn ?? false;
  let setupReport: { checkedAt?: string; checks: unknown[]; projects: { projectId: string; name: string; checks: unknown[] }[] } = {
    checkedAt: now(),
    checks: setupChecks(ghSignedIn),
    projects: [],
  };
  const projectSetup = (p: Project) => ({ projectId: p.id, name: p.name, checks: setupProjectChecks(p, ghSignedIn) });

  /** Returns [status, body]. */
  return function route(method: string, url: URL, body: unknown): [number, unknown] {
    const parts = url.pathname.replace(/^\/api\/?/, "").split("/").filter(Boolean).map(decodeURIComponent);
    const q = url.searchParams;
    const [a, b, c, d, e] = parts;

    if (method === "GET" && a === "me" && !b) return [200, { actor: OWNER }];

    if (a === "shipyard" && b === "settings" && !c) {
      if (method === "PUT") {
        const input = body as { allowedDomains: string[]; skills?: typeof shipyardSkills };
        shipyardHosts = [...new Set(input.allowedDomains.map((d) => d.trim().toLowerCase()).filter(Boolean))];
        if (input.skills) shipyardSkills = input.skills.map(({ always, ...skill }) => ({ ...skill, ...(always ? { always: true } : {}) }));
      }
      if (method === "GET" || method === "PUT") return [200, { settings: { allowedDomains: shipyardHosts, skills: shipyardSkills } }];
    }
    if (a === "setup" && !c) {
      if (method === "GET" && !b) return [200, { setup: setupReport }];
      if (method === "POST" && b === "check") {
        const projectId = (body as { projectId?: string } | undefined)?.projectId;
        if (projectId) {
          const p = state.projects.find((x) => x.id === projectId);
          if (!p) return [404, { error: { code: "not_found", message: `No project "${projectId}".` } }];
          const others = setupReport.projects.filter((x) => x.projectId !== projectId);
          const mine = projectSetup(p);
          setupReport = { ...setupReport, projects: mine.checks.length ? [...others, mine] : others };
        } else {
          ghSignedIn = true;
          setupReport = { checkedAt: now(), checks: setupChecks(true), projects: state.projects.map(projectSetup).filter((x) => x.checks.length) };
        }
        return [200, { setup: setupReport }];
      }
    }
    if (method === "GET" && a === "shipyard" && b === "skills" && !c) return [200, { skills: installedSkills }];

    if (a === "projects" && b && c === "secrets" && !e) {
      const p = project(b);
      const list = (secrets[b] ??= []);
      const shown = (entry: { name: string; setAt: string }) => ({ name: entry.name, setAt: entry.setAt });
      if (method === "GET" && !d) return [200, { secrets: list.map(shown) }];
      if (method === "PUT" && d) {
        const input = (body ?? {}) as { value?: string; replace?: boolean };
        if (p.sandbox?.enabled !== true) throw new HttpError(409, "conflict", "Secrets need the project's sandbox: turn it on first. Only sandboxed commands get them.");
        if (!/^[A-Z_][A-Z0-9_]*$/.test(d)) throw new HttpError(400, "invalid", "A secret's name is an environment variable name: capital letters, digits and underscores, not starting with a digit.");
        if (/^(SHIPYARD_|GH_|GITHUB_|CLAUDE_|ANTHROPIC_)/.test(d) || ["PATH", "HOME", "NODE_OPTIONS", "NPM_CONFIG_CACHE"].includes(d)) {
          throw new HttpError(400, "invalid", `${d} is a name the shipyard or the worker uses for itself. Choose another name.`);
        }
        if (typeof input.value !== "string" || input.value.length < 8 || input.value.length > 8192) {
          throw new HttpError(400, "invalid", "A secret's value must be 8 to 8192 characters long, so that hiding it in stored text cannot damage ordinary words.");
        }
        const at = list.findIndex((entry) => entry.name === d);
        if (at >= 0 && !input.replace) throw new HttpError(409, "conflict", `The project already has a secret named ${d}.`);
        if (at < 0 && input.replace) throw notFound(`The secret ${d}`);
        if (at < 0 && list.length >= 20) throw new HttpError(400, "invalid", "A project can have at most 20 secrets. Remove one first.");
        const entry = { name: d, value: input.value, setAt: now() };
        if (at >= 0) list[at] = entry;
        else list.push(entry);
        log({ actor: OWNER, projectId: b, action: at >= 0 ? "project.secret-replaced" : "project.secret-added", subject: b, detail: d, ref: { type: "project", id: b } });
        return [200, { secret: shown(entry) }];
      }
      if (method === "DELETE" && d) {
        const at = list.findIndex((entry) => entry.name === d);
        if (at < 0) throw notFound(`The secret ${d}`);
        list.splice(at, 1);
        log({ actor: OWNER, projectId: b, action: "project.secret-removed", subject: b, detail: d, ref: { type: "project", id: b } });
        return [204, undefined];
      }
    }

    if (a === "projects" && !b) {
      if (method === "GET") {
        const all: Record<string, ReturnType<typeof counts>> = {};
        for (const p of state.projects) all[p.id] = counts(p.id);
        return [200, { projects: state.projects, counts: all }];
      }
      if (method === "POST") {
        const input = body as CreateProjectInput;
        if (!input?.id || !/^[a-z0-9][a-z0-9-]{1,40}$/.test(input.id)) throw new HttpError(400, "invalid", "The project id is not valid.");
        if (!input.name || !input.owner?.name) throw new HttpError(400, "invalid", "A name and an owner are needed.");
        if (state.projects.some((p) => p.id === input.id)) throw new HttpError(409, "conflict", `Project “${input.id}” already exists.`);
        const created: Project = {
          id: input.id,
          name: input.name,
          owner: input.owner,
          people: input.people ?? [],
          repo: input.repo ?? {},
          signals: input.signals ?? [],
          mode: { storage: input.mode?.storage ?? "overlay", access: input.mode?.access ?? "observe" },
          ...(input.automation ? { automation: input.automation } : {}),
          entry: input.entry,
          createdAt: now(),
          createdBy: OWNER,
        };
        if (input.description) created.description = input.description;
        state.projects.push(created);
        state.policies[created.id] = {
          projectId: created.id,
          codeAreas: [],
          knowledgeAreas: [
            { kind: "system-map", tierInEffect: 2, cap: 1 },
            { kind: "hotspot", tierInEffect: 2, cap: 1 },
            { kind: "open-question", tierInEffect: 2, cap: 1 },
            { kind: "drift", tierInEffect: 2, cap: 1 },
            { kind: "decision", tierInEffect: 3, cap: 2 },
            { kind: "incident", tierInEffect: 3, cap: 2 },
          ],
          updatedAt: now(),
        };
        state.memory[created.id] = [];
        log({ actor: OWNER, projectId: created.id, action: "project.created", subject: created.id, ref: { type: "project", id: created.id } });
        return [201, { project: created }];
      }
    }

    if (a === "projects" && b && !c && method === "GET") {
      return [200, { project: project(b), policy: policy(b), counts: counts(b) }];
    }

    if (a === "projects" && b && c === "checkout" && !d && method === "POST") {
      const p = project(b);
      if (!p.repo.path) throw new HttpError(400, "invalid", "This project has no local checkout to update.");
      const reset = (body as { discardLocal?: boolean } | undefined)?.discardLocal === true;
      const checkout = { branch: p.repo.defaultBranch ?? "main", before: "a".repeat(40), after: "b".repeat(40), reset };
      log({ actor: OWNER, projectId: b, action: reset ? "project.checkout-reset" : "project.checkout-updated", subject: b, detail: `${checkout.branch}: aaaaaaaaaaaa -> bbbbbbbbbbbb`, ref: { type: "project", id: b } });
      return [200, { checkout }];
    }
    if (a === "projects" && b && !c && method === "PATCH") {
      const p = project(b);
      const input = (body ?? {}) as UpdateProjectInput;
      if (input.name !== undefined && !input.name.trim()) throw new HttpError(400, "invalid", "A name is needed.");
      if (input.owner !== undefined && !input.owner.name?.trim()) throw new HttpError(400, "invalid", "Every project needs an owner.");
      if (input.repo?.path && !input.repo.path.startsWith("/")) throw new HttpError(400, "invalid", "The checkout path must be absolute.");
      const changed: string[] = [];
      if (input.build !== undefined) {
        const lists = [input.build.setup, input.build.checks];
        if (!lists.every((l) => Array.isArray(l) && l.length <= 10 && l.every((c) => typeof c === "string" && c.trim() !== ""))) {
          throw new HttpError(400, "invalid", "Build commands must be non-empty strings, at most 10 of each.");
        }
      }
      if (input.automation !== undefined) {
        // Stored only: the mock does not start jobs by itself.
        for (const [key, value] of Object.entries(input.automation)) {
          // acceptTier1Specs and assumeInTier1 start no job, so they need no budget.
          if (key === "acceptTier1Specs" || key === "assumeInTier1") continue;
          if (value && value.enabled && !(typeof value.budgetUsd === "number" && value.budgetUsd > 0)) {
            throw new HttpError(400, "invalid", "A switch that is on needs a budget greater than 0.");
          }
        }
        const next = { ...p.automation, ...input.automation };
        if (JSON.stringify(next) !== JSON.stringify(p.automation ?? {})) {
          p.automation = next;
          changed.push("automation");
        }
      }
      if (input.sandbox !== undefined) {
        const ls = (input.sandbox as { localSockets?: unknown }).localSockets;
        const mc = (input.sandbox as { macosCertificateService?: unknown }).macosCertificateService;
        const lp = (input.sandbox as { localPorts?: unknown }).localPorts;
        if (typeof input.sandbox.enabled !== "boolean" || [ls, mc, lp].some((flag) => flag !== undefined && typeof flag !== "boolean")) {
          throw new HttpError(400, "invalid", "The sandbox setting needs enabled, allowedDomains and, if given, localSockets, macosCertificateService and localPorts as true or false.");
        }
        // Like the real core, the certificate service and local ports switches are stored only when on.
        if (mc !== true) delete (input.sandbox as { macosCertificateService?: unknown }).macosCertificateService;
        if (lp !== true) delete (input.sandbox as { localPorts?: unknown }).localPorts;
        // The real core also follows links and refuses the yard and the places that hold credentials.
        const rp = (input.sandbox as { readPaths?: unknown }).readPaths;
        if (rp !== undefined && (!Array.isArray(rp) || !rp.every((entry) => typeof entry === "string"))) {
          throw new HttpError(400, "invalid", "The sandbox's readPaths must be a list of folders.");
        }
        const folders = ((rp ?? []) as string[]).map((entry) => entry.trim()).filter(Boolean);
        for (const folder of folders) {
          if (["~", "~/", "/", "/home", "/Users"].includes(folder.replace(/\/+$/, "") || "/") || /^~\/\.(ssh|aws|gnupg|claude|config\/gh)(\/|$)/.test(folder)) {
            throw new HttpError(400, "invalid", `"${folder}" cannot be one of the sandbox's readPaths: it is the home folder, above it, or holds credentials.`);
          }
        }
        input.sandbox = { ...input.sandbox, ...(folders.length ? { readPaths: [...new Set(folders)] } : {}) };
        if (!folders.length) delete (input.sandbox as { readPaths?: unknown }).readPaths;
        // The real core also refuses missing folders, the yard, the checkouts, the kit and Node.
        const wp = (input.sandbox as { writePaths?: unknown }).writePaths;
        if (wp !== undefined && (!Array.isArray(wp) || !wp.every((entry) => typeof entry === "string"))) {
          throw new HttpError(400, "invalid", "The sandbox's writePaths must be a list of folders.");
        }
        const writable = ((wp ?? []) as string[]).map((entry) => entry.trim()).filter(Boolean);
        for (const folder of writable) {
          if (["~", "~/", "/", "/home", "/Users"].includes(folder.replace(/\/+$/, "") || "/") || /^\/(usr|bin|sbin|lib|lib64|etc|var|private|System|Library|boot|proc|sys)(\/|$)/.test(folder) && !/^\/usr\/local\/./.test(folder)) {
            throw new HttpError(400, "invalid", `"${folder}" cannot be one of the sandbox's writePaths: it is the home folder, above it, or a system folder.`);
          }
        }
        input.sandbox = { ...input.sandbox, ...(writable.length ? { writePaths: [...new Set(writable)] } : {}) };
        if (!writable.length) delete (input.sandbox as { writePaths?: unknown }).writePaths;
      }
      // As in the core: each schedule setting given replaces the stored one; one not given is kept.
      if (input.schedule) input.schedule = { ...p.schedule, ...input.schedule };
      for (const key of ["name", "description", "owner", "people", "repo", "signals", "build", "sandbox", "schedule"] as const) {
        if (input[key] !== undefined && JSON.stringify(input[key]) !== JSON.stringify(p[key] ?? "")) {
          (p as unknown as Record<string, unknown>)[key] = input[key];
          changed.push(key);
        }
      }
      if (p.description === "") delete p.description;
      if (input.gettingStartedHidden !== undefined && input.gettingStartedHidden !== (p.gettingStartedHidden ?? false)) {
        if (input.gettingStartedHidden) p.gettingStartedHidden = true;
        else delete p.gettingStartedHidden;
        changed.push("gettingStartedHidden");
      }
      if (input.mode && (input.mode.access ?? p.mode.access) !== p.mode.access) changed.push("mode.access");
      if (input.mode && (input.mode.storage ?? p.mode.storage) !== p.mode.storage) changed.push("mode.storage");
      if (input.mode) p.mode = { ...p.mode, ...input.mode };
      log({ actor: OWNER, projectId: b, action: "project.updated", subject: b, detail: changed.join(", ") || "no changes", ref: { type: "project", id: b } });
      return [200, { project: p }];
    }

    // shortcut: the latest finished intake job stands in for `.state/intake.json`.
    if (a === "projects" && b && c === "intake-state" && !d && method === "GET") {
      project(b);
      const last = state.jobs
        .filter((j) => j.projectId === b && j.type === "intake" && j.finishedAt)
        .sort((x, y) => y.finishedAt!.localeCompare(x.finishedAt!))[0];
      return [200, { intakeState: last ? { at: last.finishedAt, status: last.status, summary: last.summary ?? last.error } : null }];
    }

    // Tracked files in no area. The checkouts are invented: paperboat has a few, lantern more than the limit.
    if (a === "projects" && b && c === "unmapped-files" && !d && method === "GET") {
      const p = project(b);
      if (!p.repo.path) return [200, { files: [], total: 0, reason: `Project ${b} has no local git checkout (repo.path) to read.` }];
      const tracked = MOCK_TRACKED;
      const areas = policy(b).codeAreas;
      // shortcut: exact paths and "dir/**" only, first area wins; the real core uses matchArea.
      const areaOf = (file: string) =>
        areas.find((area) => area.paths.some((x) => (x.endsWith("/**") ? file.startsWith(x.slice(0, -2)) : file === x || file.startsWith(`${x}/`))))?.id;
      const dir = (file: string) => file.slice(0, Math.max(0, file.lastIndexOf("/")));
      const files = tracked[b] ?? [];
      const unmapped = files.filter((file) => !areaOf(file)).sort();
      const suggest = (file: string) => {
        const counts = new Map<string, number>();
        for (const other of files) {
          const id = dir(other) === dir(file) ? areaOf(other) : undefined;
          if (id) counts.set(id, (counts.get(id) ?? 0) + 1);
        }
        let best: string | undefined;
        for (const area of areas) if ((counts.get(area.id) ?? 0) > (best ? counts.get(best)! : 0)) best = area.id;
        return best;
      };
      const listed = unmapped.slice(0, 500).map((file) => {
        const suggestedAreaId = suggest(file);
        return suggestedAreaId ? { path: file, suggestedAreaId } : { path: file };
      });
      return [200, { files: listed, total: unmapped.length }];
    }

    // The owner manages code areas, with the core's own planning and path rules; the files are invented.
    if (a === "projects" && b && c === "areas" && (d === "preview" || (!d && method === "POST") || (d && !e) || (d && e === "split"))) {
      project(b);
      const pol = policy(b);
      const input = (body ?? {}) as Record<string, unknown>;
      const change = (
        d === "preview"
          ? input
          : !d
            ? { ...input, action: "create" }
            : e === "split"
              ? { ...input, action: "split", fromAreaId: d }
              : method === "DELETE"
                ? { action: "delete", id: d }
                : { ...input, action: "edit", id: d }
      ) as AreaChange;
      let planned: CodeArea[];
      try {
        planned = planAreaChange(pol.codeAreas, change).areas;
      } catch (error) {
        const code = (error as { code?: string }).code === "conflict" ? 409 : 400;
        throw new HttpError(code, code === 409 ? "conflict" : "invalid", (error as Error).message);
      }
      if (d === "preview") {
        if (!project(b).repo.path) return [200, { files: [], total: 0, tierChanges: 0, looser: 0, reason: `Project ${b} has no local git checkout (repo.path) to read.` }];
        const after = { ...pol, codeAreas: planned };
        const files = (MOCK_TRACKED[b] ?? []).flatMap((file) => {
          const from = governingTier(pol, file);
          const to = governingTier(after, file);
          if (from.areaId === to.areaId && from.tier === to.tier) return [];
          const direction = from.tier === to.tier ? {} : { direction: RANK[to.tier] < RANK[from.tier] ? "looser" : "tighter" };
          return [{ path: file, from, to, ...direction }];
        });
        const moved = files.filter((file) => "direction" in file);
        return [200, { files, total: files.length, tierChanges: moved.length, looser: moved.filter((file) => file.direction === "looser").length }];
      }
      pol.codeAreas = planned;
      const action = change.action === "delete" ? "policy.area-removed" : change.action === "edit" ? "policy.area-updated" : "policy.area-added";
      log({ actor: OWNER, projectId: b, action, subject: change.id, detail: change.id, ref: { type: "project", id: b } });
      return [200, { policy: pol }];
    }

    // The owner replaces a code area's paths.
    if (a === "projects" && b && c === "areas" && d && e === "paths" && parts.length === 5 && method === "POST") {
      project(b);
      const pol = policy(b);
      const area = pol.codeAreas.find((x) => x.id === d);
      if (!area) throw new HttpError(400, "invalid", `No code area “${d}” in the policy.`);
      const raw = (body as { paths?: unknown } | undefined)?.paths;
      const paths = Array.isArray(raw) ? raw.map((x) => (typeof x === "string" ? x.trim() : "")) : [];
      if (paths.length === 0 || paths.some((x) => x === "" || x.startsWith("/") || x.split("/").includes(".."))) {
        throw new HttpError(400, "invalid", "The area needs paths inside the repository.");
      }
      area.paths = paths;
      log({ actor: OWNER, projectId: b, action: "policy.area-updated", subject: area.id, detail: `${area.name}: ${paths.join(", ")}`, ref: { type: "project", id: b } });
      return [200, { policy: pol }];
    }

    // The owner sets a code area's tier: a tier item proposed and accepted by the owner in one step.
    if (a === "projects" && b && c === "areas" && d && e === "tier" && parts.length === 5 && method === "POST") {
      project(b);
      const pol = policy(b);
      const input = (body ?? {}) as { to?: unknown; note?: unknown };
      if (![0, 1, 2, 3].includes(input.to as number)) throw new HttpError(400, "invalid", "A tier must be 0, 1, 2 or 3.");
      const to = input.to as Policy["codeAreas"][number]["tierInEffect"];
      const area = pol.codeAreas.find((x) => x.id === d);
      if (!area) throw new HttpError(400, "invalid", `No code area “${d}” in the policy.`);
      const from = area.tierInEffect;
      if (from === to) return [200, { policy: pol }];
      const note = typeof input.note === "string" && input.note.trim() ? input.note.trim() : undefined;
      const tierItem: QueueItem = {
        id: `q-mock-${rand()}`,
        projectId: b,
        kind: "tier",
        title: `${area.name}: tier ${from} to ${to}`,
        body: note ?? "Set by the owner on the Edit project page.",
        anchor: { date: now().slice(0, 10) },
        evidence: [],
        payload: { target: { type: "code", areaId: area.id }, from, to },
        status: "accepted",
        tier: 3,
        areaId: area.id,
        proposedBy: OWNER,
        createdAt: now(),
        decision: note ? { by: OWNER, at: now(), edited: false, mode: "human-web", note } : { by: OWNER, at: now(), edited: false, mode: "human-web" },
      };
      state.queue.unshift(tierItem);
      area.tierInEffect = to;
      if (area.proposedTier === to) {
        delete area.proposedTier;
        delete area.proposedEvidence;
      }
      pol.updatedAt = now();
      const strictness = { 0: 4, 3: 3, 2: 2, 1: 1 } as const;
      const ref = { type: "item" as const, id: tierItem.id };
      log({ actor: OWNER, projectId: b, action: "item.proposed", subject: tierItem.id, detail: `tier: ${tierItem.title}`, ref });
      log({ actor: OWNER, projectId: b, action: "item.accepted", subject: tierItem.id, detail: tierItem.title, ref });
      log({ actor: OWNER, projectId: b, action: strictness[to] < strictness[from] ? "policy.loosened" : "policy.tier-changed", subject: `code:${area.id}`, detail: `tier ${from} to ${to}`, ref });
      return [200, { policy: pol }];
    }

    if (method === "GET" && a === "projects" && b && c === "metrics" && !d) {
      project(b);
      const raw = q.get("days") || "30";
      if (!["7", "30", "90", "all"].includes(raw)) throw new HttpError(400, "invalid", "days: must be 7, 30, 90 or all.");
      const work = state.work
        .filter((w) => w.projectId === b && (w.status === "done" || w.status === "dropped"))
        .map((item) => ({
          item,
          ...(state.specs[item.id] ? { spec: state.specs[item.id] } : {}),
          ...(state.changes[item.id] ? { change: state.changes[item.id] } : {}),
        }));
      const records = {
        work,
        queue: state.queue.filter((i) => i.projectId === b),
        jobs: state.jobs.filter((j) => j.projectId === b),
        activity: state.activity.filter((x) => x.projectId === b),
        areas: policy(b).codeAreas,
      };
      return [200, computeMetrics(records, raw === "all" ? "all" : (Number(raw) as 7 | 30 | 90), new Date())];
    }

    if (a === "projects" && b && c === "work") {
      project(b);
      if (!d && method === "GET") {
        const status = q.get("status");
        const items = state.work
          .filter((w) => w.projectId === b && (!status || w.status === status))
          .sort((x, y) => y.createdAt.localeCompare(x.createdAt));
        return [200, { items }];
      }
      if (!d && method === "POST") {
        const input = (body ?? {}) as { title?: string; intent?: string };
        if (!input.title?.trim() || !input.intent?.trim()) throw new HttpError(400, "invalid", "A title and an intent are needed.");
        const w: WorkItem = {
          id: `w-mock-${rand()}`,
          projectId: b,
          title: input.title.trim(),
          intent: input.intent.trim(),
          source: { type: "manual" },
          status: "new",
          createdAt: now(),
          createdBy: OWNER,
          updatedAt: now(),
        };
        state.work.unshift(w);
        log({ actor: OWNER, projectId: b, action: "work.created", subject: w.id, detail: w.title, ref: { type: "work", id: w.id } });
        return [201, { item: w }];
      }
      if (d === "shape-first-read" && !e && method === "POST") {
        const input = (body ?? {}) as { workItemIds?: string[]; budgetUsd?: number };
        if (!input.workItemIds?.length) throw new HttpError(400, "invalid", "List the work items to shape.");
        // Like a project with one slot: the first starts, the others wait.
        const [first, ...rest] = input.workItemIds;
        const started = [startJob(b, "shape", input.budgetUsd, { workItemId: first })];
        return [202, { started, waiting: rest }];
      }
      if (d) {
        const w = workItem(b, d);
        if (!e && method === "GET") {
          const specItem = w.specItemId ? state.queue.find((i) => i.projectId === b && i.id === w.specItemId) : undefined;
          const changeItem = w.changeItemId ? state.queue.find((i) => i.projectId === b && i.id === w.changeItemId) : undefined;
          const jobs = state.jobs
            .filter((j) => j.projectId === b && j.params?.workItemId === w.id)
            .sort((x, y) => x.createdAt.localeCompare(y.createdAt));
          return [200, { item: w, spec: state.specs[w.id], specItem, changeItem, change: state.changes[w.id], jobs, incidentReview: state.incidentReviews[w.id] }];
        }
        if (e === "incident" && method === "POST") {
          // A rough stand-in: the real rules (who answered each why, what accepting creates) live in the core.
          const step = parts[5];
          const review = state.incidentReviews[w.id] ?? { projectId: b, workItemId: w.id, state: "waiting" as const, summary: "", whys: [], factors: [], actions: [], limitation: "", startedAt: now(), startedBy: OWNER };
          const input = (body ?? {}) as { summary?: string; factors?: string[]; reason?: string };
          if (step === "start") w.status = "incident-review";
          if (step === "edit") Object.assign(review, { state: "draft", summary: input.summary ?? review.summary, factors: input.factors ?? review.factors, edited: { by: OWNER, at: now() } });
          if (step === "skip" && !input.reason?.trim()) throw new HttpError(400, "invalid", "Say why the incident review is skipped.");
          if (step === "accept" || step === "skip") {
            Object.assign(review, { state: step === "accept" ? "accepted" : "skipped", decision: { by: OWNER, at: now(), outcome: step === "accept" ? "accepted" : "skipped", ...(input.reason ? { reason: input.reason } : {}) } });
            w.status = "done";
          }
          state.incidentReviews[w.id] = review;
          return [200, { review }];
        }
        if (e === "diff" && method === "GET") {
          const change = state.changes[w.id];
          if (!change) throw notFound(`A change for work item “${w.id}”`);
          const diff = state.diffs[w.id] ?? (change.itemId ? state.diffs[change.itemId] : undefined);
          return [200, diff === undefined ? { diff: "", truncated: false, available: false } : { diff, truncated: false, available: true }];
        }
        if (e === "failed-build" && method === "DELETE") {
          if (!w.failedBuild) throw new HttpError(409, "conflict", "This work item has no failed build to remove.");
          delete w.failedBuild;
          return [200, { item: w }];
        }
        if (e === "drop" && method === "POST") {
          const reason = ((body ?? {}) as { reason?: string }).reason?.trim();
          if (!reason) throw new HttpError(400, "invalid", "A reason is needed to drop a work item.");
          if (w.status === "done") throw new HttpError(409, "conflict", "A finished work item can't be dropped.");
          if (w.status === "dropped") throw new HttpError(409, "conflict", "This work item is already dropped.");
          const pendingSpec = state.queue.find((i) => i.projectId === b && i.id === w.specItemId && i.status === "pending");
          if (pendingSpec) {
            pendingSpec.status = "rejected";
            pendingSpec.decision = { by: OWNER, at: now(), edited: false, mode: "human-web", note: "work item dropped" };
          }
          // Any running task of this work item: the build, or a later task of its change.
          const runningBuild = state.jobs.find(
            (j) => j.projectId === b && j.type !== "shape" && j.params?.workItemId === w.id && (j.status === "queued" || j.status === "running"),
          );
          if (runningBuild) {
            runningBuild.status = "cancelled";
            runningBuild.finishedAt = now();
            runningBuild.log.push({ at: now(), message: "Cancelled: the work item was dropped." });
          }
          const pendingChange = state.queue.find((i) => i.projectId === b && i.id === w.changeItemId && i.status === "pending");
          if (pendingChange) {
            pendingChange.status = "rejected";
            pendingChange.decision = { by: OWNER, at: now(), edited: false, mode: "human-web", note: "work item dropped" };
            discardBranch(pendingChange.id);
          }
          // The branch goes, and the pull request is closed; the record of the change stays.
          const droppedChange = state.changes[w.id];
          if (droppedChange && droppedChange.next !== null) {
            droppedChange.next = null;
            delete droppedChange.held;
            discardBranch(undefined, w.id);
          }
          w.status = "dropped";
          w.dropReason = reason;
          w.updatedAt = now();
          log({ actor: OWNER, projectId: b, action: "work.dropped", subject: w.id, detail: reason, ref: { type: "work", id: w.id } });
          return [200, { item: w }];
        }
        if (e === "restore") {
          if (w.status !== "dropped") throw new HttpError(409, "conflict", `Work item ${w.id} is ${w.status}; only a dropped work item can be restored.`);
          const rejectedSpec = state.queue.find(
            (i) => i.projectId === b && i.id === w.specItemId && i.status === "rejected" && i.decision?.note === "work item dropped",
          );
          const target = rejectedSpec ? "spec-review" : state.specs[w.id] ? "ready" : "new";
          if (method === "GET") {
            const prUrl = state.changes[w.id]?.pr?.url;
            return [
              200,
              {
                status: target,
                pendingSpec: rejectedSpec !== undefined,
                ...(prUrl ? { prUrl } : {}),
                ...(w.source.type === "github-issue" ? { issueState: "closed" } : {}),
              },
            ];
          }
          if (method === "POST") {
            if (rejectedSpec) {
              rejectedSpec.status = "pending";
              delete rejectedSpec.decision;
            }
            w.status = target;
            delete w.dropReason;
            w.updatedAt = now();
            log({ actor: OWNER, projectId: b, action: "work.restored", subject: w.id, detail: `dropped -> ${target}`, ref: { type: "work", id: w.id } });
            return [200, { item: w }];
          }
        }
        if (e === "reshape" && method === "POST") {
          const input = (body ?? {}) as { instructions?: string; budgetUsd?: number };
          const instructions = input.instructions?.trim();
          if (!instructions) throw new HttpError(400, "invalid", "Say what the new spec should do differently.");
          if (w.status !== "ready") throw new HttpError(409, "conflict", `This work item is ${w.status}; only a ready work item can be reshaped.`);
          setWorkStatus(w, "new", OWNER);
          let job: Job;
          try {
            job = startJob(b, "shape", input.budgetUsd, { workItemId: w.id, reshape: instructions });
          } catch (error) {
            setWorkStatus(w, "ready", OWNER);
            throw error;
          }
          w.specNeedsOwner = true;
          log({ actor: OWNER, projectId: b, action: "work.reshaped", subject: w.id, detail: instructions, ref: { type: "work", id: w.id } });
          return [202, { item: w, job }];
        }
        if (e === "reread" && method === "POST") {
          if (w.source.type !== "github-issue") throw new HttpError(400, "invalid", "This work item did not come from a GitHub issue.");
          if (w.status === "done" || w.status === "dropped") throw new HttpError(409, "conflict", `This work item is ${w.status}; its issue is not read again.`);
          const before = { title: w.title, intent: w.intent, labels: [...w.source.labels] };
          // Pretend the issue was edited once on GitHub: the first reread finds new text, later ones nothing.
          const after = reread.has(w.id) ? before : { ...before, intent: `${w.intent}\n\nEdited on GitHub: also cover the empty case.`.trim() };
          reread.add(w.id);
          const changed = after.intent !== before.intent;
          if (changed) {
            w.intent = after.intent;
            w.updatedAt = now();
          }
          log({ actor: OWNER, projectId: b, action: "work.issue-reread", subject: w.id, detail: changed ? "text changed" : "nothing changed", ref: { type: "work", id: w.id } });
          return [200, { item: w, before, after, changed, textChanged: changed, canShape: w.status === "new", excludedLabels: [] }];
        }
      }
    }

    if (a === "queue" && !b && method === "GET") {
      const status = q.get("status");
      const projectId = q.get("projectId");
      const kind = q.get("kind");
      const items = state.queue
        .filter((i) => (!status || i.status === status) && (!projectId || i.projectId === projectId) && (!kind || i.kind === kind))
        .sort((x, y) => y.createdAt.localeCompare(x.createdAt));
      return [200, { items }];
    }

    if (a === "projects" && b && c === "queue" && d) {
      const i = item(b, d);
      if (method === "GET" && !e) return [200, { item: i, permission: permission(i) }];
      if (method === "GET" && e === "diff") {
        if (i.kind !== "change") throw new HttpError(400, "invalid", "Only a change item has a diff.");
        const diff = state.diffs[i.id] ?? state.diffs[(i.payload as ChangePayload | undefined)?.workItemId ?? ""];
        return [200, diff === undefined ? { diff: "", truncated: false, available: false } : { diff, truncated: false, available: true }];
      }
      if (method === "POST" && e === "decision") return [200, { item: decide(i, body as DecideInput) }];
      if (method === "POST" && e === "questions" && parts[5] !== undefined && !parts[6]) {
        return [200, { item: settleQuestion(i, Number(parts[5]), body as SettleQuestionInput) }];
      }
      if (method === "POST" && e === "assumptions" && parts[5] !== undefined && !parts[6]) {
        return [200, { item: settleAssumption(i, Number(parts[5]), body as SettleAssumptionInput) }];
      }
      if (method === "POST" && e === "redraft") return [202, redraft(i, (body ?? {}) as { budgetUsd?: number })];
      if (method === "POST" && e === "resolve-conflicts") {
        const result = resolveConflicts(i);
        return [result.job ? 202 : 200, result];
      }
    }

    if (a === "projects" && b && c === "memory" && d && e && (method === "PATCH" || method === "DELETE")) {
      project(b);
      const list = state.memory[b] ?? [];
      const entry = list.find((m) => m.kind === d && m.id === e);
      if (!entry) throw notFound("That memory entry");
      if (method === "PATCH") {
        const input = (body ?? {}) as { title?: string; body?: string };
        if (input.title !== undefined && !input.title.trim()) throw new HttpError(400, "invalid", "The title can't be empty.");
        if (input.title !== undefined) entry.title = input.title.trim();
        if (input.body !== undefined) entry.body = input.body.trimEnd();
        entry.acceptance = { by: OWNER, at: now(), mode: "human-web", edited: true };
        entry.updatedAt = now();
        log({ actor: OWNER, projectId: b, action: "memory.updated", subject: entry.id, detail: entry.title, ref: { type: "memory", id: entry.id, kind: entry.kind } });
        return [200, { entry }];
      }
      const reason = ((body ?? {}) as { reason?: string }).reason?.trim();
      if (!reason) throw new HttpError(400, "invalid", "A reason is needed to retire an entry.");
      state.memory[b] = list.filter((m) => m !== entry);
      log({ actor: OWNER, projectId: b, action: "memory.retired", subject: entry.id, detail: reason, ref: { type: "memory", id: entry.id, kind: entry.kind } });
      if (entry.acceptance.mode === "auto") {
        const k = state.policies[b]!.knowledgeAreas.find((x) => x.kind === entry.kind);
        if (k && k.tierInEffect < 3) {
          k.tierInEffect = (k.tierInEffect + 1) as 2 | 3;
          log({ actor: { kind: "system", id: "policy", via: "job" }, projectId: b, action: "policy.tightened", subject: entry.kind, detail: `An automatically accepted entry was retired: ${reason}` });
        }
      }
      return [204, undefined];
    }

    if (a === "projects" && b && c === "memory" && method === "GET") {
      project(b);
      const all = state.memory[b] ?? [];
      if (!d) {
        const kind = q.get("kind");
        const areaId = q.get("areaId");
        const text = (q.get("q") ?? "").toLowerCase();
        const entries = all.filter(
          (m) =>
            (!kind || m.kind === kind) &&
            (!areaId || m.areaId === areaId) &&
            (!text || m.title.toLowerCase().includes(text) || m.body.toLowerCase().includes(text)),
        );
        return [200, { entries }];
      }
      const entry = all.find((m) => m.kind === d && m.id === e);
      if (!entry) throw notFound("That memory entry");
      return [200, { entry }];
    }

    if (a === "jobs" && !b && method === "GET") {
      const projectId = q.get("projectId");
      return [200, { jobs: state.jobs.filter((j) => !projectId || j.projectId === projectId) }];
    }

    if (a === "projects" && b && c === "chat" && d === "cancel" && method === "POST") {
      project(b);
      const turn = chatTurns.find((t) => t.projectId === b && t.status === "running");
      if (!turn) throw new HttpError(409, "conflict", "No chat turn is running in this project.");
      Object.assign(turn, { status: "cancelled", error: "Cancelled by the owner.", spentUsd: 0.01, finishedAt: now() });
      delete turn.reply;
      return [200, { turn }];
    }

    if (a === "projects" && b && c === "chat" && !d) {
      project(b);
      if (method === "POST") {
        const input = (body ?? {}) as { message?: unknown; budgetUsd?: unknown; conversationId?: unknown };
        if (typeof input.message !== "string" || !input.message.trim()) throw new HttpError(400, "invalid", "Write a message.");
        if (input.budgetUsd !== undefined) throw new HttpError(400, "invalid", "A chat turn takes no budget.");
        if (chatTurns.some((t) => t.projectId === b && t.status === "running")) {
          throw new HttpError(409, "conflict", "The agent is still answering the last message. Wait for the reply, or cancel it.");
        }
        if (input.conversationId !== undefined && (typeof input.conversationId !== "string" || !listChat(b).some((t) => t.conversationId === input.conversationId))) {
          throw new HttpError(404, "not_found", `No conversation "${String(input.conversationId)}" in this project's chat.`);
        }
        const id = `chat-mock-${rand()}`;
        const turn: ChatTurn = { id, projectId: b, conversationId: (input.conversationId as string | undefined) ?? id, message: input.message.trim(), status: "running", spentUsd: 0, createdAt: now() };
        chatTurns.push(turn);
        return [200, simulateChat(turn)];
      }
      return [200, { turns: listChat(b) }];
    }

    if (a === "projects" && b && c === "jobs" && !d && method === "POST") {
      const input = (body ?? {}) as { type?: JobType; budgetUsd?: number; params?: Record<string, unknown> };
      return [202, { job: startJob(b, input.type as JobType, input.budgetUsd, input.params) }];
    }

    if (a === "jobs" && b) {
      const j = job(b);
      if (method === "GET" && !c) {
        const items = j.itemIds.flatMap((id) => {
          const i = state.queue.find((x) => x.projectId === j.projectId && x.id === id);
          return i ? [{ id: i.id, title: i.title, kind: i.kind, status: i.status }] : [];
        });
        return [200, { job: j, items }];
      }
      if (method === "GET" && c === "outputs" && d) {
        const output = j.outputs?.[Number(d)];
        if (!output) throw notFound(`Output ${d} of job “${j.id}”`);
        return [200, new MockText(`$ ${output.command}\n${"console noise\n".repeat(40)} FAIL  src/search/isbn.test.ts\nAssertionError: expected [] to have a length of 1\n`, output.file)];
      }
      if (method === "GET" && c === "transcript") {
        const offset = Math.max(0, Number(q.get("offset") ?? 0) || 0);
        const limit = Math.min(500, Math.max(1, Number(q.get("limit") ?? 200) || 200));
        return [200, { transcript: mockTranscript(j, offset, limit) }];
      }
      if (method === "POST" && c === "cancel") {
        if (j.status !== "queued" && j.status !== "running") throw new HttpError(409, "conflict", "This job is not running.");
        j.status = "cancelled";
        j.finishedAt = now();
        j.log.push({ at: now(), message: "Cancelled by the owner." });
        if (j.type === "build") {
          // A build that ends without a change: the branch is removed and the work item is ready again.
          const w = state.work.find((x) => x.projectId === j.projectId && x.id === j.params?.workItemId);
          if (w && w.status === "building") setWorkStatus(w, "ready", OWNER);
        }
        // A cancelled task of a change leaves the change as it is, held, so the task can be started again.
        if (CHAIN.includes(j.type)) {
          j.error = "The task was cancelled by the owner.";
          settle(j);
        }
        log({ actor: OWNER, projectId: j.projectId, action: "job.cancelled", subject: j.id, ref: { type: "job", id: j.id } });
        return [200, { job: j }];
      }
      if (method === "POST" && c === "cancel-chain") {
        if (j.chain?.state !== "pending" && j.chain?.state !== "due") throw new HttpError(409, "conflict", "This job has no pending policy pass.");
        j.chain = { ...j.chain, state: "cancelled" };
        log({ actor: OWNER, projectId: j.projectId, action: "automation.cancelled", subject: j.id, ref: { type: "job", id: j.id } });
        return [200, { job: j }];
      }
    }

    if (a === "activity" && !b && method === "GET") {
      const projectId = q.get("projectId");
      const limit = Number(q.get("limit")) || 50;
      const offset = Math.max(0, Math.floor(Number(q.get("offset")) || 0));
      const matching = state.activity.filter((x) => !projectId || x.projectId === projectId);
      return [200, { activity: matching.slice(offset, offset + limit) }];
    }

    throw notFound(`${method} ${url.pathname}`);
  };
}

function readBody(req: IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    let data = "";
    req.on("data", (chunk) => (data += chunk));
    req.on("end", () => {
      if (!data) return resolve(undefined);
      try {
        resolve(JSON.parse(data));
      } catch {
        reject(new HttpError(400, "invalid", "The request body is not valid JSON."));
      }
    });
    req.on("error", reject);
  });
}

/** A kept command output, served as a text file as the server does. */
class MockText {
  constructor(
    readonly text: string,
    readonly file: string,
  ) {}
}

/** The answer to a chat message: a turn's events, which the handler writes as server-sent events. */
class MockStream {
  constructor(public readonly listen: (listener: (event: ChatEvent) => void) => void) {}
}

/** A 1x1 grey PNG, served for every screenshot the mock lists. */
const MOCK_PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mN4+PDhfwAJBQPYyTrCVwAAAABJRU5ErkJggg==";

/** Set by a page opened with `?mockStage=`, so that page's API calls answer from that stage. */
const STAGE_COOKIE = "shipyard-mock-stage";

/**
 * Put first in the page's head in mock mode. With `?mockStage=<stage>` it keeps the stage in a
 * cookie for the API, freezes the clock at the stage's time, turns off animations and the caret,
 * and outlines what `?mockHighlight=<CSS selector>` names. Without it, it forgets the stage.
 */
export function mockHead(): string {
  const script = `(() => {
  const nows = ${JSON.stringify(STAGE_NOW)};
  const query = new URLSearchParams(location.search);
  const stage = query.get("mockStage");
  if (!stage || !Object.hasOwn(nows, stage)) {
    document.cookie = "${STAGE_COOKIE}=; path=/; max-age=0";
    return;
  }
  document.cookie = "${STAGE_COOKIE}=" + stage + "; path=/; samesite=strict";
  const fixed = Date.parse(nows[stage]);
  window.Date = class extends Date {
    constructor(...args) {
      if (args.length === 0) super(fixed);
      else super(...args);
    }
    static now() {
      return fixed;
    }
  };
  document.documentElement.classList.add("mock-shot");
  const highlight = query.get("mockHighlight");
  if (highlight && !/[{}<]/.test(highlight)) {
    const style = document.createElement("style");
    style.textContent = highlight + " { outline: 3px solid #c2410c !important; outline-offset: 2px; }";
    document.head.append(style);
  }
})();`;
  // The chat button is fixed to the window's corner, so it would land on top of a clipped picture.
  const style = [
    ".mock-shot *, .mock-shot *::before, .mock-shot *::after { animation: none !important; transition: none !important; caret-color: transparent !important; scroll-behavior: auto !important; }",
    ".mock-shot .chat-toggle { display: none !important; }",
  ].join("\n");
  return `<style>${style}</style><script>${script}</script>`;
}

function withMockHead(html: string): string {
  return html.includes(STAGE_COOKIE) ? html : html.replace("<head>", `<head>${mockHead()}`);
}

export function mockApi(): Plugin {
  const route = createApi(seed(process.env.SHIPYARD_MOCK_EMPTY === "1"));
  const stageRoutes = new Map<Stage, ReturnType<typeof createApi>>();
  const stageOf = (req: IncomingMessage): Stage | undefined => {
    const stage = new RegExp(`(?:^|;\\s*)${STAGE_COOKIE}=([a-z-]+)`).exec(req.headers.cookie ?? "")?.[1];
    return isStage(stage) ? stage : undefined;
  };
  const routeOf = (stage: Stage | undefined) => {
    if (!stage) return route;
    let stageRoute = stageRoutes.get(stage);
    if (!stageRoute) {
      stageRoute = createApi(firstProjectState(stage), { now: STAGE_NOW[stage], signedIn: true });
      stageRoutes.set(stage, stageRoute);
    }
    return stageRoute;
  };

  const handler: Connect.NextHandleFunction = (req: IncomingMessage, res: ServerResponse, next) => {
    if (!req.url || !req.url.startsWith("/api")) return next();
    const stage = stageOf(req);
    const send = (status: number, body: unknown) => {
      res.statusCode = status;
      if (body === undefined) return void res.end();
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify(body));
    };
    void (async () => {
      try {
        if (req.headers.authorization !== `Bearer ${MOCK_TOKEN}`) {
          throw new HttpError(401, "unauthorized", "The owner token is missing or wrong.");
        }
        // A kept screenshot, with the headers the server sends: the same 1x1 PNG for every one the
        // mock lists, or at a `?mockStage=` stage a drawing of the invented app.
        if (req.method === "GET" && /^\/api\/projects\/[^/]+\/work\/[^/]+\/proof\/[^/]+\/[^/]+$/.test(req.url!.split("?")[0]!)) {
          res.statusCode = 200;
          res.setHeader("Content-Type", stage ? "image/svg+xml" : "image/png");
          res.setHeader("X-Content-Type-Options", "nosniff");
          return void res.end(stage ? PROOF_SVG : Buffer.from(MOCK_PNG, "base64"));
        }
        const body = req.method === "POST" || req.method === "PUT" || req.method === "PATCH" || req.method === "DELETE" ? await readBody(req) : undefined;
        const [status, result] = routeOf(stage)(req.method ?? "GET", new URL(req.url!, "http://mock"), body);
        if (result instanceof MockText) {
          res.statusCode = 200;
          res.setHeader("Content-Type", "text/plain; charset=utf-8");
          res.setHeader("Content-Disposition", `attachment; filename="${result.file}"`);
          return void res.end(result.text);
        }
        if (result instanceof MockStream) {
          // A chat turn: server-sent events until it is done. Closing the page only stops the writing.
          res.statusCode = 200;
          res.setHeader("Content-Type", "text/event-stream");
          res.setHeader("Cache-Control", "no-cache");
          return result.listen((event) => {
            if (res.destroyed || res.writableEnded) return;
            res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
            if (event.type === "done") res.end();
          });
        }
        send(status, result);
      } catch (e) {
        if (e instanceof HttpError) send(e.status, { error: { code: e.code, message: e.message } });
        else send(500, { error: { code: "invalid", message: e instanceof Error ? e.message : String(e) } });
      }
    })();
  };

  return {
    name: "shipyard-mock-api",
    configureServer(server) {
      server.middlewares.use(handler);
      server.config.logger.info(`\n  Mock API on. Open with ?token=${MOCK_TOKEN}\n`);
    },
    configurePreviewServer(server) {
      server.middlewares.use(handler);
      // Preview serves the build, which transformIndexHtml never saw: add the mock's head to its page.
      const indexFile = path.resolve(server.config.root, server.config.build.outDir, "index.html");
      server.middlewares.use((req, res, next) => {
        const pathname = (req.url ?? "/").split("?")[0]!;
        const page = pathname === "/index.html" || (!pathname.startsWith("/api") && path.extname(pathname) === "");
        if (req.method !== "GET" || !page || !(req.headers.accept ?? "").includes("text/html")) return next();
        res.setHeader("Content-Type", "text/html; charset=utf-8");
        res.end(withMockHead(readFileSync(indexFile, "utf8")));
      });
    },
    transformIndexHtml: withMockHead,
  };
}
