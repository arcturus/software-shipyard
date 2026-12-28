import { Button } from "@mantine/core";
import { useEffect, useState } from "react";
import { Link, useLocation } from "react-router-dom";
import type { Project } from "../../../src/core/types";
import type { SetupCheck, SetupReport } from "../../../src/server/setup";
import { api } from "../api";
import { projectAccessView, type ProjectAccessView } from "../lib/setup";
import { ErrorNote, Markdown, Note, Tag } from "./ui";

/** Sent after a check ran again, so the banner reads the new results. */
export const SETUP_CHANGED_EVENT = "shipyard:setup-changed";

/** The required checks that are missing, the machine's and every checked project's. */
export function requiredMissing(report: SetupReport): SetupCheck[] {
  return [...report.checks, ...report.projects.flatMap((p) => p.checks)].filter((c) => c.required && c.state === "missing");
}

function StateTag({ check }: { check: SetupCheck }) {
  if (check.state === "ok") return <Tag tone="ok">OK</Tag>;
  if (check.state === "skipped") return <Tag tone="neutral">Skipped</Tag>;
  return <Tag tone={check.required ? "danger" : "warn"}>{check.required ? "Missing" : "Missing, optional"}</Tag>;
}

export function SetupList({ checks }: { checks: SetupCheck[] }) {
  return (
    <ul className="plain-list setup-list">
      {checks.map((check) => (
        <li key={check.name} className="setup-row">
          <div className="setup-head">
            <StateTag check={check} />
            <strong>{check.name}</strong>
          </div>
          <Markdown text={check.found} />
          {check.state !== "ok" && check.todo ? <Markdown text={check.todo} /> : null}
        </li>
      ))}
    </ul>
  );
}

/** Shown on every page while a required check is missing. Reads the kept results again on each page change. */
export function SetupBanner() {
  const { pathname } = useLocation();
  const [missing, setMissing] = useState<SetupCheck[]>([]);
  useEffect(() => {
    const read = () => void api.getSetup().then((report) => setMissing(requiredMissing(report)), () => undefined);
    read();
    window.addEventListener(SETUP_CHANGED_EVENT, read);
    return () => window.removeEventListener(SETUP_CHANGED_EVENT, read);
  }, [pathname]);
  if (missing.length === 0) return null;
  return (
    <Note tone="warn" role="status" className="setup-banner" title="The shipyard is not fully set up">
      <p>
        Missing: {missing.map((c) => c.name).join(", ")}. <Link to="/settings?tab=setup">Open Settings → Setup</Link> to see what to do.
      </p>
    </Note>
  );
}

/**
 * One project's read and push checks, shown on its edit page only when one is missing. Reads the kept
 * report; runs the checks only when the report holds no result for the project, or on "Check again".
 */
export function ProjectSetupSection({ project }: { project: Project }) {
  const [view, setView] = useState<ProjectAccessView>({ kind: "hide" });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<Error | undefined>(undefined);
  const fail = (e: unknown) => setError(e instanceof Error ? e : new Error(String(e)));
  const run = () => {
    setBusy(true);
    setError(undefined);
    api
      .checkSetup(project.id)
      .then((report) => {
        const next = projectAccessView(report, project.id, project.repo.remote);
        setView(next.kind === "show" ? next : { kind: "hide" });
        window.dispatchEvent(new Event(SETUP_CHANGED_EVENT));
      })
      .catch(fail)
      .finally(() => setBusy(false));
  };
  useEffect(() => {
    setView({ kind: "hide" });
    setError(undefined);
    api.getSetup().then((report) => {
      const next = projectAccessView(report, project.id, project.repo.remote);
      if (next.kind === "check") run();
      else setView(next);
    }, fail);
  }, [project.id, project.repo.remote]);
  if (view.kind !== "show" && !error) return null;
  return (
    <section className="section" aria-labelledby="project-setup">
      <h2 id="project-setup">GitHub access</h2>
      {error ? <ErrorNote error={error} /> : null}
      {view.kind === "show" ? <SetupList checks={view.checks} /> : null}
      <Button variant="default" size="xs" mt="sm" mb="lg" loading={busy} onClick={run}>
        Check again
      </Button>
    </section>
  );
}
