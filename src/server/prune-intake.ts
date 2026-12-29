/**
 * `npm run yard:prune-intake`: removes the records of scheduled intake runs that found nothing,
 * which the shipyard wrote before it stopped recording them: runs that left no issue for people,
 * and runs that left as many as the project's intake run just before them. A dry run by default; `--apply`
 * removes their job files and their two activity lines in one commit. The yard's git history is
 * not rewritten. Stop the server first: it appends to `activity.jsonl`, which this rewrites.
 */
import { pathToFileURL } from "node:url";
import { Yard } from "../core/store.js";
import { firstReadJobId, type Activity, type Job, type WorkItem } from "../core/types.js";
import { readConfig } from "./main.js";

/** The summary of an intake run that found nothing, as intake has written it. */
export const EMPTY_INTAKE_SUMMARY = /^Checked .+: 0 work items created, 0 issues left for people because of a label, \d+ already known\.$/;

/** The summary of an intake run that only left issues for people, with no pull request text or note; group 1 is the count. */
export const LEFT_INTAKE_SUMMARY = /^Checked .+: 0 work items created, (\d+) issues? left for people because of a label, \d+ already known\.$/;

/** The count of issues left for people in any intake summary, or undefined when it gives none. */
function leftCount(summary: string | undefined): number | undefined {
  const match = /^Checked .+?: \d+ work items? created, (\d+) issues? left for people because of a label,/.exec(summary ?? "");
  return match ? Number(match[1]) : undefined;
}

export interface PruneResult {
  /** The job ids removed, or that a dry run would remove: `empty` and `repeated` together. */
  jobIds: string[];
  /** Of those, the runs that left no issue for people (or were flagged by the old filter). */
  empty: string[];
  /** Of those, the runs that left as many issues for people as the project's intake run just before them. */
  repeated: string[];
  /** The activity lines removed, or that a dry run would remove. */
  lines: number;
  applied: boolean;
}

function parse<T>(line: string): T | undefined {
  try {
    return JSON.parse(line) as T;
  } catch {
    return undefined;
  }
}

/** The ids of the first-read run of every project: a work item still names it, so it is kept. */
function firstReadRuns(yard: Yard): Set<string> {
  const ids = new Set<string>();
  for (const projectId of yard.list("projects")) {
    const items: WorkItem[] = [];
    for (const id of yard.list("projects", projectId, "work")) {
      if (!yard.exists("projects", projectId, "work", id, "item.md")) continue;
      try {
        items.push(yard.readDoc<WorkItem>("projects", projectId, "work", id, "item.md").meta);
      } catch {
        // A damaged work item names nothing.
      }
    }
    const first = firstReadJobId(items);
    if (first) ids.add(first);
  }
  return ids;
}

/**
 * A run is removed when it is an intake run the scheduler started that succeeded, created no item,
 * is no project's first read, and either
 * - it is empty: its finish line was flagged by the old filter or its summary says it found
 *   nothing (lines written before that flag carry none), or
 * - it is repeated: its summary only says it left N issues for people, and the project's intake
 *   run just before it by `createdAt` (whoever started it, removed or not) reports the same N.
 *   Counts are compared, not issues: a swapped issue is not seen.
 */
export async function pruneIntake(yard: Yard, options: { apply: boolean }): Promise<PruneResult> {
  const lines = yard.readLines("activity.jsonl");
  const finishes = new Map<string, Activity & Record<string, unknown>>();
  for (const line of lines) {
    const entry = parse<Activity & Record<string, unknown>>(line);
    if (entry?.action === "job.succeeded" && entry.ref?.type === "job") finishes.set(entry.ref.id, entry);
  }
  const kept = firstReadRuns(yard);
  const intakes: Job[] = [];
  for (const file of yard.list(".state", "jobs")) {
    if (!file.endsWith(".json")) continue;
    try {
      const job = yard.readJson<Job>(".state", "jobs", file);
      if (job.type === "intake") intakes.push(job);
    } catch {
      continue; // a damaged record is left alone
    }
  }
  intakes.sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
  const summaryOf = (job: Job): string => job.summary ?? finishes.get(job.id)?.detail ?? "";
  const previous = new Map<string, Job>(); // by project: its intake run just before, in the original records
  const empty: string[] = [];
  const repeated: string[] = [];
  for (const job of intakes) {
    const before = previous.get(job.projectId);
    previous.set(job.projectId, job);
    if (job.status !== "succeeded" || kept.has(job.id)) continue;
    if (job.startedBy?.kind !== "system" || job.startedBy.id !== "scheduler" || (job.itemIds ?? []).length > 0) continue;
    // `quiet` was the old filter's flag on the finish line; nothing writes it any more.
    const flagged = finishes.get(job.id)?.["quiet"] === true;
    const summary = summaryOf(job);
    if (flagged || EMPTY_INTAKE_SUMMARY.test(summary)) {
      empty.push(job.id);
      continue;
    }
    const left = LEFT_INTAKE_SUMMARY.exec(summary);
    if (left && before && leftCount(summaryOf(before)) === Number(left[1])) repeated.push(job.id);
  }
  const jobIds = [...empty, ...repeated].sort();
  const removed = new Set(jobIds);
  const keptLines = lines.filter((line) => {
    const entry = parse<Activity>(line);
    if (!entry || entry.ref?.type !== "job" || !removed.has(entry.ref.id)) return true;
    return entry.action !== "job.started" && entry.action !== "job.succeeded";
  });
  const result = { jobIds, empty: empty.sort(), repeated: repeated.sort(), lines: lines.length - keptLines.length, applied: false };
  if (!options.apply || jobIds.length === 0) return result;
  await yard.exclusive(async () => {
    yard.writeLines(keptLines, "activity.jsonl");
    for (const id of jobIds) yard.remove(".state", "jobs", `${id}.json`);
    await yard.commit(`yard.prune-intake: removed ${jobIds.length} scheduled intake runs that found nothing (${result.lines} activity lines)`);
  });
  return { ...result, applied: true };
}

async function main(): Promise<void> {
  const apply = process.argv.includes("--apply");
  const { yardPath } = readConfig();
  const result = await pruneIntake(new Yard(yardPath), { apply });
  const what =
    `${result.jobIds.length} job files of scheduled intake runs that found nothing ` +
    `(${result.empty.length} that left no issue for people, ${result.repeated.length} that left as many as the run before), ` +
    `and their ${result.lines} lines in activity.jsonl`;
  if (result.applied) {
    console.log(`Removed ${what}, in one commit to the yard at ${yardPath}.`);
  } else if (apply) {
    console.log(`Nothing to remove in the yard at ${yardPath}.`);
  } else {
    console.log(`Dry run on the yard at ${yardPath}: would remove ${what}. Nothing was changed.`);
    console.log("Stop the shipyard server first: it writes to activity.jsonl, and lines it writes meanwhile could be lost.");
    console.log("Then run: npm run yard:prune-intake -- --apply");
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error: unknown) => {
    console.error(`yard:prune-intake: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  });
}
