import { Button, Checkbox, Group, Modal, Tabs, Textarea } from "@mantine/core";
import { useEffect, useState, type FormEvent } from "react";
import { Link, useParams, useSearchParams } from "react-router-dom";
import { linkedIssue, type IssueReread, type PendingAutoStart, type Project, type RestorePreview, type WorkImage, type WorkItem } from "../../../src/core/types";
import { PENDING_CHANGED_EVENT } from "../App";
import { api, type ListedJob, type WorkDetail } from "../api";
import {
  AccountsByRound,
  ChangeAlerts,
  AtAGlance,
  ChangeDetails,
  ProofOfWork,
  ChangeDiffView,
  DecisionCardView,
  FoldedDetails,
  OverLimitMark,
  PullRequestLink,
  cardOf,
  overrunsOf,
  reviewsOf,
} from "../components/change";
import { IncidentPanel, StartIncidentReview } from "../components/incident";
import { KeptOutputButtons } from "../components/output";
import { ChangePipeline } from "../components/pipeline";
import {
  ActorText,
  AnchorText,
  BudgetInput,
  ErrorNote,
  isBudget,
  JobStatusBadge,
  Loading,
  Markdown,
  Note,
  PageHeader,
  StatusBadge,
  Tag,
  TierBadge,
} from "../components/ui";
import {
  SpecAssumptionList,
  SpecAssumptions,
  SpecDetails,
  SpecQuestionList,
  WorkPath,
  WorkSourceText,
  WorkStatusBadge,
  isSpecPayload,
} from "../components/work";
import {
  KIND_LABEL,
  canRereadIssue,
  MAX_REVIEW_ROUNDS,
  formatDateTime,
  formatUsd,
  isIncidentItem,
  isJobActive,
  shortCommit,
  skillsUsedLine,
  specAssumptionsOf,
  specQuestionsOf,
} from "../lib/model";
import { useAsync } from "../lib/useAsync";

