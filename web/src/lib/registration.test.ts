import { describe, expect, it } from "vitest";
import { afterRegistration, type RegistrationClient } from "./registration";

function fakeClient(refuse: string[] = []) {
  const calls: { method: string; input: unknown }[] = [];
  const client: RegistrationClient = {
    startJob: async (_id, input) => {
      calls.push({ method: "startJob", input });
      if (refuse.includes(input.type)) throw new Error(`Project demo already has 1 jobs running.`);
      return {};
    },
    updateProject: async (_id, input) => {
      calls.push({ method: "updateProject", input });
      return {};
    },
  };
  return { client, calls };
}

describe("afterRegistration", () => {
  it("with the box not ticked, starts no job", async () => {
    const { client, calls } = fakeClient();
    expect(await afterRegistration(client, "demo", { github: false })).toEqual([]);
    expect(calls).toEqual([]);
  });

  it("with the box ticked, starts exactly one map pass with the chosen budget", async () => {
    const { client, calls } = fakeClient();
    expect(await afterRegistration(client, "demo", { github: false, mapBudgetUsd: 4.5 })).toEqual([]);
    expect(calls).toEqual([{ method: "startJob", input: { type: "relearn-map", budgetUsd: 4.5 } }]);
  });

  it("a map pass that cannot start is returned for the project page, and the rest still runs", async () => {
    const { client, calls } = fakeClient(["relearn-map"]);
    const failed = await afterRegistration(client, "demo", { github: true, mapBudgetUsd: 3, scheduleEveryMinutes: 10 });
    expect(failed).toEqual(["The map pass did not start: Project demo already has 1 jobs running."]);
    expect(calls.map((call) => call.method)).toEqual(["startJob", "updateProject", "startJob"]);
    expect(calls.filter((call) => (call.input as { type?: string }).type === "relearn-map")).toHaveLength(1);
  });
});
