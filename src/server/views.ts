import { ShipyardError, type Job, type QueueItem, type ShipyardCore } from "../core/types.js";

/**
 * Read-only views assembled from several core calls. Shared by the web API and
 * the MCP layer, so both show a work item the same way. No rules live here.
 */

/** Work items that are still open: everything except done and dropped. */
export async function countOpenWork(core: ShipyardCore, projectId: string): Promise<number> {
  const items = await core.listWorkItems(projectId);
  return items.filter((item) => item.status !== "done" && item.status !== "dropped").length;
}

/** The jobs that worked on one work item (build, open-pr, review, revise, merge, shape), oldest first. */
export async function jobsForWorkItem(core: ShipyardCore, projectId: string, workItemId: string): Promise<Job[]> {
  const jobs = await core.listJobs({ projectId });
  return jobs
    .filter((job) => job.projectId === projectId && job.params?.["workItemId"] === workItemId)
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
}

/**
 * A work item with its accepted spec, the state of its change (from the end of
 * the build to the merge), the review items holding its latest drafted spec and
 * its change, and the jobs that worked on it.
 */
export async function workItemView(core: ShipyardCore, projectId: string, workItemId: string) {
  const { item, spec, change } = await core.getWorkItem(projectId, workItemId);
  const linked = async (itemId: string | undefined): Promise<QueueItem | undefined> => {
    if (itemId === undefined) return undefined;
    try {
      return await core.getQueueItem(projectId, itemId);
    } catch (error) {
      if (error instanceof ShipyardError && error.code === "not_found") return undefined;
      throw error;
    }
  };
  const [specItem, changeItem, jobs] = await Promise.all([
    linked(item.specItemId),
    linked(item.changeItemId ?? change?.itemId),
    jobsForWorkItem(core, projectId, workItemId),
  ]);
  return {
    item,
    ...(spec !== undefined ? { spec } : {}),
    ...(change !== undefined ? { change } : {}),
    ...(specItem !== undefined ? { specItem } : {}),
    ...(changeItem !== undefined ? { changeItem } : {}),
    jobs,
  };
}
