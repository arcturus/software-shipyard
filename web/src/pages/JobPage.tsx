import { Button, Progress } from "@mantine/core";
import { useState } from "react";
import { Link, useParams } from "react-router-dom";
import { api, type JobItemSummary } from "../api";
import { GuideCommit } from "../components/guides";
import { KeptOutputs } from "../components/output";
import { TranscriptSection } from "../components/transcript";
import { ActorText, ErrorNote, JobStatusBadge, Loading, Note, PageHeader, StatusBadge } from "../components/ui";
import { FREE_JOB_TYPES, JOB_TYPE_LABEL, KIND_LABEL, formatDateTime, formatUsd, isJobActive, shortCommit } from "../lib/model";
import { useAsync } from "../lib/useAsync";
import type { Job, StagedSkillRecord } from "../../../src/core/types";

/** A map pass's policy chain: what will happen, or what did, and a way to cancel it while it can be. */
function PolicyChainNote({ job, onChanged }: { job: Job; onChanged: () => Promise<void> }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<Error | undefined>(undefined);
  const chain = job.chain;
  if (!chain) return null;
  const budget = formatUsd(chain.budgetUsd);

  async function cancel() {
    setBusy(true);
    setError(undefined);
    try {
      await api.cancelChain(job.id);
      await onChanged();
    } catch (e) {
      setError(e instanceof Error ? e : new Error(String(e)));
    } finally {
      setBusy(false);
    }
  }

  const text =
    chain.state === "pending" ? (
      <>When the last area this map pass proposed has been decided, the policy pass starts by itself with a budget of {budget}. Every tier it proposes still waits for you.</>
    ) : chain.state === "due" ? (
      <>The areas are decided. The policy pass starts by itself with a budget of {budget} as soon as the project has a free slot.</>
    ) : chain.state === "started" && chain.policyJobId ? (
      <>
        The policy pass started by itself with a budget of {budget}: <Link to={`/projects/${job.projectId}/jobs/${chain.policyJobId}`}>follow it</Link>.
      </>
    ) : chain.state === "cancelled" ? (
      <>You cancelled the policy pass that was to follow this map pass. You can still run it from Relearn and jobs.</>
    ) : (
      <>The policy pass was not started{chain.reason ? `: ${chain.reason}` : ""}.</>
    );
  return (
    <section className="panel">
      <h3>Then propose tiers</h3>
      <p>{text}</p>
      {chain.state === "pending" || chain.state === "due" ? (
        <Button variant="outline" color="danger" onClick={() => void cancel()} disabled={busy}>
          {busy ? "Cancelling…" : "Cancel the policy pass"}
        </Button>
      ) : null}
      {error ? <ErrorNote error={error} /> : null}
    </section>
  );
}

/** One staged skill: its name, where it came from, and a short form of its content hash. */
function SkillLine({ skill }: { skill: StagedSkillRecord }) {
  return (
    <li>
      <code>{skill.name}</code> <span className="muted">from {skill.source === "user" ? "the owner's skills" : skill.source}</span>,
      content <code title={skill.hash}>{skill.hash.slice(0, 12)}</code>
    </li>
  );
}

/** A group of the skills section, left out when it is empty. */
function SkillGroup({ title, skills }: { title: string; skills: StagedSkillRecord[] }) {
  if (skills.length === 0) return null;
  return (
    <>
      <h4>
        {title} ({skills.length})
      </h4>
      <ul className="list">
        {skills.map((skill) => (
          <SkillLine key={`${skill.source}/${skill.name}`} skill={skill} />
        ))}
      </ul>
    </>
  );
}

/**
 * The skills the job's agents were given, as staged when it ran (the hash changes whenever the installed
 * skill's files do), split by whether the shipyard put them in the prompt, any run loaded them, or neither. A job recorded before loading was kept shows
 * them as not recorded. A skill that was enabled but not installed is named in the log instead.
 */
