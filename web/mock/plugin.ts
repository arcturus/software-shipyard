/**
 * A small in-memory stand-in for the shipyard HTTP API, for developing the web
 * app without the server. Loaded only when SHIPYARD_MOCK=1 (see
 * vite.config.ts); never part of the production build.
 *
 *   npm run dev:mock        dev server with the mock
 *   npm run preview:mock    the built app with the mock
 *
 * Owner token: "mock-token". Set SHIPYARD_MOCK_EMPTY=1 to start with no data.
 * It follows docs/contract.md closely enough to exercise the UI; the real
 * rules live in src/core.
 */
import type { IncomingMessage, ServerResponse } from "node:http";
import type { Connect, Plugin } from "vite";
import type {
  Activity,
  Actor,
  AreaPayload,
  BudgetPayload,
  ChangePayload,
  ChangedFile,
  CreateProjectInput,
  DecideInput,
  ErrorCode,
  Job,
  JobType,
  MemoryEntry,
  MemoryKind,
  Permission,
  Policy,
  Project,
  QueueItem,
  SpecPayload,
  TierPayload,
  UpdateProjectInput,
  WorkItem,
} from "../../src/core/types";
import { seed, type MockState } from "./fixtures.ts";

export const MOCK_TOKEN = "mock-token";
const OWNER: Actor = { kind: "human", id: "owner", via: "web" };
const MEMORY_KINDS: MemoryKind[] = ["system-map", "decision", "incident", "hotspot", "open-question"];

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

