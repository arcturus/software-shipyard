import { Button, Group, Select, Table, Tabs, Textarea } from "@mantine/core";
import { useEffect, useRef, useState, type FormEvent } from "react";
import { Link, useLocation, useParams, useSearchParams } from "react-router-dom";
import { firstReadJobId, startingTierAreaIds, type CodeArea, type IntakeState, type JobType, type MemoryKind, type PendingAutoStart, type Policy, type Project, type WorkItem } from "../../../src/core/types";
import { PENDING_CHANGED_EVENT } from "../App";
import { api, type ListedJob } from "../api";
import {
  BudgetInput,
  Empty,
  ErrorNote,
  isBudget,
  JobStatusBadge,
  Loading,
  Note,
  PageHeader,
  TierBadge,
  TierLegend,
} from "../components/ui";
import { ActivityTable } from "../components/activity";
import { GettingStarted, MapCostNotes, MAP_PASS_DEFAULT_BUDGET, PolicyChainNotes, StartJob } from "../components/getting-started";
import { levelOf } from "../lib/automation";
import { gettingStartedSteps, hasNoCode } from "../lib/getting-started";
import { MetricsPanel } from "../components/metrics";
import { ProjectChat } from "../components/chat";
import { WorkTable } from "../components/work";
import {
  DEFAULT_EXCLUDE_LABELS,
  FREE_JOB_TYPES,
  JOB_TYPE_LABEL,
  isWorkOpen,
  KIND_HELP,
  KIND_LABEL,
  KIND_PLURAL,
  MEMORY_KINDS,
  formatDateTime,
  formatUsd,
  isJobActive, githubRepoOf, issuesLastReadAt, latestFinishedJob, nextScheduledTurn, totalSpentUsd } from "../lib/model";
import { canAddExactly, groupByFolder, pathsToSend, unmappedState } from "../lib/unmapped";
import { useAsync } from "../lib/useAsync";
import type { RegistrationState } from "./ProjectNewPage";
import { ACCESS_LABEL, ENTRY_LABEL, STORAGE_LABEL } from "./ProjectsPage";

