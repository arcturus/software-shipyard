import { Button, Checkbox, Group, Select, Table } from "@mantine/core";
import { Link, useParams, useSearchParams } from "react-router-dom";
import type { Activity } from "../../../src/core/types";
import { api } from "../api";
import { ActorText, Empty, ErrorNote, Loading, PageHeader } from "../components/ui";
import { formatDateTime } from "../lib/model";
import { useAsync } from "../lib/useAsync";

const ACTION_LABEL: Record<string, string> = {
  "project.created": "Created the project",
  "project.updated": "Changed the project's definition",
  "work.created": "Added a work item",
  "work.status": "Work item moved",
  "work.dropped": "Dropped a work item",
  "work.issue-reread": "Read a work item's GitHub issue again",
  "change.merged": "Merged a change an agent built",
  "change.rejected": "Rejected a change an agent built",
  "change.built": "An agent built a change",
  "change.revised": "An agent revised a change after review",
  "change.pr-opened": "Opened a pull request",
  "change.reviewed": "An agent reviewed a change",
  "change.held": "A change's chain stopped; it waits for the owner",
  "change.over-limit": "A change's account was stored over the length limit, marked",
  "item.over-limit": "An item was stored over the length limit, marked",
  "change.merged-outside": "A change's pull request was merged on GitHub, outside the shipyard",
  "change.closed-outside": "A change's pull request was closed on GitHub, outside the shipyard",
  "change.branch-kept": "Rejected a change and kept its branch",
  "change.branch-continued": "A build continued from a kept branch",
  "change.branch-removed": "Removed a kept branch and its worktree",
  "change.remote-branch-deleted": "Deleted a kept branch on GitHub",
  "change.branch-held": "A kept branch could not be removed or used",
  "policy.tier-proposed": "Proposed a tier for a code area",
  "item.proposed": "Proposed an item",
  "item.accepted": "Accepted an item",
  "item.rejected": "Rejected an item",
  "job.started": "Started a job",
  "job.succeeded": "Job finished",
  "job.failed": "Job failed",
  "job.cancelled": "Cancelled a job",
  "job.stopped-budget": "Job stopped at its budget",
  "policy.area-added": "Added a code area to the autonomy policy",
  "policy.area-updated": "Updated a code area in the autonomy policy",
  "policy.tier-changed": "Changed a tier in the autonomy policy",
  "policy.loosened": "Autonomy loosened: agents may do more",
  "policy.tightened": "Autonomy tightened automatically",
  "memory.updated": "Edited a memory entry",
  "memory.retired": "Retired a memory entry",
};

/**
 * Shown highlighted so they are not missed: changes to how much agents may do, and a
 * merge that happened on GitHub without passing through the shipyard's tier rules.
 */
const ATTENTION = new Set(["policy.tightened", "policy.loosened", "change.merged-outside"]);

/** Where an activity line's subject lives in the app, if it can be linked. */
function refLink(a: Activity): string | undefined {
  const ref = a.ref;
  if (!ref) return undefined;
  switch (ref.type) {
    case "project":
      return `/projects/${ref.id}`;
    case "job":
      // Without a project the old path resolves the job's project when opened.
      return a.projectId ? `/projects/${a.projectId}/jobs/${ref.id}` : `/jobs/${ref.id}`;
    case "item":
      return a.projectId ? `/projects/${a.projectId}/queue/${ref.id}?status=all` : undefined;
    case "work":
      return a.projectId ? `/projects/${a.projectId}/work/${ref.id}` : undefined;
    case "memory":
      // A retired entry no longer exists, so there is nothing to open.
      return a.projectId && ref.kind && a.action !== "memory.retired"
        ? `/projects/${a.projectId}/memory/${ref.kind}/${ref.id}`
        : undefined;
  }
}

const PAGE_SIZES = [10, 20, 50];
const DEFAULT_PAGE_SIZE = 10;

