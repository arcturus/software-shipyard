import { appendFileSync, mkdirSync, realpathSync } from "node:fs";
import path from "node:path";
import type { Worker, WorkerResult, WorkerTask } from "../core/types.js";
import { deleteFile } from "./paths.js";

/** A small, plausible relearn-map output. Used by tests and by SHIPYARD_WORKER=fake. */
export const FAKE_RELEARN_MAP_OUTPUT = {
  overview:
    "A small web service with an HTTP API and a browser front end. The API owns the data; the front end only calls the API.",
  areas: [
    {
      id: "api",
      name: "API",
      paths: ["src/api/**"],
      description: "The HTTP API that owns the data and the business rules.",
      systemMap:
        "The API is the only part that talks to the database. Requests enter through `src/api/server.ts` and are handled by one module per resource.",
      evidence: ["src/api/server.ts"],
    },
    {
      id: "web",
      name: "Web front end",
      paths: ["web/**"],
      description: "The browser application people use.",
      systemMap: "A single-page application. It holds no business rules and reaches the data only through the API.",
      evidence: ["web/src/main.tsx"],
    },
  ],
};

/** The fake worker's reply to every chat turn (a task with `session`). */
export const FAKE_CHAT_REPLY = "Fake worker: no model read your message or the code.";

/** The area ids the policy pass asked about, read from its instructions ("### Area `id`: Name"). */
function areasAskedAbout(instructions: string): string[] {
  return [...instructions.matchAll(/^### Area `([^`]+)`/gm)].map((match) => match[1]!);
}

/** A plausible relearn-policy output for the areas named in the instructions. */
export function fakeRelearnPolicyOutput(instructions: string) {
  return {
    assessments: areasAskedAbout(instructions).map((areaId, index) => ({
      areaId,
      proposedTier: index === 0 ? 3 : 2,
      evidence: [`Fake worker: no file of \`${areaId}\` was read.`],
      reasoning:
        index === 0
          ? "Placeholder from the fake worker: treated as human-led because it is the first area listed. No code was read."
          : "Placeholder from the fake worker: an agent may propose changes here and a human decides. No code was read.",
    })),
  };
}

/** A plausible shape output. It names the first confirmed area listed in the instructions, if any. */
export function fakeShapeOutput(instructions: string) {
  const firstArea = /^- `([^`]+)` \(/m.exec(instructions)?.[1];
  return {
    card: {
      headline: "Placeholder spec from the fake worker; no model read the request or the code.",
      attention: ["This spec came from the fake worker, not a model."],
      notVerified: ["Nothing in the request or the code was read."],
    },
    spec: "Placeholder spec from the fake worker. It describes no real change, because no model read the request or the code.",
    acceptanceCriteria: ["The behaviour described in the request can be observed.", "The existing tests still pass."],
    areaIds: firstArea ? [firstArea] : [],
    openQuestions: ["This spec came from the fake worker. Run the job with the real worker for a usable draft."],
    outOfScope: [],
    memoryRefs: [],
    evidence: [],
  };
}

/**
 * A plausible learn output: one decision quoting the first answer of the owner found in the
 * instructions ("**The owner's answer:** ..."), or no proposal when there is none.
 */
export function fakeLearnOutput(instructions: string) {
  const answer = /^\s*\*\*The owner's answer:\*\* (.+)$/m.exec(instructions)?.[1]?.trim();
  if (!answer) return { proposals: [] };
  return {
    proposals: [
      {
        kind: "decision",
        title: `The owner's answer: ${answer.length > 60 ? `${answer.slice(0, 57)}...` : answer}`,
        body: `Placeholder from the fake worker. The owner answered: ${answer}`,
        sourceQuote: answer,
        whyRecurs: "Placeholder from the fake worker: no model judged whether this will recur.",
      },
    ],
  };
}

/** Where the fake worker writes during a build, relative to the worktree. */
export function fakeBuildPath(): string {
  return process.env["SHIPYARD_FAKE_BUILD_PATH"]?.trim() || "docs/fake-change.md";
}

/** The file the fake worker deletes during a build or revise, from SHIPYARD_FAKE_DELETE_PATH; none when unset. */
export function fakeDeletePath(): string | undefined {
  return process.env["SHIPYARD_FAKE_DELETE_PATH"]?.trim() || undefined;
}

/**
 * The fake worker's deletion: when `SHIPYARD_FAKE_DELETE_PATH` is set, it deletes that one file
 * with `deleteFile`, the same checks and refusals as the real worker's delete tool. It throws when
 * refused. Returns the deleted path, relative to `cwd`, or nothing when no deletion was asked for.
 */
export function fakeDelete(task: WorkerTask): string | undefined {
  const target = fakeDeletePath();
  if (!target) return undefined;
  const root = realpathSync(task.cwd);
  const result = deleteFile(root, target, task.writeGuard);
  if (!result.deleted) throw new Error(`Fake worker: the deletion was refused. ${result.message}`);
  return path.relative(root, path.resolve(root, target)).split(path.sep).join("/");
}

