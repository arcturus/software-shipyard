import type { Project } from "../../../src/core/types";
import type { SetupCheck, SetupReport } from "../../../src/server/setup";
import { githubRepoOf } from "./model";

/** What a project's "GitHub access" section does with the kept setup report. */
export type ProjectAccessView = { kind: "hide" } | { kind: "check" } | { kind: "show"; checks: SetupCheck[] };

/**
 * Hidden for a remote not on GitHub (the server checks nothing for it) and when every check passes
 * (skipped counts as passing). A GitHub project the report holds no result for is checked once.
 */
export function projectAccessView(report: SetupReport, projectId: string, remote: string | undefined): ProjectAccessView {
  if (!githubRepoOf(remote)) return { kind: "hide" };
  const entry = report.projects.find((p) => p.projectId === projectId);
  if (!entry) return { kind: "check" };
  return entry.checks.some((c) => c.state === "missing") ? { kind: "show", checks: entry.checks } : { kind: "hide" };
}

/** Whether a save changed what the read and push checks depend on. */
export function accessChanged(before: Pick<Project, "repo" | "mode">, after: Pick<Project, "repo" | "mode">): boolean {
  return (
    before.repo.remote !== after.repo.remote ||
    before.repo.path !== after.repo.path ||
    before.repo.defaultBranch !== after.repo.defaultBranch ||
    before.mode.access !== after.mode.access
  );
}
