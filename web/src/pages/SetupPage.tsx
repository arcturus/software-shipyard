import { Button } from "@mantine/core";
import { useState } from "react";
import { Link } from "react-router-dom";
import { api } from "../api";
import { SETUP_CHANGED_EVENT, SetupList } from "../components/setup";
import { Empty, ErrorNote, Loading, PageHeader } from "../components/ui";
import { formatDateTime } from "../lib/model";
import { useAsync } from "../lib/useAsync";

export function SetupPage() {
  const setup = useAsync(() => api.getSetup(), []);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<Error | undefined>(undefined);

  async function checkAgain() {
    setBusy(true);
    setError(undefined);
    try {
      await api.checkSetup();
      await setup.reload();
      window.dispatchEvent(new Event(SETUP_CHANGED_EVENT));
    } catch (e) {
      setError(e instanceof Error ? e : new Error(String(e)));
    } finally {
      setBusy(false);
    }
  }

  const report = setup.data;
  return (
    <div className="page narrow">
      <PageHeader
        crumbs={[<Link to="/">Projects</Link>]}
        title="Setup"
        lead="Whether this machine has what the shipyard needs: the tools, the GitHub login and the Claude login. The results are kept in the server's memory only."
        actions={
          <Button onClick={() => void checkAgain()} loading={busy}>
            Check again
          </Button>
        }
      />
      {setup.error ? <ErrorNote error={setup.error} onRetry={() => void setup.reload()} /> : null}
      {error ? <ErrorNote error={error} /> : null}
      {!report && !setup.error ? <Loading what="Loading the setup check" /> : null}
      {report && !report.checkedAt ? (
        <Empty title="Not checked yet">
          <p>The check runs when the server starts and may still be running. Press Check again to run it now.</p>
        </Empty>
      ) : null}
      {report?.checkedAt ? (
        <>
          <p className="muted">Last checked {formatDateTime(report.checkedAt)}.</p>
          <SetupList checks={report.checks} />
        </>
      ) : null}
      {report?.projects.map((project) => (
        <section className="section" key={project.projectId} aria-label={`${project.name}: GitHub access`}>
          <h2>
            <Link to={`/projects/${project.projectId}/edit`}>{project.name}</Link>
          </h2>
          <SetupList checks={project.checks} />
        </section>
      ))}
      {report?.checkedAt && report.projects.length === 0 ? (
        <p className="muted">Projects' GitHub access is checked when you press Check again, or open a project's edit page.</p>
      ) : null}
    </div>
  );
}