export function WorkItemPage() {
  const { projectId = "", workItemId = "" } = useParams();
  const [search, setSearch] = useSearchParams();
  const work = useAsync(() => api.getWorkItem(projectId, workItemId), [projectId, workItemId], {
    pollMs: 2500,
    // In review, tasks follow one another on their own, so the page keeps up with them.
    shouldPoll: (d) =>
      d.item.status === "shaping" ||
      d.item.status === "building" ||
      (d.item.status === "in-review" && !d.change?.held) ||
      (d.jobs ?? []).some((j) => j.type === "incident-review" && isJobActive(j.status)) ||
      d.autoStart !== undefined,
  });
  const detail = useAsync(() => api.getProject(projectId), [projectId]);
  const status = work.data?.item.status;
  // A change of status changes the sidebar's counts (a spec to review, one less open item).
  useEffect(() => {
    if (status !== undefined) window.dispatchEvent(new Event(PENDING_CHANGED_EVENT));
  }, [status]);
  // Jobs are only needed to offer Shape (is the project free?) and to follow a running one.
  const jobs = useAsync(() => api.listJobs(projectId), [projectId, status], {
    pollMs: 2500,
    shouldPoll: (list) => list.some((j) => isJobActive(j.status)),
  });

  if (work.error && !work.data) {
    return (
      <div className="page narrow">
        <PageHeader crumbs={[<Link to={`/projects/${projectId}/work`}>Work</Link>]} title="Work item" />
        <ErrorNote error={work.error} onRetry={() => void work.reload()} />
      </div>
    );
  }
  if (!work.data) {
    return (
      <div className="page narrow">
        <Loading what="Loading the work item" />
      </div>
    );
  }

  const { item, spec, specItem, changeItem, change, incidentReview } = work.data;
  const project = detail.data?.project;
  const areas = detail.data?.policy.codeAreas;
  const activeJobs = (jobs.data ?? []).filter((j) => isJobActive(j.status));
  const limit = project?.concurrency ?? 1;
  // The job that stops a new start for this item: one of its own, or any when every slot is taken.
  const activeJob =
    activeJobs.find((j) => j.params?.workItemId === item.id) ?? (activeJobs.length >= limit ? activeJobs[0] : undefined);
  const shapeJob = (jobs.data ?? []).find((j) => j.type === "shape" && j.params?.workItemId === item.id);
  // The API lists jobs newest first, so this is the latest build of this work item.
  const buildJob = (jobs.data ?? []).find((j) => j.type === "build" && j.params?.workItemId === item.id);
  const closed = item.status === "done" || item.status === "dropped";
  // This work item's jobs, oldest first. An older server does not send them, so fall back to the project's list.
  const itemJobs =
    work.data.jobs ??
    (jobs.data ?? [])
      .filter((j) => j.params?.workItemId === item.id)
      .sort((x, y) => x.createdAt.localeCompare(y.createdAt));
  const inFlight = item.status === "in-review" || item.status === "change-review" || item.status === "incident-review" || item.status === "done";
  const reload = () => {
    void work.reload();
    void jobs.reload();
  };
  const lastRound = change ? reviewsOf(change).at(-1) : undefined;
  // The lower half in tabs, kept in `?tab=`; the first one there is shown by default.
  const tabs = [
    ...(change && inFlight
      ? [
          { value: "pipeline", label: "From build to merge" },
          { value: "change", label: "The change" },
        ]
      : []),
    ...(change && !inFlight && change.next === null ? [{ value: "last", label: "Last attempt" }] : []),
    ...(spec ? [{ value: "spec", label: "Accepted spec" }] : []),
    { value: "intent", label: "Intent" },
  ];
  const tabParam = search.get("tab");
  const tab = tabs.some((t) => t.value === tabParam) ? tabParam! : tabs[0]!.value;
  const setTab = (value: string) => setSearch(value === tabs[0]!.value ? {} : { tab: value }, { replace: true });

  return (
    <div className="page narrow">
      <PageHeader
        crumbs={[<Link to="/">Projects</Link>, <Link to={`/projects/${projectId}`}>{project?.name ?? projectId}</Link>, <Link to={`/projects/${projectId}/work`}>Work</Link>]}
        title={item.title}
      />

      <div className="item-badges">
        <WorkStatusBadge status={item.status} />
        <code>{item.id}</code>
      </div>

      <WorkPath status={item.status} incident={isIncidentItem(item)} />

      <dl className="meta">
        <div>
          <dt>Source</dt>
          <dd>
            <WorkSourceText source={item.source} />
          </dd>
        </div>
        {item.source.type === "github-issue" && item.source.author ? (
          <div>
            <dt>Issue author</dt>
            <dd>{item.source.author}</dd>
          </div>
        ) : null}
        {item.source.type === "github-issue" && item.source.labels.length > 0 ? (
          <div>
            <dt>Labels</dt>
            <dd>
              {item.source.labels.map((l) => (
                <Tag key={l}>{l}</Tag>
              ))}
            </dd>
          </div>
        ) : null}
        <div>
          <dt>Added by</dt>
          <dd>
            <ActorText actor={item.createdBy} />
          </dd>
        </div>
        <div>
          <dt>Added</dt>
          <dd>{formatDateTime(item.createdAt)}</dd>
        </div>
        <div>
          <dt>Last change</dt>
          <dd>{formatDateTime(item.updatedAt)}</dd>
        </div>
      </dl>

      {work.error ? <Note tone="warn">Couldn't refresh just now: {work.error.message}</Note> : null}

      {canRereadIssue(item) ? <RereadIssue item={item} onRead={reload} /> : null}

      {item.keptBranch && !closed ? (
        <section className="panel kept-branch">
          <h3>Kept branch</h3>
          <p>
            You rejected the last change and kept its branch <code>{item.keptBranch.branch}</code>
            {item.keptBranch.prUrl ? (
              <>
                {" "}
                (its pull request{" "}
                <a href={item.keptBranch.prUrl} target="_blank" rel="noreferrer noopener">
                  {item.keptBranch.prUrl}
                </a>{" "}
                was closed; the branch stays on GitHub too)
              </>
            ) : null}
            . Its worktree is at <code>{item.keptBranch.path}</code>.
          </p>
          <p className="muted">
            Building this work item again continues from this branch, and the new change includes its earlier commits.
            The branch and its worktree are removed when the work item is done or dropped.
          </p>
        </section>
      ) : null}

      {item.failedBuild && !closed ? <FailedBuildPanel item={item} jobs={itemJobs} onRemoved={reload} /> : null}

      <AutomationNote waiting={work.data.autoStart} jobs={itemJobs} activeJob={activeJob} />

      <RunningNow
        projectId={projectId}
        itemId={item.id}
        limit={limit}
        activeJobs={activeJobs}
        waiting={detail.data?.waiting ?? []}
      />

      {item.status === "incident-review" || (incidentReview && item.status === "done") ? (
        <IncidentPanel
          item={item}
          review={incidentReview ?? { projectId, workItemId: item.id, state: "waiting", summary: "", whys: [], factors: [], actions: [], limitation: "", startedAt: item.updatedAt, startedBy: item.createdBy }}
          jobs={itemJobs}
          onChanged={reload}
        />
      ) : null}

      {isIncidentItem(item) && !closed && item.status !== "incident-review" ? <StartIncidentReview item={item} onStarted={reload} /> : null}

      {item.status === "new" ? (
        <NextStepNew
          item={item}
          project={project}
          activeJob={activeJob}
          lastSpec={specItem}
          lastShapeJob={shapeJob}
          onStarted={() => {
            void work.reload();
            void jobs.reload();
          }}
        />
      ) : null}

      {item.status === "shaping" ? (
        <section className="panel">
          <h3>Shaping</h3>
          <p>
            An agent is reading the collective memory and the code to draft a short spec. The draft will wait in
            the review queue; nothing is built until you accept it.
          </p>
          {shapeJob ? (
            <p>
              <Button component={Link} variant="default" to={`/projects/${shapeJob.projectId}/jobs/${shapeJob.id}`}>
                Follow the job
              </Button>
            </p>
          ) : null}
          <ShapeSkills job={shapeJob} />
        </section>
      ) : null}

      {item.status === "spec-review" ? (
        <section className="panel">
          <h3>A drafted spec is waiting for you</h3>
          <p>
            Read it in the review queue. Accepting it authorises the work and marks this item ready to build.
            Rejecting it sends the item back to new.
          </p>
          {item.specItemId ? (
            <p>
              <Button component={Link} to={`/projects/${projectId}/queue/${item.specItemId}`}>
                Review the spec
              </Button>
            </p>
          ) : (
            <Note tone="warn">The review item for this spec could not be found.</Note>
          )}
          <ShapeSkills job={shapeJob} />
        </section>
      ) : null}

      {item.status === "spec-review" &&
      specItem &&
      specItem.id === item.specItemId &&
      isSpecPayload(specItem.payload) ? (
        <SpecAssumptions
          item={specItem}
          spec={specItem.payload}
          editable={specItem.status === "pending"}
          onChanged={() => void work.reload()}
        />
      ) : null}

      {item.status === "ready" ? (
        <NextStepBuild
          item={item}
          project={project}
          activeJob={activeJob}
          lastChange={changeItem}
          lastBuildJob={buildJob}
          onStarted={() => {
            void work.reload();
            void jobs.reload();
          }}
        />
      ) : null}

      {item.status === "ready" ? (
        <ReshapeForm
          item={item}
          onStarted={() => {
            void work.reload();
            void jobs.reload();
          }}
        />
      ) : null}

      {item.status === "building" ? (
        <section className="panel">
          <h3>Building</h3>
          <p>
            An agent is implementing the accepted spec in its own worktree, on a branch named{" "}
            <code>shipyard/{item.id}</code>. It can only create and edit files there: it cannot run commands, use git
            or reach the network. When it finishes, the shipyard commits its work and runs the project's checks.
          </p>
          <p>
            Your checkout's working tree is not touched. When the build ends, the shipyard opens a pull request if the
            project has a GitHub repository, and a second agent reviews the change. Only then does it merge (tier 1)
            or come to you (tier 2 and 3).
          </p>
          {buildJob ? (
            <p>
              <Button component={Link} variant="default" to={`/projects/${buildJob.projectId}/jobs/${buildJob.id}`}>
                Follow the job
              </Button>{" "}
              <span className="muted">
                {isJobActive(buildJob.status)
                  ? `${formatUsd(buildJob.spentUsd)} of ${formatUsd(buildJob.budgetUsd)} spent so far`
                  : ""}
              </span>
            </p>
          ) : null}
        </section>
      ) : null}

      {item.status === "in-review" ? (
        <section className="panel">
          <h3>In review</h3>
          <p>
            The change is built. It now goes through the tasks below, each a job of its own: a pull request, a review
            by a second agent, and a revision for each round that asks for changes. After a passed review it merges
            if every file is in a tier 1 area; otherwise it comes to you. After {MAX_REVIEW_ROUNDS} rounds without a
            pass it comes to you whatever its tier.
          </p>
          {change ? (
            <p>
              Governing tier so far: <TierBadge tier={change.tier} context="change" />
            </p>
          ) : (
            <Note tone="warn">The record of this change could not be found.</Note>
          )}
        </section>
      ) : null}

      {item.status === "change-review" ? (
        <section className="panel">
          <h3>A built change is waiting for you</h3>
          {change ? <ChangeAlerts change={change} /> : null}
          <p>
            Read it in the review queue: the agent's account, the files with their areas and tiers, the check results,
            the agent review and the diff. Accepting it merges it
            {change?.pr ? (
              <>
                {" "}
                through pull request <PullRequestLink pr={change.pr} />
              </>
            ) : (
              " into the default branch of the local checkout"
            )}
            . Rejecting it discards the branch and sends this item back to ready.
          </p>
          {changeItem ? (
            <p>
              Governing tier: <TierBadge tier={changeItem.tier} context="change" />
            </p>
          ) : null}
          {item.changeItemId ? (
            <p>
              <Button component={Link} to={`/projects/${projectId}/queue/${item.changeItemId}`}>
                Review the change
              </Button>
            </p>
          ) : (
            <Note tone="warn">The review item for this change could not be found.</Note>
          )}
        </section>
      ) : null}

      {item.status === "done" ? (
        <section className="panel">
          <h3>Done</h3>
          {change?.pr ? (
            <p>
              The change was merged on GitHub through pull request <PullRequestLink pr={change.pr} />
              {item.mergeCommit ? (
                <>
                  {" "}
                  as commit <code title={item.mergeCommit}>{shortCommit(item.mergeCommit)}</code>
                </>
              ) : null}
              . The local checkout is brought up to date when it is on its default branch and clean.
            </p>
          ) : (
            <p>
              The change was merged into the default branch of the local checkout
              {item.mergeCommit ? (
                <>
                  {" "}
                  as commit <code title={item.mergeCommit}>{shortCommit(item.mergeCommit)}</code>
                </>
              ) : null}
              . Nothing was pushed; publishing the merge is up to you.
            </p>
          )}
          {changeItem?.decision ? (
            <p className="muted">
              {changeItem.decision.mode === "auto" ? (
                <>
                  <Tag tone="warn">Not reviewed by a person</Tag> Merged automatically: every file
                  was in a tier 1 area, the checks passed and a second agent's review passed
                </>
              ) : changeItem.decision.mode === "outside" ? (
                <>
                  <Tag tone="warn">Decided on GitHub</Tag> The pull request was merged on GitHub, not
                  through the shipyard, so the tier rules were not applied to that decision. The shipyard noticed and
                  recorded it
                </>
              ) : (
                <>
                  Accepted by <ActorText actor={changeItem.decision.by} />
                </>
              )}{" "}
              on {formatDateTime(changeItem.decision.at)}.
            </p>
          ) : null}
          {item.changeItemId ? (
            <p>
              <Link to={`/projects/${projectId}/queue/${item.changeItemId}?status=all`}>See the change that was merged</Link>
            </p>
          ) : null}
        </section>
      ) : null}

      {item.status === "done" || item.status === "incident-review" ? (
        <LearnSection
          item={item}
          project={project}
          jobs={(jobs.data ?? itemJobs).filter((j) => j.type === "learn" && j.params?.workItemId === item.id)}
          activeJob={activeJob}
          onStarted={reload}
        />
      ) : null}

      {item.status === "dropped" ? (
        <section className="panel">
          <h3>Dropped</h3>
          <p>{item.dropReason ?? "No reason was recorded."}</p>
          <RestoreForm item={item} onRestored={() => void work.reload()} />
        </section>
      ) : null}

      <Tabs value={tab} onChange={(value) => setTab(value ?? tabs[0]!.value)} mt="xl">
        <Tabs.List mb="md">
          {tabs.map((t) => (
            <Tabs.Tab key={t.value} value={t.value}>
              {t.label}
            </Tabs.Tab>
          ))}
        </Tabs.List>

      {change && inFlight ? (
        <>
          <Tabs.Panel value="pipeline">
          <section>
            <h2>From build to merge</h2>
            <p className="section-lead">Every task this change went through, each one a job with its own log.</p>
            {item.status === "in-review" ? <ChangeAlerts change={change} /> : null}
            <ChangePipeline
              item={item}
              change={change}
              jobs={itemJobs}
              changeItem={changeItem}
              project={project}
              activeJob={activeJob}
              onStarted={reload}
            />
          </section>
          </Tabs.Panel>
          <Tabs.Panel value="change">
          <section>
            <h2>The change</h2>
            <p className="section-lead">
              {item.status === "change-review" && change.itemId ? (
                <>
                  This is what you decide on. <Link to={`/projects/${projectId}/queue/${change.itemId}`}>Open it in the review queue</Link>{" "}
                  to accept or reject it.
                </>
              ) : (
                "What was built, as it stands now."
              )}
            </p>
            {cardOf(change) ? <DecisionCardView card={cardOf(change)!} overruns={overrunsOf(change)} /> : null}
            <AtAGlance projectId={projectId} workItemId={item.id} change={change} criteria={spec?.acceptanceCriteria ?? []} />
            <FoldedDetails folded={!!cardOf(change)}>
              <ProofOfWork projectId={projectId} workItemId={item.id} change={change} criteria={spec?.acceptanceCriteria ?? []} />
              <h3>
                {Array.isArray(change.accounts) && change.accounts.length > 0 ? "The accounts, by round" : "The builder's account"}{" "}
                <OverLimitMark overruns={overrunsOf(change)} field="account" />
              </h3>
              <p className="muted">
                Written by the agent that built the change, and by the reviser for each round after it; no account
                is rewritten. The reviewing agent does not see them; the files, tiers, checks, review and diff below
                come from the shipyard.
              </p>
              <AccountsByRound change={change} />
              <ChangeDetails change={change} areas={areas} />
              <section>
                <h3>Diff</h3>
                <ChangeDiffView projectId={projectId} workItemId={item.id} version={change.headCommit} />
              </section>
            </FoldedDetails>
          </section>
          </Tabs.Panel>
        </>
      ) : null}

      {change && !inFlight && change.next === null ? (
        <Tabs.Panel value="last">
        <section>
            <h2>The last attempt at this work item</h2>
            <ChangePipeline
              item={item}
              change={change}
              jobs={itemJobs}
              changeItem={changeItem}
              project={project}
              activeJob={activeJob}
              onStarted={reload}
            />
            {lastRound ? (
              <p className="muted">
                Its last review round {lastRound.passed ? "passed" : "asked for changes"}. A new build is given that
                round's findings and the rejection note.
              </p>
            ) : null}
        </section>
        </Tabs.Panel>
      ) : null}

      {spec ? (
        <Tabs.Panel value="spec">
        <section>
          <h2>Accepted spec</h2>
          <ShapeSkills job={shapeJob} />
          {spec.acceptance.mode === "auto" ? (
            <Note tone="warn">
              <Tag tone="warn">Not reviewed by a person</Tag> Spec accepted automatically on{" "}
              {formatDateTime(spec.acceptance.at)}
              {spec.acceptance.setting ? (
                <>
                  {" "}
                  by the setting "{AUTOMATION_SETTING_LABEL[spec.acceptance.setting]}" (
                  <code>automation.{spec.acceptance.setting}</code>)
                </>
              ) : null}
              . A change that goes beyond the areas it names, or past tier 1, is held for you.
            </Note>
          ) : null}
          {cardOf(spec) ? <DecisionCardView card={cardOf(spec)!} overruns={overrunsOf(spec)} /> : null}
          {cardOf(spec) ? (
            <>
              {spec.openQuestions.length > 0 ? (
                <section>
                  <h4>Open questions</h4>
                  <SpecQuestionList questions={specQuestionsOf(spec.openQuestions, spec.questions)} />
                </section>
              ) : null}
              {spec.assumptions && spec.assumptions.length > 0 ? (
                <section>
                  <h4>Assumptions</h4>
                  <p className="muted">
                    Open points the shaping agent settled itself, not your word. One you replaced was given as your
                    answer.
                  </p>
                  <SpecAssumptionList assumptions={specAssumptionsOf(spec.assumptions, spec.assumptionRecords)} />
                </section>
              ) : null}
            </>
          ) : null}
          <FoldedDetails folded={!!cardOf(spec)}>
          <dl className="meta">
            <div>
              <dt>Accepted by</dt>
              <dd>
                <ActorText actor={spec.acceptance.by} />
                {spec.acceptance.edited ? " after edits" : ""}
              </dd>
            </div>
            <div>
              <dt>Accepted</dt>
              <dd>{formatDateTime(spec.acceptance.at)}</dd>
            </div>
            <div>
              <dt>True as of</dt>
              <dd>
                <AnchorText anchor={spec.anchor} />
              </dd>
            </div>
            <div>
              <dt>Review item</dt>
              <dd>
                <Link to={`/projects/${projectId}/queue/${spec.source.itemId}?status=all`}>{spec.source.itemId}</Link>
              </dd>
            </div>
          </dl>
          {overrunsOf(spec).some((overrun) => overrun.field === "body") ? (
            <p>
              <OverLimitMark overruns={overrunsOf(spec)} field="body" />
            </p>
          ) : null}
          <div className="body-box">
            <Markdown text={spec.body} />
          </div>
          <SpecDetails
            projectId={projectId}
            spec={spec}
            areas={areas}
            questions={spec.questions}
            assumptionRecords={spec.assumptionRecords}
            hideQuestions={!!cardOf(spec)}
            hideAssumptions={!!cardOf(spec)}
          />
          </FoldedDetails>
        </section>
        </Tabs.Panel>
      ) : null}

      <Tabs.Panel value="intent">
      <section>
        <h2>Intent</h2>
        <p className="section-lead">
          What was asked for, in the requester's words
          {item.source.type === "github-issue" ? ", copied from the issue when it was picked up" : ""}.
        </p>
        <div className="body-box">
          <Markdown text={item.intent} />
        </div>
        <IssueImages item={item} />
      </section>
      </Tabs.Panel>
      </Tabs>

      {!closed ? <DropForm item={item} onDropped={() => void work.reload()} /> : null}
    </div>
  );
}

const AUTOMATION_SETTING_LABEL: Record<PendingAutoStart["setting"], string> = {
  buildOnSpecAccepted: "Build when a spec is accepted",
  shapeOnArrival: "Shape new work items as they arrive",
  acceptTier1Specs: "Accept specs that stay in tier 1 areas",
  assumeInTier1: "Let the shaping agent record assumptions",
  learnAfterMerge: "Learn from answers after a merge",
};
/** The skills the latest shape job used, linked to it. Nothing when it was offered none. */
function ShapeSkills({ job }: { job: ListedJob | undefined }) {
  const line = job ? skillsUsedLine([job]) : undefined;
  if (!job || !line) return null;
  return (
    <p className="muted">
      Shaping: {line}. <Link to={`/projects/${job.projectId}/jobs/${job.id}`}>Shape job</Link>
    </p>
  );
}

const STEP_LABEL: Record<string, string> = { shape: "Shaping", build: "Building", learn: "Learning" };

/**
 * After the merge: the learn jobs of this work item with the memory proposals each made and their
 * status, and a button to start one by hand.
 */
function LearnSection({
  item,
  project,
  jobs,
  activeJob,
  onStarted,
}: {
  item: WorkItem;
  project: Project | undefined;
  /** This work item's learn jobs, in any order. */
  jobs: ListedJob[];
  activeJob: ListedJob | undefined;
  onStarted: () => void;
}) {
  const [budget, setBudget] = useState("1");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<Error | undefined>(undefined);
  const ordered = [...jobs].sort((x, y) => x.createdAt.localeCompare(y.createdAt));
  // Reloaded whenever a learn job appears, ends or proposes something.
  const key = ordered.map((j) => `${j.id}:${j.status}:${j.itemIds.length}`).join(",");
  const details = useAsync(() => Promise.all(ordered.map((j) => api.getJob(j.id))), [key], {
    pollMs: 2500,
    shouldPoll: (list) => list.some((d) => isJobActive(d.job.status)),
  });

  const amount = Number(budget);
  const valid = isBudget(budget);

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (!valid) return;
    setBusy(true);
    setError(undefined);
    try {
      await api.startJob(item.projectId, { type: "learn", budgetUsd: amount, params: { workItemId: item.id } });
      onStarted();
    } catch (e) {
      setError(e instanceof Error ? e : new Error(String(e)));
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="panel">
      <h3>Learn</h3>
      <p>
        Learn asks an agent to read how you settled this work item (the open questions you answered or discarded, the
        assumptions you replaced, your notes on rejected drafts and changes) and to propose decisions and system map
        entries for what is likely to come up again. Each proposal waits in the review queue; nothing reaches the
        memory until you accept it.
      </p>
      {(details.data ?? []).length > 0 ? (
        <ul className="plain-list">
          {(details.data ?? []).map(({ job, items }) => (
            <li key={job.id}>
              <Link to={`/projects/${job.projectId}/jobs/${job.id}`}>Learn job</Link> <JobStatusBadge status={job.status} />{" "}
              <span className="muted">
                {job.startedBy.kind === "system" && job.startedBy.id === "automation"
                  ? "started automatically after the merge"
                  : "started by hand"}
                , {formatDateTime(job.createdAt)}
              </span>
              {job.summary ? <div className="muted">{job.summary}</div> : null}
              {items.length > 0 ? (
                <ul>
                  {items.map((proposal) => (
                    <li key={proposal.id}>
                      {KIND_LABEL[proposal.kind]}:{" "}
                      <Link to={`/projects/${item.projectId}/queue/${proposal.id}?status=all`}>{proposal.title}</Link>{" "}
                      <StatusBadge status={proposal.status} />
                    </li>
                  ))}
                </ul>
              ) : !isJobActive(job.status) ? (
                <div className="muted">No proposal.</div>
              ) : null}
            </li>
          ))}
        </ul>
      ) : null}
      {details.error ? <ErrorNote error={details.error} onRetry={() => void details.reload()} /> : null}
      {project && !project.repo.path ? (
        <Note tone="info">
          Learn needs a local checkout to read, and this project has no checkout path set.{" "}
          <Link to={`/projects/${project.id}/edit`}>Edit the project</Link> to add one.
        </Note>
      ) : activeJob ? (
        <BusyNote job={activeJob} item={item} project={project} />
      ) : (
        <form className="start-job plain" onSubmit={submit}>
          <BudgetInput
            value={budget}
            onChange={setBudget}
            hint="The job stops when it reaches this amount and asks you whether to continue."
          />
          <Button variant="default" type="submit" disabled={busy || !valid}>
            {busy ? "Starting…" : "Learn"}
          </Button>
          {error ? <ErrorNote error={error} /> : null}
        </form>
      )}
    </section>
  );
}

/** Why a step cannot start now: this item already has a job, or every slot of the project is taken. */
function BusyNote({ job, item, project }: { job: ListedJob; item: WorkItem; project: Project | undefined }) {
  const limit = project?.concurrency ?? 1;
  if (job.params?.workItemId === item.id) {
    return (
      <Note tone="info">
        A {job.type} job is running for this work item. <Link to={`/projects/${job.projectId}/jobs/${job.id}`}>Follow it</Link>. A work item
        runs one job at a time.
      </Note>
    );
  }
  return (
    <Note tone="info">
      Another job is running for this project. <Link to={`/projects/${job.projectId}/jobs/${job.id}`}>Follow it</Link>.{" "}
      {limit === 1
        ? "Only one job runs per project at a time."
        : `This project runs up to ${limit} jobs at a time and all of them are in use.`}
    </Note>
  );
}

/** The project's running jobs and the automatic starts waiting for a slot, when more than one job may run. */
function RunningNow({
  projectId,
  itemId,
  limit,
  activeJobs,
  waiting,
}: {
  projectId: string;
  itemId: string;
  limit: number;
  activeJobs: ListedJob[];
  waiting: PendingAutoStart[];
}) {
  if (limit <= 1 || (activeJobs.length === 0 && waiting.length === 0)) return null;
  return (
    <section className="panel">
      <h3>Running now in this project</h3>
      <p className="muted">
        {activeJobs.length} of {limit} jobs at a time in use.
      </p>
      {activeJobs.length > 0 ? (
        <ul>
          {activeJobs.map((j) => (
            <li key={j.id}>
              <Link to={`/projects/${j.projectId}/jobs/${j.id}`}>{j.type}</Link> ({j.status})
              {typeof j.params?.workItemId === "string" ? (
                j.params.workItemId === itemId ? (
                  " for this work item"
                ) : (
                  <>
                    {" "}
                    for <Link to={`/projects/${projectId}/work/${j.params.workItemId}`}>{j.params.workItemId}</Link>
                  </>
                )
              ) : null}
            </li>
          ))}
        </ul>
      ) : null}
      {waiting.length > 0 ? (
        <>
          <h4>Waiting for a free slot</h4>
          <ol>
            {waiting.map((w) => (
              <li key={`${w.workItemId}-${w.type}`}>
                {STEP_LABEL[w.type] ?? w.type}{" "}
                {w.workItemId === itemId ? (
                  "this work item"
                ) : (
                  <Link to={`/projects/${projectId}/work/${w.workItemId}`}>{w.workItemId}</Link>
                )}
                , asked {formatDateTime(w.requestedAt)}
              </li>
            ))}
          </ol>
        </>
      ) : null}
    </section>
  );
}

/** Says when a step of this item was started by an automation setting, or is waiting to be. */
function AutomationNote({
  waiting,
  jobs,
  activeJob,
}: {
  waiting: PendingAutoStart | undefined;
  jobs: ListedJob[];
  activeJob: ListedJob | undefined;
}) {
  const automatic = jobs.filter(
    (j) =>
      (j.type === "shape" || j.type === "build" || j.type === "learn") &&
      j.startedBy.kind === "system" &&
      j.startedBy.id === "automation",
  );
  if (!waiting && automatic.length === 0) return null;
  return (
    <section className="panel">
      <h3>Automatic steps</h3>
      {waiting ? (
        <Note tone="info">
          {STEP_LABEL[waiting.type] ?? waiting.type} will start by itself, with a budget of {formatUsd(waiting.budgetUsd)},
          as soon as a slot is free (setting “{AUTOMATION_SETTING_LABEL[waiting.setting]}”, asked{" "}
          {formatDateTime(waiting.requestedAt)}).{" "}
          {activeJob ? (
            <>
              The project is busy with <Link to={`/projects/${activeJob.projectId}/jobs/${activeJob.id}`}>another job</Link>. Waiting work items start
              oldest first.
            </>
          ) : (
            "Waiting work items start oldest first."
          )}
        </Note>
      ) : null}
      {automatic.length > 0 ? (
        <ul>
          {automatic.map((j) => (
            <li key={j.id}>
              {STEP_LABEL[j.type] ?? j.type} was started automatically by the project's settings, not by a person, on{" "}
              {formatDateTime(j.createdAt)}: <Link to={`/projects/${j.projectId}/jobs/${j.id}`}>{j.status}</Link>. A failed or cancelled
              automatic step is not retried; you decide what happens next.
            </li>
          ))}
        </ul>
      ) : null}
    </section>
  );
}

function NextStepNew({
  item,
  project,
  activeJob,
  lastSpec,
  lastShapeJob,
  onStarted,
}: {
  item: WorkItem;
  project: Project | undefined;
  activeJob: ListedJob | undefined;
  lastSpec: WorkDetail["specItem"];
  lastShapeJob: ListedJob | undefined;
  onStarted: () => void;
}) {
  const [budget, setBudget] = useState("2");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<Error | undefined>(undefined);

  const amount = Number(budget);
  const valid = isBudget(budget);

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (!valid) return;
    setBusy(true);
    setError(undefined);
    try {
      await api.startJob(item.projectId, { type: "shape", budgetUsd: amount, params: { workItemId: item.id } });
      onStarted();
    } catch (e) {
      setError(e instanceof Error ? e : new Error(String(e)));
      setBusy(false);
    }
  }

  return (
    <section className="panel">
      <h3>Next step: Shape</h3>
      {lastSpec && lastSpec.status === "rejected" ? (
        <Note tone="warn">
          <p>
            The last drafted spec was rejected
            {lastSpec.decision?.note ? (
              <>
                : <em>{lastSpec.decision.note}</em>
              </>
            ) : (
              "."
            )}
          </p>
          <p>
            <Link to={`/projects/${item.projectId}/queue/${lastSpec.id}?status=all`}>See that draft</Link>. A new Shape run
            is given the rejection note.
          </p>
        </Note>
      ) : lastSpec && lastSpec.status === "replaced" ? (
        <Note tone="info">
          You asked for the last draft to be redrafted with your answers to its open questions.{" "}
          <Link to={`/projects/${item.projectId}/queue/${lastSpec.id}?status=all`}>See that draft</Link>. The Shape run that
          request started was given those answers; a Shape run started here is not.
        </Note>
      ) : null}
      {lastShapeJob && lastShapeJob.status === "failed" ? (
        <Note tone="error">
          The last Shape run failed. <Link to={`/projects/${lastShapeJob.projectId}/jobs/${lastShapeJob.id}`}>See what happened</Link>.
        </Note>
      ) : null}
      <p>
        Shape asks an agent to read the collective memory and the code, then draft a short spec with acceptance
        criteria, the areas it touches and any questions it could not answer. The draft waits for your review.
      </p>
      {project && !project.repo.path ? (
        <Note tone="info">
          Shape needs a local checkout to read, and this project has no checkout path set.{" "}
          <Link to={`/projects/${project.id}/edit`}>Edit the project</Link> to add one.
        </Note>
      ) : activeJob ? (
        <BusyNote job={activeJob} item={item} project={project} />
      ) : (
        <form className="start-job plain" onSubmit={submit}>
          <BudgetInput
            value={budget}
            onChange={setBudget}
            hint="The job stops when it reaches this amount and asks you whether to continue."
          />
          <Button type="submit" disabled={busy || !valid}>
            {busy ? "Starting…" : "Shape this work item"}
          </Button>
          {error ? <ErrorNote error={error} /> : null}
        </form>
      )}
    </section>
  );
}

