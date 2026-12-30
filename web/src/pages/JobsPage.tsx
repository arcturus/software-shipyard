import { Button, Group, Select, Table } from "@mantine/core";
import { useState } from "react";
import { Link, useParams } from "react-router-dom";
import type { JobStatus, JobType, PendingAutoStart, Project } from "../../../src/core/types";
import { api, type ListedJob } from "../api";
import { ErrorNote, JobStatusBadge, Loading, PageHeader } from "../components/ui";
import {
  FREE_JOB_TYPES,
  JOB_STATUS_LABEL,
  JOB_TYPE_LABEL,
  filterJobs,
  formatDateTime,
  formatDuration,
  formatUsd,
  isJobActive,
  startedFrom,
} from "../lib/model";
import { useAsync } from "../lib/useAsync";

const TYPE_OPTIONS = Object.entries(JOB_TYPE_LABEL).map(([value, label]) => ({ value, label }));
const STATUS_OPTIONS = Object.entries(JOB_STATUS_LABEL).map(([value, label]) => ({ value, label }));

/** One project's jobs: what runs now, and every job it has run. */
export function JobsPage() {
  const { projectId = "" } = useParams();
  const [type, setType] = useState<JobType | undefined>(undefined);
  const [status, setStatus] = useState<JobStatus | undefined>(undefined);
  const loaded = useAsync(
    async () => {
      const [jobs, detail] = await Promise.all([api.listJobs(projectId), api.getProject(projectId)]);
      return { jobs, project: detail.project, waiting: detail.waiting ?? [] };
    },
    [projectId],
    {
      pollMs: 3000,
      shouldPoll: ({ jobs, waiting }) => waiting.length > 0 || jobs.some((j) => isJobActive(j.status) || j.chain?.state === "due"),
    },
  );
  const work = useAsync(() => api.listWork(projectId), [projectId]);

  const header = (
    <PageHeader
      crumbs={[<Link to={`/projects/${projectId}`}>{loaded.data?.project.name ?? "Project"}</Link>]}
      title="Jobs"
      lead="Every job of this project: what runs now, and what ran before."
    />
  );
  if (!loaded.data) {
    return (
      <div className="page">
        {header}
        {loaded.error ? <ErrorNote error={loaded.error} onRetry={() => void loaded.reload()} /> : <Loading what="Loading the jobs" />}
      </div>
    );
  }

  const { jobs, project, waiting } = loaded.data;
  const shown = filterJobs(jobs, { type, status });
  return (
    <div className="page">
      {header}
      <section>
        <h2>Running now</h2>
        <RunningNow
          project={project}
          activeJobs={jobs.filter((j) => isJobActive(j.status))}
          waiting={waiting}
          titles={new Map((work.data ?? []).map((w) => [w.id, w.title]))}
        />
      </section>

      <section>
        <h2>History</h2>
        <Group className="filters" role="group" aria-label="Filters" align="flex-end">
          <Select
            label="Type"
            placeholder="Every type"
            data={TYPE_OPTIONS}
            value={type ?? null}
            onChange={(value) => setType((value as JobType | null) ?? undefined)}
            clearable
            w={220}
          />
          <Select
            label="Status"
            placeholder="Every status"
            data={STATUS_OPTIONS}
            value={status ?? null}
            onChange={(value) => setStatus((value as JobStatus | null) ?? undefined)}
            clearable
            w={220}
          />
          <span className="filters-count muted">
            {shown.length} {shown.length === 1 ? "job" : "jobs"}
          </span>
        </Group>
        {jobs.length === 0 ? <p className="muted">No jobs have run for this project.</p> : null}
        {jobs.length > 0 && shown.length === 0 ? <p className="muted">No job matches these filters.</p> : null}
        {shown.length > 0 ? <JobsTable key={`${project.id}:${type ?? ""}:${status ?? ""}`} jobs={shown} /> : null}
      </section>
    </div>
  );
}

const JOBS_PAGE_SIZE = 5;

/**
 * The project's jobs, five at a time. The list comes newest first, so the first page holds the most
 * recent jobs. The parent keys it by project and filters, so either change starts on its first page.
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
                  <Spent job={job} />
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

function Spent({ job }: { job: ListedJob }) {
  return FREE_JOB_TYPES.includes(job.type) ? (
    <span className="muted">No cost</span>
  ) : (
    <>
      {formatUsd(job.spentUsd)} of {formatUsd(job.budgetUsd)}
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
  const itemLink = (workItemId: string) => (
    <Link to={`/projects/${project.id}/work/${workItemId}`}>{titles.get(workItemId) ?? workItemId}</Link>
  );
  const now = Date.now();
  return (
    <>
      <p className="section-lead">
        {activeJobs.length} of {limit} {limit === 1 ? "slot" : "slots"} in use. This project runs{" "}
        {limit === 1 ? "one job" : `up to ${limit} jobs`} at a time; merges always happen one at a time.
      </p>
      {activeJobs.length === 0 ? <p className="muted">Nothing is running.</p> : null}
      {activeJobs.length > 0 ? (
        <ul className="plain-list">
          {activeJobs.map((job) => {
            const from = startedFrom(job);
            return (
              <li key={job.id}>
                <JobStatusBadge status={job.status} /> <Link to={`/projects/${job.projectId}/jobs/${job.id}`}>{JOB_TYPE_LABEL[job.type] ?? job.type}</Link>{" "}
                {"workItemId" in from ? <>for {itemLink(from.workItemId)}</> : <>started by {from.label}</>}
                <span className="muted">
                  {" "}
                  · <Spent job={job} /> ·{" "}
                  {job.startedAt ? `running for ${formatDuration(now - Date.parse(job.startedAt))}` : `queued ${formatDateTime(job.createdAt)}`}
                </span>
              </li>
            );
          })}
        </ul>
      ) : null}
      {waiting.length > 0 ? (
        <>
          <h3>Waiting for a free slot</h3>
          <ol>
            {waiting.map((entry) => (
              <li key={`${entry.workItemId}:${entry.type}`}>
                {JOB_TYPE_LABEL[entry.type] ?? entry.type} for {itemLink(entry.workItemId)}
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