export function ProjectPage() {
  const { projectId = "" } = useParams();
  const [search, setSearch] = useSearchParams();
  // Set by the registration form when a step after adding the project failed.
  const afterRegistration = (useLocation().state as RegistrationState | null)?.afterRegistration;
  const tabParam = search.get("tab");
  const tab = OVERVIEW_TABS.some((t) => t.value === tabParam) ? tabParam! : "work";
  const setTab = (value: string) => setSearch(value === "work" ? {} : { tab: value }, { replace: true });
  const detail = useAsync(() => api.getProject(projectId), [projectId]);
  const jobs = useAsync(() => api.listJobs(projectId), [projectId], {
    pollMs: 3000,
    // A due policy chain starts once a slot frees.
    shouldPoll: (list) => list.some((j) => isJobActive(j.status) || j.chain?.state === "due"),
  });
  const memory = useAsync(() => api.listMemory(projectId), [projectId]);
  const chat = useAsync(() => api.listChat(projectId), [projectId]);
  const work = useAsync(() => api.listWork(projectId), [projectId]);
  const activity = useAsync(() => api.listActivity({ projectId, limit: 10 }), [projectId]);
  // When the issues were last read, also by scheduled runs that left no job record.
  const intakeState = useAsync(() => api.getIntakeState(projectId), [projectId]);
  // For Getting started and the starting-tier line: every tier item, and the areas waiting for review.
  const policyItems = useAsync(async () => {
    const [tiers, areas] = await Promise.all([
      api.listQueue({ projectId, kind: "tier" }),
      api.listQueue({ projectId, kind: "area", status: "pending" }),
    ]);
    return [...tiers, ...areas];
  }, [projectId]);
  // With no code area every tracked file is in no area, so this list tells whether there is code to map.
  const readCheckout = !!detail.data && detail.data.policy.codeAreas.length === 0 && !!detail.data.project.repo.path;
  const unmapped = useAsync(async () => (readCheckout ? await api.unmappedFiles(projectId) : undefined), [projectId, readCheckout]);

  // While a job runs it adds review items, and it may change the policy and memory.
  // Reload them as its proposals arrive and once more when it finishes.
  const jobSignature = (jobs.data ?? []).map((j) => `${j.id}:${j.status}:${j.itemIds.length}`).join("|");
  const seenSignature = useRef<{ projectId: string; signature: string } | undefined>(undefined);
  const reloadDetail = detail.reload;
  const reloadMemory = memory.reload;
  const reloadWork = work.reload;
  const reloadActivity = activity.reload;
  const reloadIntakeState = intakeState.reload;
  const reloadPolicyItems = policyItems.reload;
  useEffect(() => {
    if (jobs.data === undefined) return;
    const seen = seenSignature.current;
    seenSignature.current = { projectId, signature: jobSignature };
    // The first list for a project is the starting point, not a change.
    if (!seen || seen.projectId !== projectId || seen.signature === jobSignature) return;
    void reloadDetail();
    void reloadMemory();
    void reloadWork();
    void reloadActivity();
    void reloadIntakeState();
    void reloadPolicyItems();
    // The sidebar's pending and open-work counts may have changed too.
    window.dispatchEvent(new Event(PENDING_CHANGED_EVENT));
  }, [projectId, jobSignature, jobs.data, reloadDetail, reloadMemory, reloadWork, reloadActivity, reloadIntakeState, reloadPolicyItems]);

  if (detail.error) {
    return (
      <div className="page">
        <PageHeader crumbs={[<Link to="/">Projects</Link>]} title="Project" />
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
  const activeJobs = (jobs.data ?? []).filter((j) => isJobActive(j.status));
  const limit = project.concurrency ?? 1;
  const full = activeJobs.length >= limit;
  // What stops a project-wide job of this type from starting now: a full project, or one of the same type.
  const blockerOf = (type: JobType): ListedJob | undefined =>
    full ? activeJobs[0] : activeJobs.find((j) => j.type === type && j.params?.["workItemId"] === undefined);
  const waiting = detail.data.waiting ?? [];
  const openWork = (work.data ?? []).filter((w) => isWorkOpen(w.status));
  const closedWork = (work.data ?? []).length - openWork.length;
  const githubSignals = project.signals.filter((sig) => sig.kind === "github");
  const pendingTierAreas = policy.codeAreas.length;
  const startingCount = policyItems.data ? startingTierAreaIds(policy, policyItems.data).length : 0;
  const steps =
    policyItems.data && jobs.data && (!readCheckout || unmapped.data || unmapped.error)
      ? gettingStartedSteps({ project, policy, jobs: jobs.data, items: policyItems.data, noCode: hasNoCode(unmapped.data), intakeState: intakeState.data })
      : undefined;
  const showSteps = !project.gettingStartedHidden && steps !== undefined && steps.some((step) => step.state !== "done");

  return (
    <div className="page">
      <PageHeader
        crumbs={[<Link to="/">Projects</Link>]}
        title={project.name}
        lead={project.description}
        actions={
          <Button component={Link} variant="default" to={`/projects/${project.id}/edit`}>
            Edit project
          </Button>
        }
      />

      <div className="stats">
        <Link className="stat" to={`/projects/${project.id}/queue`}>
          <span className="stat-value">{counts.pending}</span>
          <span className="stat-label">pending review</span>
        </Link>
        <Link className="stat" to={`/projects/${project.id}/memory`}>
          <span className="stat-value">{counts.memory}</span>
          <span className="stat-label">memory {counts.memory === 1 ? "entry" : "entries"}</span>
        </Link>
        <Link className="stat" to={`/projects/${project.id}/work`}>
          <span className="stat-value">{counts.work ?? openWork.length}</span>
          <span className="stat-label">open work {(counts.work ?? openWork.length) === 1 ? "item" : "items"}</span>
        </Link>
        <div className="stat">
          <span className="stat-value">{policy.codeAreas.length}</span>
          <span className="stat-label">code {policy.codeAreas.length === 1 ? "area" : "areas"}</span>
        </div>
        <div className="stat">
          <span className="stat-value">{jobs.data ? formatUsd(totalSpentUsd(jobs.data, chat.data)) : "…"}</span>
          <span className="stat-label">spent so far</span>
          <Button variant="subtle" size="compact-sm" onClick={() => void Promise.all([jobs.reload(), chat.reload()])}>
            Recalculate
          </Button>
        </div>
      </div>

      <p className="automation-level">
        What runs by itself: <strong>{levelOf(project.automation)}</strong>.{" "}
        <Link to={`/projects/${project.id}/edit`}>Change it in Edit project</Link>
      </p>

      {policyItems.data ? <MapCostNotes project={project} areaCount={policy.codeAreas.length} startingCount={startingCount} /> : null}
      {showSteps ? (
        <GettingStarted
          project={project}
          areaCount={policy.codeAreas.length}
          steps={steps}
          activeJobs={activeJobs}
          blockerOf={blockerOf}
          onStarted={() => void jobs.reload()}
          onHide={async () => {
            await api.updateProject(project.id, { gettingStartedHidden: true });
            await detail.reload();
          }}
        />
      ) : null}
      {jobs.data ? <PolicyChainNotes projectId={project.id} jobs={jobs.data} /> : null}

      <Tabs value={tab} onChange={(value) => setTab(value ?? "work")} mt="xl">
        <Tabs.List mb="md">
          {OVERVIEW_TABS.map((t) => (
            <Tabs.Tab key={t.value} value={t.value}>
              {t.label}
            </Tabs.Tab>
          ))}
        </Tabs.List>

      <Tabs.Panel value="work">
      {activeJobs.length > 0 || waiting.length > 0 ? (
        <section>
          <h2>Running now</h2>
          <RunningNow
            project={project}
            activeJobs={activeJobs}
            waiting={waiting}
            titles={new Map((work.data ?? []).map((w) => [w.id, w.title]))}
          />
        </section>
      ) : null}

      <section>
        <div className="section-head">
          <h2>Work</h2>
          <Link to={`/projects/${project.id}/work/new`}>Add a work item</Link>
        </div>
        <p className="section-lead">
          Each work item is one piece of work, from intent to merged change. Shape drafts a spec for it, and
          nothing is built until you accept that spec.
        </p>
        {afterRegistration ? (
          <Note tone="error">
            The project was added, but not everything after it went through. {afterRegistration.join(" ")}
          </Note>
        ) : null}
        <Intake
          project={project}
          githubRepos={githubSignals.map((sig) => sig.ref)}
          jobs={jobs.data ?? []}
          intakeState={intakeState.data}
          activeJob={blockerOf("intake")}
          onStarted={() => void jobs.reload()}
        />
        {work.data ? <FirstReadItems project={project} items={work.data} onStarted={() => void Promise.all([work.reload(), jobs.reload(), detail.reload()])} /> : null}
        {work.error ? <ErrorNote error={work.error} onRetry={() => void work.reload()} /> : null}
        {work.data && openWork.length === 0 ? (
          <p className="muted">
            No open work items.{" "}
            {githubSignals.length > 0
              ? "Check GitHub for new issues, or add one by hand."
              : "Add one by hand, or add a GitHub signal to pick up issues."}
          </p>
        ) : null}
        {openWork.length > 0 ? <WorkTable items={openWork} /> : null}
        {closedWork > 0 ? (
          <p>
            <Link to={`/projects/${project.id}/work?show=all`}>
              Show {closedWork} done or dropped {closedWork === 1 ? "item" : "items"}
            </Link>
          </p>
        ) : null}
      </section>

      <section>
        <div className="section-head">
          <h2>Recent activity</h2>
          <Link to={`/projects/${project.id}/activity`}>See all activity</Link>
        </div>
        {activity.error ? <ErrorNote error={activity.error} onRetry={() => void activity.reload()} /> : null}
        {activity.loading && !activity.data ? <Loading what="Loading activity" /> : null}
        {activity.data && activity.data.length === 0 ? (
          <Empty title="Nothing has happened yet">
            <p>Actions on this project appear here. Scheduled checks that found nothing are hidden.</p>
          </Empty>
        ) : null}
        {activity.data && activity.data.length > 0 ? <ActivityTable rows={activity.data} /> : null}
      </section>

      </Tabs.Panel>

      <Tabs.Panel value="relearn">
      <section>
        <h2>Relearn</h2>
        <p className="section-lead">
          Relearn reads the project in passes and proposes what it finds. Each pass ends in a review small enough
          to read properly.
        </p>
        {!project.repo.path ? (
          <Note tone="info">
            A Relearn pass needs a local checkout to read, and this project has no checkout path set.{" "}
            <Link to={`/projects/${project.id}/edit`}>Edit the project</Link> to add one.
          </Note>
        ) : full ? (
          <Note tone="info">
            {activeJobs.length === 1 ? (
              <>
                A job is running for this project. <Link to={`/projects/${project.id}/jobs/${activeJobs[0]!.id}`}>Follow it</Link>.
              </>
            ) : (
              <>{activeJobs.length} jobs are running for this project (see Running now on the Work tab).</>
            )}{" "}
            This project runs {limit === 1 ? "one job" : `up to ${limit} jobs`} at a time; you can change that under{" "}
            <Link to={`/projects/${project.id}/edit`}>Edit project</Link>.
          </Note>
        ) : (
          <div className="pass-list">
            <StartJob
              project={project}
              type="relearn-map"
              title="Map pass"
              help="Proposes the code areas and one system map entry per area."
              button="Start the map pass"
              defaultBudget={MAP_PASS_DEFAULT_BUDGET}
              disabledReason={blockerOf("relearn-map") ? "A map pass is already running." : undefined}
              offerPolicyChain
              onStarted={() => void jobs.reload()}
            />
            <StartJob
              project={project}
              type="relearn-policy"
              title="Policy pass"
              help="Proposes a tier for each confirmed code area, with its evidence. Each proposal waits for you; none changes the tier in effect."
              button="Run policy pass"
              defaultBudget="2"
              disabledReason={
                pendingTierAreas === 0
                  ? "There are no confirmed code areas yet. Run the map pass and accept the areas it proposes first."
                  : blockerOf("relearn-policy")
                    ? "A policy pass is already running."
                    : undefined
              }
              onStarted={() => void jobs.reload()}
            />
            <StartJob
              project={project}
              type="recheck-areas"
              title="Recheck code areas"
              help="Compares the code areas with the tracked files at no cost, and only when it finds drift asks an agent to propose area changes for your review."
              button="Recheck code areas"
              defaultBudget="5"
              disabledReason={
                policy.codeAreas.length === 0
                  ? "There are no confirmed code areas yet."
                  : blockerOf("recheck-areas")
                    ? "A recheck is already running."
                    : undefined
              }
              onStarted={() => void jobs.reload()}
            />
            <StartJob
              project={project}
              type="recheck-memory"
              title="Recheck memory"
              help="Checks at no cost which memory entries' code changed since they were last known true, and only for those asks an agent whether each is still true or needs an update, a retirement or your judgement."
              button="Recheck memory"
              defaultBudget="5"
              disabledReason={
                (memory.data ?? []).length === 0
                  ? "There are no memory entries yet."
                  : blockerOf("recheck-memory")
                    ? "A memory recheck is already running."
                    : undefined
              }
              onStarted={() => void jobs.reload()}
            />
          </div>
        )}
        <h3>Jobs</h3>
        {jobs.error ? <ErrorNote error={jobs.error} onRetry={() => void jobs.reload()} /> : null}
        {jobs.data && jobs.data.length === 0 ? <p className="muted">No jobs have run for this project.</p> : null}
        {jobs.data && jobs.data.length > 0 ? <JobsTable key={project.id} jobs={jobs.data} /> : null}
      </section>

      </Tabs.Panel>

      <Tabs.Panel value="policy">
      <section>
        <h2>Autonomy policy</h2>
        <p className="section-lead">
          The system proposes tiers with its evidence; a proposal has no effect until you accept it in the review
          queue. Tightening can happen automatically. Loosening needs you, with one exception: after a merge, each new
          file is added by its exact path to the area it inherited, or to the tier 1 area "no mapped".
        </p>
        <PolicyView policy={policy} project={project} onChanged={() => void detail.reload()} />
      </section>

      </Tabs.Panel>

      <Tabs.Panel value="memory">
      <section>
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
                ? "Start a Relearn map pass under Relearn and jobs to get the first proposals."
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
      </Tabs.Panel>

      <Tabs.Panel value="metrics">
        {tab === "metrics" ? <MetricsPanel projectId={project.id} /> : null}
      </Tabs.Panel>

      <Tabs.Panel value="definition">
        <section>
          <h2>Definition</h2>
          <Definition project={project} />
        </section>
      </Tabs.Panel>
      </Tabs>

      <ProjectChat key={project.id} project={project} onTurnEnded={() => void chat.reload()} />
    </div>
  );
}

/** The overview's tabs, kept in `?tab=`. Work is shown first: it is what changes most. */
const OVERVIEW_TABS = [
  { value: "work", label: "Work" },
  { value: "relearn", label: "Relearn and jobs" },
  { value: "policy", label: "Autonomy policy" },
  { value: "memory", label: "Memory" },
  { value: "metrics", label: "Metrics" },
  { value: "definition", label: "Definition" },
] as const;


const JOBS_PAGE_SIZE = 5;

/**
 * The project's jobs, five at a time. The list comes newest first, so the first page holds the most
 * recent jobs. The parent gives it `key={project.id}`, so another project starts on its first page.
 */
function JobsTable({ jobs }: { jobs: ListedJob[] }) {
  const [page, setPage] = useState(0);
  const lastPage = Math.max(0, Math.ceil(jobs.length / JOBS_PAGE_SIZE) - 1);
  // If the list shrank under the page shown, stay on the last page that still exists.
  const current = Math.min(page, lastPage);
  const start = current * JOBS_PAGE_SIZE;
  const shown = jobs.slice(start, start + JOBS_PAGE_SIZE);
  return (
    <>
      <div className="table-wrap">
        <Table>
          <Table.Thead>
            <Table.Tr>
              <Table.Th>Job</Table.Th>
              <Table.Th>Status</Table.Th>
              <Table.Th>Spent</Table.Th>
              <Table.Th>Proposed</Table.Th>
              <Table.Th>Started</Table.Th>
            </Table.Tr>
          </Table.Thead>
          <Table.Tbody>
            {shown.map((job) => (
              <Table.Tr key={job.id}>
                <Table.Td>
                  <Link to={`/projects/${job.projectId}/jobs/${job.id}`}>{JOB_TYPE_LABEL[job.type] ?? job.type}</Link>
                </Table.Td>
                <Table.Td>
                  <JobStatusBadge status={job.status} />
                </Table.Td>
                <Table.Td>
                  {FREE_JOB_TYPES.includes(job.type) ? (
                    <span className="muted">No cost</span>
                  ) : (
                    <>
                      {formatUsd(job.spentUsd)} of {formatUsd(job.budgetUsd)}
                    </>
                  )}
                </Table.Td>
                <Table.Td>
                  {job.itemIds.length} {job.itemIds.length === 1 ? "item" : "items"}
                </Table.Td>
                <Table.Td>{formatDateTime(job.startedAt ?? job.createdAt)}</Table.Td>
              </Table.Tr>
            ))}
          </Table.Tbody>
        </Table>
      </div>
      {jobs.length > JOBS_PAGE_SIZE ? (
        <div className="pager">
          <span className="muted">
            Showing {start + 1}–{start + shown.length} of {jobs.length}
          </span>
          <div className="pager-buttons">
            <Button variant="default"
              onClick={() => setPage(Math.max(0, current - 1))}
              disabled={current === 0}
            >
              Newer
            </Button>
            <Button variant="default"
              onClick={() => setPage(Math.min(lastPage, current + 1))}
              disabled={current >= lastPage}
            >
              Older
            </Button>
          </div>
        </div>
      ) : null}
    </>
  );
}

/** Every job of the project that is running now, and the automatic starts waiting for a free slot. */
function RunningNow({
  project,
  activeJobs,
  waiting,
  titles,
}: {
  project: Project;
  activeJobs: ListedJob[];
  waiting: PendingAutoStart[];
  titles: Map<string, string>;
}) {
  const limit = project.concurrency ?? 1;
  const itemOf = (workItemId: unknown) =>
    typeof workItemId === "string" ? (
      <>
        {" "}
        for <Link to={`/projects/${project.id}/work/${workItemId}`}>{titles.get(workItemId) ?? workItemId}</Link>
      </>
    ) : null;
  return (
    <>
      <p className="section-lead">
        {activeJobs.length} of {limit} {limit === 1 ? "slot" : "slots"} in use. This project runs{" "}
        {limit === 1 ? "one job" : `up to ${limit} jobs`} at a time; merges always happen one at a time.
      </p>
      {activeJobs.length > 0 ? (
        <ul className="plain-list">
          {activeJobs.map((job) => (
            <li key={job.id}>
              <JobStatusBadge status={job.status} /> <Link to={`/projects/${job.projectId}/jobs/${job.id}`}>{JOB_TYPE_LABEL[job.type] ?? job.type}</Link>
              {itemOf(job.params?.["workItemId"])}
              <span className="muted"> · started {formatDateTime(job.startedAt ?? job.createdAt)}</span>
            </li>
          ))}
        </ul>
      ) : null}
      {waiting.length > 0 ? (
        <>
          <h3>Waiting for a free slot</h3>
          <ol>
            {waiting.map((entry) => (
              <li key={`${entry.workItemId}:${entry.type}`}>
                {JOB_TYPE_LABEL[entry.type] ?? entry.type}
                {itemOf(entry.workItemId)}
                <span className="muted">
                  {" "}
                  · started automatically when a slot is free, budget {formatUsd(entry.budgetUsd)}
                </span>
              </li>
            ))}
          </ol>
        </>
      ) : null}
    </>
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
                  {s.kind === "github" ? (
                    <div className="muted">
                      {(s.excludeLabels ?? DEFAULT_EXCLUDE_LABELS).length === 0
                        ? "Every open issue becomes a work item."
                        : `Open issues become work items unless labelled ${(s.excludeLabels ?? DEFAULT_EXCLUDE_LABELS).join(", ")}.`}
                    </div>
                  ) : null}
                </li>
              ))}
            </ul>
          )}
        </dd>
      </div>
      <div>
        <dt>Scheduled check</dt>
        <dd>
          {project.schedule?.intake?.enabled ? (
            <>
              GitHub is checked every {project.schedule.intake.everyMinutes} minutes.
              <div className="muted">
                Next check due about{" "}
                {formatDateTime(
                  nextScheduledTurn(project.id, project.schedule.intake.everyMinutes, new Date()).toISOString(),
                )}
                . A check that comes while the project is busy is skipped.
              </div>
            </>
          ) : (
            <span className="muted">Off. GitHub is checked only when you press Check GitHub.</span>
          )}
        </dd>
      </div>
      <div>
        <dt>Automatic steps</dt>
        <dd>
          <ul className="plain-list">
            <li>
              Shape new work items as they arrive:{" "}
              {project.automation?.shapeOnArrival?.enabled
                ? `on, budget ${formatUsd(project.automation.shapeOnArrival.budgetUsd)} each`
                : "off"}
            </li>
            <li>
              Build when a spec is accepted:{" "}
              {project.automation?.buildOnSpecAccepted?.enabled
                ? `on, budget ${formatUsd(project.automation.buildOnSpecAccepted.budgetUsd)} each`
                : "off"}
            </li>
            <li>
              Accept specs that stay in tier 1 areas: {project.automation?.acceptTier1Specs?.enabled ? "on" : "off"}
              {project.automation?.acceptTier1Specs?.enabled ? (
                <div className="muted">
                  {project.mode.access === "act"
                    ? "A spec naming only tier 1 areas, with no open questions, is accepted without you; any other spec waits for you."
                    : "No effect while the project is observe-only."}
                </div>
              ) : null}
            </li>
            <li>
              Let the shaping agent record assumptions:{" "}
              {project.automation?.assumeInTier1?.enabled ? "on" : "off"}
              {project.automation?.assumeInTier1?.enabled ? (
                <div className="muted">
                  The shaping agent may record small open points as assumptions, which you can keep or replace.
                </div>
              ) : null}
            </li>
            <li>
              Learn from answers after a merge:{" "}
              {project.automation?.learnAfterMerge?.enabled
                ? `on, budget ${formatUsd(project.automation.learnAfterMerge.budgetUsd)} each`
                : "off"}
            </li>
          </ul>
        </dd>
      </div>
      <div>
        <dt>Created</dt>
        <dd>{formatDateTime(project.createdAt)}</dd>
      </div>
    </dl>
  );
}