function NextStepBuild({
  item,
  project,
  activeJob,
  lastChange,
  lastBuildJob,
  onStarted,
}: {
  item: WorkItem;
  project: Project | undefined;
  activeJob: ListedJob | undefined;
  lastChange: WorkDetail["changeItem"];
  lastBuildJob: ListedJob | undefined;
  onStarted: () => void;
}) {
  const [budget, setBudget] = useState("5");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<Error | undefined>(undefined);

  const amount = Number(budget);
  const valid = isBudget(budget);
  const checks = project?.build?.checks ?? [];

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (!valid) return;
    setBusy(true);
    setError(undefined);
    try {
      await api.startJob(item.projectId, { type: "build", budgetUsd: amount, params: { workItemId: item.id } });
      onStarted();
    } catch (e) {
      setError(e instanceof Error ? e : new Error(String(e)));
      setBusy(false);
    }
  }

  return (
    <section className="panel">
      <h3>Next step: Build</h3>
      {lastChange && lastChange.status === "rejected" ? (
        <Note tone="warn">
          <p>
            The last built change was rejected
            {lastChange.decision?.note ? (
              <>
                : <em>{lastChange.decision.note}</em>
              </>
            ) : (
              "."
            )}
          </p>
          <p>
            <Link to={`/projects/${item.projectId}/queue/${lastChange.id}?status=all`}>See that change</Link>. A new build
            {item.keptBranch ? " continues from the kept branch" : " starts from a fresh branch"} and is given the
            rejection note.
          </p>
        </Note>
      ) : null}
      {lastBuildJob && (lastBuildJob.status === "failed" || lastBuildJob.status === "cancelled") ? (
        <Note tone="error">
          The last build {lastBuildJob.status === "failed" ? "failed" : "was cancelled"}
          {item.keptBranch
            ? ". The kept branch stays."
            : item.failedBuild?.jobId === lastBuildJob.id
              ? ": its checks still failed, and its branch is kept, local only, as shown above."
              : ", and its branch was removed."}{" "}
          <Link to={`/projects/${lastBuildJob.projectId}/jobs/${lastBuildJob.id}`}>See what happened</Link>.
        </Note>
      ) : null}
      <p>
        Build asks an agent to implement the accepted spec on its own branch, in a separate worktree. The agent can
        only create and edit files there. The shipyard then runs the project's checks, compares every changed path
        with the autonomy policy, and puts the change in the review queue. Nothing reaches the default branch until
        the change is accepted, except a change that only touches tier 1 areas, passes its checks and passes a
        second agent's review. The budget you give covers the whole change: build, reviews and revisions.
      </p>
      {!project ? null : project.mode.access !== "act" ? (
        <Note tone="info">
          <strong>This project is observe-only, so nothing can be built.</strong> Agents write nothing to it, whatever
          the tiers say. To allow building, <Link to={`/projects/${project.id}/edit`}>edit the project</Link> and
          switch what agents may do to acting.
        </Note>
      ) : !project.repo.path ? (
        <Note tone="info">
          Build needs a local git checkout, and this project has no checkout path set.{" "}
          <Link to={`/projects/${project.id}/edit`}>Edit the project</Link> to add one.
        </Note>
      ) : activeJob ? (
        <BusyNote job={activeJob} item={item} project={project} />
      ) : (
        <>
          {checks.length === 0 ? (
            <Note tone="warn">
              This project has no check commands, so nothing will test the change before it reaches you, and no change
              can merge on its own. <Link to={`/projects/${project.id}/edit`}>Edit the project</Link> to add them.
            </Note>
          ) : (
            <p className="muted">
              Checks that will run: {checks.map((c, i) => (
                <span key={i}>
                  {i > 0 ? ", " : ""}
                  <code>{c}</code>
                </span>
              ))}
              .
            </p>
          )}
          <form className="start-job plain" onSubmit={submit}>
            <BudgetInput
              value={budget}
              onChange={setBudget}
              hint="One budget for the whole change, from build to merge. If the build itself reaches it, its branch is removed. If a later task would exceed it, the chain stops and waits for you."
            />
            <Button type="submit" disabled={busy || !valid}>
              {busy ? "Starting…" : "Build this work item"}
            </Button>
            {error ? <ErrorNote error={error} /> : null}
          </form>
        </>
      )}
    </section>
  );
}

