import { describe, expect, it } from "vitest";
import { levelOf, levelPreset } from "./automation";

const on = { enabled: true, budgetUsd: 3 };
const off = { enabled: false, budgetUsd: 0 };

describe("levelOf", () => {
  it("names the level whose switches match, whatever the budgets", () => {
    expect(levelOf(undefined)).toBe("By hand");
    expect(levelOf({})).toBe("By hand");
    expect(levelOf({ shapeOnArrival: off, learnAfterMerge: off })).toBe("By hand");
    expect(levelOf({ shapeOnArrival: on, learnAfterMerge: { enabled: true, budgetUsd: 50 } })).toBe("Assisted");
    expect(levelOf({ shapeOnArrival: on, learnAfterMerge: on, buildOnSpecAccepted: off })).toBe("Assisted");
    expect(
      levelOf({ shapeOnArrival: on, learnAfterMerge: on, buildOnSpecAccepted: on, acceptTier1Specs: { enabled: true, budgetUsd: 0 }, assumeInTier1: on }),
    ).toBe("Hands-off for tier 1");
  });

  it("says Custom when the switches match no level", () => {
    expect(levelOf({ shapeOnArrival: on })).toBe("Custom");
    expect(levelOf({ buildOnSpecAccepted: on })).toBe("Custom");
    expect(levelOf({ shapeOnArrival: on, learnAfterMerge: on, acceptTier1Specs: on })).toBe("Custom");
  });

  it("matches each preset it builds", () => {
    for (const level of ["By hand", "Assisted", "Hands-off for tier 1"] as const) expect(levelOf(levelPreset(level))).toBe(level);
  });
});

describe("levelPreset", () => {
  it("sets the owner's default budgets, or the given ones, and leaves the others off", () => {
    expect(levelPreset("Assisted")).toEqual({
      buildOnSpecAccepted: off,
      shapeOnArrival: { enabled: true, budgetUsd: 5 },
      acceptTier1Specs: off,
      assumeInTier1: off,
      learnAfterMerge: { enabled: true, budgetUsd: 5 },
    });
    expect(levelPreset("Hands-off for tier 1", { shapeOnArrival: 2 })).toEqual({
      buildOnSpecAccepted: { enabled: true, budgetUsd: 100 },
      shapeOnArrival: { enabled: true, budgetUsd: 2 },
      acceptTier1Specs: { enabled: true, budgetUsd: 0 },
      assumeInTier1: { enabled: true, budgetUsd: 0 },
      learnAfterMerge: { enabled: true, budgetUsd: 5 },
    });
  });
});