/** Under `/projects/:projectId/activity` one project's activity; at `/activity` all projects'. */
export function ActivityPage() {
  const [search, setSearch] = useSearchParams();
  const projectId = useParams().projectId ?? "";
  const sizeParam = Number(search.get("size"));
  const size = PAGE_SIZES.includes(sizeParam) ? sizeParam : DEFAULT_PAGE_SIZE;
  const pageParam = Number(search.get("page"));
  const page = Number.isInteger(pageParam) && pageParam > 1 ? pageParam : 1;
  const showAll = search.get("all") === "1";

  const projects = useAsync(() => api.listProjects(), []);
  // One row more than the page shows, to know whether there is a next page.
  const activity = useAsync(
    () =>
      api.listActivity({
        projectId: projectId || undefined,
        limit: size + 1,
        offset: (page - 1) * size,
        hideQuiet: !showAll,
      }),
    [projectId, size, page, showAll],
  );
  const rows = activity.data?.slice(0, size);
  const hasNext = (activity.data?.length ?? 0) > size;

  /** Sets one URL parameter. Changing anything but the page goes back to the first page. */
  function setParam(key: string, value: string) {
    const next = new URLSearchParams(search);
    if (value) next.set(key, value);
    else next.delete(key);
    if (key !== "page") next.delete("page");
    setSearch(next, { replace: true });
  }

  const projectName = (id: string) => projects.data?.find((p) => p.id === id)?.name ?? id;
  const pager = (
    <div className="pager">
      <span className="muted">Page {page}</span>
      <div className="pager-buttons">
        <Button variant="default"
          disabled={page <= 1}
          onClick={() => setParam("page", page - 1 > 1 ? String(page - 1) : "")}
        >
          Previous
        </Button>
        <Button variant="default" disabled={!hasNext} onClick={() => setParam("page", String(page + 1))}>
          Next
        </Button>
      </div>
    </div>
  );

  return (
    <div className="page">
      <PageHeader
        title="Activity"
        lead="Every action is recorded with who did it: you in the web app, an agent through MCP, a job, or the pipeline, which starts the next task of a change on its own."
        actions={
          <Button variant="default" onClick={() => void activity.reload()}>
            Refresh
          </Button>
        }
      />
      <Group className="filters" role="group" aria-label="Filters" align="flex-end">
        <Select
          label="Per page"
          value={String(size)}
          onChange={(value) => setParam("size", value === String(DEFAULT_PAGE_SIZE) || !value ? "" : value)}
          data={PAGE_SIZES.map(String)}
          allowDeselect={false}
          w={120}
        />
        <Checkbox
          label="Show all, including checks that found nothing"
          checked={showAll}
          onChange={(e) => setParam("all", e.currentTarget.checked ? "1" : "")}
          mb={8}
        />
      </Group>

      {activity.error ? <ErrorNote error={activity.error} onRetry={() => void activity.reload()} /> : null}
      {activity.loading && !activity.data ? <Loading what="Loading activity" /> : null}
      {rows && rows.length === 0 && page === 1 ? (
        <Empty title="Nothing has happened yet">
          <p>
            Actions appear here once a project is added.
            {showAll ? null : " Scheduled checks that found nothing are hidden; tick Show all to see them."}
          </p>
        </Empty>
      ) : null}
      {rows && rows.length === 0 && page > 1 ? (
        <Empty title="No more activity">
          <p>This page is past the end of the list.</p>
        </Empty>
      ) : null}
      {rows && rows.length > 0 ? (
        <div className="table-wrap">
          <Table>
            <Table.Thead>
              <Table.Tr>
                <Table.Th>When</Table.Th>
                <Table.Th>Who</Table.Th>
                <Table.Th>What</Table.Th>
                <Table.Th>Project</Table.Th>
              </Table.Tr>
            </Table.Thead>
            <Table.Tbody>
              {rows.map((a, i) => (
                <Table.Tr key={`${a.at}-${i}`} className={ATTENTION.has(a.action) ? "row-attention" : undefined}>
                  <Table.Td className="nowrap">{formatDateTime(a.at)}</Table.Td>
                  <Table.Td>
                    <ActorText actor={a.actor} />
                  </Table.Td>
                  <Table.Td>
                    <strong>{ACTION_LABEL[a.action] ?? a.action}</strong>
                    {a.subject ?? a.ref?.id ? (
                      <>
                        {" "}
                        {refLink(a) ? (
                          <Link to={refLink(a)!}>
                            <code>{a.subject ?? a.ref?.id}</code>
                          </Link>
                        ) : (
                          <code>{a.subject ?? a.ref?.id}</code>
                        )}
                      </>
                    ) : null}
                    {a.detail ? <div className="muted">{a.detail}</div> : null}
                  </Table.Td>
                  <Table.Td>
                    {a.projectId ? (
                      <Link to={`/projects/${a.projectId}`}>{projectName(a.projectId)}</Link>
                    ) : (
                      <span className="muted">None</span>
                    )}
                  </Table.Td>
                </Table.Tr>
              ))}
            </Table.Tbody>
          </Table>
        </div>
      ) : null}
      {rows && (rows.length > 0 || page > 1) ? pager : null}
    </div>
  );
}
