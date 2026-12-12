import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { promisify } from "node:util";
import { z } from "zod";
import { BudgetStop, ShipyardError, WorkerError, type Anchor, type JobContext, type WorkChange, type WorkerResult } from "../core/types.js";

const run = promisify(execFile);

/** JSON Schema for a zod schema, without the `$schema` key the worker does not accept. */
export function toJsonSchema(schema: z.ZodType): Record<string, unknown> {
  const { $schema: _dropped, ...rest } = z.toJSONSchema(schema) as Record<string, unknown>;
  return rest;
}

export function describeIssues(error: z.ZodError): string {
  return error.issues
    .slice(0, 5)
    .map((issue) => `${issue.path.join(".") || "(root)"}: ${issue.message}`)
    .join("; ");
}

/** The project's checkout, or an `invalid` error when there is none to read. */
export function requireCheckout(ctx: JobContext): string {
  const repoPath = ctx.project.repo.path;
  if (!repoPath || !existsSync(repoPath)) {
    throw new ShipyardError("invalid", `Project "${ctx.project.id}" has no local checkout to read (repo.path).`);
  }
  return repoPath;
}

/** Runs a read-only git command in the checkout. Returns undefined when it fails (for example, not a git checkout). */
export async function git(repoPath: string, args: string[]): Promise<string | undefined> {
  try {
    const { stdout } = await run("git", ["-C", repoPath, ...args], { maxBuffer: 32 * 1024 * 1024 });
    return stdout;
  } catch {
    return undefined;
  }
}

export async function anchorFor(repoPath: string): Promise<Anchor> {
  const commit = (await git(repoPath, ["rev-parse", "HEAD"]))?.trim() || undefined;
  return { ...(commit ? { commit } : {}), date: new Date().toISOString().slice(0, 10) };
}

/**
 * Runs one worker task for a job (read-only unless `access` says otherwise) and returns its validated output.
 * It records the cost on the job in every case, including a failed run, and
 * turns a budget stop into `BudgetStop`.
 */
export async function runWorkerTask<T>(
  ctx: JobContext,
  options: {
    instructions: string;
    cwd: string;
    schema: z.ZodType<T>;
    jsonSchema: Record<string, unknown>;
    maxTurns: number;
    /** What the worker was asked for, for messages: "a spec", "tier assessments". */
    what: string;
    /** Default read-only. "write" is for a build, with `cwd` a build worktree. */
    access?: "read-only" | "write";
    writeGuard?: (relativePath: string) => string | undefined;
    /** Set for a repair round after failing checks: it is named in the transcript's task marker. */
    repairRound?: number;
  },
): Promise<{ output: T; result: WorkerResult }> {
  if (ctx.remainingBudgetUsd() <= 0) throw new BudgetStop();

  ctx.transcript.startTask(transcriptTaskName(options.what, options.repairRound));
  let result: WorkerResult;
  try {
    result = await ctx.worker.run({
      instructions: options.instructions,
      cwd: options.cwd,
      access: options.access ?? "read-only",
      ...(options.writeGuard ? { writeGuard: options.writeGuard } : {}),
      outputSchema: options.jsonSchema,
      budgetUsd: ctx.remainingBudgetUsd(),
      maxTurns: options.maxTurns,
      onProgress: (message) => ctx.log(message),
      onMessage: (message) => ctx.transcript.append(message),
      signal: ctx.signal,
    });
  } catch (error) {
    // A failed run still cost money; record it before the job fails.
    if (error instanceof WorkerError && error.costUsd > 0) ctx.addSpend(error.costUsd);
    throw error;
  }
  ctx.addSpend(result.costUsd);

  if (result.output === undefined) {
    if (result.stoppedForBudget) {
      throw new BudgetStop(`The job reached its budget before the worker returned ${options.what}.`);
    }
    throw new Error(`The worker returned no output (expected ${options.what}).`);
  }
  const parsed = options.schema.safeParse(result.output);
  if (!parsed.success) {
    throw new Error(`The worker's output did not match the expected format for ${options.what} (${describeIssues(parsed.error)}).`);
  }
  return { output: parsed.data, result };
}

/** The name of an agent task in the transcript's marker line: what it was asked for, and the repair round if any. */
export function transcriptTaskName(what: string, repairRound?: number): string {
  return repairRound ? `${what} (repair round ${repairRound})` : what;
}

export function plural(count: number, one: string, many = `${one}s`): string {
  return `${count} ${count === 1 ? one : many}`;
}

/** The `workItemId` a change task was started with. */
export function requireWorkItemId(ctx: JobContext): string {
  const workItemId = ctx.job.params?.workItemId;
  if (typeof workItemId !== "string" || !workItemId) {
    throw new ShipyardError("invalid", `The ${ctx.job.type} job needs params.workItemId.`);
  }
  return workItemId;
}

/** One sentence on what follows in a change's chain. */
export function nextStep(next: WorkChange["next"]): string {
  switch (next) {
    case "open-pr":
      return "Next: open the pull request.";
    case "review":
      return "Next: the agent review.";
    case "revise":
      return "Next: a revision to deal with the review's findings.";
    case "merge":
      return "Next: the merge step.";
    case "decision":
      return "It now waits for a person.";
    default:
      return "Nothing further is planned.";
  }
}
