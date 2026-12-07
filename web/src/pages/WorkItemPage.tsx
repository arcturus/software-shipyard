import { useEffect, useState, type FormEvent } from "react";
import { Link, useParams } from "react-router-dom";
import type { Job, Project, WorkItem } from "../../../src/core/types";
import { PENDING_CHANGED_EVENT } from "../App";
import { api, type WorkDetail } from "../api";
import { ActorText, AnchorText, ErrorNote, Loading, Markdown, PageHeader, TierBadge } from "../components/ui";
import { SpecDetails, WorkPath, WorkSourceText, WorkStatusBadge } from "../components/work";
import { formatDateTime, formatUsd, isJobActive, shortCommit } from "../lib/model";
import { useAsync } from "../lib/useAsync";

export function WorkItemPage() {
  const { projectId = "", workItemId = "" } = useParams();
  const work = useAsync(() => api.getWorkItem(projectId, workItemId), [projectId, workItemId], {
    pollMs: 2500,
    shouldPoll: (d) => d.item.status === "shaping" || d.item.status === "building",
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
        <PageHeader crumbs={<Link to="/work">Work</Link>} title="Work item" />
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

  const { item, spec, specItem, changeItem } = work.data;
  const project = detail.data?.project;
  const areas = detail.data?.policy.codeAreas;
  const activeJob = (jobs.data ?? []).find((j) => isJobActive(j.status));
  const shapeJob = (jobs.data ?? []).find((j) => j.type === "shape" && j.params?.workItemId === item.id);
  // The API lists jobs newest first, so this is the latest build of this work item.
  const buildJob = (jobs.data ?? []).find((j) => j.type === "build" && j.params?.workItemId === item.id);
  const closed = item.status === "done" || item.status === "dropped";

  return (
    <div className="page narrow">
      <PageHeader
        crumbs={
          <>
            <Link to="/projects">Projects</Link> / <Link to={`/projects/${projectId}`}>{project?.name ?? projectId}</Link>{" "}
            / <Link to={`/work?project=${projectId}`}>Work</Link>
          </>
        }
        title={item.title}
      />

      <div className="item-badges">
        <WorkStatusBadge status={item.status} />
        <code>{item.id}</code>
      </div>

      <WorkPath status={item.status} />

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
                <span key={l} className="badge label">
                  {l}
                </span>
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

      {work.error ? <p className="note note-warn">Couldn't refresh just now: {work.error.message}</p> : null}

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
              <Link className="button" to={`/jobs/${shapeJob.id}`}>
                Follow the job
              </Link>
            </p>
          ) : null}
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
              <Link className="button primary" to={`/queue/${projectId}/${item.specItemId}`}>
                Review the spec
              </Link>
            </p>
          ) : (
            <p className="note note-warn">The review item for this spec could not be found.</p>
          )}
        </section>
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

      {item.status === "building" ? (
        <section className="panel">
          <h3>Building</h3>
          <p>
            An agent is implementing the accepted spec in its own worktree, on a branch named{" "}
            <code>shipyard/{item.id}</code>. It can only create and edit files there: it cannot run commands, use git
            or reach the network. When it finishes, the shipyard commits its work and runs the project's checks.
          </p>
          <p>
            Your checkout's working tree is not touched. The result will wait in the review queue as a change, unless
            every file it touches is in a tier 1 area and the checks pass, in which case it merges at once.
          </p>
          {buildJob ? (
            <p>
              <Link className="button" to={`/jobs/${buildJob.id}`}>
                Follow the job
              </Link>{" "}
              <span className="muted">
                {isJobActive(buildJob.status)
                  ? `${formatUsd(buildJob.spentUsd)} of ${formatUsd(buildJob.budgetUsd)} spent so far`
                  : ""}
              </span>
            </p>
          ) : null}
        </section>
      ) : null}

      {item.status === "change-review" ? (
        <section className="panel">
          <h3>A built change is waiting for review</h3>
          <p>
            Read it in the review queue: the agent's account, the files with their areas and tiers, the check results
            and the diff. Accepting it merges it into the default branch of the local checkout. Rejecting it discards
            the branch and sends this item back to ready.
          </p>
          {changeItem ? (
            <p>
              Governing tier: <TierBadge tier={changeItem.tier} context="change" />
            </p>
          ) : null}
          {item.changeItemId ? (
            <p>
              <Link className="button primary" to={`/queue/${projectId}/${item.changeItemId}`}>
                Review the change
              </Link>
            </p>
          ) : (
            <p className="note note-warn">The review item for this change could not be found.</p>
          )}
        </section>
      ) : null}

      {item.status === "done" ? (
        <section className="panel">
          <h3>Done</h3>
          <p>
            The change was merged into the default branch of the local checkout
            {item.mergeCommit ? (
              <>
                {" "}
                as commit <code title={item.mergeCommit}>{shortCommit(item.mergeCommit)}</code>
              </>
            ) : null}
            . The shipyard does not push; publishing the merge is up to you.
          </p>
          {changeItem?.decision ? (
            <p className="muted">
              {changeItem.decision.mode === "auto" ? (
                <>
                  <span className="badge unreviewed">Not reviewed by a person</span> Merged automatically because every
                  file was in a tier 1 area and the checks passed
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
              <Link to={`/queue/${projectId}/${item.changeItemId}?status=all`}>See the change that was merged</Link>
            </p>
          ) : null}
        </section>
      ) : null}

      {item.status === "dropped" ? (
        <section className="panel">
          <h3>Dropped</h3>
          <p>{item.dropReason ?? "No reason was recorded."}</p>
        </section>
      ) : null}

      {spec ? (
        <section className="section">
          <h2>Accepted spec</h2>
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
                <Link to={`/queue/${projectId}/${spec.source.itemId}?status=all`}>{spec.source.itemId}</Link>
              </dd>
            </div>
          </dl>
          <div className="body-box">
            <Markdown text={spec.body} />
          </div>
          <SpecDetails projectId={projectId} spec={spec} areas={areas} />
        </section>
      ) : null}

      <section className="section">
        <h2>Intent</h2>
        <p className="section-lead">
          What was asked for, in the requester's words
          {item.source.type === "github-issue" ? ", copied from the issue when it was picked up" : ""}.
        </p>
        <div className="body-box">
          <Markdown text={item.intent} />
        </div>
      </section>

      {!closed ? <DropForm item={item} onDropped={() => void work.reload()} /> : null}
    </div>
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
  activeJob: Job | undefined;
  lastSpec: WorkDetail["specItem"];
  lastShapeJob: Job | undefined;
  onStarted: () => void;
}) {
  const [budget, setBudget] = useState("2");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<Error | undefined>(undefined);

  const amount = Number(budget);
  const valid = budget.trim() !== "" && Number.isFinite(amount) && amount > 0;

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
        <div className="note note-warn">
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
            <Link to={`/queue/${item.projectId}/${lastSpec.id}?status=all`}>See that draft</Link>. A new Shape run
            is given the rejection note.
          </p>
        </div>
      ) : null}
      {lastShapeJob && lastShapeJob.status === "failed" ? (
        <p className="note note-error">
          The last Shape run failed. <Link to={`/jobs/${lastShapeJob.id}`}>See what happened</Link>.
        </p>
      ) : null}
      <p>
        Shape asks an agent to read the collective memory and the code, then draft a short spec with acceptance
        criteria, the areas it touches and any questions it could not answer. The draft waits for your review.
      </p>
      {project && !project.repo.path ? (
        <p className="note note-info">
          Shape needs a local checkout to read, and this project has no checkout path set.{" "}
          <Link to={`/projects/${project.id}/edit`}>Edit the project</Link> to add one.
        </p>
      ) : activeJob ? (
        <p className="note note-info">
          Another job is running for this project. <Link to={`/jobs/${activeJob.id}`}>Follow it</Link>. Only one
          job runs per project at a time.
        </p>
      ) : (
        <form className="start-job plain" onSubmit={submit}>
          <label className="field">
            <span className="field-label">Budget (US dollars)</span>
            <input
              type="number"
              min="0.5"
              step="0.5"
              inputMode="decimal"
              value={budget}
              onChange={(e) => setBudget(e.target.value)}
            />
            <span className="field-hint">The job stops when it reaches this amount and asks you whether to continue.</span>
          </label>
          <button type="submit" className="button primary" disabled={busy || !valid}>
            {busy ? "Starting…" : "Shape this work item"}
          </button>
          {!valid ? <span className="field-error">Enter an amount above zero.</span> : null}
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
  activeJob: Job | undefined;
  lastChange: WorkDetail["changeItem"];
  lastBuildJob: Job | undefined;
  onStarted: () => void;
}) {
  const [budget, setBudget] = useState("5");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<Error | undefined>(undefined);

  const amount = Number(budget);
  const valid = budget.trim() !== "" && Number.isFinite(amount) && amount > 0;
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
        <div className="note note-warn">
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
            <Link to={`/queue/${item.projectId}/${lastChange.id}?status=all`}>See that change</Link>. A new build
            starts from a fresh branch and is given the rejection note.
          </p>
        </div>
      ) : null}
      {lastBuildJob && (lastBuildJob.status === "failed" || lastBuildJob.status === "cancelled") ? (
        <p className="note note-error">
          The last build {lastBuildJob.status === "failed" ? "failed" : "was cancelled"}, and its branch was removed.{" "}
          <Link to={`/jobs/${lastBuildJob.id}`}>See what happened</Link>.
        </p>
      ) : null}
      <p>
        Build asks an agent to implement the accepted spec on its own branch, in a separate worktree. The agent can
        only create and edit files there. The shipyard then runs the project's checks, compares every changed path
        with the autonomy policy, and puts the change in the review queue. Nothing reaches the default branch until
        the change is accepted, except a change that only touches tier 1 areas and passes its checks.
      </p>
      {!project ? null : project.mode.access !== "act" ? (
        <p className="note note-info">
          <strong>This project is observe-only, so nothing can be built.</strong> Agents write nothing to it, whatever
          the tiers say. To allow building, <Link to={`/projects/${project.id}/edit`}>edit the project</Link> and
          switch what agents may do to acting.
        </p>
      ) : !project.repo.path ? (
        <p className="note note-info">
          Build needs a local git checkout, and this project has no checkout path set.{" "}
          <Link to={`/projects/${project.id}/edit`}>Edit the project</Link> to add one.
        </p>
      ) : activeJob ? (
        <p className="note note-info">
          Another job is running for this project. <Link to={`/jobs/${activeJob.id}`}>Follow it</Link>. Only one
          job runs per project at a time.
        </p>
      ) : (
        <>
          {checks.length === 0 ? (
            <p className="note note-warn">
              This project has no check commands, so nothing will test the change before it reaches you, and no change
              can merge on its own. <Link to={`/projects/${project.id}/edit`}>Edit the project</Link> to add them.
            </p>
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
            <label className="field">
              <span className="field-label">Budget (US dollars)</span>
              <input
                type="number"
                min="0.5"
                step="0.5"
                inputMode="decimal"
                value={budget}
                onChange={(e) => setBudget(e.target.value)}
              />
              <span className="field-hint">
                The build stops when it reaches this amount, its branch is removed and you are asked whether to try
                again.
              </span>
            </label>
            <button type="submit" className="button primary" disabled={busy || !valid}>
              {busy ? "Starting…" : "Build this work item"}
            </button>
            {!valid ? <span className="field-error">Enter an amount above zero.</span> : null}
            {error ? <ErrorNote error={error} /> : null}
          </form>
        </>
      )}
    </section>
  );
}

