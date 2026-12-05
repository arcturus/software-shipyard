import { Link, useSearchParams } from "react-router-dom";
import { api } from "../api";
import { ActorText, Empty, ErrorNote, Loading, PageHeader } from "../components/ui";
import { formatDateTime } from "../lib/model";
import { useAsync } from "../lib/useAsync";

const ACTION_LABEL: Record<string, string> = {
  "project.created": "Created the project",
  "item.proposed": "Proposed an item",
  "item.accepted": "Accepted an item",
  "item.rejected": "Rejected an item",
  "job.started": "Started a job",
  "job.succeeded": "Job finished",
  "job.failed": "Job failed",
  "job.cancelled": "Cancelled a job",
  "job.stopped-budget": "Job stopped at its budget",
  "policy.tightened": "Autonomy tightened automatically",
  "policy.changed": "Autonomy policy changed",
  "memory.written": "Memory entry written",
};

const LIMITS = [50, 200, 1000];

export function ActivityPage() {
  const [search, setSearch] = useSearchParams();
  const projectId = search.get("project") ?? "";
  const limitParam = Number(search.get("limit"));
  const limit = LIMITS.includes(limitParam) ? limitParam : 50;

  const projects = useAsync(() => api.listProjects(), []);
  const activity = useAsync(
    () => api.listActivity({ projectId: projectId || undefined, limit }),
    [projectId, limit],
  );

  function setParam(key: string, value: string) {
    const next = new URLSearchParams(search);
    if (value) next.set(key, value);
    else next.delete(key);
    setSearch(next, { replace: true });
  }

  const projectName = (id: string) => projects.data?.find((p) => p.id === id)?.name ?? id;

  return (
    <div className="page">
      <PageHeader
        title="Activity"
        lead="Every action is recorded with who did it: you in the web app, an agent through MCP, or a job."
        actions={
          <button type="button" className="button" onClick={() => void activity.reload()}>
            Refresh
          </button>
        }
      />
      <div className="filters">
        <label>
          <span>Project</span>
          <select value={projectId} onChange={(e) => setParam("project", e.target.value)}>
            <option value="">All projects</option>
            {(projects.data ?? []).map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </select>
        </label>
        <label>
          <span>Show</span>
          <select value={limit} onChange={(e) => setParam("limit", e.target.value === "50" ? "" : e.target.value)}>
            {LIMITS.map((n) => (
              <option key={n} value={n}>
                Latest {n}
              </option>
            ))}
          </select>
        </label>
      </div>

      {activity.error ? <ErrorNote error={activity.error} onRetry={() => void activity.reload()} /> : null}
      {activity.loading && !activity.data ? <Loading what="Loading activity" /> : null}
      {activity.data && activity.data.length === 0 ? (
        <Empty title="Nothing has happened yet">
          <p>Actions appear here once a project is added.</p>
        </Empty>
      ) : null}
      {activity.data && activity.data.length > 0 ? (
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th>When</th>
                <th>Who</th>
                <th>What</th>
                <th>Project</th>
              </tr>
            </thead>
            <tbody>
              {activity.data.map((a, i) => (
                <tr key={`${a.at}-${i}`} className={a.action === "policy.tightened" ? "row-attention" : undefined}>
                  <td className="nowrap">{formatDateTime(a.at)}</td>
                  <td>
                    <ActorText actor={a.actor} />
                  </td>
                  <td>
                    <strong>{ACTION_LABEL[a.action] ?? a.action}</strong>
                    {a.subject ? (
                      <>
                        {" "}
                        <code>{a.subject}</code>
                      </>
                    ) : null}
                    {a.detail ? <div className="muted">{a.detail}</div> : null}
                  </td>
                  <td>
                    {a.projectId ? (
                      <Link to={`/projects/${a.projectId}`}>{projectName(a.projectId)}</Link>
                    ) : (
                      <span className="muted">None</span>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : null}
    </div>
  );
}
