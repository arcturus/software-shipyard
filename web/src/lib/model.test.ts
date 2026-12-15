import { describe, expect, it } from "vitest";
import type { Job } from "../../../src/core/types";
import { totalSpentUsd } from "./model";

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
