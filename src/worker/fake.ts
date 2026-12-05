import type { Worker, WorkerResult, WorkerTask } from "../core/types.js";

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
    spec: "Placeholder spec from the fake worker. It describes no real change, because no model read the request or the code.",
    acceptanceCriteria: ["The behaviour described in the request can be observed.", "The existing tests still pass."],
    areaIds: firstArea ? [firstArea] : [],
    openQuestions: ["This spec came from the fake worker. Run the job with the real worker for a usable draft."],
    outOfScope: [],
    memoryRefs: [],
    evidence: [],
  };
}

/** Picks the canned output that fits the task, by the shape of the output it asks for. */
export function fakeOutputFor(task: WorkerTask): unknown {
  const properties = (task.outputSchema.properties ?? {}) as Record<string, unknown>;
  if ("assessments" in properties) return fakeRelearnPolicyOutput(task.instructions);
  if ("acceptanceCriteria" in properties) return fakeShapeOutput(task.instructions);
  return structuredClone(FAKE_RELEARN_MAP_OUTPUT);
}

/**
 * A worker that answers without calling a model. `respond` may return any part
 * of a result; the rest defaults to the canned output for the job (chosen by the
 * output schema), a cost of 0.01 and no budget stop.
 */
export function createFakeWorker(
  respond?: (task: WorkerTask) => Partial<WorkerResult> | Promise<Partial<WorkerResult>>,
): Worker {
  return {
    name: "fake",
    async run(task: WorkerTask): Promise<WorkerResult> {
      if (task.signal?.aborted) throw new Error("The worker was cancelled.");
      task.onProgress?.("Fake worker: answering without a model");
      const defaults: WorkerResult = {
        output: fakeOutputFor(task),
        costUsd: 0.01,
        stoppedForBudget: false,
      };
      if (!respond) return defaults;
      const partial = await respond(task);
      // A budget stop carries no output unless the responder gives one.
      if (partial.stoppedForBudget && !("output" in partial)) {
        return { costUsd: partial.costUsd ?? defaults.costUsd, stoppedForBudget: true };
      }
      return { ...defaults, ...partial };
    },
  };
}
