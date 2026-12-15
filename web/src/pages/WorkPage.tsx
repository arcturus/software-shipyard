import { Link, useParams, useSearchParams } from "react-router-dom";
import { api } from "../api";
import { Empty, ErrorNote, Loading, PageHeader } from "../components/ui";
import { WorkTable } from "../components/work";
import { isWorkOpen } from "../lib/model";
import { useAsync } from "../lib/useAsync";

/** One project's work items, from the route. Open ones by default. */
export function WorkPage() {
  const { projectId = "" } = useParams();
  const [search, setSearch] = useSearchParams();
  const showAll = search.get("show") === "all";

  const loaded = useAsync(
    async () => (await api.listWork(projectId)).sort((a, b) => b.createdAt.localeCompare(a.createdAt)),
    [projectId],
  );

  function setParam(key: string, value: string) {
    const next = new URLSearchParams(search);
    if (value) next.set(key, value);
    else next.delete(key);
    setSearch(next);
  }

  const items = (loaded.data ?? []).filter((i) => showAll || isWorkOpen(i.status));

  return (
    <div className="page">
      <PageHeader
        title="Work"
        lead="Each work item is one piece of work on a project, from intent to merged change. It is shaped into a spec, and nothing is built until you accept that spec."
        actions={
          <Link className="button primary" to={`/projects/${projectId}/work/new`}>
            Add a work item
          </Link>
        }
      />

      <div className="filters" role="group" aria-label="Filters">
        <label>
          <span>Show</span>
          <select value={showAll ? "all" : ""} onChange={(e) => setParam("show", e.target.value)}>
            <option value="">Open work</option>
            <option value="all">All, including done and dropped</option>
          </select>
        </label>
        {loaded.data ? (
          <span className="filters-count muted">
            {items.length} {items.length === 1 ? "item" : "items"}
          </span>
        ) : null}
      </div>

      {loaded.error ? <ErrorNote error={loaded.error} onRetry={() => void loaded.reload()} /> : null}
      {loaded.loading && !loaded.data ? <Loading what="Loading work items" /> : null}

      {loaded.data && items.length === 0 ? (
        <Empty title={showAll ? "Nothing matches these filters" : "No open work"}>
          <p>
            Work items come from the project's GitHub issues, or you add them by hand. The project's overview can
            check GitHub for new issues.
          </p>
          <p>
            <Link to={`/projects/${projectId}`}>Go to the overview</Link>
          </p>
        </Empty>
      ) : null}

      {items.length > 0 ? <WorkTable items={items} /> : null}
    </div>
  );
}
