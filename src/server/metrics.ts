import {
  bugWeight,
  roundsUsed,
  type Activity,
  type CiWatch,
  type CodeArea,
  type Job,
  type QueueItem,
  type ShipyardCore,
  type Tier,
  type TierReasonCode,
  type WorkChange,
  type WorkItem,
  type WorkSpec,
} from "../core/types.js";

/**
 * Flow metrics of one project, computed from the records in the yard each time they are asked for.
 * Nothing is stored. A work item belongs to a period by the time it finished: the decision on its
 * change item for a merge, the `work.dropped` activity line for a drop. A record that lacks a field a
 * number needs is left out of that number, which then says how many items it covers (`of` / `total`).
 */

export type MetricsDays = 7 | 30 | 90 | "all";

/** A number covers `of` of the `total` items it is about; the rest lacked a field it needs. */
export interface Coverage {
  of: number;
  total: number;
}

export interface Headline {
  merged: number;
  dropped: number;
  /** Creation of the work item to the decision that merged its change. */
  timeToMergeMs: Coverage & { median: number | null; slowest: number | null };
  /** Per merged item: time its queue items were pending before a decision a person made. */
  waitingMs: Coverage & { median: number | null };
  /** Merged items where no person decided any of their queue items. `share` is of `of`. */
  untouched: Coverage & { count: number; share: number | null };
  decisionsPerMerged: Coverage & { average: number | null };
  /** `roundsUsed` of the merged change, with how many used at most 1, 2, or 3 and more. */
  rounds: Coverage & { median: number | null; oneOrNone: number; two: number; threeOrMore: number };
  /** Sum of `spentUsd` of the work item's jobs. */
  costUsd: Coverage & { median: number | null; sumUsd: number };
  /** Sum of `spentUsd` of the jobs of dropped work items. */
  spentNotMergedUsd: Coverage & { sumUsd: number };
}

/** `escalated-other`: the change is escalated but carries no `escalated` reason. */
export type ReasonRowCode = TierReasonCode | "escalated-other";

export interface ReasonRow {
  code: ReasonRowCode;
  /** Changes that carried the code, each counted once. */
  count: number;
  /** The three most recently finished work items with it. */
  recent: { id: string; title: string }[];
}

export interface WeekRow {
  /** Monday 00:00 UTC, as YYYY-MM-DD. */
  weekStart: string;
  merged: number;
  untouched: Coverage & { count: number };
  medianTimeToMergeMs: number | null;
  costUsd: Coverage & { sumUsd: number };
}

export interface ProjectMetrics {
  days: MetricsDays;
  /** Start of the period; null for all time. */
  from: string | null;
  to: string;
  /** True when no work item finished in the period. */
  empty: boolean;
  /** Finished work items left out of every period because their finish time is not recorded. */
  unplaced: number;
  headline: Headline;
  /** The previous period of equal length. Absent for all time. */
  previous?: Headline;
  /** Changes of the period's finished items, by tier reason, most frequent first. */
  reasons: Coverage & { rows: ReasonRow[] };
  /** Specs of the period's finished items that waited for the owner, and why. */
  specWaits: Coverage & { waited: number; openQuestions: number; aboveTier1: number };
  /** Send-backs of the period's finished changes, by reason. Review findings are failed agent reviews. */
  sendBacks: { reviewFindings: number; conflict: number; checks: number; githubChecks: number };
  /** Calendar weeks (Monday to Sunday, UTC) of the period, newest first, at most 13. */
  weeks: WeekRow[];
  /** The bug signal's count per code area for the period, highest first. Only areas with a bug. */
  bugsByArea: BugAreaRow[];
  /** The default-branch watch's merges of the period (by merge time). Empty without `automation.watchDefaultBranch`. */
  defaultBranch: DefaultBranchMetrics;
}

export interface DefaultBranchMetrics {
  /** Red on the default branch: watched merges with a red run, of the watched merges. `share` is `red / watched`. */
  watched: number;
  red: number;
  share: number | null;
  /**
   * Time back to green: from the first red run after a merge to the next watched merge whose runs all
   * passed. Covers the red merges that went green again (`of`), of all red merges (`total`).
   */
  timeBackToGreenMs: Coverage & { median: number | null };
}

/** Merged fixes of `bug` (1) and `incident` (2) issues whose change touched the area. */
export interface BugAreaRow {
  areaId: string;
  name: string;
  count: number;
  /** The area's tier in effect now; null when the area is no longer in the policy. */
  tier: Tier | null;
}

export interface WorkRecord {
  item: WorkItem;
  spec?: WorkSpec;
  change?: WorkChange;
}

