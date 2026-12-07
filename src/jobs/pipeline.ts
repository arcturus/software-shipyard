/**
 * The two change tasks that use no agent. The rules (what may be pushed, who may merge)
 * live in the core; these only ask it to act and say what happened.
 */
import type { JobContext, JobHandler } from "../core/types.js";
import { nextStep, requireCheckout, requireWorkItemId } from "./common.js";

/** Pushes the branch and opens the pull request. */
export const openPrHandler: JobHandler = {
  type: "open-pr",
  usesWorker: false,

  async run(ctx: JobContext): Promise<{ summary: string }> {
    const workItemId = requireWorkItemId(ctx);
    requireCheckout(ctx);
    const { item } = await ctx.getWorkItem(workItemId);
    ctx.log(`Pushing the branch and opening a pull request for "${item.title}"`);
    const change = await ctx.openPullRequest(workItemId);
    const summary = change.pr
      ? `Opened pull request #${change.pr.number} for "${item.title}" on ${change.pr.repo}: ${change.pr.url} ${nextStep(change.next)}`
      : `No pull request was opened for "${item.title}": the project has no GitHub repository to open it on. ${nextStep(change.next)}`;
    ctx.log(summary);
    return { summary };
  },
};

/** Merges the change when the policy allows it without a person; otherwise hands it to a person. */
export const mergeHandler: JobHandler = {
  type: "merge",
  usesWorker: false,

  async run(ctx: JobContext): Promise<{ summary: string }> {
    const workItemId = requireWorkItemId(ctx);
    requireCheckout(ctx);
    const { item } = await ctx.getWorkItem(workItemId);
    const { merged, change } = await ctx.finalizeChange(workItemId);
    const where = change.pr ? ` Pull request #${change.pr.number}: ${change.pr.url}` : "";
    let summary: string;
    if (merged) {
      const after = await ctx.getWorkItem(workItemId);
      summary = `Merged "${item.title}"${after.item.mergeCommit ? ` as ${after.item.mergeCommit.slice(0, 12)}` : ""}: tier ${change.tier}, the agent review passed, and no person was needed.${where}`;
    } else {
      const why = change.escalated
        ? change.escalated
        : change.held
          ? `It could not be merged automatically: ${change.held}`
          : `Its governing tier is ${change.tier}.`;
      summary = `"${item.title}" now waits for a person to accept or reject it. ${why}${where}`;
    }
    ctx.log(summary);
    return { summary };
  },
};
