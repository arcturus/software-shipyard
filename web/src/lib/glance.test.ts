import { describe, expect, it } from "vitest";
import type { ProofSet, ReviewRound } from "../../../src/core/types";
import { glanceOf } from "./glance";

const round = (n: number, criteria: ReviewRound["criteria"]): ReviewRound => ({
  round: n,
  jobId: `review-${n}`,
  at: "2026-12-30T10:00:00Z",
  headCommit: "abc123",
  passed: criteria.every((c) => c.met),
  summary: "",
  findings: [],
  criteria,
});

const shot = (file: string, criterion: number) => ({ file, criterion, caption: file, url: "/", viewport: "1280x800", type: "image/png" as const });

const proofSet = (jobId: string, shots: ProofSet["shots"]): ProofSet => ({ jobId, commit: "abc123", at: "2026-12-30T10:00:00Z", shots });

describe("glanceOf", () => {
  it("takes the latest round's criteria and the latest proof set's shots, naming each shot's criterion", () => {
    const glance = glanceOf(
      [round(1, [{ criterion: "Old", met: false, evidence: "" }]), round(2, [{ criterion: "A", met: true, evidence: "e" }])],
      [proofSet("build-1", [shot("old.png", 1)]), proofSet("revise-1", [shot("a.png", 1), shot("b.png", 2)])],
      ["A", "B"],
    );
    expect(glance.criteria).toEqual([{ criterion: "A", met: true, evidence: "e" }]);
    expect(glance.shots?.map((s) => [s.set.jobId, s.shot.file, s.criterion])).toEqual([
      ["revise-1", "a.png", "A"],
      ["revise-1", "b.png", "B"],
    ]);
  });

  it("returns nothing with no round and no screenshots, or with empty ones", () => {
    expect(glanceOf(undefined, undefined, ["A"])).toEqual({});
    expect(glanceOf([], [], ["A"])).toEqual({});
    expect(glanceOf([round(1, [])], [proofSet("build-1", [])], ["A"])).toEqual({});
  });

  it("puts not-met criteria first and keeps the order within each group", () => {
    const glance = glanceOf(
      [
        round(1, [
          { criterion: "A", met: true, evidence: "" },
          { criterion: "B", met: false, evidence: "" },
          { criterion: "C", met: true, evidence: "" },
          { criterion: "D", met: false, evidence: "" },
        ]),
      ],
      undefined,
      [],
    );
    expect(glance.criteria?.map((c) => c.criterion)).toEqual(["B", "D", "A", "C"]);
    expect(glance.shots).toBeUndefined();
  });
});
