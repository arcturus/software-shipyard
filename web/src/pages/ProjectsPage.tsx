import { Link } from "react-router-dom";
import { api, type ProjectDetail } from "../api";
import { Empty, ErrorNote, Loading, PageHeader } from "../components/ui";
import { useAsync } from "../lib/useAsync";

export const ENTRY_LABEL = { shape: "Shape (new project)", relearn: "Relearn (existing project)" } as const;
export const ACCESS_LABEL = {
  observe: "Observe only: agents never write to the project",
  act: "Acting: the tiers in the autonomy policy apply",
} as const;
export const STORAGE_LABEL = {
  overlay: "Overlay: shipyard files live only in the yard",
  "in-repo": "In the repository: shipyard files also live in the project's repo",
} as const;

export function ProjectsPage() {
  const projects = useAsync(async () => {
    const list = await api.listProjects();
    // Counts come from the per-project route; a failure there should not hide the list.
    const details = await Promise.all(
      list.map((p) => api.getProject(p.id).catch((): ProjectDetail | undefined => undefined)),
    );
    return list.map((project, i) => ({ project, counts: details[i]?.counts }));
  }, []);

  return (
    <div className="page">
      <PageHeader
        title="Projects"
        lead="Each project has one accountable owner, a collective memory and an autonomy policy."
        actions={
          <Link className="button primary" to="/projects/new">
            Add a project
          </Link>
        }
      />
      {projects.error ? <ErrorNote error={projects.error} onRetry={() => void projects.reload()} /> : null}
      {projects.loading && !projects.data ? <Loading what="Loading projects" /> : null}
      {projects.data && projects.data.length === 0 ? (
        <Empty title="No projects yet">
          <p>
            Add the first one. A new project enters through Shape; an existing codebase enters through Relearn,
            which reads it and proposes its areas and system map for you to review.
          </p>
          <p>
            <Link className="button primary" to="/projects/new">
              Add a project
            </Link>
          </p>
        </Empty>
      ) : null}
      {projects.data && projects.data.length > 0 ? (
        <ul className="card-list">
          {projects.data.map(({ project, counts }) => (
            <li key={project.id} className="card">
              <div className="card-head">
                <h2>
                  <Link to={`/projects/${project.id}`}>{project.name}</Link>
                </h2>
                <code>{project.id}</code>
              </div>
              {project.description ? <p>{project.description}</p> : null}
              <dl className="meta">
                <div>
                  <dt>Owner</dt>
                  <dd>{project.owner.name}</dd>
                </div>
                <div>
                  <dt>Access</dt>
                  <dd>{project.mode.access === "observe" ? "Observe only" : "Acting"}</dd>
                </div>
                <div>
                  <dt>Entered through</dt>
                  <dd>{project.entry === "shape" ? "Shape" : "Relearn"}</dd>
                </div>
                <div>
                  <dt>Pending review</dt>
                  <dd>
                    {counts ? (
                      counts.pending > 0 ? (
                        <Link to={`/queue?project=${project.id}`}>{counts.pending}</Link>
                      ) : (
                        "0"
                      )
                    ) : (
                      <span className="muted">Unknown</span>
                    )}
                  </dd>
                </div>
                <div>
                  <dt>Memory entries</dt>
                  <dd>
                    {counts ? (
                      <Link to={`/projects/${project.id}/memory`}>{counts.memory}</Link>
                    ) : (
                      <span className="muted">Unknown</span>
                    )}
                  </dd>
                </div>
              </dl>
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}
