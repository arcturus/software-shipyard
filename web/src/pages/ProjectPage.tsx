import { useEffect, useRef, useState, type FormEvent } from "react";
import { Link, useNavigate, useParams } from "react-router-dom";
import type { MemoryKind, Policy, Project } from "../../../src/core/types";
import { api } from "../api";
import {
  Empty,
  ErrorNote,
  JobStatusBadge,
  Loading,
  PageHeader,
  TierBadge,
  TierLegend,
} from "../components/ui";
import {
  JOB_TYPE_LABEL,
  KIND_HELP,
  KIND_LABEL,
  KIND_PLURAL,
  MEMORY_KINDS,
  formatDateTime,
  formatUsd,
  isJobActive,
} from "../lib/model";
import { useAsync } from "../lib/useAsync";
import { ACCESS_LABEL, ENTRY_LABEL, STORAGE_LABEL } from "./ProjectsPage";

export function ProjectPage() {
  const { projectId = "" } = useParams();
  const detail = useAsync(() => api.getProject(projectId), [projectId]);
  const jobs = useAsync(() => api.listJobs(projectId), [projectId], {
    pollMs: 3000,
    shouldPoll: (list) => list.some((j) => isJobActive(j.status)),
  });
  const memory = useAsync(() => api.listMemory(projectId), [projectId]);

  // While a job runs it adds review items, and it may change the policy and memory.
  // Reload them as its proposals arrive and once more when it finishes.
  const jobSignature = (jobs.data ?? []).map((j) => `${j.id}:${j.status}:${j.itemIds.length}`).join("|");
  const seenSignature = useRef<{ projectId: string; signature: string } | undefined>(undefined);
  const reloadDetail = detail.reload;
  const reloadMemory = memory.reload;
  useEffect(() => {
    if (jobs.data === undefined) return;
    const seen = seenSignature.current;
    seenSignature.current = { projectId, signature: jobSignature };
    // The first list for a project is the starting point, not a change.
    if (!seen || seen.projectId !== projectId || seen.signature === jobSignature) return;
    void reloadDetail();
    void reloadMemory();
  }, [projectId, jobSignature, jobs.data, reloadDetail, reloadMemory]);

  if (detail.error) {
    return (
      <div className="page">
        <PageHeader crumbs={<Link to="/projects">Projects</Link>} title="Project" />
        <ErrorNote error={detail.error} onRetry={() => void detail.reload()} />
      </div>
    );
  }
  if (!detail.data) {
    return (
      <div className="page">
        <Loading what="Loading the project" />
      </div>
    );
  }

  const { project, policy, counts } = detail.data;
  const byKind = new Map<MemoryKind, number>();
  for (const entry of memory.data ?? []) byKind.set(entry.kind, (byKind.get(entry.kind) ?? 0) + 1);
  const activeJob = (jobs.data ?? []).find((j) => isJobActive(j.status));

  return (
    <div className="page">
      <PageHeader
        crumbs={<Link to="/projects">Projects</Link>}
        title={project.name}
        lead={project.description}
        actions={
          <>
            <Link className="button" to={`/projects/${project.id}/memory`}>
              Collective memory
            </Link>
            <Link className="button" to={`/activity?project=${project.id}`}>
              Activity
            </Link>
          </>
        }
      />

      <div className="stats">
        <Link className="stat" to={`/queue?project=${project.id}`}>
          <span className="stat-value">{counts.pending}</span>
          <span className="stat-label">pending review</span>
        </Link>
        <Link className="stat" to={`/projects/${project.id}/memory`}>
          <span className="stat-value">{counts.memory}</span>
          <span className="stat-label">memory {counts.memory === 1 ? "entry" : "entries"}</span>
        </Link>
        <div className="stat">
          <span className="stat-value">{policy.codeAreas.length}</span>
          <span className="stat-label">code {policy.codeAreas.length === 1 ? "area" : "areas"}</span>
        </div>
      </div>

      <section className="section">
        <h2>Definition</h2>
        <Definition project={project} />
      </section>

      <section className="section">
        <h2>Relearn</h2>
        <p className="section-lead">
          Relearn reads the project in passes and proposes what it finds. Each pass ends in a review small enough
          to read properly. The map pass proposes the code areas and one system map entry per area.
        </p>
        <StartJob project={project} activeJobId={activeJob?.id} onStarted={() => void jobs.reload()} />
        <h3>Jobs</h3>
        {jobs.error ? <ErrorNote error={jobs.error} onRetry={() => void jobs.reload()} /> : null}
        {jobs.data && jobs.data.length === 0 ? <p className="muted">No jobs have run for this project.</p> : null}
        {jobs.data && jobs.data.length > 0 ? (
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Job</th>
                  <th>Status</th>
                  <th>Spent</th>
                  <th>Proposed</th>
                  <th>Started</th>
                </tr>
              </thead>
              <tbody>
                {jobs.data.map((job) => (
                  <tr key={job.id}>
                    <td>
                      <Link to={`/jobs/${job.id}`}>{JOB_TYPE_LABEL[job.type] ?? job.type}</Link>
                    </td>
                    <td>
                      <JobStatusBadge status={job.status} />
                    </td>
                    <td>
                      {formatUsd(job.spentUsd)} of {formatUsd(job.budgetUsd)}
                    </td>
                    <td>
                      {job.itemIds.length} {job.itemIds.length === 1 ? "item" : "items"}
                    </td>
                    <td>{formatDateTime(job.startedAt ?? job.createdAt)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : null}
      </section>

      <section className="section">
        <h2>Autonomy policy</h2>
        <p className="section-lead">
          The system proposes tiers with its evidence; a proposal has no effect until you accept it in the review
          queue. Tightening can happen automatically. Loosening always needs you.
        </p>
        <PolicyView policy={policy} project={project} />
      </section>

      <section className="section">
        <div className="section-head">
          <h2>Collective memory</h2>
          <Link to={`/projects/${project.id}/memory`}>Open memory</Link>
        </div>
        {memory.error ? <ErrorNote error={memory.error} onRetry={() => void memory.reload()} /> : null}
        {memory.data && memory.data.length === 0 ? (
          <Empty title="No memory yet">
            <p>
              Entries appear here when you accept items in the review queue.{" "}
              {project.repo.path
                ? "Start a Relearn map pass above to get the first proposals."
                : "Agents can also propose what they learn while working."}
            </p>
          </Empty>
        ) : null}
        {memory.data && memory.data.length > 0 ? (
          <ul className="kind-counts">
            {MEMORY_KINDS.map((kind) => (
              <li key={kind}>
                <Link to={`/projects/${project.id}/memory?kind=${kind}`}>
                  <strong>{byKind.get(kind) ?? 0}</strong> {KIND_PLURAL[kind]}
                </Link>
                <span className="muted">{KIND_HELP[kind]}</span>
              </li>
            ))}
          </ul>
        ) : null}
      </section>
    </div>
  );
}

function Definition({ project }: { project: Project }) {
  return (
    <dl className="meta meta-stacked">
      <div>
        <dt>Id</dt>
        <dd>
          <code>{project.id}</code>
        </dd>
      </div>
      <div>
        <dt>Owner</dt>
        <dd>
          {project.owner.name}
          {project.owner.contact ? <span className="muted"> · {project.owner.contact}</span> : null}
        </dd>
      </div>
      <div>
        <dt>Other people</dt>
        <dd>
          {project.people.length === 0 ? (
            <span className="muted">None listed</span>
          ) : (
            <ul className="plain-list">
              {project.people.map((p, i) => (
                <li key={i}>
                  {p.name}
                  {p.role ? <span className="muted"> · {p.role}</span> : null}
                </li>
              ))}
            </ul>
          )}
        </dd>
      </div>
      <div>
        <dt>Entered through</dt>
        <dd>{ENTRY_LABEL[project.entry]}</dd>
      </div>
      <div>
        <dt>Access</dt>
        <dd>{ACCESS_LABEL[project.mode.access]}</dd>
      </div>
      <div>
        <dt>Storage</dt>
        <dd>{STORAGE_LABEL[project.mode.storage]}</dd>
      </div>
      <div>
        <dt>Repository</dt>
        <dd>
          {project.repo.path || project.repo.remote ? (
            <ul className="plain-list">
              {project.repo.path ? (
                <li>
                  Checkout <code>{project.repo.path}</code>
                </li>
              ) : null}
              {project.repo.remote ? (
                <li>
                  Remote <code>{project.repo.remote}</code>
                </li>
              ) : null}
              {project.repo.defaultBranch ? (
                <li>
                  Default branch <code>{project.repo.defaultBranch}</code>
                </li>
              ) : null}
            </ul>
          ) : (
            <span className="muted">None set</span>
          )}
        </dd>
      </div>
      <div>
        <dt>Signals</dt>
        <dd>
          {project.signals.length === 0 ? (
            <span className="muted">None yet</span>
          ) : (
            <ul className="plain-list">
              {project.signals.map((s, i) => (
                <li key={i}>
                  {s.kind}: <code>{s.ref}</code>
                  {s.note ? <span className="muted"> · {s.note}</span> : null}
                </li>
              ))}
            </ul>
          )}
        </dd>
      </div>
      <div>
        <dt>Created</dt>
        <dd>{formatDateTime(project.createdAt)}</dd>
      </div>
    </dl>
  );
}

function StartJob({
  project,
  activeJobId,
  onStarted,
}: {
  project: Project;
  activeJobId: string | undefined;
  onStarted: () => void;
}) {
  const navigate = useNavigate();
  const [budget, setBudget] = useState("3");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<Error | undefined>(undefined);

  if (!project.repo.path) {
    return (
      <p className="note note-info">
        A Relearn pass needs a local checkout to read, and this project has no checkout path set.
      </p>
    );
  }
  if (activeJobId) {
    return (
      <p className="note note-info">
        A job is running for this project. <Link to={`/jobs/${activeJobId}`}>Follow it</Link>. Only one job runs
        per project at a time.
      </p>
    );
  }

  const amount = Number(budget);
  const valid = budget.trim() !== "" && Number.isFinite(amount) && amount > 0;

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (!valid) return;
    setBusy(true);
    setError(undefined);
    try {
      const job = await api.startJob(project.id, { type: "relearn-map", budgetUsd: amount });
      onStarted();
      navigate(`/jobs/${job.id}`);
    } catch (e) {
      setError(e instanceof Error ? e : new Error(String(e)));
      setBusy(false);
    }
  }

  return (
    <form className="start-job" onSubmit={submit}>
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
        {busy ? "Starting…" : "Start the map pass"}
      </button>
      {!valid ? <span className="field-error">Enter an amount above zero.</span> : null}
      {error ? <ErrorNote error={error} /> : null}
    </form>
  );
}

function PolicyView({ policy, project }: { policy: Policy; project: Project }) {
  return (
    <>
      <h3>Code areas</h3>
      {project.mode.access === "observe" ? (
        <p className="note note-info">
          This project is observe-only. Whatever the tiers say, agents never write to it.
        </p>
      ) : null}
      {policy.codeAreas.length === 0 ? (
        <p className="muted">
          No code areas yet. The Relearn map pass proposes them, and each one you accept starts at tier 0.
        </p>
      ) : (
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th>Area</th>
                <th>Paths</th>
                <th>Tier in effect</th>
                <th>Proposed tier</th>
              </tr>
            </thead>
            <tbody>
              {policy.codeAreas.map((area) => (
                <tr key={area.id}>
                  <td>
                    <strong>{area.name}</strong>
                    <div className="muted">{area.description}</div>
                    <Link to={`/projects/${project.id}/memory?area=${area.id}`}>Memory for this area</Link>
                  </td>
                  <td>
                    <ul className="plain-list mono">
                      {area.paths.map((p) => (
                        <li key={p}>{p}</li>
                      ))}
                    </ul>
                  </td>
                  <td>
                    <TierBadge tier={area.tierInEffect} context="code" />
                  </td>
                  <td>
                    {area.proposedTier === undefined ? (
                      <span className="muted">None yet</span>
                    ) : (
                      <>
                        <TierBadge tier={area.proposedTier} context="code" />
                        {area.proposedEvidence && area.proposedEvidence.length > 0 ? (
                          <details>
                            <summary>Evidence ({area.proposedEvidence.length})</summary>
                            <ul className="evidence">
                              {area.proposedEvidence.map((e, i) => (
                                <li key={i}>{e}</li>
                              ))}
                            </ul>
                          </details>
                        ) : (
                          <div className="muted">No evidence given</div>
                        )}
                      </>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <TierLegend context="code" />

      <h3>Knowledge areas</h3>
      <p className="section-lead">Who may decide each kind of review item. The cap is the loosest tier a kind can ever reach.</p>
      <div className="table-wrap">
        <table>
          <thead>
            <tr>
              <th>Kind</th>
              <th>Tier in effect</th>
              <th>Loosest allowed</th>
              <th>Proposed tier</th>
            </tr>
          </thead>
          <tbody>
            {policy.knowledgeAreas.map((area) => (
              <tr key={area.kind}>
                <td>
                  <strong>{KIND_LABEL[area.kind]}</strong>
                  <div className="muted">{KIND_HELP[area.kind]}</div>
                </td>
                <td>
                  <TierBadge tier={area.tierInEffect} context="review" />
                </td>
                <td>
                  <TierBadge tier={area.cap} context="review" />
                </td>
                <td>
                  {area.proposedTier === undefined ? (
                    <span className="muted">None</span>
                  ) : (
                    <>
                      <TierBadge tier={area.proposedTier} context="review" />
                      {area.proposedEvidence && area.proposedEvidence.length > 0 ? (
                        <details>
                          <summary>Evidence ({area.proposedEvidence.length})</summary>
                          <ul className="evidence">
                            {area.proposedEvidence.map((e, i) => (
                              <li key={i}>{e}</li>
                            ))}
                          </ul>
                        </details>
                      ) : null}
                    </>
                  )}
                </td>
              </tr>
            ))}
            <tr>
              <td>
                <strong>Policy and ownership</strong>
                <div className="muted">Code areas, tier changes and the owner.</div>
              </td>
              <td>
                <TierBadge tier={3} context="review" />
              </td>
              <td>
                <TierBadge tier={3} context="review" />
              </td>
              <td>
                <span className="muted">Fixed; can't be earned</span>
              </td>
            </tr>
          </tbody>
        </table>
      </div>
      <TierLegend context="review" />
    </>
  );
}