/** The images stored from the issue, each with its link in the text, and the links that were not stored, with why. */
function IssueImages({ item }: { item: WorkItem }) {
  const images = item.images ?? [];
  const skipped = item.skippedImages ?? [];
  if (images.length === 0 && skipped.length === 0) return null;
  return (
    <>
      {images.length > 0 ? (
        <>
          <h3>Images from the issue</h3>
          <p className="section-lead">Downloaded from the issue and given to the agents as files. They never become part of a change.</p>
          {images.map((image) => (
            <StoredImage key={image.file} item={item} image={image} />
          ))}
        </>
      ) : null}
      {skipped.length > 0 ? (
        <Note tone="warn">
          <p>These images linked from the issue were not stored, so the agents cannot see them:</p>
          <ul>
            {skipped.map((entry) => (
              <li key={entry.link}>
                <a href={entry.link} target="_blank" rel="noreferrer">
                  {entry.link}
                </a>
                : {entry.reason}
              </li>
            ))}
          </ul>
        </Note>
      ) : null}
    </>
  );
}

function StoredImage({ item, image }: { item: WorkItem; image: WorkImage }) {
  const [url, setUrl] = useState<string | undefined>(undefined);
  const [error, setError] = useState<Error | undefined>(undefined);
  useEffect(() => {
    let current: string | undefined;
    let live = true;
    api.workImageUrl(item.projectId, item.id, image.file).then(
      (made) => {
        if (live) setUrl((current = made));
        else URL.revokeObjectURL(made);
      },
      (e: unknown) => live && setError(e instanceof Error ? e : new Error(String(e))),
    );
    return () => {
      live = false;
      if (current) URL.revokeObjectURL(current);
    };
  }, [item.projectId, item.id, image.file]);
  return (
    <figure className="body-box">
      {url ? <img src={url} alt={`Attached to the issue at ${image.link}`} style={{ maxWidth: "100%" }} /> : null}
      {error ? <ErrorNote error={error} /> : null}
      <figcaption className="muted">{image.link}</figcaption>
    </figure>
  );
}