export interface MetricsRecords {
  work: WorkRecord[];
  queue: QueueItem[];
  jobs: Job[];
  activity: Activity[];
  /** The policy's code areas, for the names and tiers of `bugsByArea`. */
  areas?: CodeArea[];
  /** The default-branch watch's records, for `defaultBranch`. */
  ciWatches?: CiWatch[];
}

const DAY_MS = 24 * 60 * 60 * 1000;
const MAX_WEEKS = 13;
const PERSON_MODES = new Set(["human-web", "agent-on-instruction", "outside"]);

interface Finished {
  record: WorkRecord;
  merged: boolean;
  at: number;
}

const time = (iso: unknown): number | undefined => {
  if (typeof iso !== "string") return undefined;
  const t = Date.parse(iso);
  return Number.isNaN(t) ? undefined : t;
};

function median(values: number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

const money = (value: number) => Math.round(value * 1e6) / 1e6;
const sum = (values: number[]) => values.reduce((a, b) => a + b, 0);

function workItemIdOf(payload: unknown): string | undefined {
  const id = (payload as { workItemId?: unknown } | undefined)?.workItemId;
  return typeof id === "string" ? id : undefined;
}

/** Everything a work item's numbers need, found once. */
interface Facts {
  /** Undefined when a decided queue item has no `mode`. */
  personDecisions?: number;
  waitingMs?: number;
  /** Undefined when the item has no job, or a job has no `spentUsd`. */
  costUsd?: number;
  rounds?: number;
}

function factsOf(record: WorkRecord, queueByWork: Map<string, QueueItem[]>, jobsByWork: Map<string, Job[]>): Facts {
  const facts: Facts = {};
  const decided = (queueByWork.get(record.item.id) ?? []).filter((q) => q.decision !== undefined);
  if (decided.every((q) => typeof q.decision!.mode === "string")) {
    const byPerson = decided.filter((q) => PERSON_MODES.has(q.decision!.mode));
    const waits = byPerson.map((q) => (time(q.decision!.at) ?? NaN) - (time(q.createdAt) ?? NaN));
    facts.personDecisions = byPerson.length;
    if (waits.every((w) => Number.isFinite(w))) facts.waitingMs = sum(waits);
  }
  const jobs = jobsByWork.get(record.item.id) ?? [];
  if (jobs.length > 0 && jobs.every((j) => typeof j.spentUsd === "number")) facts.costUsd = money(sum(jobs.map((j) => j.spentUsd)));
  if (record.change && Array.isArray(record.change.reviews)) facts.rounds = roundsUsed(record.change);
  return facts;
}

function headlineOf(finished: Finished[], facts: Map<string, Facts>): Headline {
  const merged = finished.filter((f) => f.merged);
  const dropped = finished.filter((f) => !f.merged);
  const factsOfMerged = merged.map((f) => facts.get(f.record.item.id)!);
  const times = merged.flatMap((f) => {
    const created = time(f.record.item.createdAt);
    return created === undefined ? [] : [f.at - created];
  });
  const waits = factsOfMerged.flatMap((f) => (f.waitingMs === undefined ? [] : [f.waitingMs]));
  const decisions = factsOfMerged.flatMap((f) => (f.personDecisions === undefined ? [] : [f.personDecisions]));
  const untouched = decisions.filter((d) => d === 0).length;
  const rounds = factsOfMerged.flatMap((f) => (f.rounds === undefined ? [] : [f.rounds]));
  const costs = factsOfMerged.flatMap((f) => (f.costUsd === undefined ? [] : [f.costUsd]));
  const droppedCosts = dropped.flatMap((f) => {
    const cost = facts.get(f.record.item.id)!.costUsd;
    return cost === undefined ? [] : [cost];
  });
  const total = merged.length;
  return {
    merged: merged.length,
    dropped: dropped.length,
    timeToMergeMs: { median: median(times), slowest: times.length ? Math.max(...times) : null, of: times.length, total },
    waitingMs: { median: median(waits), of: waits.length, total },
    untouched: { count: untouched, share: decisions.length ? untouched / decisions.length : null, of: decisions.length, total },
    decisionsPerMerged: { average: decisions.length ? sum(decisions) / decisions.length : null, of: decisions.length, total },
    rounds: {
      median: median(rounds),
      oneOrNone: rounds.filter((r) => r <= 1).length,
      two: rounds.filter((r) => r === 2).length,
      threeOrMore: rounds.filter((r) => r >= 3).length,
      of: rounds.length,
      total,
    },
    costUsd: { median: median(costs), sumUsd: money(sum(costs)), of: costs.length, total },
    spentNotMergedUsd: { sumUsd: money(sum(droppedCosts)), of: droppedCosts.length, total: dropped.length },
  };
}

function reasonsOf(finished: Finished[]): ProjectMetrics["reasons"] {
  const withChange = finished.filter((f) => f.record.change !== undefined);
  const rows = new Map<ReasonRowCode, Finished[]>();
  for (const f of withChange) {
    // The core leaves `tierReasons` out when there are none (tier 1 merges, files above tier 1, older changes).
    const codes = new Set<ReasonRowCode>((f.record.change!.tierReasons ?? []).map((r) => r.code));
    if (f.record.change!.escalated && !codes.has("escalated")) codes.add("escalated-other");
    for (const code of codes) rows.set(code, [...(rows.get(code) ?? []), f]);
  }
  return {
    of: withChange.length,
    total: withChange.length,
    rows: [...rows.entries()]
      .map(([code, list]) => ({
        code,
        count: list.length,
        recent: [...list]
          .sort((a, b) => b.at - a.at)
          .slice(0, 3)
          .map((f) => ({ id: f.record.item.id, title: f.record.item.title })),
      }))
      .sort((a, b) => b.count - a.count || a.code.localeCompare(b.code)),
  };
}

function specWaitsOf(finished: Finished[]): ProjectMetrics["specWaits"] {
  const specs = finished.flatMap((f) => (f.record.spec ? [f.record.spec] : []));
  const known = specs.filter((s) => typeof s.acceptance?.mode === "string");
  const waited = known.filter((s) => s.acceptance.mode !== "auto");
  return {
    waited: waited.length,
    openQuestions: waited.filter((s) => (s.openQuestions?.length ?? 0) > 0).length,
    aboveTier1: waited.filter((s) => typeof s.tier === "number" && s.tier !== 1).length,
    of: known.length,
    total: specs.length,
  };
}

function sendBacksOf(finished: Finished[]): ProjectMetrics["sendBacks"] {
  const out = { reviewFindings: 0, conflict: 0, checks: 0, githubChecks: 0 };
  for (const { record } of finished) {
    for (const review of record.change?.reviews ?? []) if (!review.passed) out.reviewFindings++;
    for (const back of record.change?.sendBacks ?? []) {
      if (back.reason === "conflict") out.conflict++;
      else if (back.reason === "checks") out.checks++;
      else if (back.reason === "github-checks") out.githubChecks++;
    }
  }
  return out;
}

function bugsByAreaOf(finished: Finished[], areas: CodeArea[]): BugAreaRow[] {
  const counts = new Map<string, number>();
  for (const { record, merged } of finished) {
    const weight = bugWeight(record.item);
    if (!merged || weight === 0) continue;
    const touched = new Set((record.change?.files ?? []).flatMap((file) => (file.areaId ? [file.areaId] : [])));
    for (const id of touched) counts.set(id, (counts.get(id) ?? 0) + weight);
  }
  return [...counts.entries()]
    .map(([areaId, count]) => {
      const area = areas.find((candidate) => candidate.id === areaId);
      return { areaId, name: area?.name ?? areaId, count, tier: area ? area.tierInEffect : null };
    })
    .sort((a, b) => b.count - a.count || a.areaId.localeCompare(b.areaId));
}

function defaultBranchOf(watches: CiWatch[], from: number | undefined, to: number): DefaultBranchMetrics {
  // Only merges the shipyard made: the scheduled watch's records of other commits have no work item.
  const sorted = watches.filter((watch) => watch.workItemId !== undefined).sort((a, b) => a.mergedAt.localeCompare(b.mergedAt));
  const inPeriod = sorted.filter((watch) => {
    const at = time(watch.mergedAt);
    return at !== undefined && at <= to && (from === undefined || at > from);
  });
  const red = inPeriod.filter((watch) => watch.runs.some((run) => run.class !== undefined));
  const back = red.flatMap((watch) => {
    const firstRed = Math.min(...watch.runs.filter((run) => run.class !== undefined).flatMap((run) => time(run.at) ?? []));
    const green = sorted.find((later) => later.mergedAt > watch.mergedAt && (time(later.greenAt) ?? -Infinity) > firstRed);
    const greenAt = time(green?.greenAt);
    return greenAt === undefined || !Number.isFinite(firstRed) ? [] : [greenAt - firstRed];
  });
  return {
    watched: inPeriod.length,
    red: red.length,
    share: inPeriod.length ? red.length / inPeriod.length : null,
    timeBackToGreenMs: { median: median(back), of: back.length, total: red.length },
  };
}

/** Monday 00:00 UTC of the week holding `t`. */
function weekStartOf(t: number): number {
  const d = new Date(t);
  const day = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
  return day - ((d.getUTCDay() + 6) % 7) * DAY_MS;
}

function weeksOf(finished: Finished[], facts: Map<string, Facts>, from: number, to: number): WeekRow[] {
  const rows: WeekRow[] = [];
  for (let start = weekStartOf(to); start + 7 * DAY_MS > from && rows.length < MAX_WEEKS; start -= 7 * DAY_MS) {
    const inWeek = finished.filter((f) => f.at >= start && f.at < start + 7 * DAY_MS);
    const h = headlineOf(inWeek, facts);
    rows.push({
      weekStart: new Date(start).toISOString().slice(0, 10),
      merged: h.merged,
      untouched: { count: h.untouched.count, of: h.untouched.of, total: h.untouched.total },
      medianTimeToMergeMs: h.timeToMergeMs.median,
      costUsd: { sumUsd: h.costUsd.sumUsd, of: h.costUsd.of, total: h.costUsd.total },
    });
  }
  return rows;
}

/** The metrics for the period of `days` ending at `now`. Pure: everything comes from `records`. */
export function computeMetrics(records: MetricsRecords, days: MetricsDays, now: Date): ProjectMetrics {
  const to = now.getTime();
  const jobsById = new Map(records.jobs.map((j) => [j.id, j]));
  const queueByWork = new Map<string, QueueItem[]>();
  for (const q of records.queue) {
    let id = workItemIdOf(q.payload);
    if (id === undefined && q.kind === "budget") {
      const jobId = (q.payload as { jobId?: unknown } | undefined)?.jobId;
      id = typeof jobId === "string" ? workItemIdOf(jobsById.get(jobId)?.params) : undefined;
    }
    if (id !== undefined) queueByWork.set(id, [...(queueByWork.get(id) ?? []), q]);
  }
  const jobsByWork = new Map<string, Job[]>();
  for (const j of records.jobs) {
    const id = workItemIdOf(j.params);
    if (id !== undefined) jobsByWork.set(id, [...(jobsByWork.get(id) ?? []), j]);
  }
  const queueById = new Map(records.queue.map((q) => [q.id, q]));
  const droppedAt = new Map<string, number>();
  for (const a of records.activity) {
    const at = time(a.at);
    if (a.action !== "work.dropped" || a.ref?.type !== "work" || at === undefined) continue;
    droppedAt.set(a.ref.id, Math.max(at, droppedAt.get(a.ref.id) ?? -Infinity));
  }

  const all: Finished[] = [];
  let unplaced = 0;
  for (const record of records.work) {
    const { item } = record;
    // An incident waiting for its review was merged: it counts from its change decision, as a done item does.
    if (item.status !== "done" && item.status !== "dropped" && item.status !== "incident-review") continue;
    const merged = item.status !== "dropped";
    const at = merged
      ? time(item.changeItemId ? queueById.get(item.changeItemId)?.decision?.at : undefined)
      : droppedAt.get(item.id);
    if (at === undefined) unplaced++;
    else all.push({ record, merged, at });
  }
  const facts = new Map(all.map((f) => [f.record.item.id, factsOf(f.record, queueByWork, jobsByWork)]));

  const length = days === "all" ? undefined : days * DAY_MS;
  const from = length === undefined ? undefined : to - length;
  const current = all.filter((f) => f.at <= to && (from === undefined || f.at > from));
  const previous = from === undefined ? undefined : all.filter((f) => f.at <= from && f.at > from - length!);
  const weeksFrom = from ?? Math.min(to, ...current.map((f) => f.at));

  return {
    days,
    from: from === undefined ? null : new Date(from).toISOString(),
    to: now.toISOString(),
    empty: current.length === 0,
    unplaced,
    headline: headlineOf(current, facts),
    ...(previous ? { previous: headlineOf(previous, facts) } : {}),
    reasons: reasonsOf(current),
    specWaits: specWaitsOf(current),
    sendBacks: sendBacksOf(current),
    weeks: current.length === 0 ? [] : weeksOf(current, facts, weeksFrom, to),
    bugsByArea: bugsByAreaOf(current, records.areas ?? []),
    defaultBranch: defaultBranchOf(records.ciWatches ?? [], from, to),
  };
}

/** Reads every record the metrics need through the core. Details are read for finished work items only. */
export async function loadMetricsRecords(core: ShipyardCore, projectId: string): Promise<MetricsRecords> {
  const [items, queue, jobs, activity, policy, ciWatches] = await Promise.all([
    core.listWorkItems(projectId),
    core.listQueue({ projectId }),
    core.listJobs({ projectId }),
    core.listActivity({ projectId, limit: Number.MAX_SAFE_INTEGER }),
    core.getPolicy(projectId),
    core.listCiWatches(projectId),
  ]);
  const finished = items.filter((item) => item.status === "done" || item.status === "dropped" || item.status === "incident-review");
  const work = await Promise.all(
    finished.map(async (item) => {
      const { spec, change } = await core.getWorkItem(projectId, item.id);
      return { item, ...(spec ? { spec } : {}), ...(change ? { change } : {}) };
    }),
  );
  return { work, queue, jobs, activity: activity.filter((a) => a.action === "work.dropped"), areas: policy.codeAreas, ciWatches };
}
