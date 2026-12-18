import { describe, expect, it } from "vitest";
import type { Job } from "../../../src/core/types";
import { FAMILY_LABEL, REVIEW_KINDS, canRereadIssue, reviewFamilyOf, totalSpentUsd } from "./model";

describe("reviewFamilyOf", () => {
  it("puts the six knowledge kinds in the memory family", () => {
    for (const kind of ["system-map", "decision", "incident", "hotspot", "open-question", "drift"] as const) {
      expect(reviewFamilyOf(kind)).toBe("memory");
    }
  });

  it("puts area and tier in the policy family", () => {
    expect(reviewFamilyOf("area")).toBe("policy");
    expect(reviewFamilyOf("tier")).toBe("policy");
  });

  it("gives spec, change and budget their own family", () => {
    expect(reviewFamilyOf("spec")).toBe("spec");
    expect(reviewFamilyOf("change")).toBe("change");
    expect(reviewFamilyOf("budget")).toBe("budget");
  });

  it("leaves guides without a family, as they are not in the project queue", () => {
    expect(reviewFamilyOf("guide")).toBeUndefined();
  });

  it("gives every project review kind a labelled family", () => {
    for (const kind of REVIEW_KINDS.filter((k) => k !== "guide")) {
      const family = reviewFamilyOf(kind);
      expect(family && FAMILY_LABEL[family]).toBeTruthy();
    }
  });
});

const job = (spentUsd: number) => ({ spentUsd }) as Job;

describe("totalSpentUsd", () => {
  it("is 0 for no jobs", () => {
    expect(totalSpentUsd([])).toBe(0);
  });

  it("adds fractional costs and rounds to a millionth of a dollar", () => {
    expect(totalSpentUsd([job(0.1), job(0.2), job(0)])).toBe(0.3);
    expect(totalSpentUsd([job(1.2345674), job(0.0000002), job(2)])).toBe(3.234568);
  });
});

describe("canRereadIssue", () => {
  const issue = { type: "github-issue" as const, repo: "acme/mike", number: 7, url: "u", labels: [] };
  it("offers the reread for a GitHub issue work item, not a manual one, and not once it is done or dropped", () => {
    expect(canRereadIssue({ source: issue, status: "new" })).toBe(true);
    expect(canRereadIssue({ source: issue, status: "ready" })).toBe(true);
    expect(canRereadIssue({ source: { type: "manual" }, status: "new" })).toBe(false);
    expect(canRereadIssue({ source: issue, status: "done" })).toBe(false);
    expect(canRereadIssue({ source: issue, status: "dropped" })).toBe(false);
  });
});