function DropForm({ item, onDropped }: { item: WorkItem; onDropped: () => void }) {
  const [open, setOpen] = useState(false);
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<Error | undefined>(undefined);

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (!reason.trim()) return;
    setBusy(true);
    setError(undefined);
    try {
      await api.dropWorkItem(item.projectId, item.id, { reason: reason.trim() });
      setOpen(false);
      onDropped();
    } catch (e) {
      setError(e instanceof Error ? e : new Error(String(e)));
    } finally {
      setBusy(false);
    }
  }

  if (!open) {
    return (
      <section className="section danger-zone">
        <button type="button" className="link-button" onClick={() => setOpen(true)}>
          Drop this work item
        </button>
      </section>
    );
  }
  return (
    <section className="section danger-zone">
      <form className="panel" onSubmit={submit}>
        <h3>Drop this work item</h3>
        <p>
          Dropping means this work will not be done. The item is kept with your reason
          {item.status === "spec-review" ? ", and the spec waiting for review is rejected" : ""}
          {item.status === "building" ? ", the running build is cancelled and its branch is removed" : ""}
          {item.status === "change-review" ? ", and the change waiting for review is rejected and its branch removed" : ""}
          {item.source.type === "github-issue" ? ". The GitHub issue is not changed, and it will not be picked up again" : ""}.
        </p>
        <label className="field">
          <span className="field-label">Reason</span>
          <textarea rows={2} value={reason} onChange={(e) => setReason(e.target.value)} autoFocus />
        </label>
        {error ? <ErrorNote error={error} /> : null}
        <div className="decision-buttons">
          <button type="submit" className="button danger" disabled={busy || !reason.trim()}>
            {busy ? "Dropping…" : "Drop work item"}
          </button>
          <button type="button" className="link-button" onClick={() => setOpen(false)}>
            Keep it
          </button>
        </div>
      </form>
    </section>
  );
}
