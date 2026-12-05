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

/**
 * A worker that answers without calling a model. `respond` may return any part
 * of a result; the rest defaults to the canned output, a cost of 0.01 and no budget stop.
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
        output: structuredClone(FAKE_RELEARN_MAP_OUTPUT),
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
