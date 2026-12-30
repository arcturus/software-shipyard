import { describe, expect, it } from "vitest";
import type { ChatTurn, Job } from "../../../src/core/types";
import { FAMILY_LABEL, REVIEW_KINDS, buildSummaryText, canRereadIssue, conversationsOf, filterJobs, firstTierReason, isIncidentItem, formatDuration, issuesLastReadAt, latestFinishedJob, reviewFamilyOf, skillRefNotes, skillsUsedLine, startedFrom, tierReasonsNote, totalSpentUsd, unmappedExisting } from "./model";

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

  it("adds the chat's turns, counting a turn that is an old chat job once", () => {
    const jobs = [{ id: "job-1", spentUsd: 0.5 }, { id: "job-chat", spentUsd: 0.2 }] as Job[];
    const chat = [{ id: "job-chat", spentUsd: 0.2 }, { id: "chat-1", spentUsd: 0.04 }] as ChatTurn[];
    expect(totalSpentUsd(jobs, chat)).toBe(0.74);
  });
});

describe("isIncidentItem", () => {
  it("is true only for an issue labelled incident, case and spaces ignored", () => {
    const issue = (labels: string[]) => ({ source: { type: "github-issue" as const, repo: "a/b", number: 1, url: "u", labels } });
    expect(isIncidentItem(issue([" Incident "]))).toBe(true);
    expect(isIncidentItem(issue(["bug", "incident-ish"]))).toBe(false);
    expect(isIncidentItem({ source: { type: "manual" } })).toBe(false);
  });
});