/**
 * The fake worker's build: one small file inside `cwd`, at `SHIPYARD_FAKE_BUILD_PATH`
 * (default `docs/fake-change.md`). It obeys the same limits as a real write: inside
 * the working directory, not git data, and not refused by `writeGuard`. It throws when refused.
 * When `SHIPYARD_FAKE_DELETE_PATH` is set it first deletes that file (`fakeDelete`), then writes as usual.
 */
export function fakeBuild(task: WorkerTask) {
  const deleted = fakeDelete(task);
  const target = fakeBuildPath();
  const resolved = path.resolve(task.cwd, target);
  const rel = path.relative(task.cwd, resolved);
  if (rel === "" || rel.startsWith("..") || path.isAbsolute(rel)) {
    throw new Error(`Fake worker: "${target}" is outside the working directory.`);
  }
  const relPosix = rel.split(path.sep).join("/");
  if (relPosix.split("/").some((segment) => segment.toLowerCase() === ".git")) {
    throw new Error(`Fake worker: "${target}" is git data and cannot be written.`);
  }
  const refusal = task.writeGuard?.(relPosix);
  if (refusal) throw new Error(`Fake worker: the write was refused. ${refusal}`);
  mkdirSync(path.dirname(resolved), { recursive: true });
  appendFileSync(resolved, `Placeholder change from the fake worker, written ${new Date().toISOString()}. No model wrote this.\n`);
  return fakeBuildText(`it added a line to \`${relPosix}\`${deleted ? ` and deleted \`${deleted}\`` : ""}`);
}

/** The fake worker's answer for a build, with no file written: `what` says what it did. */
export function fakeBuildText(what = "it changed no file in this run") {
  return {
    card: {
      headline: "Placeholder change from the fake worker; it does not implement the spec.",
      attention: ["This change came from the fake worker, not a model."],
      notVerified: ["Nothing in the spec or the code was read."],
    },
    summary: `Placeholder from the fake worker: ${what} and did not implement the spec. No model read the spec or the code.`,
    criteria: [
      {
        criterion: "The work described in the spec is done.",
        met: false,
        how: "The fake worker does not implement anything. Run the job with the real worker.",
      },
    ],
    notes: ["This change came from the fake worker and should be rejected unless you are testing the shipyard itself."],
  };
}

/** How the fake reviewer answers: `pass` (default), `fail-once` or `fail`, from SHIPYARD_FAKE_REVIEW. */
export function fakeReviewMode(): "pass" | "fail-once" | "fail" {
  const mode = process.env["SHIPYARD_FAKE_REVIEW"]?.trim();
  return mode === "fail-once" || mode === "fail" ? mode : "pass";
}

/**
 * The fake reviewer. It reads nothing: it copies the acceptance criteria from the instructions
 * and marks them met, and adds one blocking finding when its mode says so. `fail-once` fails
 * the first round only; the round is read from the instructions ("This is review round N").
 */
export function fakeReview(instructions: string) {
  const round = Number(/^This is review round (\d+)/m.exec(instructions)?.[1] ?? 1);
  const section = /^### Acceptance criteria to verify\n\n((?:- .*\n?)*)/m.exec(instructions)?.[1] ?? "";
  const criteria = section
    .split("\n")
    .filter((line) => line.startsWith("- "))
    .map((line) => line.slice(2).trim())
    .filter(Boolean);
  const mode = fakeReviewMode();
  const fails = mode === "fail" || (mode === "fail-once" && round === 1);
  return {
    summary: fails
      ? `Placeholder from the fake reviewer (round ${round}): it reports one blocking finding because it was told to. No model read the change.`
      : `Placeholder from the fake reviewer (round ${round}): it passes the change without reading it. No model read the change.`,
    findings: fails
      ? [
          {
            severity: "blocking",
            title: "Placeholder finding from the fake reviewer",
            detail: "The fake reviewer was asked to fail this round (SHIPYARD_FAKE_REVIEW). Nothing is known to be wrong with the change.",
            file: fakeBuildPath(),
            line: 1,
          },
        ]
      : [],
    criteria: criteria.map((criterion) => ({
      criterion,
      met: true,
      evidence: "Not verified: the fake reviewer marks every criterion as met.",
    })),
  };
}

/**
 * The ids of the guides in the instructions' marked guides section, in order, read from their
 * headings ("### Guide `id`: Title"). Empty when the instructions have no guides section.
 */
export function guidesIn(instructions: string): string[] {
  const start = instructions.indexOf("<!-- shipyard:guides:start -->");
  if (start < 0) return [];
  const end = instructions.indexOf("<!-- shipyard:guides:end -->", start);
  const section = instructions.slice(start, end < 0 ? undefined : end);
  return [...section.matchAll(/^### Guide `([^`]+)`/gm)].map((match) => match[1]!);
}

