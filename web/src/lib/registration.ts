import type { JobType, UpdateProjectInput } from "../../../src/core/types";

/** The calls the steps after registration make; `api` in the app, a fake in tests. */
export interface RegistrationClient {
  startJob(projectId: string, input: { type: JobType; budgetUsd?: number }): Promise<unknown>;
  updateProject(projectId: string, input: UpdateProjectInput): Promise<unknown>;
}

/**
 * What the registration form does once the project exists. Each step may fail without undoing the
 * project; the reasons are returned for the project page. `mapBudgetUsd` is set only when the owner
 * ticked "Map the project after registering". The map pass starts first: the owner chose to pay for
 * it, while the free check of GitHub can be run again at any time.
 */
export async function afterRegistration(
  client: RegistrationClient,
  projectId: string,
  plan: { mapBudgetUsd?: number; github: boolean; scheduleEveryMinutes?: number },
): Promise<string[]> {
  const failed: string[] = [];
  const why = (e: unknown) => (e instanceof Error ? e.message : String(e));
  if (plan.mapBudgetUsd !== undefined) {
    try {
      await client.startJob(projectId, { type: "relearn-map", budgetUsd: plan.mapBudgetUsd });
    } catch (e) {
      failed.push(`The map pass did not start: ${why(e)}`);
    }
  }
  if (plan.github) {
    if (plan.scheduleEveryMinutes !== undefined) {
      try {
        await client.updateProject(projectId, { schedule: { intake: { enabled: true, everyMinutes: plan.scheduleEveryMinutes } } });
      } catch (e) {
        failed.push(`The schedule was not saved: ${why(e)}`);
      }
    }
    try {
      await client.startJob(projectId, { type: "intake" });
    } catch (e) {
      failed.push(`The first check did not start: ${why(e)}`);
    }
  }
  return failed;
}
