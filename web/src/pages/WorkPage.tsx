import { Link, useSearchParams } from "react-router-dom";
import type { WorkItem } from "../../../src/core/types";
import { api } from "../api";
import { Empty, ErrorNote, Loading, PageHeader } from "../components/ui";
import { WorkTable } from "../components/work";
import { isWorkOpen } from "../lib/model";
import { useAsync } from "../lib/useAsync";

/** Work items across all projects. Open ones by default. */
export function WorkPage() {
  const [search, setSearch] = useSearchParams();
  const projectFilter = search.get("project") ?? "";
  const showAll = search.get("show") === "all";

  const loaded = useAsync(async () => {
    const projects = await api.listProjects();
    const lists = await Promise.all(projects.map((p) => api.listWork(p.id).catch(() => [] as WorkItem[])));
    const items = lists.flat().sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    return { projects, items };
  }, []);

  function setParam(key: string, value: string) {
    const next = new URLSearchParams(search);
    if (value) next.set(key, value);
    else next.delete(key);
    setSearch(next);
  }

  const projects = loaded.data?.projects ?? [];
  const names = new Map(projects.map((p) => [p.id, p.name]));
  const items = (loaded.data?.items ?? []).filter(
    (i) => (showAll || isWorkOpen(i.status)) && (!projectFilter || i.projectId === projectFilter),
  );
  const addTo = projectFilter || (projects.length === 1 ? projects[0]!.id : "");

  return (
    <div className="page">
      <PageHeader
        title="Work"
        lead="Each work item is one piece of work on a project, from intent to merged change. It is shaped into a spec, and nothing is built until you accept that spec."
        actions={
          addTo ? (
            <Link className="button primary" to={`/projects/${addTo}/work/new`}>
              Add a work item
            </Link>
          ) : undefined
        }
      />

      <div className="filters" role="group" aria-label="Filters">
        <label>
          <span>Project</span>
          <select value={projectFilter} onChange={(e) => setParam("project", e.target.value)}>
            <option value="">All projects</option>
            {projects.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </select>
        </label>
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
        projects.length === 0 ? (
          <Empty title="No projects yet">
            <p>Work items belong to a project. Add a project first.</p>
            <p>
              <Link className="button primary" to="/projects/new">
                Add a project
              </Link>
            </p>
          </Empty>
        ) : (
          <Empty title={showAll || projectFilter ? "Nothing matches these filters" : "No open work"}>
            <p>
              Work items come from a project's GitHub issues, or you add them by hand. Open a project to check
              GitHub for new issues or add one.
            </p>
            <p>
              <Link to="/projects">Go to projects</Link>
            </p>
          </Empty>
        )
      ) : null}

      {items.length > 0 ? (
        <WorkTable items={items} projectName={projects.length > 1 ? (id) => names.get(id) ?? id : undefined} />
      ) : null}
    </div>
  );
}
