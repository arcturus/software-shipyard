import { describe, expect, it } from "vitest";
import type { Project } from "../../../src/core/types";
import type { SetupCheck, SetupReport } from "../../../src/server/setup";
import { accessChanged, projectAccessView } from "./setup";

const REMOTE = "https://github.com/acme/lantern";

function check(name: string, state: SetupCheck["state"], required = true): SetupCheck {
  return { name, state, required, found: `${name} found.` };
}

function report(checks: SetupCheck[]): SetupReport {
  return { checkedAt: "2026-12-28T10:00:00Z", checks: [], projects: [{ projectId: "lantern", name: "Lantern", checks }] };
}

describe("projectAccessView", () => {
  it("hides the section when every check passes", () => {
    expect(projectAccessView(report([check("read", "ok"), check("push", "ok")]), "lantern", REMOTE)).toEqual({ kind: "hide" });
  });

  it("counts a skipped check as passing", () => {
    expect(projectAccessView(report([check("read", "ok"), check("push", "skipped")]), "lantern", REMOTE)).toEqual({ kind: "hide" });
  });

  it("shows the project's checks when one is missing, optional or not", () => {
    const checks = [check("read", "ok"), check("push", "missing", false)];
    expect(projectAccessView(report(checks), "lantern", REMOTE)).toEqual({ kind: "show", checks });
  });

  it("asks for a check when a GitHub project has no entry in the report", () => {
    const empty: SetupReport = { checks: [], projects: [] };
    expect(projectAccessView(empty, "lantern", REMOTE)).toEqual({ kind: "check" });
    expect(projectAccessView(report([check("push", "missing")]), "skiff", "git@github.com:acme/skiff.git")).toEqual({ kind: "check" });
  });

  it("hides the section for a remote that is not on GitHub, or no remote", () => {
    const empty: SetupReport = { checks: [], projects: [] };
    expect(projectAccessView(empty, "lantern", "https://gitlab.com/acme/lantern")).toEqual({ kind: "hide" });
    expect(projectAccessView(empty, "lantern", undefined)).toEqual({ kind: "hide" });
  });
});

describe("accessChanged", () => {
  const before: Pick<Project, "repo" | "mode"> = {
    repo: { remote: REMOTE, path: "/src/lantern", defaultBranch: "main" },
    mode: { storage: "overlay", access: "observe" },
  };

  it("is true for a changed remote, path, default branch or access mode", () => {
    expect(accessChanged(before, { ...before, repo: { ...before.repo, remote: "https://github.com/acme/other" } })).toBe(true);
    expect(accessChanged(before, { ...before, repo: { ...before.repo, path: "/src/other" } })).toBe(true);
    expect(accessChanged(before, { ...before, repo: { ...before.repo, defaultBranch: "trunk" } })).toBe(true);
    expect(accessChanged(before, { ...before, mode: { ...before.mode, access: "act" } })).toBe(true);
  });

  it("is true when a repository field is added or removed", () => {
    expect(accessChanged(before, { ...before, repo: { remote: REMOTE, path: "/src/lantern" } })).toBe(true);
  });

  it("is false when only other fields change", () => {
    expect(accessChanged(before, { repo: { ...before.repo }, mode: { ...before.mode, storage: "in-repo" } })).toBe(false);
  });
});