function Skills({ skills }: { skills: StagedSkillRecord[] }) {
  const recorded = skills.every((skill) => skill.loaded !== undefined);
  return (
    <section className="panel" aria-labelledby="job-skills">
      <h3 id="job-skills">Skills</h3>
      {recorded ? (
        <>
          <SkillGroup title="Used (always loaded)" skills={skills.filter((skill) => skill.loaded && skill.loadedBy === "shipyard")} />
          <SkillGroup title="Used" skills={skills.filter((skill) => skill.loaded && skill.loadedBy !== "shipyard")} />
          <SkillGroup title="Offered, not used" skills={skills.filter((skill) => !skill.loaded)} />
        </>
      ) : (
        <SkillGroup title="Offered, use not recorded" skills={skills} />
      )}
    </section>
  );
}

/** The guides the job's agent was given, each at the commit it used. The guide may have changed or gone since. */
function GuidesUsed({ guides }: { guides: { id: string; commit: string }[] }) {
  const yard = useAsync(() => api.listGuides(), []);
  const byId = new Map((yard.data?.guides ?? []).map((g) => [g.id, g] as const));
  return (
    <section className="panel" aria-labelledby="job-guides">
      <h3 id="job-guides">Guides used ({guides.length})</h3>
      <ul className="list">
        {guides.map((used) => {
          const guide = byId.get(used.id);
          return (
            <li key={used.id}>
              <code>{used.id}</code> at commit{" "}
              {guide ? <GuideCommit repo={guide.repo} commit={used.commit} /> : <code title={used.commit}>{shortCommit(used.commit)}</code>}
              {guide ? (
                <>
                  {" "}
                  · {guide.title}
                  {guide.commit !== used.commit ? <span className="muted"> (the guide is now at a newer commit)</span> : null}
                </>
              ) : yard.data ? (
                <span className="muted"> (no longer in the yard)</span>
              ) : null}
            </li>
          );
        })}
      </ul>
    </section>
  );
}