/** Reads the issue again on the owner's request, and shows what changed. It never starts Shape by itself. */
function RereadIssue({ item, onRead }: { item: WorkItem; onRead: () => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<Error | undefined>(undefined);
  const [result, setResult] = useState<IssueReread | undefined>(undefined);
  const [discarding, setDiscarding] = useState(false);
  const [budget, setBudget] = useState("2");

  async function reread() {
    setBusy(true);
    setError(undefined);
    setResult(undefined);
    try {
      setResult(await api.rereadIssue(item.projectId, item.id));
      onRead();
    } catch (e) {
      setError(e instanceof Error ? e : new Error(String(e)));
    } finally {
      setBusy(false);
    }
  }

  // The owner's answer for a pending draft: discard it (a reject sends the item back to new) and shape again from the reread issue.
  async function discardAndReshape() {
    if (!item.specItemId || !isBudget(budget)) return;
    setDiscarding(true);
    setError(undefined);
    try {
      await api.decide(item.projectId, item.specItemId, {
        decision: "reject",
        note: "The issue changed on GitHub; the draft is discarded to shape again from the new text.",
      });
      // If this start fails, the item is already new and the Shape panel below can start it.
      await api.startJob(item.projectId, { type: "shape", budgetUsd: Number(budget), params: { workItemId: item.id } });
      setResult(undefined);
      onRead();
    } catch (e) {
      setError(e instanceof Error ? e : new Error(String(e)));
    } finally {
      setDiscarding(false);
    }
  }

  const fields = result
    ? [
        { label: "Title", before: result.before.title, after: result.after.title },
        { label: "Text", before: result.before.intent, after: result.after.intent },
        { label: "Labels", before: result.before.labels.join(", "), after: result.after.labels.join(", ") },
      ].filter((f) => f.before !== f.after)
    : [];
  // New text or different images: a draft or spec made before no longer matches the issue.
  const reshape = result ? result.textChanged || result.images !== undefined : false;
  const status = item.status;
  return (
    <section className="section">
      <Button variant="default" size="compact-sm" onClick={() => void reread()} disabled={busy}>
        {busy ? "Reading…" : "Read the issue again"}
      </Button>
      {error ? <ErrorNote error={error} /> : null}
      {result && !result.changed ? <Note tone="ok">The issue has not changed since it was read. Nothing was updated.</Note> : null}
      {result && result.changed ? (
        <Note tone="ok">
          <p>The work item now matches the issue. What changed:</p>
          {fields.map((f) => (
            <div key={f.label}>
              <h4>{f.label}</h4>
              <p className="muted">Before</p>
              <pre className="transcript-pre">{f.before || "(empty)"}</pre>
              <p className="muted">Now</p>
              <pre className="transcript-pre">{f.after || "(empty)"}</pre>
            </div>
          ))}
          {result.images ? (
            <div>
              <h4>Images</h4>
              {result.images.added.map((link) => (
                <p key={`+${link}`}>Added: {link}</p>
              ))}
              {result.images.removed.map((link) => (
                <p key={`-${link}`}>Removed: {link}</p>
              ))}
            </div>
          ) : null}
        </Note>
      ) : null}
      {result && result.excludedLabels.length > 0 ? (
        <Note tone="warn">
          The issue now carries {result.excludedLabels.join(", ")}, which intake leaves for people. The work item was
          updated anyway; drop it if it should not be done here.
        </Note>
      ) : null}
      {reshape && result?.canShape ? (
        <Note>The issue changed. Use Shape below to draft a spec that reads it as it is now.</Note>
      ) : null}
      {reshape && status === "spec-review" && item.specItemId ? (
        <Note>
          <p>
            The draft waiting for review was made from the old issue. Discard it and shape this work item again from the
            issue as read now (title, text, labels and attached images; other attachments appear as links in its text).
          </p>
          <BudgetInput value={budget} onChange={setBudget} hint="The budget of the new Shape run." />
          <Button size="compact-sm" onClick={() => void discardAndReshape()} disabled={discarding || !isBudget(budget)}>
            {discarding ? "Discarding…" : "Discard the draft and shape again"}
          </Button>
        </Note>
      ) : null}
      {reshape && status === "shaping" ? (
        <Note>A Shape run is under way and read the old text. When its draft arrives, reject it in the review queue to shape again from the new text.</Note>
      ) : null}
      {reshape && !result?.canShape && status !== "spec-review" && status !== "shaping" ? (
        <Note>
          This work item already has an accepted spec{item.changeItemId ? " or a change" : ""}, which the reread did not
          alter. The new text applies only after shaping again.
        </Note>
      ) : null}
    </section>
  );
}

/** Owner only, for a ready item: send the accepted spec back to shaping with instructions. */
function ReshapeForm({ item, onStarted }: { item: WorkItem; onStarted: () => void }) {
  const [instructions, setInstructions] = useState("");
  const [budget, setBudget] = useState("2");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<Error | undefined>(undefined);

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (!instructions.trim() || !isBudget(budget)) return;
    setBusy(true);
    setError(undefined);
    try {
      await api.reshapeWorkItem(item.projectId, item.id, { instructions: instructions.trim(), budgetUsd: Number(budget) });
      setInstructions("");
      onStarted();
    } catch (e) {
      setError(e instanceof Error ? e : new Error(String(e)));
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="panel">
      <h3>Reshape</h3>
      <p>
        If the accepted spec is not what you want built, say what to do differently. The item goes back to new and a
        Shape run drafts a new spec from the accepted one and your instructions. The new draft always waits for you.
        The accepted spec stays on record until you accept the new one; the item cannot be built meanwhile.
        {item.source.type === "github-issue" ? " The GitHub issue is not changed." : ""}
      </p>
      <form onSubmit={submit}>
        <Textarea
          label="What should the new spec do differently?"
          rows={3}
          value={instructions}
          onChange={(e) => setInstructions(e.target.value)}
        />
        <BudgetInput value={budget} onChange={setBudget} hint="The budget of the Shape run." />
        {error ? <ErrorNote error={error} /> : null}
        <Button type="submit" size="compact-sm" disabled={busy || !instructions.trim() || !isBudget(budget)}>
          {busy ? "Starting…" : "Reshape"}
        </Button>
      </form>
    </section>
  );
}

/**
 * The last build failed its checks after its repair rounds: the command, the part of its output where
 * it fails, the kept local branch and commit, the whole output, and a way for the owner to remove the branch.
 */
function FailedBuildPanel({ item, jobs, onRemoved }: { item: WorkItem; jobs: ListedJob[]; onRemoved: () => void }) {
  const failed = item.failedBuild!;
  const [confirm, setConfirm] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<Error | undefined>(undefined);
  const job = jobs.find((j) => j.id === failed.jobId);
  const outputIndex = failed.outputFile ? (job?.outputs ?? []).findIndex((o) => o.file === failed.outputFile) : -1;

  async function remove() {
    setBusy(true);
    setError(undefined);
    try {
      await api.removeFailedBuild(item.projectId, item.id);
      onRemoved();
    } catch (e) {
      setError(e instanceof Error ? e : new Error(String(e)));
    } finally {
      setBusy(false);
      setConfirm(false);
    }
  }

  return (
    <section className="panel kept-branch" aria-labelledby="failed-build">
      <h3 id="failed-build">The last build failed its checks</h3>
      <p>
        <code>{failed.command}</code> still failed after the repair rounds of{" "}
        <Link to={`/projects/${item.projectId}/jobs/${failed.jobId}`}>its build</Link> ({formatDateTime(failed.at)}). The agent's commits are kept on
        the local branch <code>{failed.branch}</code> at commit <code title={failed.commit}>{shortCommit(failed.commit)}</code>, so you can look at
        the code and run its checks. It is never pushed.
      </p>
      <pre className="check-output" aria-label="Where the check fails">{failed.excerpt}</pre>
      {outputIndex >= 0 ? (
        <KeptOutputButtons jobId={failed.jobId} index={outputIndex} file={failed.outputFile!} />
      ) : failed.outputFile ? (
        <p className="muted">
          The whole output is on <Link to={`/projects/${item.projectId}/jobs/${failed.jobId}`}>the job's page</Link>.
        </p>
      ) : null}
      <p className="muted">
        The next build is told what failed and starts again from the default branch. This branch is removed when a later build proposes a change,
        when the work item is dropped, or when its incident review starts.
      </p>
      <Group gap="xs">
        {confirm ? (
          <>
            <Button size="xs" color="danger" onClick={() => void remove()} disabled={busy}>
              {busy ? "Removing…" : `Delete ${failed.branch}`}
            </Button>
            <Button size="xs" variant="default" onClick={() => setConfirm(false)} disabled={busy}>
              Keep it
            </Button>
          </>
        ) : (
          <Button size="xs" variant="outline" color="danger" onClick={() => setConfirm(true)}>
            Remove the failed branch
          </Button>
        )}
      </Group>
      {error ? <ErrorNote error={error} /> : null}
    </section>
  );
}

function DropForm({ item, onDropped }: { item: WorkItem; onDropped: () => void }) {
  const [open, setOpen] = useState(false);
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<Error | undefined>(undefined);
  // A kept branch holds work: dropping deletes it, so that is confirmed once more.
  const [confirmKept, setConfirmKept] = useState(false);
  const kept = item.keptBranch;
  const issue = linkedIssue(item);
  const [closeIssue, setCloseIssue] = useState(false);

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (!reason.trim()) return;
    if (kept && !confirmKept) {
      setConfirmKept(true);
      return;
    }
    setBusy(true);
    setError(undefined);
    try {
      await api.dropWorkItem(item.projectId, item.id, { reason: reason.trim(), closeIssue: issue !== undefined && closeIssue });
      setOpen(false);
      onDropped();
    } catch (e) {
      setError(e instanceof Error ? e : new Error(String(e)));
    } finally {
      setBusy(false);
    }
  }

  const close = () => {
    setConfirmKept(false);
    setOpen(false);
  };
  return (
    <section className="section danger-zone">
      <Button variant="subtle" color="danger" size="compact-sm" onClick={() => setOpen(true)}>
        Drop this work item
      </Button>
      <Modal opened={open} onClose={close} title="Drop this work item" size="lg">
      <form onSubmit={submit}>
        <p>
          <strong>{item.title}</strong>
        </p>
        <p>
          Dropping means this work will not be done. The item is kept with your reason
          {item.status === "spec-review" ? ", and the spec waiting for review is rejected" : ""}
          {item.status === "building" ? ", the running build is cancelled and its branch is removed" : ""}
          {item.status === "in-review" ? ", any running task is cancelled, the branch is removed and its pull request is closed" : ""}
          {item.status === "change-review" ? ", and the change waiting for review is rejected, its branch removed and its pull request closed" : ""}
          {issue && closeIssue ? `. The GitHub issue #${issue.number} is closed as not planned, with your reason as a comment` : ""}
          {issue && !closeIssue ? `. The GitHub issue #${issue.number} is not changed` : ""}
          {item.source.type === "github-issue" ? ", and it will not be picked up again" : ""}.
        </p>
        <Textarea label="Reason" rows={2} value={reason} onChange={(e) => setReason(e.target.value)} data-autofocus />
        {issue ? (
          <Checkbox
            mt="sm"
            label={`Also close the GitHub issue #${issue.number} as not planned`}
            checked={closeIssue}
            onChange={(e) => setCloseIssue(e.currentTarget.checked)}
          />
        ) : null}
        {kept && confirmKept ? (
          <Note tone="warn" role="alert">
            <p>
              <strong>
                Dropping deletes the kept branch <code>{kept.branch}</code>
                {kept.prUrl ? ", locally and on GitHub," : ""} and its worktree at <code>{kept.path}</code>.
              </strong>{" "}
              The work on it is lost unless you copied it elsewhere.
            </p>
          </Note>
        ) : null}
        {error ? <ErrorNote error={error} /> : null}
        <Group justify="flex-end" mt="md">
          <Button variant="default" onClick={close}>
            Keep it
          </Button>
          <Button color="danger" type="submit" disabled={busy || !reason.trim()}>
            {busy ? "Dropping…" : kept && confirmKept ? "Drop and delete the branch" : "Drop work item"}
          </Button>
        </Group>
      </form>
      </Modal>
    </section>
  );
}