/** The line the fake worker adds to its answer when it was given guides. */
export function fakeGuidesLine(ids: string[]): string {
  return `Fake worker: received the guides ${ids.map((id) => `\`${id}\``).join(", ")}. It did not follow them.`;
}

/** Picks the canned output that fits the task, by the shape of the output it asks for. */
export function fakeOutputFor(task: WorkerTask): unknown {
  const properties = (task.outputSchema.properties ?? {}) as Record<string, unknown>;
  const guides = guidesIn(task.instructions);
  if ("assessments" in properties) return fakeRelearnPolicyOutput(task.instructions);
  if ("proposals" in properties) return fakeLearnOutput(task.instructions);
  if ("acceptanceCriteria" in properties) return fakeShapeOutput(task.instructions);
  if ("findings" in properties && "criteria" in properties) {
    const review = fakeReview(task.instructions);
    // Echo the guides, so tests can see which reached the reviewer.
    return guides.length ? { ...review, summary: `${review.summary} ${fakeGuidesLine(guides)}` } : review;
  }
  // A revision is a build that also answers the review's findings. Read-only, it only rewrites its
  // answer (the shipyard asked it to shorten the text) and writes nothing.
  if ("criteria" in properties) {
    const built = task.access === "write" ? fakeBuild(task) : fakeBuildText();
    // Echo the guides, so tests can see which reached the building agent.
    const output = guides.length ? { ...built, notes: [...built.notes, fakeGuidesLine(guides)] } : built;
    return "answers" in properties
      ? {
          ...output,
          answers: [
            {
              finding: "Placeholder finding from the fake reviewer",
              action: "fixed",
              explanation: "The fake worker added a line to the same file. It fixed nothing.",
            },
          ],
        }
      : output;
  }
  return structuredClone(FAKE_RELEARN_MAP_OUTPUT);
}

/**
 * The messages the fake worker sends before it answers, shaped like the SDK's: assistant text,
 * one tool call and its result. The result message follows once the answer is known.
 */
export function fakeTranscriptMessages(): unknown[] {
  return [
    {
      type: "assistant",
      message: { role: "assistant", content: [{ type: "text", text: "Fake worker: no model is reading this task." }] },
    },
    {
      type: "assistant",
      message: { role: "assistant", content: [{ type: "tool_use", id: "fake-tool-1", name: "Glob", input: { pattern: "*" } }] },
    },
    {
      type: "user",
      message: {
        role: "user",
        content: [{ type: "tool_result", tool_use_id: "fake-tool-1", content: "Fake worker: no files were listed." }],
      },
    },
  ];
}

function send(task: WorkerTask, message: unknown): void {
  try {
    task.onMessage?.(message);
  } catch {
    // As in the real worker: the transcript never stops the run.
  }
}

/**
 * A worker that answers without calling a model. `respond` may return any part
 * of a result; the rest defaults to the canned output for the job (chosen by the
 * output schema), a cost of 0.01 and no budget stop. It sends a short fixed
 * transcript to `onMessage`: text, a tool call, a tool result, then the result.
 */
export function createFakeWorker(
  respond?: (task: WorkerTask) => Partial<WorkerResult> | Promise<Partial<WorkerResult>>,
): Worker {
  return {
    name: "fake",
    async run(task: WorkerTask): Promise<WorkerResult> {
      if (task.signal?.aborted) throw new Error("The worker was cancelled.");
      task.onProgress?.("Fake worker: answering without a model");
      for (const message of fakeTranscriptMessages()) send(task, message);
      const partial = respond ? await respond(task) : {};
      // A budget stop carries no output unless the responder gives one.
      if (partial.stoppedForBudget && !("output" in partial)) {
        const costUsd = partial.costUsd ?? 0.01;
        send(task, { type: "result", subtype: "error_max_budget_usd", is_error: true, total_cost_usd: costUsd });
        return { costUsd, stoppedForBudget: true, ...(partial.skillsLoaded ? { skillsLoaded: partial.skillsLoaded } : {}) };
      }
      // The canned output is made only when needed: for a build it writes a file. A chat turn replies in text.
      const output = "output" in partial ? partial.output : task.session ? FAKE_CHAT_REPLY : fakeOutputFor(task);
      if (task.session && typeof output === "string") task.onText?.(output);
      // A chat turn keeps the session it resumed, or starts one.
      const session = task.session ? { sessionId: task.session.resume ?? "fake-session" } : {};
      const result: WorkerResult = { costUsd: 0.01, stoppedForBudget: false, ...session, ...partial, output };
      send(task, {
        type: "result",
        subtype: result.stoppedForBudget ? "error_max_budget_usd" : "success",
        is_error: result.stoppedForBudget,
        total_cost_usd: result.costUsd,
        structured_output: output,
      });
      return result;
    },
  };
}