export function JobPage() {
  const { jobId = "" } = useParams();
  const job = useAsync(() => api.getJob(jobId), [jobId], {
    pollMs: 2000,
    shouldPoll: (d) => isJobActive(d.job.status),
  });
  const projectId = job.data?.job.projectId;
  const project = useAsync(
    async () => (projectId ? (await api.getProject(projectId)).project : undefined),
    [projectId],
  );
  const [cancelling, setCancelling] = useState(false);
  const [cancelError, setCancelError] = useState<Error | undefined>(undefined);

  if (job.error && !job.data) {
    return (
      <div className="page narrow">
        <PageHeader title="Job" />
        <ErrorNote error={job.error} onRetry={() => void job.reload()} />
      </div>
    );
  }
  if (!job.data) {
    return (
      <div className="page narrow">
        <Loading what="Loading the job" />
      </div>
    );
  }

  const j = job.data.job;
  const active = isJobActive(j.status);
  const byId = new Map<string, JobItemSummary>(job.data.items.map((i) => [i.id, i]));
  const share = j.budgetUsd > 0 ? Math.min(1, j.spentUsd / j.budgetUsd) : 0;
  const pendingCount = j.itemIds.filter((id) => byId.get(id)?.status === "pending").length;

  async function cancel() {
    setCancelling(true);
    setCancelError(undefined);
    try {
      await api.cancelJob(j.id);
      await job.reload();
    } catch (e) {
      setCancelError(e instanceof Error ? e : new Error(String(e)));
    } finally {
      setCancelling(false);
    }
  }

  return (
    <div className="page narrow">
      <PageHeader
        crumbs={[<Link to="/">Projects</Link>, <Link to={`/projects/${j.projectId}`}>{project.data?.name ?? j.projectId}</Link>]}
        title={JOB_TYPE_LABEL[j.type] ?? j.type}
        actions={
          active ? (
            <Button color="danger" variant="outline" onClick={() => void cancel()} disabled={cancelling}>
              {cancelling ? "Cancelling…" : "Cancel job"}
            </Button>
          ) : undefined
        }
      />
      {cancelError ? <ErrorNote error={cancelError} /> : null}
      {job.error ? (
        <Note tone="warn">Couldn't refresh the job just now: {job.error.message}</Note>
      ) : null}

      <div className="item-badges">
        <JobStatusBadge status={j.status} />
        <code>{j.id}</code>
        {active ? <span className="muted">Updating every few seconds</span> : null}
      </div>

      {j.status === "stopped-budget" ? (
        <Note tone="warn">
          The job reached its budget and stopped. A “continue or not” item is in the review queue.
        </Note>
      ) : null}
      {j.status === "failed" && j.error ? (
        <Note tone="error" role="alert">
          {j.error}
        </Note>
      ) : null}
      {j.summary ? <p className="job-summary">{j.summary}</p> : null}
      <PolicyChainNote job={j} onChanged={job.reload} />
      <KeptOutputs job={j} />

      {typeof j.params?.workItemId === "string" ? (
        <p>
          For work item{" "}
          <Link to={`/projects/${j.projectId}/work/${j.params.workItemId}`}>
            <code>{j.params.workItemId}</code>
          </Link>
        </p>
      ) : null}

      {FREE_JOB_TYPES.includes(j.type) ? (
        <p className="muted">This job calls no agent, so it costs nothing.</p>
      ) : (
      <section className="panel">
        <h3>Spend</h3>
        <Progress
          value={share * 100}
          color={share >= 1 ? "warn" : "accent"}
          size="lg"
          aria-label="Spend against budget"
          my="sm"
        />
        <p>
          <strong>{formatUsd(j.spentUsd)}</strong> of {formatUsd(j.budgetUsd)} budget
        </p>
      </section>
      )}

      <dl className="meta">
        <div>
          <dt>Started by</dt>
          <dd>
            <ActorText actor={j.startedBy} />
          </dd>
        </div>
        <div>
          <dt>Worker</dt>
          <dd>{j.worker}</dd>
        </div>
        <div>
          <dt>Created</dt>
          <dd>{formatDateTime(j.createdAt)}</dd>
        </div>
        <div>
          <dt>Started</dt>
          <dd>{j.startedAt ? formatDateTime(j.startedAt) : <span className="muted">Not yet</span>}</dd>
        </div>
        <div>
          <dt>Finished</dt>
          <dd>{j.finishedAt ? formatDateTime(j.finishedAt) : <span className="muted">Not yet</span>}</dd>
        </div>
      </dl>

      {j.guides && j.guides.length > 0 ? <GuidesUsed guides={j.guides} /> : null}
      {j.skills && j.skills.length > 0 ? <Skills skills={j.skills} /> : null}

      <section>
        <div className="section-head">
          <h3>Proposed items ({j.itemIds.length})</h3>
          {pendingCount > 0 ? <Link to={`/projects/${j.projectId}/queue`}>Review {pendingCount} pending</Link> : null}
          {j.type === "intake" ? <Link to={`/projects/${j.projectId}/work`}>See the project's work items</Link> : null}
        </div>
        {j.itemIds.length === 0 ? (
          <p className="muted">{active ? "Nothing proposed yet." : "This job proposed nothing."}</p>
        ) : (
          <ul className="entry-list">
            {j.itemIds.map((id) => {
              const item = byId.get(id);
              return (
                <li key={id}>
                  <Link className="entry-title" to={`/projects/${j.projectId}/queue/${id}?status=all`}>
                    {item ? item.title : id}
                  </Link>
                  {item ? (
                    <span className="entry-meta">
                      <span>{KIND_LABEL[item.kind]}</span>
                      <StatusBadge status={item.status} />
                    </span>
                  ) : null}
                </li>
              );
            })}
          </ul>
        )}
      </section>

      <section>
        <h3>Log</h3>
        {j.log.length === 0 ? (
          <p className="muted">No log lines yet.</p>
        ) : (
          <ol className="log">
            {j.log.map((line, i) => (
              <li key={i}>
                <time dateTime={line.at}>{new Date(line.at).toLocaleTimeString()}</time>
                <span>{line.message}</span>
              </li>
            ))}
          </ol>
        )}
      </section>

      <section>
        <TranscriptSection jobId={j.id} />
      </section>
    </div>
  );
}