/**
 * "Check GitHub": runs the intake job. It reads open issues from the project's GitHub signals, and
 * notices pull requests of this project's changes that were merged or closed there. It costs nothing.
 */
/**
 * Issues already open at the first read of the project's issues are not shaped by themselves. The
 * owner shapes them here, one by one or all at once, with the total budget shown before starting.
 */
function FirstReadItems({ project, items, onStarted }: { project: Project; items: WorkItem[]; onStarted: () => void }) {
  const [budget, setBudget] = useState(String(project.automation?.shapeOnArrival?.budgetUsd || 2));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<Error | undefined>(undefined);
  const firstJob = firstReadJobId(items);
  const waiting = items.filter((item) => item.status === "new" && firstJob !== undefined && item.createdBy.kind === "system" && item.createdBy.jobId === firstJob);
  if (waiting.length === 0) return null;
  const valid = isBudget(budget);
  const total = valid ? formatUsd(Number(budget) * waiting.length) : undefined;

  async function shape(ids: string[]) {
    setBusy(true);
    setError(undefined);
    try {
      await api.shapeFirstRead(project.id, { workItemIds: ids, budgetUsd: Number(budget) });
      onStarted();
    } catch (e) {
      setError(e instanceof Error ? e : new Error(String(e)));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Note tone="info">
      <p>
        <strong>
          {waiting.length === 1 ? "1 issue was" : `${waiting.length} issues were`} already open when the shipyard first read
          this project's issues.
        </strong>{" "}
        {waiting.length === 1 ? "It became a work item" : "They became work items"} without shaping, whatever runs by itself.
        Shape {waiting.length === 1 ? "it" : "them"} here; each job stops at its budget.
      </p>
      <BudgetInput label="Budget for each shaping job (US dollars)" value={budget} onChange={setBudget} />
      <ul className="first-read">
        {waiting.map((item) => (
          <li key={item.id}>
            <Link to={`/projects/${project.id}/work/${item.id}`}>{item.title}</Link>{" "}
            <Button variant="default" size="compact-sm" disabled={busy || !valid} onClick={() => void shape([item.id])}>
              Shape
            </Button>
          </li>
        ))}
      </ul>
      <Button disabled={busy || !valid} onClick={() => void shape(waiting.map((item) => item.id))}>
        {total ? `Shape all (${total} total)` : "Shape all"}
      </Button>
      {error ? <ErrorNote error={error} /> : null}
    </Note>
  );
}

function Intake({
  project,
  githubRepos,
  jobs,
  intakeState,
  activeJob,
  onStarted,
}: {
  project: Project;
  githubRepos: string[];
  jobs: ListedJob[];
  intakeState: IntakeState | null | undefined;
  activeJob: ListedJob | undefined;
  onStarted: () => void;
}) {
  const [startedId, setStartedId] = useState<string | undefined>(undefined);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<Error | undefined>(undefined);

  // Pull requests live in the project's own repository, whether or not it is also a signal.
  const ownRepo = project.mode.access === "act" ? githubRepoOf(project.repo.remote) : undefined;
  if (githubRepos.length === 0 && !ownRepo) {
    return (
      <Note tone="info">
        This project has no GitHub signal, so work items are only added by hand.{" "}
        <Link to={`/projects/${project.id}/edit`}>Edit the project</Link> to pick up open issues from a repository.
      </Note>
    );
  }

  const mine = startedId ? jobs.find((j) => j.id === startedId) : undefined;
  const latest = latestFinishedJob(jobs, "intake");
  const lastRead = issuesLastReadAt(jobs, intakeState);
  const schedule = project.schedule?.intake?.enabled ? project.schedule.intake : undefined;
  const running = busy || (mine !== undefined && isJobActive(mine.status));

  async function check() {
    setBusy(true);
    setError(undefined);
    try {
      const job = await api.startJob(project.id, { type: "intake" });
      setStartedId(job.id);
      onStarted();
    } catch (e) {
      setError(e instanceof Error ? e : new Error(String(e)));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="intake">
      <div className="intake-row">
        <Button
          onClick={() => void check()}
          disabled={running || (activeJob !== undefined && activeJob.id !== startedId)}
        >
          {running ? "Checking…" : "Check GitHub"}
        </Button>
        <span className="field-hint">
          {githubRepos.length > 0 ? (
            <>
              Looks for new open issues in {githubRepos.map((r, i) => (
                <span key={r}>
                  {i > 0 ? ", " : ""}
                  <code>{r}</code>
                </span>
              ))}{" "}
              and adds a work item for each.{" "}
            </>
          ) : (
            <>This project has no GitHub signal, so no issues are picked up. </>
          )}
          {ownRepo ? (
            <>
              Also looks for pull requests of this project's changes that were merged or closed on GitHub
              {githubRepos.includes(ownRepo) ? "" : <> (<code>{ownRepo}</code>)</>}, and records them here.{" "}
            </>
          ) : null}
          The check costs nothing and itself writes nothing to GitHub.
        </span>
      </div>
      {githubRepos.length > 0 ? (
        <p className="muted">
          {lastRead ? `Issues last read ${formatDateTime(lastRead)}.` : "Issues have not been read yet."}{" "}
          {schedule
            ? `Checked by itself every ${schedule.everyMinutes} minutes; the next check is due about ${formatDateTime(
                nextScheduledTurn(project.id, schedule.everyMinutes, new Date()).toISOString(),
              )}.`
            : null}
        </p>
      ) : null}
      {githubRepos.length > 0 && !schedule ? (
        <p className="muted">
          The schedule is off: new issues are read only when you press Check GitHub.{" "}
          <Link to={`/projects/${project.id}/edit#schedule`}>Turn it on in Edit project</Link>.
        </p>
      ) : null}
      {!mine && latest && latest.status !== "succeeded" ? (
        <Note tone="error" role="status">
          The last check did not finish: {latest.error ?? latest.status}.{" "}
          <Link to={`/projects/${latest.projectId}/jobs/${latest.id}`}>Details</Link>
        </Note>
      ) : null}
      {activeJob && activeJob.id !== startedId ? (
        <p className="muted">
          Another job is running for this project. <Link to={`/projects/${activeJob.projectId}/jobs/${activeJob.id}`}>Follow it</Link>.
        </p>
      ) : null}
      {error ? <ErrorNote error={error} /> : null}
      {mine && !isJobActive(mine.status) ? (
        <Note tone={mine.status === "succeeded" ? "ok" : "error"} role="status">
          {mine.status === "succeeded"
            ? (mine.summary ?? "Checked GitHub.")
            : `The check did not finish: ${mine.error ?? mine.status}.`}{" "}
          <Link to={`/projects/${mine.projectId}/jobs/${mine.id}`}>Details</Link>
        </Note>
      ) : null}
    </div>
  );
}

function PolicyView({ policy, project, onChanged }: { policy: Policy; project: Project; onChanged: () => void }) {
  return (
    <>
      <h3>Code areas</h3>
      {project.mode.access === "observe" ? (
        <Note tone="info">
          This project is observe-only. Whatever the tiers say, agents never write to it.
        </Note>
      ) : null}
      {policy.codeAreas.length === 0 ? (
        <p className="muted">
          No code areas yet. The Relearn map pass proposes them, and each one you accept starts at tier 0.
        </p>
      ) : (
        <div className="table-wrap">
          <Table>
            <Table.Thead>
              <Table.Tr>
                <Table.Th>Area</Table.Th>
                <Table.Th>Paths</Table.Th>
                <Table.Th>Tier in effect</Table.Th>
                <Table.Th>Proposed tier</Table.Th>
              </Table.Tr>
            </Table.Thead>
            <Table.Tbody>
              {policy.codeAreas.map((area) => (
                <Table.Tr key={area.id}>
                  <Table.Td>
                    <strong>{area.name}</strong>
                    <div className="muted">{area.description}</div>
                    <Link to={`/projects/${project.id}/memory?area=${area.id}`}>Memory for this area</Link>
                  </Table.Td>
                  <Table.Td>
                    <ul className="plain-list mono">
                      {area.paths.map((p) => (
                        <li key={p}>{p}</li>
                      ))}
                    </ul>
                    <AreaPathsEditor key={area.paths.join("\n")} projectId={project.id} area={area} onSaved={onChanged} />
                  </Table.Td>
                  <Table.Td>
                    <TierBadge tier={area.tierInEffect} context="code" />
                  </Table.Td>
                  <Table.Td>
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
                  </Table.Td>
                </Table.Tr>
              ))}
            </Table.Tbody>
          </Table>
        </div>
      )}
      <TierLegend context="code" />

      <UnmappedFilesSection policy={policy} project={project} onChanged={onChanged} />

      <h3>Knowledge areas</h3>
      <p className="section-lead">Who may decide each kind of review item. The cap is the loosest tier a kind can ever reach.</p>
      <div className="table-wrap">
        <Table>
          <Table.Thead>
            <Table.Tr>
              <Table.Th>Kind</Table.Th>
              <Table.Th>Tier in effect</Table.Th>
              <Table.Th>Loosest allowed</Table.Th>
              <Table.Th>Proposed tier</Table.Th>
            </Table.Tr>
          </Table.Thead>
          <Table.Tbody>
            {policy.knowledgeAreas.map((area) => (
              <Table.Tr key={area.kind}>
                <Table.Td>
                  <strong>{KIND_LABEL[area.kind]}</strong>
                  <div className="muted">{KIND_HELP[area.kind]}</div>
                </Table.Td>
                <Table.Td>
                  <TierBadge tier={area.tierInEffect} context="review" />
                </Table.Td>
                <Table.Td>
                  <TierBadge tier={area.cap} context="review" />
                </Table.Td>
                <Table.Td>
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
                </Table.Td>
              </Table.Tr>
            ))}
            <Table.Tr>
              <Table.Td>
                <strong>Policy and ownership</strong>
                <div className="muted">Code areas, tier changes and the owner.</div>
              </Table.Td>
              <Table.Td>
                <TierBadge tier={3} context="review" />
              </Table.Td>
              <Table.Td>
                <TierBadge tier={3} context="review" />
              </Table.Td>
              <Table.Td>
                <span className="muted">Fixed; can't be earned</span>
              </Table.Td>
            </Table.Tr>
          </Table.Tbody>
        </Table>
      </div>
      <TierLegend context="review" />
    </>
  );
}

/**
 * Tracked files in no code area. The owner adds a file's exact path, or a folder's, to an area
 * through `setAreaPaths`; the list is read again afterwards. Nothing is added automatically.
 */
function UnmappedFilesSection({ policy, project, onChanged }: { policy: Policy; project: Project; onChanged: () => void }) {
  const list = useAsync(() => api.unmappedFiles(project.id), [project.id]);
  const [choice, setChoice] = useState<Record<string, string | null>>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<Error | undefined>(undefined);
  const areas = policy.codeAreas.map((area) => ({ value: area.id, label: area.name }));

  async function add(areaId: string, paths: string[]) {
    setBusy(true);
    setError(undefined);
    try {
      // The area's paths as stored now, not as last shown, so an earlier add is never dropped.
      const area = (await api.getProject(project.id)).policy.codeAreas.find((entry) => entry.id === areaId);
      if (!area) throw new Error(`No code area "${areaId}" in the policy.`);
      await api.setAreaPaths(project.id, area.id, pathsToSend(area.paths, paths));
      onChanged();
      await list.reload();
    } catch (e) {
      setError(e instanceof Error ? e : new Error(String(e)));
    } finally {
      setBusy(false);
    }
  }

  const picker = (key: string, fallback: string | undefined, label: string) => (
    <Select
      size="xs"
      aria-label={label}
      placeholder="Pick an area"
      data={areas}
      value={choice[key] ?? fallback ?? null}
      onChange={(value) => setChoice((prev) => ({ ...prev, [key]: value }))}
    />
  );

  const data = list.data;
  const state = data && unmappedState(data);
  return (
    <>
      <h3>Files in no area</h3>
      {list.error ? <ErrorNote error={list.error} onRetry={() => void list.reload()} /> : null}
      {!data ? (
        list.error ? null : <Loading what="Reading the checkout" />
      ) : data.reason ? (
        <p className="muted">{data.reason}</p>
      ) : state === "none" ? (
        <p className="muted">Every tracked file belongs to an area.</p>
      ) : (
        <>
          <p className="section-lead">
            {data.total === 1 ? "1 tracked file is" : `${data.total} tracked files are`} in no area. A change that touches one of
            them stops for the owner, because a file in no area counts as tier 3.
          </p>
          {state === "over-limit" ? (
            <Note tone="info">
              Showing the first {data.files.length} of {data.total}. Add these, and the rest are listed next.
            </Note>
          ) : null}
          {areas.length === 0 ? <p className="muted">There is no code area to add them to yet.</p> : null}
          {error ? <ErrorNote error={error} /> : null}
          {groupByFolder(data.files).map(({ folder, files }) => {
            const addable = files.filter((file) => canAddExactly(file.path)).map((file) => file.path);
            const folderKey = `folder:${folder}`;
            const folderArea = choice[folderKey] ?? files.find((file) => file.suggestedAreaId)?.suggestedAreaId ?? null;
            return (
              <div key={folder} className="table-wrap">
                <h4 className="mono">{folder === "" ? "Repository root" : `${folder}/`}</h4>
                {areas.length > 0 && addable.length > 0 ? (
                  <Group gap="xs" mb="xs">
                    {picker(folderKey, folderArea ?? undefined, `Area for every file in ${folder || "the repository root"}`)}
                    <Button size="xs" disabled={busy || !folderArea} onClick={() => folderArea && void add(folderArea, addable)}>
                      Add all to {areas.find((area) => area.value === folderArea)?.label ?? "…"}
                    </Button>
                  </Group>
                ) : null}
                <Table>
                  <Table.Tbody>
                    {files.map((file) => {
                      const areaId = choice[file.path] ?? file.suggestedAreaId ?? null;
                      return (
                        <Table.Tr key={file.path}>
                          <Table.Td className="mono">{file.path}</Table.Td>
                          <Table.Td>
                            {!canAddExactly(file.path) ? (
                              <span className="muted">Its name has * or ?, so it would be read as a glob. Edit the area's paths instead.</span>
                            ) : areas.length > 0 ? (
                              <Group gap="xs">
                                {picker(file.path, file.suggestedAreaId, `Area for ${file.path}`)}
                                <Button size="xs" disabled={busy || !areaId} onClick={() => areaId && void add(areaId, [file.path])}>
                                  Add
                                </Button>
                              </Group>
                            ) : null}
                          </Table.Td>
                        </Table.Tr>
                      );
                    })}
                  </Table.Tbody>
                </Table>
              </div>
            );
          })}
        </>
      )}
    </>
  );
}

/** Owner only: replaces one code area's paths, one path or glob per line. */
function AreaPathsEditor({ projectId, area, onSaved }: { projectId: string; area: CodeArea; onSaved: () => void }) {
  const [text, setText] = useState(area.paths.join("\n"));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<Error | undefined>(undefined);
  const paths = text.split("\n").map((line) => line.trim()).filter((line) => line !== "");
  const unchanged = paths.join("\n") === area.paths.join("\n");

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (paths.length === 0 || unchanged) return;
    setBusy(true);
    setError(undefined);
    try {
      await api.setAreaPaths(projectId, area.id, paths);
      onSaved();
    } catch (e) {
      setError(e instanceof Error ? e : new Error(String(e)));
    } finally {
      setBusy(false);
    }
  }

  return (
    <details>
      <summary>Edit paths</summary>
      <form onSubmit={submit}>
        <Textarea
          label={`Paths of ${area.name}`}
          description="One path or glob per line, relative to the repository root."
          autosize
          minRows={2}
          className="mono"
          value={text}
          onChange={(event) => setText(event.currentTarget.value)}
        />
        <Button type="submit" size="xs" mt="xs" disabled={busy || paths.length === 0 || unchanged}>
          {busy ? "Saving…" : "Save paths"}
        </Button>
        {error ? <ErrorNote error={error} /> : null}
      </form>
    </details>
  );
}