const RESTORED_TO: Record<RestorePreview["status"], string> = {
  "spec-review": "The spec the drop rejected waits for your review again, with its open questions, answers and assumptions as they were, and the work item goes back to spec review.",
  ready: "The work item goes back to ready to build, with its accepted spec. Nothing starts by itself: you start the build.",
  new: "The work item goes back to new, ready to shape.",
};

function RestoreForm({ item, onRestored }: { item: WorkItem; onRestored: () => void }) {
  const [open, setOpen] = useState(false);
  const [preview, setPreview] = useState<RestorePreview | undefined>(undefined);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<Error | undefined>(undefined);
  const fail = (e: unknown) => setError(e instanceof Error ? e : new Error(String(e)));

  function show() {
    setOpen(true);
    setPreview(undefined);
    setError(undefined);
    api.restorePreview(item.projectId, item.id).then(setPreview, fail);
  }

  async function restore() {
    setBusy(true);
    setError(undefined);
    try {
      await api.restoreWorkItem(item.projectId, item.id);
      setOpen(false);
      onRestored();
    } catch (e) {
      fail(e);
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <Button variant="default" size="compact-sm" onClick={show}>
        Restore
      </Button>
      <Modal opened={open} onClose={() => setOpen(false)} title="Restore this work item" size="lg">
        <p>
          <strong>{item.title}</strong>
        </p>
        {preview ? (
          <>
            <p>
              It keeps its id, its source, its text, images and history; the reason it was dropped stays in the history.{" "}
              {RESTORED_TO[preview.status]}
            </p>
            {preview.prUrl ? (
              <p>
                The change the drop discarded does not come back: its pull request{" "}
                <a href={preview.prUrl} target="_blank" rel="noreferrer noopener">
                  {preview.prUrl}
                </a>{" "}
                stays closed and its branch may be gone. The work item is restored to the state before that change.
              </p>
            ) : null}
            {preview.issueState === "closed" ? (
              <Note tone="warn">
                <p>The GitHub issue is closed. Restoring does not reopen it.</p>
              </Note>
            ) : null}
            {preview.issueState === "unknown" ? (
              <Note tone="warn">
                <p>Could not check whether the GitHub issue is still open. Restoring does not reopen it.</p>
              </Note>
            ) : null}
          </>
        ) : error ? null : (
          <Loading />
        )}
        {error ? <ErrorNote error={error} /> : null}
        <Group justify="flex-end" mt="md">
          <Button variant="default" onClick={() => setOpen(false)}>
            Keep it dropped
          </Button>
          <Button onClick={() => void restore()} disabled={busy || !preview}>
            {busy ? "Restoring…" : "Restore work item"}
          </Button>
        </Group>
      </Modal>
    </>
  );
}
