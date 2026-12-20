import { Button, Card, Group, SimpleGrid, Title } from "@mantine/core";
import { Link } from "react-router-dom";
import { api } from "../api";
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
  const projects = useAsync(() => api.listProjectsWithCounts(), []);

  return (
    <div className="page">
      <PageHeader
        title="Projects"
        lead="Each project has one accountable owner, a collective memory and an autonomy policy."
        actions={
          <>
            <Button component={Link} to="/settings" variant="default">
              Shipyard settings
            </Button>
            <Button component={Link} to="/projects/new">
              Add a project
            </Button>
          </>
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
            <Button component={Link} to="/projects/new">
              Add a project
            </Button>
          </p>
        </Empty>
      ) : null}
      {projects.data && projects.data.length > 0 ? (
        <SimpleGrid component="ul" className="card-list" cols={{ base: 1, md: 2 }} spacing="md">
          {projects.data.map(({ project, counts }) => (
            <Card component="li" key={project.id} withBorder radius="lg" padding="lg">
              <Group gap="sm" align="baseline" wrap="wrap">
                <Title order={2} size="h3">
                  <Link to={`/projects/${project.id}`}>{project.name}</Link>
                </Title>
                <code>{project.id}</code>
              </Group>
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
                        <Link to={`/projects/${project.id}/queue`}>{counts.pending}</Link>
                      ) : (
                        "0"
                      )
                    ) : (
                      <span className="muted">Unknown</span>
                    )}
                  </dd>
                </div>
                {counts?.work !== undefined ? (
                  <div>
                    <dt>Open work</dt>
                    <dd>
                      <Link to={`/projects/${project.id}/work`}>{counts.work}</Link>
                    </dd>
                  </div>
                ) : null}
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
            </Card>
          ))}
        </SimpleGrid>
      ) : null}
    </div>
  );
}
