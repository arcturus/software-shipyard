import { Button, Checkbox, Group, Select } from "@mantine/core";
import { useParams, useSearchParams } from "react-router-dom";
import { api } from "../api";
import { ActivityTable } from "../components/activity";
import { Empty, ErrorNote, Loading, PageHeader } from "../components/ui";
import { useAsync } from "../lib/useAsync";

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
        <ActivityTable rows={rows} projectName={projectName} />
      ) : null}
      {rows && (rows.length > 0 || page > 1) ? pager : null}
    </div>
  );
}