describe("canRereadIssue", () => {
  const issue = { type: "github-issue" as const, repo: "acme/demo", number: 7, url: "u", labels: [] };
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

  it("shows the reasons when existing files in no area are all that keeps the files from tier 1", () => {
    const files = [...tier1, { path: "loose.txt", status: "modified" as const, areaId: null, tier: 3 as const }];
    const unmapped = { code: "unmapped-existing" as const, text: "existing files in no area are governed as tier 3: `loose.txt`" };
    expect(unmappedExisting({ files, tierReasons: [unmapped] })).toBe(true);
    expect(unmappedExisting({ files, tierReasons: [dependency] })).toBe(false);
    expect(tierReasonsNote({ files, tierReasons: [unmapped] })).toBe(
      "Every file but the existing ones in no area is in a tier 1 area. This change waits for you because existing files in no area are governed as tier 3: `loose.txt`.",
    );
    expect(tierReasonsNote({ files, tierReasons: [unmapped, review] })).toBe(
      "Every file but the existing ones in no area is in a tier 1 area. This change waits for you because:\n\n- existing files in no area are governed as tier 3: `loose.txt`\n- no agent review has passed for this exact commit",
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

describe("skillRefNotes", () => {
  const row = (name: string, roles: ("shape" | "build" | "review")[], extra: { always?: boolean; missing?: boolean; refs?: string[] } = {}) => ({
    name,
    roles,
    always: extra.always ?? false,
    missing: extra.missing ?? false,
    refs: extra.refs ?? [],
  });

  it("names each installed skill an always-loaded skill points to that is not enabled for one of its roles", () => {
    const router = row("using-agent-skills", ["build", "review"], { always: true, refs: ["incremental-implementation", "code-review", "npm", "using-agent-skills"] });
    const rows = [router, row("incremental-implementation", ["review"]), row("code-review", ["review"])];
    expect(skillRefNotes(router, rows)).toEqual([
      { ref: "incremental-implementation", roles: ["build"] },
      { ref: "code-review", roles: ["build"] },
    ]);
  });

  it("is empty when every referenced skill is enabled for its roles, or the skill is not always loaded", () => {
    const rows = [row("incremental-implementation", ["build"]), row("pdf", [])];
    expect(skillRefNotes(row("router", ["build"], { always: true, refs: ["incremental-implementation"] }), rows)).toEqual([]);
    expect(skillRefNotes(row("router", ["build"], { refs: ["pdf"] }), rows)).toEqual([]);
    // A skill enabled but no longer installed does not count as installed.
    expect(skillRefNotes(row("router", ["build"], { always: true, refs: ["gone"] }), [row("gone", [], { missing: true })])).toEqual([]);
  });
});

describe("formatDuration", () => {
  it("reads in minutes, hours or days, whichever fits", () => {
    expect(formatDuration(45 * 60_000)).toBe("45 min");
    expect(formatDuration(3 * 3_600_000)).toBe("3 h");
    expect(formatDuration(3 * 3_600_000 + 20 * 60_000)).toBe("3 h 20 min");
    expect(formatDuration(24 * 3_600_000)).toBe("1 day");
    expect(formatDuration(2.4 * 86_400_000)).toBe("2.4 days");
  });
});

const intake = (id: string, status: Job["status"], finishedAt?: string, type: Job["type"] = "intake") =>
  ({ id, type, status, finishedAt }) as Job;

describe("latestFinishedJob", () => {
  it("is the finished job of the type with the latest finish time, whatever its outcome", () => {
    const jobs = [
      intake("a", "succeeded", "2026-12-27T10:00:00.000Z"),
      intake("b", "failed", "2026-12-27T11:00:00.000Z"),
      intake("c", "running"),
      intake("d", "succeeded", "2026-12-27T12:00:00.000Z", "shape"),
    ];
    expect(latestFinishedJob(jobs, "intake")?.id).toBe("b");
  });

  it("is undefined when no job of the type has finished", () => {
    expect(latestFinishedJob([intake("c", "queued")], "intake")).toBeUndefined();
    expect(latestFinishedJob([], "intake")).toBeUndefined();
  });
});

describe("issuesLastReadAt", () => {
  it("is the finish time of the latest intake job that succeeded, ignoring a later failure", () => {
    const jobs = [
      intake("a", "succeeded", "2026-12-27T10:00:00.000Z"),
      intake("b", "failed", "2026-12-27T11:00:00.000Z"),
      intake("e", "succeeded", "2026-12-27T09:00:00.000Z"),
    ];
    expect(issuesLastReadAt(jobs)).toBe("2026-12-27T10:00:00.000Z");
  });

  it("is undefined when no intake job has succeeded", () => {
    expect(issuesLastReadAt([intake("b", "failed", "2026-12-27T11:00:00.000Z")])).toBeUndefined();
  });

  it("takes the newer of the jobs and a successful intake state, which counts runs that left no job record", () => {
    const jobs = [intake("a", "succeeded", "2026-12-27T10:00:00.000Z")];
    expect(issuesLastReadAt(jobs, { at: "2026-12-27T12:00:00.000Z", status: "succeeded" })).toBe("2026-12-27T12:00:00.000Z");
    expect(issuesLastReadAt(jobs, { at: "2026-12-27T08:00:00.000Z", status: "succeeded" })).toBe("2026-12-27T10:00:00.000Z");
    expect(issuesLastReadAt([], { at: "2026-12-27T12:00:00.000Z", status: "succeeded" })).toBe("2026-12-27T12:00:00.000Z");
    expect(issuesLastReadAt(jobs, { at: "2026-12-27T12:00:00.000Z", status: "failed", summary: "no access" })).toBe("2026-12-27T10:00:00.000Z");
    expect(issuesLastReadAt([], null)).toBeUndefined();
  });
});

describe("startedFrom", () => {
  const OWNER = { kind: "human", id: "owner", via: "web" } as const;
  it("names the work item when the job serves one, whoever started it", () => {
    expect(startedFrom({ params: { workItemId: "w-1" }, startedBy: { kind: "system", id: "pipeline", via: "job" } })).toEqual({ workItemId: "w-1" });
  });

  it("names the schedule, automation and the pipeline for system starts with no work item", () => {
    expect(startedFrom({ startedBy: { kind: "system", id: "scheduler", via: "job" } })).toEqual({ label: "The schedule" });
    expect(startedFrom({ startedBy: { kind: "system", id: "automation", via: "job" } })).toEqual({ label: "Automation" });
    expect(startedFrom({ startedBy: { kind: "system", id: "pipeline", via: "job", jobId: "j" } })).toEqual({ label: "The pipeline" });
  });

  it("names the owner or an agent through actorLabel", () => {
    expect(startedFrom({ params: {}, startedBy: OWNER })).toEqual({ label: "Owner" });
    expect(startedFrom({ startedBy: { kind: "agent", id: "claude", via: "mcp" } })).toEqual({ label: "Agent claude" });
  });
});

describe("filterJobs", () => {
  const jobs = [
    { id: "a", type: "build", status: "running" },
    { id: "b", type: "build", status: "failed" },
    { id: "c", type: "recheck-memory", status: "running" },
  ] as const;

  it("keeps every job with no filter", () => {
    expect(filterJobs(jobs, {}).map((j) => j.id)).toEqual(["a", "b", "c"]);
  });

  it("filters by type, by status, and by both", () => {
    expect(filterJobs(jobs, { type: "build" }).map((j) => j.id)).toEqual(["a", "b"]);
    expect(filterJobs(jobs, { status: "running" }).map((j) => j.id)).toEqual(["a", "c"]);
    expect(filterJobs(jobs, { type: "build", status: "running" }).map((j) => j.id)).toEqual(["a"]);
    expect(filterJobs(jobs, { type: "merge" })).toEqual([]);
  });
});

describe("buildSummaryText", () => {
  it("marks the builder's count of unmet criteria as its own report and leaves other summaries alone", () => {
    expect(buildSummaryText('Built "X": 2 files changed on b, 3 checks passed, governing tier 1, 1 criterion reported as not met. Next: review.')).toBe(
      'Built "X": 2 files changed on b, 3 checks passed, governing tier 1, 1 criterion the builder itself reported as not met (not the review\'s verdict). Next: review.',
    );
    expect(buildSummaryText('Built "X": 1 file changed on b, no checks configured, governing tier 1. Next: review.')).toBe(
      'Built "X": 1 file changed on b, no checks configured, governing tier 1. Next: review.',
    );
  });
});

describe("conversationsOf", () => {
  const turn = (id: string, message: string, createdAt: string, conversationId?: string, finishedAt?: string) =>
    ({ id, projectId: "p", message, status: "succeeded", spentUsd: 0, createdAt, conversationId, finishedAt }) as ChatTurn;

  it("groups turns by conversation, newest used first, titled by the first message", () => {
    const turns = [
      turn("a", "How does   the\nbuild work?", "2026-12-01T10:00:00Z", "a"),
      turn("b", "Something else", "2026-12-02T10:00:00Z", "b", "2026-12-02T10:01:00Z"),
      turn("c", "And the tests?", "2026-12-03T10:00:00Z", "a", "2026-12-03T10:05:00Z"),
    ];
    const conversations = conversationsOf(turns);
    expect(conversations.map((c) => [c.id, c.title, c.lastUsedAt, c.turns.map((t) => t.id)])).toEqual([
      ["a", "How does the build work?", "2026-12-03T10:05:00Z", ["a", "c"]],
      ["b", "Something else", "2026-12-02T10:01:00Z", ["b"]],
    ]);
  });

  it("shortens a long first message and is empty for no turns", () => {
    expect(conversationsOf([turn("a", "x".repeat(100), "2026-12-01T10:00:00Z", "a")], 10)[0]!.title).toBe(`${"x".repeat(9)}…`);
    expect(conversationsOf([])).toEqual([]);
  });
});
