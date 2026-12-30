import { DEFAULT_EXCLUDE_LABELS, ShipyardError, linkedIssue, type IssueImages, type JobContext, type JobHandler } from "../core/types.js";
import { plural } from "./common.js";
import { ISSUE_LIMIT, attachmentLinks, isRepoName, type IssueSource } from "./github.js";

function issueKey(repo: string, number: number): string {
  return `${repo.toLowerCase()}#${number}`;
}

/**
 * Turns open issues from the project's GitHub signals into work items.
 * It also asks the core to notice pull requests that were merged or closed on GitHub itself.
 * It uses no worker and costs nothing, and it writes nothing to GitHub.
 */
export function createIntakeHandler(deps: { issues: IssueSource }): JobHandler {
  return {
    type: "intake",
    usesWorker: false,
    needsCheckout: false,

    async run(ctx: JobContext): Promise<{ summary: string; foundNothing?: true; leftForLabel?: string[] }> {
      // Pull requests the shipyard opened: were any merged or closed on GitHub, outside the shipyard?
      // Any text here (a recorded change or a read error) makes the run worth showing.
      let pullRequests = "";
      try {
        const synced = await ctx.syncPullRequests();
        for (const id of synced.merged) ctx.log(`The pull request of ${id} was merged on GitHub; recorded as done.`);
        for (const id of synced.closed) ctx.log(`The pull request of ${id} was closed on GitHub without merging; the work item is ready again.`);
        if (synced.merged.length || synced.closed.length) {
          pullRequests = ` Pull requests: ${synced.merged.length} merged on GitHub and ${synced.closed.length} closed there without merging were recorded.`;
        }
      } catch (error) {
        // Reading pull requests must not stop the issues from being read.
        const text = error instanceof Error ? error.message : String(error);
        ctx.log(`Could not check the project's pull requests: ${text}`);
        pullRequests = " The project's pull requests could not be checked; see the log.";
      }

      const signals = ctx.project.signals.filter((signal) => signal.kind === "github");
      if (signals.length === 0) {
        const summary = `"${ctx.project.name}" has no GitHub signal, so there were no issues to check. Add one by editing the project.${pullRequests}`;
        ctx.log(summary);
        return { summary };
      }

      // Every work item that came from an issue, or whose issue the CI watch opened, whatever its status: a dropped issue does not come back.
      const known = new Set<string>();
      for (const item of await ctx.listWorkItems()) {
        const issue = linkedIssue(item);
        if (issue) known.add(issueKey(issue.repo, issue.number));
      }

      let created = 0;
      const leftForLabel: string[] = [];
      let alreadyKnown = 0;
      const notes: string[] = [];

      for (const signal of signals) {
        if (ctx.signal.aborted) throw new Error("The job was cancelled.");
        const repo = signal.ref.trim();
        if (!isRepoName(repo)) {
          throw new ShipyardError("invalid", `The GitHub signal "${signal.ref}" is not a repository name. Expected owner/repo.`);
        }
        const exclude = new Set((signal.excludeLabels ?? DEFAULT_EXCLUDE_LABELS).map((label) => label.trim().toLowerCase()));

        ctx.log(`Reading the open issues of ${repo}`);
        const issues = await deps.issues.listOpenIssues(repo);
        ctx.log(`${repo} has ${plural(issues.length, "open issue")}`);
        if (issues.length >= ISSUE_LIMIT) {
          notes.push(`${repo} has ${ISSUE_LIMIT} or more open issues; only the first ${ISSUE_LIMIT} were read.`);
        }

        // Oldest first, so work items are created in the order the issues were opened.
        for (const issue of [...issues].sort((a, b) => a.number - b.number)) {
          const key = issueKey(repo, issue.number);
          if (known.has(key)) {
            alreadyKnown++;
            continue;
          }
          const blocking = issue.labels.find((label) => exclude.has(label.trim().toLowerCase()));
          if (blocking) {
            ctx.log(`Left #${issue.number} for people: it is labelled "${blocking}".`);
            leftForLabel.push(key);
            continue;
          }
          let images: IssueImages | undefined;
          if (deps.issues.readImages) {
            // A failed download is named on the work item; it never stops the intake.
            try {
              images = await deps.issues.readImages(repo, issue);
            } catch (error) {
              const reason = `It could not be read: ${error instanceof Error ? error.message : String(error)}.`;
              const links = attachmentLinks(issue.body);
              images = links.length ? { images: [], skipped: links.map((link) => ({ link, reason })) } : undefined;
            }
            for (const skipped of images?.skipped ?? []) ctx.log(`#${issue.number}: did not store the image ${skipped.link}. ${skipped.reason}`);
          }
          try {
            await ctx.createWorkItem({
              title: issue.title.trim() || `Issue #${issue.number}`,
              intent: issue.body.trim() || "(The issue has no description.)",
              source: {
                type: "github-issue",
                repo,
                number: issue.number,
                url: issue.url,
                labels: issue.labels,
                ...(issue.author ? { author: issue.author } : {}),
              },
              ...(images ? { images } : {}),
            });
            known.add(key);
            created++;
            ctx.log(`Created a work item for #${issue.number}: ${issue.title}`);
          } catch (error) {
            // Someone else created it between the listing and now.
            if (error instanceof ShipyardError && error.code === "conflict") {
              known.add(key);
              alreadyKnown++;
              continue;
            }
            throw error;
          }
        }
      }

      const summary = [
        `Checked ${signals.map((signal) => signal.ref.trim()).join(", ")}:`,
        `${plural(created, "work item")} created,`,
        `${plural(leftForLabel.length, "issue")} left for people because of a label,`,
        `${alreadyKnown} already known.`,
        ...notes,
      ].join(" ") + pullRequests;
      ctx.log(summary);
      // The issues left for people are news only when they differ from the last run's set,
      // or when there is no last set and at least one was left.
      leftForLabel.sort();
      const last = ctx.lastLeftForLabel;
      const labelsChanged = last === undefined ? leftForLabel.length > 0 : leftForLabel.join("\n") !== last.join("\n");
      // Found nothing: nothing created, no change in the issues left for people, no pull request change, no error or note.
      // The core then leaves no record of a run the scheduler started.
      const foundNothing = created === 0 && !labelsChanged && pullRequests === "" && notes.length === 0;
      return foundNothing ? { summary, foundNothing: true, leftForLabel } : { summary, leftForLabel };
    },
  };
}
