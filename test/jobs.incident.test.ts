import { describe, expect, it } from "vitest";
import { incidentOutputSchema } from "../src/jobs/incident.js";

const why = { question: "Why was the page blank?", answer: "The bundle failed to load.", evidence: ["src/app.ts:12"] };
const draft = (whys: unknown[]) => ({ summary: "It broke.", whys, factors: [], actions: [] });

describe("the incident-review job's output", () => {
  it("takes a why with evidence, or a guess with a question for the owner", () => {
    expect(incidentOutputSchema.safeParse(draft([why, { ...why, evidence: [], guess: true, ownerQuestion: "Was it cached?" }])).success).toBe(true);
  });

  it("rejects a why with neither evidence nor a guess flag and a question", () => {
    expect(incidentOutputSchema.safeParse(draft([{ ...why, evidence: [] }])).success).toBe(false);
    expect(incidentOutputSchema.safeParse(draft([{ ...why, evidence: [], guess: true }])).success).toBe(false);
    expect(incidentOutputSchema.safeParse(draft([{ ...why, evidence: [], ownerQuestion: "Was it cached?" }])).success).toBe(false);
  });

  it("rejects more than seven whys, and an empty chain", () => {
    expect(incidentOutputSchema.safeParse(draft(Array.from({ length: 7 }, () => why))).success).toBe(true);
    expect(incidentOutputSchema.safeParse(draft(Array.from({ length: 8 }, () => why))).success).toBe(false);
    expect(incidentOutputSchema.safeParse(draft([])).success).toBe(false);
  });

  it("rejects an action without the fields its kind needs", () => {
    const parse = (action: unknown) => incidentOutputSchema.safeParse({ ...draft([why]), actions: [action] }).success;
    expect(parse({ kind: "work", title: "Add a smoke test", body: "" })).toBe(true);
    expect(parse({ kind: "tier", title: "Raise it", body: "", areaId: "web", to: 3 })).toBe(true);
    expect(parse({ kind: "tier", title: "Raise it", body: "" })).toBe(false);
    expect(parse({ kind: "memory", title: "A rule", body: "" })).toBe(false);
    expect(parse({ kind: "guide", title: "A guide", body: "", repo: "a/b" })).toBe(false);
  });
});
