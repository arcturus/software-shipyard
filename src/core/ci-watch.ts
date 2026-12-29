/**
 * The default-branch watch's rules: what a failed CI log says went wrong, whether a red run looks
 * flaky or broken by a change, and which red runs share a cause. Pure: no I/O. The core reads the
 * runs, stores them (`CiWatch`) and acts on what these functions return.
 */
import type { CiRunClass, CiSignature, CiWatch, GithubRun, GithubRunDetail, WatchedRun } from "./types.js";

/** Conclusions that count as passed, as for checks on GitHub. */
const PASSED = new Set(["success", "skipped", "neutral"]);

export function runPassed(conclusion: string): boolean {
  return PASSED.has(conclusion.toLowerCase());
}

/** GitHub cancelled it, e.g. a later push with `cancel-in-progress`: neither passed nor failed. */
export function runCancelled(conclusion: string): boolean {
  return conclusion.toLowerCase() === "cancelled";
}

/**
 * Reads a failed log: the error type and, for a timeout, its limit, and every `file:line` of a test
 * file it names. Grouped by cause: a timeout by type and limit (`TestTimeoutError@5000ms`), any other
 * error by type and its first test file. Undefined when the log names neither an error nor a test.
 */
export function signatureOf(failedLog: string | undefined): CiSignature | undefined {
  if (!failedLog) return undefined;
  const tests = [...new Set([...failedLog.matchAll(/((?:[\w.-]+\/)*[\w.-]+\.(?:test|spec)\.[cm]?[jt]sx?):(\d+)/g)].map((m) => `${m[1]}:${m[2]}`))];
  const timeout = /(?:\b(\w+Error):\s*)?Test timed out in (\d+)\s*ms/i.exec(failedLog);
  if (timeout) {
    // Older vitest prints a plain `Error:` for a timeout; it is the same cause.
    const errorType = timeout[1] && timeout[1] !== "Error" ? timeout[1] : "TestTimeoutError";
    const limitMs = Number(timeout[2]);
    return { key: `${errorType}@${limitMs}ms`, errorType, limitMs, tests };
  }
  const error = /\b([A-Z]\w*(?:Error|Exception))\b/.exec(failedLog);
  if (!error && tests.length === 0) return undefined;
  const errorType = error?.[1] ?? "UnknownError";
  const file = tests[0]?.replace(/:\d+$/, "");
  return { key: file ? `${errorType} in ${file}` : errorType, errorType, tests };
}

/** What `classifyRun` needs besides the run. */
export interface ClassifyContext {
  /** Other runs of the same commit, as GitHub lists them. */
  sameCommit: GithubRun[];
  /** Earlier red runs of the default branch, oldest first. */
  earlierRed: WatchedRun[];
  /** The run is the first red one after a shipyard merge, with the default branch green before it. */
  firstRedAfterMerge: boolean;
  /** The merged work item and commit, named when the run looks broken by that change. */
  merged: { workItemId: string; commit: string };
}

/**
 * Likely flaky: the same commit passed in another run of the workflow, only some matrix jobs failed, the
 * error is a timeout, or the failing tests differ from the last red run. Likely broken: none of that,
 * every job failed, and it is the first red run after a shipyard merge. Unknown otherwise. Returns the
 * class with the evidence lines that led to it.
 */
export function classifyRun(run: GithubRunDetail, context: ClassifyContext): { class: CiRunClass; evidence: string[]; signature?: CiSignature } {
  const signature = signatureOf(run.failedLog);
  const finished = run.jobs.filter((job) => job.conclusion !== "" && job.conclusion.toLowerCase() !== "skipped" && !runCancelled(job.conclusion));
  const failed = finished.filter((job) => !runPassed(job.conclusion));
  const passed = finished.filter((job) => runPassed(job.conclusion));
  const flaky: string[] = [];
  const passedElsewhere = context.sameCommit.find((other) => other.id !== run.id && other.workflow === run.workflow && runPassed(other.conclusion));
  if (passedElsewhere) flaky.push(`the same commit passed in another run: ${passedElsewhere.url}`);
  if (failed.length > 0 && passed.length > 0) {
    flaky.push(`only ${failed.length} of ${finished.length} jobs failed (${failed.map((job) => job.name).join(", ")}); passed: ${passed.map((job) => job.name).join(", ")}`);
  }
  if (signature && /timeout|timed out/i.test(signature.errorType)) {
    flaky.push(`the error is a timeout: ${signature.errorType}${signature.limitMs !== undefined ? ` at ${signature.limitMs} ms` : ""}`);
  }
  const last = context.earlierRed.at(-1);
  const lastTests = last?.signature?.tests ?? [];
  if (signature && signature.tests.length > 0 && lastTests.length > 0 && !sameSet(signature.tests, lastTests)) {
    flaky.push(`the failing tests differ from the last red run (${last!.url}): ${lastTests.join(", ")}`);
  }
  const tests = signature?.tests.length ? [`failing: ${signature.tests.join(", ")}`] : [];
  if (flaky.length > 0) return { class: "flaky", evidence: [...flaky, ...tests], ...(signature ? { signature } : {}) };
  if (context.firstRedAfterMerge && failed.length > 0 && passed.length === 0) {
    const evidence = [
      `the first red run after merging work item ${context.merged.workItemId} as ${context.merged.commit.slice(0, 12)}`,
      `every job failed: ${failed.map((job) => job.name).join(", ")}`,
      ...tests,
    ];
    return { class: "broken", evidence, ...(signature ? { signature } : {}) };
  }
  const evidence = [
    context.firstRedAfterMerge
      ? "no evidence of flakiness, and no failed job to show a consistent failure"
      : "no evidence of flakiness, but not the first red run after a shipyard merge: the default branch was already red or not known to be green",
    ...tests,
  ];
  return { class: "unknown", evidence, ...(signature ? { signature } : {}) };
}

function sameSet(a: string[], b: string[]): boolean {
  return a.length === b.length && a.every((entry) => b.includes(entry));
}

/** Likely-flaky runs that share a cause: one pattern per signature key, its runs oldest first. */
export interface CiPattern {
  key: string;
  runs: WatchedRun[];
}

/** Groups likely-flaky runs with a signature by its key, keeping each run once, patterns by first run. */
export function groupPatterns(runs: readonly WatchedRun[]): CiPattern[] {
  const byKey = new Map<string, Map<string, WatchedRun>>();
  for (const run of runs) {
    if (run.class !== "flaky" || !run.signature) continue;
    const group = byKey.get(run.signature.key) ?? new Map<string, WatchedRun>();
    group.set(run.id, run);
    byKey.set(run.signature.key, group);
  }
  return [...byKey.entries()]
    .map(([key, group]) => ({ key, runs: [...group.values()].sort((a, b) => a.at.localeCompare(b.at)) }))
    .sort((a, b) => a.runs[0]!.at.localeCompare(b.runs[0]!.at));
}

/** Every run of the watched merges, oldest first. */
export function watchedRuns(watches: readonly CiWatch[]): WatchedRun[] {
  return watches.flatMap((watch) => watch.runs).sort((a, b) => a.at.localeCompare(b.at));
}

/** One activity line for a red run: its class, its signature, its evidence and its address. */
export function redRunDetail(run: WatchedRun): string {
  const label = run.class === "flaky" ? "likely flaky" : run.class === "broken" ? "likely broken by a change" : "unknown";
  const cause = run.signature ? ` (${run.signature.key})` : "";
  return `${label}${cause}: ${run.url} on ${run.commit.slice(0, 12)}. Evidence: ${run.evidence.join("; ") || "none"}`;
}
