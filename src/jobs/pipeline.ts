/**
 * The three change tasks that use no agent. The rules (what may be pushed, who may merge)
 * live in the core; these only ask it to act and say what happened.
 */
import type { JobContext, JobHandler } from "../core/types.js";
import { nextStep, plural, requireCheckout, requireWorkItemId } from "./common.js";
import { runnerFor, runSetupAndChecks, type RunnerDeps } from "./implement.js";
import { createShellRunner } from "./runner.js";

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

/**
 * Merges the change when the policy allows it without a person; otherwise hands it to a person.
 * When the target branch moved since the build, the core first merges it into the change as the
 * shipyard's own commit; this job then runs the project's setup and checks on the result, in the
 * project's sandbox when it is on, else through `deps.runner` on this machine. A conflict or a failing check sends the change back to `revise`.
 */
export function createMergeHandler(deps: RunnerDeps): JobHandler {
  return {
    type: "merge",
    usesWorker: false,

    async run(ctx: JobContext): Promise<{ summary: string }> {
      const workItemId = requireWorkItemId(ctx);
      requireCheckout(ctx);
      const { item } = await ctx.getWorkItem(workItemId);
      // Here, not in `check`: the core records an error thrown there as a failed check, and a sandbox that cannot start must fail the job.
      const runner = runnerFor(ctx, deps);
      const { merged, change } = await ctx.finalizeChange(workItemId, {
        check: (workspace) => runSetupAndChecks(ctx, runner, workspace.path),
      });
      const where = change.pr ? ` Pull request #${change.pr.number}: ${change.pr.url}` : "";
      const updated = change.update
        ? ` The shipyard first brought it up to date with ${change.update.targetCommit.slice(0, 12)} (${change.update.commit.slice(0, 12)}); ${
            change.update.checks.length ? `${plural(change.update.checks.length, "check")} ran again` : "no checks ran"
          }.`
        : "";
      let summary: string;
      if (merged) {
        const after = await ctx.getWorkItem(workItemId);
        summary = `Merged "${item.title}"${after.item.mergeCommit ? ` as ${after.item.mergeCommit.slice(0, 12)}` : ""}: tier ${change.tier}, the agent review passed, and no person was needed.${updated}${where}`;
      } else if (change.next === "revise" && change.sentBack) {
        const sent = change.sentBack;
        const why =
          sent.reason === "conflict"
            ? `merging ${sent.target} into it conflicts in ${plural(sent.files.length, "file")}: ${sent.files.join(", ")}`
            : sent.reason === "github-checks"
              ? `${plural(sent.githubChecks?.length ?? 0, "check")} failed on GitHub: ${(sent.githubChecks ?? []).map((check) => check.name).join(", ")}`
              : `after merging ${sent.target} into it, ${plural(sent.checks.length, "command")} failed: ${sent.checks.map((check) => check.command).join(", ")}`;
        summary = `"${item.title}" was sent back for revision: ${why}. Next: a revision, then the agent review again.${where}`;
      } else if (change.next === "merge" && change.githubChecks?.waitingSince) {
        const running = change.githubChecks.checks.filter((check) => check.state === "running").map((check) => check.name);
        summary = `"${item.title}" is waiting for checks on GitHub${running.length ? `: ${running.join(", ")}` : " to be reported"}. The merge is tried again on the schedule's next tick; this job ends meanwhile.${where}`;
      } else {
        const why = change.escalated
          ? change.escalated
          : change.held
            ? `It could not be merged automatically: ${change.held}`
            : `Its governing tier is ${change.tier}.`;
        summary = `"${item.title}" now waits for a person to accept or reject it. ${why}${updated}${where}`;
      }
      ctx.log(summary);
      return { summary };
    },
  };
}

/** The merge job: the project's commands run through the shell, or in the sandbox when it is on. */
export const mergeHandler: JobHandler = createMergeHandler({ runner: createShellRunner() });

/**
 * After the owner's "I resolved it by hand": runs the project's setup and checks on the tip of the
 * change's branch, in the project's sandbox when it is on, else through `deps.runner` on this machine. The core decides what follows: passing,
 * the tip becomes the change's head and the agent review is next; failing, the change keeps its
 * head and comes back to a person showing the failing check. Only the owner can start this task.
 */
export function createAdoptHandler(deps: RunnerDeps): JobHandler {
  return {
    type: "adopt",
    usesWorker: false,

    async run(ctx: JobContext): Promise<{ summary: string }> {
      const workItemId = requireWorkItemId(ctx);
      requireCheckout(ctx);
      const { item } = await ctx.getWorkItem(workItemId);
      // Here, not in `check`: the core records an error thrown there as a failed check, and a sandbox that cannot start must fail the job.
      const runner = runnerFor(ctx, deps);
      ctx.log(`Running the checks on the branch of "${item.title}", resolved by hand`);
      const change = await ctx.checkHandResolution(workItemId, {
        check: (workspace) => runSetupAndChecks(ctx, runner, workspace.path),
      });
      const hand = change.handResolution;
      const commits = hand ? plural(hand.commits.length, "commit") : "the commits";
      const summary =
        hand?.state === "adopted"
          ? `Adopted ${commits} resolved by hand on "${item.title}": ${
              hand.checks?.length ? `${plural(hand.checks.length, "check")} passed` : "no checks ran"
            } on ${hand.tip.slice(0, 12)}, now the change's head. ${nextStep(change.next)}`
          : `Did not adopt ${commits} resolved by hand on "${item.title}". ${hand?.failure ?? ""} ${nextStep(change.next)}`.replace(/\s+/g, " ").trim();
      ctx.log(summary);
      return { summary };
    },
  };
}

/** The adopt job: the project's commands run through the shell, or in the sandbox when it is on. */
export const adoptHandler: JobHandler = createAdoptHandler({ runner: createShellRunner() });