function createApi(state: MockState) {
  const now = () => new Date().toISOString();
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

  const JOB_TYPES: JobType[] = ["relearn-map", "relearn-policy", "intake", "shape", "build"];

  /** Removes a build's pretend worktree and branch: its diff can no longer be shown. */
  const discardBranch = (changeItemId: string | undefined) => {
    if (changeItemId) delete state.diffs[changeItemId];
  };

  function startJob(projectId: string, type: JobType, budgetUsd: number | undefined, params?: Record<string, unknown>): Job {
    const p = project(projectId);
    if (!JOB_TYPES.includes(type)) throw new HttpError(400, "invalid", "Unknown job type.");
    const free = type === "intake";
    if (!free && !(typeof budgetUsd === "number" && budgetUsd > 0)) throw new HttpError(400, "invalid", "The budget must be above zero.");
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
    const created: Job = {
      id: `job-mock-${rand()}`,
      projectId,
      type,
      status: "queued",
      budgetUsd: free ? 0 : (budgetUsd as number),
      spentUsd: 0,
      worker: free ? "none" : "fake",
      startedBy: OWNER,
      createdAt: now(),
      itemIds: [],
      log: [{ at: now(), message: "Job queued." }],
    };
    if (params) created.params = params;
    state.jobs.unshift(created);
    log({ actor: OWNER, projectId, action: "job.started", subject: created.id, ref: { type: "job", id: created.id } });
    if (type === "intake") simulateIntake(created);
    else if (type === "shape") simulateShape(created);
    else if (type === "build") simulateBuild(created);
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

  function simulateIntake(j: Job) {
    const actor: Actor = { kind: "system", id: "intake", via: "job", jobId: j.id };
    later(j, 300, () => ((j.status = "running"), (j.startedAt = now())));
    later(j, 900, () => {
      const p = project(j.projectId);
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
      finish(j, `Created ${created} work ${created === 1 ? "item" : "items"}. Skipped ${skipped} for a label. ${known} already known.`);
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
      };
      const rejected = state.queue.find((i) => i.projectId === j.projectId && i.id === w.changeItemId && i.status === "rejected");
      const change: QueueItem = {
        id: `q-mock-${rand()}`,
        projectId: j.projectId,
        kind: "change",
        title: w.title,
        body: [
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
        ].join("\n"),
        anchor: { commit: payload.baseCommit, date: now() },
        evidence: [],
        payload,
        status: "pending",
        tier: governing,
        proposedBy: actor,
        jobId: j.id,
        createdAt: now(),
      };
      state.queue.unshift(change);
      state.diffs[change.id] = [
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
      j.itemIds.push(change.id);
      j.spentUsd = 1.74;
      w.changeItemId = change.id;
      setWorkStatus(w, "change-review", actor);
      say(`Checks passed. Proposed the change. Governing tier ${governing}.`);
      if (governing === 1) {
        // Tier 1: accepted, and so merged, without waiting.
        merge(change, w, { kind: "system", id: "auto-accept", via: "job" }, "auto");
      }
      finish(j, governing === 1 ? "Built the change; it touched only tier 1 areas and the checks passed, so it was merged." : "Built the change and proposed it for review.");
    });
  }

  function merge(i: QueueItem, w: WorkItem, by: Actor, mode: NonNullable<QueueItem["decision"]>["mode"]) {
    w.mergeCommit = "f60718293a4b5c6d7e8f90123456789ab0c1d2e3";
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
        discardBranch(i.id);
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
        if (p && typeof p.budgetUsd === "number") startJob(i.projectId, p.type, p.budgetUsd);
      } else if (i.kind === "spec") {
        const p = i.payload as SpecPayload;
        const w = workItem(i.projectId, p.workItemId);
        if (w.status !== "spec-review") throw new HttpError(409, "conflict", "This work item is not waiting for a spec review.");
        state.specs[w.id] = {
          ...p,
          body: i.body,
          anchor: i.anchor,
          acceptance: { by: OWNER, at: now(), edited },
          source: i.jobId ? { itemId: i.id, jobId: i.jobId } : { itemId: i.id },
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
    log({ actor: OWNER, projectId: i.projectId, action: `item.${i.status}`, subject: i.id, detail: i.title, ref: { type: "item", id: i.id } });
    return i;
  }

  /** Returns [status, body]. */
  return function route(method: string, url: URL, body: unknown): [number, unknown] {
    const parts = url.pathname.replace(/^\/api\/?/, "").split("/").filter(Boolean).map(decodeURIComponent);
    const q = url.searchParams;
    const [a, b, c, d, e] = parts;

    if (method === "GET" && a === "me" && !b) return [200, { actor: OWNER }];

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
      for (const key of ["name", "description", "owner", "people", "repo", "signals", "build"] as const) {
        if (input[key] !== undefined && JSON.stringify(input[key]) !== JSON.stringify(p[key] ?? "")) {
          (p as unknown as Record<string, unknown>)[key] = input[key];
          changed.push(key);
        }
      }
      if (p.description === "") delete p.description;
      if (input.mode && (input.mode.access ?? p.mode.access) !== p.mode.access) changed.push("mode.access");
      if (input.mode && (input.mode.storage ?? p.mode.storage) !== p.mode.storage) changed.push("mode.storage");
      if (input.mode) p.mode = { ...p.mode, ...input.mode };
      log({ actor: OWNER, projectId: b, action: "project.updated", subject: b, detail: changed.join(", ") || "no changes", ref: { type: "project", id: b } });
      return [200, { project: p }];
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
      if (d) {
        const w = workItem(b, d);
        if (!e && method === "GET") {
          const specItem = w.specItemId ? state.queue.find((i) => i.projectId === b && i.id === w.specItemId) : undefined;
          const changeItem = w.changeItemId ? state.queue.find((i) => i.projectId === b && i.id === w.changeItemId) : undefined;
          return [200, { item: w, spec: state.specs[w.id], specItem, changeItem }];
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
          const runningBuild = state.jobs.find(
            (j) => j.projectId === b && j.type === "build" && j.params?.workItemId === w.id && (j.status === "queued" || j.status === "running"),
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
          w.status = "dropped";
          w.dropReason = reason;
          w.updatedAt = now();
          log({ actor: OWNER, projectId: b, action: "work.dropped", subject: w.id, detail: reason, ref: { type: "work", id: w.id } });
          return [200, { item: w }];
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
        const diff = state.diffs[i.id];
        return [200, diff === undefined ? { diff: "", truncated: false, available: false } : { diff, truncated: false, available: true }];
      }
      if (method === "POST" && e === "decision") return [200, { item: decide(i, body as DecideInput) }];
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
        log({ actor: OWNER, projectId: j.projectId, action: "job.cancelled", subject: j.id, ref: { type: "job", id: j.id } });
        return [200, { job: j }];
      }
    }

    if (a === "activity" && !b && method === "GET") {
      const projectId = q.get("projectId");
      const limit = Number(q.get("limit")) || 50;
      return [200, { activity: state.activity.filter((x) => !projectId || x.projectId === projectId).slice(0, limit) }];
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

export function mockApi(): Plugin {
  const route = createApi(seed(process.env.SHIPYARD_MOCK_EMPTY === "1"));

  const handler: Connect.NextHandleFunction = (req: IncomingMessage, res: ServerResponse, next) => {
    if (!req.url || !req.url.startsWith("/api")) return next();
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
        const body = req.method === "POST" || req.method === "PATCH" || req.method === "DELETE" ? await readBody(req) : undefined;
        const [status, result] = route(req.method ?? "GET", new URL(req.url!, "http://mock"), body);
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
    },
  };
}
