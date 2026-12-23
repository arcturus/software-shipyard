import { describe, expect, it } from "vitest";
import type { Job } from "../../../src/core/types";
import { FAMILY_LABEL, REVIEW_KINDS, canRereadIssue, firstTierReason, reviewFamilyOf, skillsUsedLine, tierReasonsNote, totalSpentUsd } from "./model";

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

describe("tierReasonsNote and firstTierReason", () => {
  const tier1 = [{ path: "docs/a.md", status: "added" as const, areaId: "docs", tier: 1 as const }];
  const dependency = { code: "dependency" as const, text: "it adds a dependency: `basketeer`" };
  const review = { code: "not-reviewed" as const, text: "no agent review has passed for this exact commit" };

  it("gives no note when any file is above tier 1, or when no reason was recorded", () => {
    for (const tier of [2, 3] as const) {
      const files = [...tier1, { path: "src/b.ts", status: "modified" as const, areaId: "src", tier }];
      expect(tierReasonsNote({ files, tierReasons: [dependency] })).toBeUndefined();
      expect(firstTierReason({ files, tierReasons: [dependency] })).toBeUndefined();
    }
    expect(tierReasonsNote({ files: tier1, tierReasons: [] })).toBeUndefined();
    // A change item from before tier reasons.
    expect(tierReasonsNote({ files: tier1 })).toBeUndefined();
    expect(firstTierReason({ files: tier1 })).toBeUndefined();
    expect(tierReasonsNote(undefined)).toBeUndefined();
  });

  it("says one reason in one sentence", () => {
    expect(tierReasonsNote({ files: tier1, tierReasons: [dependency] })).toBe(
      "Every file is in a tier 1 area. This change waits for you because it adds a dependency: `basketeer`.",
    );
  });

  it("lists several reasons", () => {
    expect(tierReasonsNote({ files: tier1, tierReasons: [dependency, review] })).toBe(
      "Every file is in a tier 1 area. This change waits for you because:\n\n- it adds a dependency: `basketeer`\n- no agent review has passed for this exact commit",
    );
  });

  it("shortens the first reason for the queue list", () => {
    expect(firstTierReason({ files: tier1, tierReasons: [dependency, review] })).toBe("it adds a dependency: basketeer");
    const long = { code: "escalated" as const, text: `it was escalated to a person: ${"x".repeat(200)}` };
    const short = firstTierReason({ files: tier1, tierReasons: [long] })!;
    expect(short).toHaveLength(70);
    expect(short.endsWith("…")).toBe(true);
  });
});

describe("skillsUsedLine", () => {
  const job = (skills?: { name: string; loaded?: boolean; loadedBy?: "shipyard" }[]) =>
    ({ skills: skills?.map((skill) => ({ source: "user", hash: "h", ...skill })) }) as unknown as Job;

  it("says nothing when no skill was offered", () => {
    expect(skillsUsedLine([])).toBeUndefined();
    expect(skillsUsedLine([job(), job([])])).toBeUndefined();
  });

  it("names each skill loaded in any of the jobs once", () => {
    const build = job([{ name: "pdf", loaded: true }, { name: "docx", loaded: false }]);
    const revise = job([{ name: "pdf", loaded: true }, { name: "docx", loaded: true }]);
    expect(skillsUsedLine([build, revise])).toBe("Used skills: pdf, docx");
  });

  it("counts an always-loaded skill as used, and says so", () => {
    const review = job([{ name: "standard", loaded: true, loadedBy: "shipyard" }, { name: "pdf", loaded: false }]);
    expect(skillsUsedLine([review])).toBe("Used skills: standard (always loaded)");
  });

  it("says no skill was used only when every job recorded it, and not recorded for older jobs", () => {
    expect(skillsUsedLine([job([{ name: "pdf", loaded: false }])])).toBe("No skill used");
    expect(skillsUsedLine([job([{ name: "pdf" }])])).toBe("Skill use not recorded");
  });
});
