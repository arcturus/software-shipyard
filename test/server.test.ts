import { mkdtemp, mkdir, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { parse as parseYaml } from "yaml";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createCore, shutdownCore } from "../src/core/index.js";
import { relearnMapHandler } from "../src/jobs/relearn-map.js";
import { createApp } from "../src/server/app.js";
import { readConfig } from "../src/server/main.js";
import { createSetupService, runProjectChecks, runSetupChecks, type SetupCheck, type SetupExec } from "../src/server/setup.js";
import { readBuildInfo, webSources, writeBuildInfo } from "../src/server/web-stamp.js";
import { createFakeWorker } from "../src/worker/fake.js";
import { loadOrCreateTokens, tokensPath } from "../src/server/tokens.js";
import { makeProject, NOW, MANAGER_TOKEN, OWNER_TOKEN, TOKENS, seedChange, seedGuide, seedPipeline, seededCore, type StubCore } from "./server.stub.js";

const OWNER = { kind: "human", id: "owner", via: "web" };

let core: StubCore;
let app: ReturnType<typeof createApp>;

beforeEach(() => {
  core = seededCore();
  app = createApp({ core, tokens: TOKENS });
});

function call(method: string, url: string, body?: unknown, token: string | null = OWNER_TOKEN) {
  const headers: Record<string, string> = {};
  if (token) headers.authorization = `Bearer ${token}`;
  if (body !== undefined) headers["content-type"] = "application/json";
  return app.request(url, {
    method,
    headers,
    ...(body !== undefined ? { body: typeof body === "string" ? body : JSON.stringify(body) } : {}),
  });
}

const lastCall = (method: string) => core.calls.filter((c) => c.method === method).at(-1);

describe("auth on /api", () => {
  it("rejects a request with no token", async () => {
    const res = await call("GET", "/api/projects", undefined, null);
    expect(res.status).toBe(401);
    expect((await res.json()).error.code).toBe("unauthorized");
  });

  it("rejects a wrong token", async () => {
    expect((await call("GET", "/api/projects", undefined, "nope")).status).toBe(401);
  });

  it("never accepts an agent token", async () => {
    const res = await call("GET", "/api/projects", undefined, MANAGER_TOKEN);
    expect(res.status).toBe(401);
    expect(core.calls).toHaveLength(0);
  });

  it("accepts the owner token and reports the owner as a human via web", async () => {
    const res = await call("GET", "/api/me");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ actor: OWNER });
  });

  it("protects unknown API paths too", async () => {
    expect((await call("GET", "/api/nothing", undefined, null)).status).toBe(401);
    const res = await call("GET", "/api/nothing");
    expect(res.status).toBe(404);
    expect((await res.json()).error.code).toBe("not_found");
  });
});

describe("projects", () => {
  it("lists projects", async () => {
    const body = await (await call("GET", "/api/projects")).json();
    expect(body.projects.map((p: { id: string }) => p.id)).toEqual(["demo", "shipyard"]);
  });

  it("creates a project as the owner", async () => {
    const res = await call("POST", "/api/projects", { id: "new-one", name: "New", owner: { name: "Me" }, entry: "shape" });
    expect(res.status).toBe(201);
    expect((await res.json()).project.id).toBe("new-one");
    expect(lastCall("createProject")!.args[1]).toEqual(OWNER);
  });

  it("passes the chosen automation to the core, and refuses an agent token without calling it", async () => {
    const automation = { shapeOnArrival: { enabled: true, budgetUsd: 5 }, learnAfterMerge: { enabled: true, budgetUsd: 5 } };
    const body = { id: "auto-one", name: "Auto", owner: { name: "Me" }, entry: "shape", automation };
    expect((await call("POST", "/api/projects", body, MANAGER_TOKEN)).status).toBe(401);
    expect(lastCall("createProject")).toBeUndefined();
    expect((await call("POST", "/api/projects", body)).status).toBe(201);
    expect(lastCall("createProject")!.args[0]).toMatchObject({ automation });
    // A switch that starts jobs cannot be on without a budget.
    const noBudget = { ...body, id: "auto-two", automation: { shapeOnArrival: { enabled: true, budgetUsd: 0 } } };
    expect((await call("POST", "/api/projects", noBudget)).status).toBe(400);
  });

  it("with the real core, stores the setup and check commands given at registration in project.yaml", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "shipyard-register-"));
    const yardPath = path.join(dir, "yard");
    const real = await createCore({ yardPath, worker: createFakeWorker(), handlers: [relearnMapHandler] });
    try {
      await mkdir(path.join(dir, "repo"));
      const web = createApp({ core: real, tokens: TOKENS });
      const build = { setup: ["npm ci"], checks: ["npm run typecheck", "npm test"] };
      const body = { id: "checked", name: "Checked", owner: { name: "Me" }, entry: "shape", repo: { path: path.join(dir, "repo") }, build };
      const res = await web.request("/api/projects", {
        method: "POST",
        headers: { authorization: `Bearer ${OWNER_TOKEN}`, "content-type": "application/json" },
        body: JSON.stringify(body),
      });
      expect(res.status).toBe(201);
      const stored = parseYaml(await readFile(path.join(yardPath, "projects", "checked", "project.yaml"), "utf8"));
      expect(stored.build).toEqual(build);
    } finally {
      await shutdownCore(real);
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("refuses more than 10 check commands at registration, without calling the core", async () => {
    const checks = Array.from({ length: 11 }, (_, i) => `check ${i}`);
    const body = { id: "too-many", name: "X", owner: { name: "Me" }, entry: "shape", build: { setup: [], checks } };
    expect((await call("POST", "/api/projects", body)).status).toBe(400);
    expect(lastCall("createProject")).toBeUndefined();
  });

  it("returns 400 for a body with the wrong shape, without calling the core", async () => {
    const res = await call("POST", "/api/projects", { id: "x1", name: "X" });
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.error.code).toBe("invalid");
    expect(body.error.message).toMatch(/owner|entry/);
    expect(lastCall("createProject")).toBeUndefined();
  });

  it("returns 400 for a body that is not JSON", async () => {
    const res = await call("POST", "/api/projects", "{not json");
    expect(res.status).toBe(400);
    expect((await res.json()).error.code).toBe("invalid");
  });

  it("maps the core's invalid and conflict errors", async () => {
    const bad = await call("POST", "/api/projects", { id: "Bad Id", name: "X", owner: { name: "Me" }, entry: "shape" });
    expect(bad.status).toBe(400);
    const dup = await call("POST", "/api/projects", { id: "demo", name: "X", owner: { name: "Me" }, entry: "relearn" });
    expect(dup.status).toBe(409);
    expect((await dup.json()).error.code).toBe("conflict");
  });

  it("returns a project with its policy and counts", async () => {
    const body = await (await call("GET", "/api/projects/demo")).json();
    expect(body.project.id).toBe("demo");
    expect(body.policy.codeAreas).toHaveLength(3);
    expect(body.counts).toEqual({ pending: 3, memory: 2, work: 2 });
    expect(body.waiting).toEqual([]); // no automatic start waits for a free slot
  });

  it("returns 404 for an unknown project", async () => {
    const res = await call("GET", "/api/projects/ghost");
    expect(res.status).toBe(404);
    expect((await res.json()).error.code).toBe("not_found");
  });
});

describe("queue", () => {
  it("lists across projects and passes filters to the core", async () => {
    const all = await (await call("GET", "/api/queue")).json();
    expect(all.items).toHaveLength(4);
    const filtered = await (await call("GET", "/api/queue?status=pending&projectId=demo&kind=area")).json();
    expect(filtered.items.map((i: { id: string }) => i.id)).toEqual(["q-area"]);
    expect(lastCall("listQueue")!.args[0]).toEqual({ status: "pending", projectId: "demo", kind: "area" });
  });

  it("treats empty query values as absent and rejects unknown ones", async () => {
    expect((await call("GET", "/api/queue?status=&projectId=&kind=")).status).toBe(200);
    expect(lastCall("listQueue")!.args[0]).toEqual({});
    const res = await call("GET", "/api/queue?status=maybe");
    expect(res.status).toBe(400);
  });

  it("returns one item with the owner's permission", async () => {
    const body = await (await call("GET", "/api/projects/demo/queue/q-area")).json();
    expect(body.item.id).toBe("q-area");
    expect(body.permission.allowed).toBe(true);
    expect(lastCall("canDecide")!.args[2]).toEqual(OWNER);
    expect((await call("GET", "/api/projects/demo/queue/nope")).status).toBe(404);
  });

  it("reads the branch state of a pending change before returning it, and returns it with the item", async () => {
    const branchState = { kind: "conflict", files: ["docs/hello.md"], target: "main", targetCommit: "ddd444", checkedAt: NOW };
    const item = seedChange(core);
    item.payload = { ...(item.payload as object), branchState };
    const res = await call("GET", "/api/projects/shipyard/queue/q-change");
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.branchState).toEqual(branchState);
    expect(body.item.payload.branchState).toEqual(branchState);
    expect(body.permission.allowed).toBe(true);
    expect(lastCall("readBranchState")!.args).toEqual(["shipyard", "q-change"]);
    // Read before the item, so the item carries what was just stored.
    const order = core.calls.map((c) => c.method).filter((m) => m === "readBranchState" || m === "getQueueItem");
    expect(order).toEqual(["readBranchState", "getQueueItem"]);
  });

  it("returns no branch state for an item that is not a pending change", async () => {
    const body = await (await call("GET", "/api/projects/demo/queue/q-area")).json();
    expect(body.item.id).toBe("q-area");
    expect(body.branchState).toBeUndefined();
    expect(lastCall("readBranchState")!.args).toEqual(["demo", "q-area"]);
  });

  it("decides an item as the owner, passing edits through", async () => {
    const res = await call("POST", "/api/projects/demo/queue/q-map/decision", {
      decision: "accept",
      note: "Looks right",
      editedBody: "Better body",
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.item.status).toBe("accepted");
    expect(body.item.decision.mode).toBe("human-web");
    const args = lastCall("decideQueueItem")!.args;
    expect(args[2]).toEqual({ decision: "accept", note: "Looks right", editedBody: "Better body" });
    expect(args[3]).toEqual(OWNER);
  });

  it("passes the owner's confirmation of checks failing on GitHub through, and refuses one that is not true or false", async () => {
    const res = await call("POST", "/api/projects/demo/queue/q-map/decision", { decision: "accept", confirmChecks: true });
    expect(res.status).toBe(200);
    expect(lastCall("decideQueueItem")!.args[2]).toEqual({ decision: "accept", confirmChecks: true });
    const bad = await call("POST", "/api/projects/demo/queue/q-area/decision", { decision: "accept", confirmChecks: "yes" });
    expect(bad.status).toBe(400);
  });

  it("returns 409 when the item was already decided and 400 for a bad decision", async () => {
    await call("POST", "/api/projects/demo/queue/q-map/decision", { decision: "reject" });
    const again = await call("POST", "/api/projects/demo/queue/q-map/decision", { decision: "accept" });
    expect(again.status).toBe(409);
    const bad = await call("POST", "/api/projects/demo/queue/q-area/decision", { decision: "maybe" });
    expect(bad.status).toBe(400);
  });

  it("maps a forbidden error from the core to 403", async () => {
    core.decideQueueItem = async () => {
      const { ShipyardError } = await import("../src/core/types.js");
      throw new ShipyardError("forbidden", "Not allowed by the policy.");
    };
    const res = await call("POST", "/api/projects/demo/queue/q-area/decision", { decision: "accept" });
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: { code: "forbidden", message: "Not allowed by the policy." } });
  });
});

describe("a spec's open questions", () => {
  const url = "/api/projects/demo/queue/q-spec";
  beforeEach(() => {
    const spec = core.items.find((item) => item.id === "q-spec")!;
    spec.payload = { ...(spec.payload as object), openQuestions: ["Which format?", "Who pays?"] };
  });

  it("answers, discards and reopens a question as the owner", async () => {
    const res = await call("POST", `${url}/questions/0`, { state: "answered", answer: "CSV" });
    expect(res.status).toBe(200);
    expect((await res.json()).item.questions[0]).toMatchObject({ text: "Which format?", state: "answered", answer: "CSV", settledBy: OWNER });
    expect(lastCall("settleSpecQuestion")!.args).toEqual(["demo", "q-spec", 0, { state: "answered", answer: "CSV" }, OWNER]);

    const discarded = await call("POST", `${url}/questions/1`, { state: "discarded" });
    expect((await discarded.json()).item.questions[1]).toMatchObject({ state: "discarded" });
    expect(lastCall("settleSpecQuestion")!.args[3]).toEqual({ state: "discarded" });
    expect((await call("POST", `${url}/questions/1`, { state: "open" })).status).toBe(200);
  });

  it("checks the form before calling the core", async () => {
    expect((await call("POST", `${url}/questions/0`, { state: "answered" })).status).toBe(400);
    expect((await call("POST", `${url}/questions/0`, { state: "answered", answer: "  " })).status).toBe(400);
    expect((await call("POST", `${url}/questions/0`, { state: "maybe" })).status).toBe(400);
    expect((await call("POST", `${url}/questions/x`, { state: "open" })).status).toBe(400);
    expect((await call("POST", `${url}/questions/-1`, { state: "open" })).status).toBe(400);
    expect((await call("POST", `${url}/redraft`, {})).status).toBe(400);
    expect((await call("POST", `${url}/redraft`, { budgetUsd: 0 })).status).toBe(400);
    expect(lastCall("settleSpecQuestion")).toBeUndefined();
    expect(lastCall("redraftSpec")).toBeUndefined();
  });

  it("maps a decided spec to 409 and an unknown question to 404", async () => {
    expect((await call("POST", `${url}/questions/5`, { state: "open" })).status).toBe(404);
    await call("POST", `${url}/decision`, { decision: "accept" });
    const res = await call("POST", `${url}/questions/0`, { state: "answered", answer: "CSV" });
    expect(res.status).toBe(409);
    expect((await res.json()).error.code).toBe("conflict");
  });

  it("asks for a redraft as the owner, and starts the shape job", async () => {
    await call("POST", `${url}/questions/0`, { state: "answered", answer: "CSV" });
    const res = await call("POST", `${url}/redraft`, { budgetUsd: 2 });
    expect(res.status).toBe(202);
    const body = await res.json();
    expect(body.item.status).toBe("replaced");
    expect(body.job).toMatchObject({ type: "shape", budgetUsd: 2, params: { workItemId: "w-review", redraftOf: "q-spec" } });
    expect(lastCall("redraftSpec")!.args).toEqual(["demo", "q-spec", { budgetUsd: 2 }, OWNER]);
    expect((await call("GET", "/api/queue?status=replaced")).status).toBe(200);
    expect(lastCall("listQueue")!.args[0]).toEqual({ status: "replaced" });
  });

  it("is not reachable with an agent token", async () => {
    expect((await call("POST", `${url}/questions/0`, { state: "answered", answer: "CSV" }, MANAGER_TOKEN)).status).toBe(401);
    expect((await call("POST", `${url}/redraft`, { budgetUsd: 2 }, MANAGER_TOKEN)).status).toBe(401);
    expect(lastCall("settleSpecQuestion")).toBeUndefined();
  });
});

describe("resolving a change's conflicts with an agent", () => {
  const url = "/api/projects/shipyard/queue/q-change/resolve-conflicts";
  const conflict = { target: "main", targetCommit: "ddd444", files: ["docs/hello.md"], at: NOW };

  it("sends a change with a recorded conflict back to revise as the owner, and starts the revise job", async () => {
    const item = seedChange(core);
    item.payload = { ...(item.payload as object), conflict };
    const res = await call("POST", url);
    expect(res.status).toBe(202);
    const body = await res.json();
    expect(body.item).toMatchObject({ id: "q-change", status: "replaced" });
    expect(body.change).toMatchObject({ next: "revise", sentBack: { reason: "conflict", target: "main", files: ["docs/hello.md"] } });
    expect(body.job).toMatchObject({ type: "revise", params: { workItemId: "w-built" } });
    expect(lastCall("resolveChangeConflicts")!.args).toEqual(["shipyard", "q-change", OWNER]);
  });

  it("maps a change without a recorded conflict, or one already decided, to 409", async () => {
    seedChange(core);
    const none = await call("POST", url);
    expect(none.status).toBe(409);
    expect((await none.json()).error.code).toBe("conflict");
    const item = core.items.find((i) => i.id === "q-change")!;
    item.payload = { ...(item.payload as object), conflict };
    item.status = "rejected";
    expect((await call("POST", url)).status).toBe(409);
    expect(item.status).toBe("rejected");
  });

  it("is not reachable with an agent token", async () => {
    const item = seedChange(core);
    item.payload = { ...(item.payload as object), conflict };
    expect((await call("POST", url, undefined, MANAGER_TOKEN)).status).toBe(401);
    expect(lastCall("resolveChangeConflicts")).toBeUndefined();
    expect(item.status).toBe("pending");
  });
});

describe("I resolved it by hand", () => {
  const url = "/api/projects/shipyard/queue/q-change/resolved-by-hand";
  const branchMoved = { where: "github", tip: "eee555", reviewedCommit: "bbb222", at: NOW };

  it("sends a change whose branch moved to the adopt task as the owner", async () => {
    const item = seedChange(core);
    item.payload = { ...(item.payload as object), branchMoved };
    const res = await call("POST", url);
    expect(res.status).toBe(202);
    const body = await res.json();
    expect(body.item).toMatchObject({ id: "q-change", status: "replaced" });
    expect(body.change).toMatchObject({ next: "adopt", handResolution: { state: "checking", tip: "eee555" } });
    expect(body.job).toMatchObject({ type: "adopt", params: { workItemId: "w-built" } });
    expect(lastCall("resolvedByHand")!.args).toEqual(["shipyard", "q-change", OWNER]);
  });

  it("maps the core's refusal to 409", async () => {
    seedChange(core);
    const res = await call("POST", url);
    expect(res.status).toBe(409);
    expect((await res.json()).error.code).toBe("conflict");
  });

  it("is not reachable with an agent token", async () => {
    const item = seedChange(core);
    item.payload = { ...(item.payload as object), branchMoved };
    for (const token of [MANAGER_TOKEN, null, "nonsense"]) {
      expect((await call("POST", url, undefined, token)).status).toBe(401);
    }
    expect(lastCall("resolvedByHand")).toBeUndefined();
    expect(item.status).toBe("pending");
  });
});

describe("a spec's assumptions", () => {
  const url = "/api/projects/demo/queue/q-spec";
  beforeEach(() => {
    const spec = core.items.find((item) => item.id === "q-spec")!;
    spec.payload = {
      ...(spec.payload as object),
      assumptions: [{ question: "Which colour?", assumption: "The existing accent colour.", reason: "Easiest to undo." }],
    };
  });

  it("replaces an assumption with the owner's answer, and puts it back", async () => {
    const res = await call("POST", `${url}/assumptions/0`, { state: "replaced", answer: "Blue" });
    expect(res.status).toBe(200);
    expect((await res.json()).item.assumptionRecords[0]).toMatchObject({
      question: "Which colour?",
      assumption: "The existing accent colour.",
      state: "replaced",
      answer: "Blue",
      settledBy: OWNER,
    });
    expect(lastCall("settleSpecAssumption")!.args).toEqual(["demo", "q-spec", 0, { state: "replaced", answer: "Blue" }, OWNER]);

    const kept = await call("POST", `${url}/assumptions/0`, { state: "kept" });
    expect(kept.status).toBe(200);
    expect((await kept.json()).item.assumptionRecords[0]).toMatchObject({ state: "kept" });
  });

  it("checks the form before calling the core, and maps an unknown assumption to 404", async () => {
    expect((await call("POST", `${url}/assumptions/0`, { state: "replaced" })).status).toBe(400);
    expect((await call("POST", `${url}/assumptions/0`, { state: "replaced", answer: " " })).status).toBe(400);
    expect((await call("POST", `${url}/assumptions/0`, { state: "answered", answer: "Blue" })).status).toBe(400);
    expect((await call("POST", `${url}/assumptions/x`, { state: "kept" })).status).toBe(400);
    expect(lastCall("settleSpecAssumption")).toBeUndefined();
    expect((await call("POST", `${url}/assumptions/3`, { state: "kept" })).status).toBe(404);
  });

  it("is not reachable with an agent token", async () => {
    expect((await call("POST", `${url}/assumptions/0`, { state: "replaced", answer: "Blue" }, MANAGER_TOKEN)).status).toBe(401);
    expect(lastCall("settleSpecAssumption")).toBeUndefined();
  });
});

describe("memory", () => {
  it("lists with filters", async () => {
    const all = await (await call("GET", "/api/projects/demo/memory")).json();
    expect(all.entries).toHaveLength(2);
    const decisions = await (await call("GET", "/api/projects/demo/memory?kind=decision&areaId=billing")).json();
    expect(decisions.entries.map((e: { id: string }) => e.id)).toEqual(["why-stripe"]);
  });

  it("searches with q and still applies the other filters", async () => {
    const found = await (await call("GET", "/api/projects/demo/memory?q=STRIPE")).json();
    expect(found.entries.map((e: { id: string }) => e.id)).toEqual(["why-stripe"]);
    expect(lastCall("searchMemory")!.args).toEqual(["demo", "STRIPE"]);
    const none = await (await call("GET", "/api/projects/demo/memory?q=stripe&kind=system-map")).json();
    expect(none.entries).toEqual([]);
  });

  it("reads one entry, and rejects an unknown kind", async () => {
    const body = await (await call("GET", "/api/projects/demo/memory/decision/why-stripe")).json();
    expect(body.entry.title).toBe("Entry why-stripe");
    expect((await call("GET", "/api/projects/demo/memory/decision/ghost")).status).toBe(404);
    expect((await call("GET", "/api/projects/demo/memory/gossip/x")).status).toBe(400);
    expect((await call("GET", "/api/projects/demo/memory?kind=gossip")).status).toBe(400);
  });
});

describe("jobs", () => {
  it("lists jobs, optionally by project", async () => {
    expect((await (await call("GET", "/api/jobs")).json()).jobs).toHaveLength(2);
    const one = await (await call("GET", "/api/jobs?projectId=demo")).json();
    expect(one.jobs.map((j: { id: string }) => j.id)).toEqual(["job-demo"]);
  });

  it("lists jobs without their logs, and gets one job with its whole log", async () => {
    const job = core.jobs.find((j) => j.id === "job-demo")!;
    job.log = [{ at: NOW, message: "mapped 3 files" }];
    const { log, ...rest } = job;
    const listed = (await (await call("GET", "/api/jobs?projectId=demo")).json()).jobs[0];
    expect(listed).not.toHaveProperty("log");
    expect(listed).toEqual(rest);
    expect((await (await call("GET", "/api/jobs/job-demo")).json()).job.log).toEqual(log);
  });

  it("starts a job with 202 and the owner as actor", async () => {
    const res = await call("POST", "/api/projects/demo/jobs", { type: "relearn-map", budgetUsd: 3 });
    expect(res.status).toBe(202);
    expect((await res.json()).job.budgetUsd).toBe(3);
    const args = lastCall("startJob")!.args;
    expect(args[0]).toEqual({ projectId: "demo", type: "relearn-map", budgetUsd: 3 });
    expect(args[1]).toEqual(OWNER);
  });

  it("validates the job input and maps a conflict", async () => {
    expect((await call("POST", "/api/projects/demo/jobs", { type: "relearn-map", budgetUsd: 0 })).status).toBe(400);
    expect((await call("POST", "/api/projects/demo/jobs", { type: "nope", budgetUsd: 1 })).status).toBe(400);
    await call("POST", "/api/projects/demo/jobs", { type: "relearn-map", budgetUsd: 1 });
    expect((await call("POST", "/api/projects/demo/jobs", { type: "relearn-map", budgetUsd: 1 })).status).toBe(409);
  });

  it("serves a job's transcript to the owner only, by page", async () => {
    core.transcripts.set("job-demo", [
      { at: NOW, kind: "task", task: "a map" },
      { at: NOW, kind: "message", message: { type: "assistant" } },
      { at: NOW, kind: "message", message: { type: "result" } },
    ]);
    const url = "/api/jobs/job-demo/transcript";
    expect((await call("GET", url, undefined, MANAGER_TOKEN)).status).toBe(401);
    expect((await call("GET", url, undefined, null)).status).toBe(401);
    expect(core.calls.filter((c) => c.method === "getJobTranscript")).toHaveLength(0);

    const res = await call("GET", `${url}?offset=1&limit=1`);
    expect(res.status).toBe(200);
    expect((await res.json()).transcript).toEqual({
      available: true,
      total: 3,
      offset: 1,
      messages: [{ at: NOW, kind: "message", message: { type: "assistant" } }],
    });
    expect(lastCall("getJobTranscript")!.args).toEqual(["job-demo", { offset: 1, limit: 1 }]);

    expect((await call("GET", `${url}?limit=0`)).status).toBe(400);
    expect((await call("GET", `${url}?limit=100000`)).status).toBe(400);
    expect((await call("GET", `${url}?offset=-1`)).status).toBe(400);
    expect((await call("GET", "/api/jobs/ghost/transcript")).status).toBe(404);
  });

  it("serves a job's kept output as a text file to download, to the owner only", async () => {
    const job = core.jobs.find((one) => one.id === "job-demo")!;
    job.outputs = [
      { command: "npm test", file: "job-demo.output-1.txt" },
      { command: "npm run lint", file: "job-demo.output-2.txt" },
    ];
    core.outputs.set("job-demo.output-1.txt", "[E] the error\nnoise\n");
    const url = "/api/jobs/job-demo/outputs/0";
    expect((await call("GET", url, undefined, MANAGER_TOKEN)).status).toBe(401);
    const res = await call("GET", url);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("text/plain; charset=utf-8");
    expect(res.headers.get("content-disposition")).toBe('attachment; filename="job-demo.output-1.txt"');
    expect(await res.text()).toBe("[E] the error\nnoise\n");
    expect(lastCall("getJobOutput")!.args).toEqual(["job-demo", 0]);
    // Removed by the retention limit, no such entry, or not a number.
    expect((await call("GET", "/api/jobs/job-demo/outputs/1")).status).toBe(404);
    expect((await call("GET", "/api/jobs/job-demo/outputs/7")).status).toBe(404);
    expect((await call("GET", "/api/jobs/job-demo/outputs/x")).status).toBe(404);
  });

  it("tells an older job from one whose transcript was removed", async () => {
    const older = await (await call("GET", "/api/jobs/job-ship/transcript")).json();
    expect(older.transcript).toEqual({ available: false, reason: "not-recorded" });
    core.jobs.find((job) => job.id === "job-ship")!.hasTranscript = true;
    const removed = await (await call("GET", "/api/jobs/job-ship/transcript")).json();
    expect(removed.transcript).toEqual({ available: false, reason: "removed" });
  });

  it("gets and cancels a job", async () => {
    expect((await (await call("GET", "/api/jobs/job-demo")).json()).job.id).toBe("job-demo");
    expect((await call("GET", "/api/jobs/ghost")).status).toBe(404);
    const res = await call("POST", "/api/jobs/job-demo/cancel");
    expect((await res.json()).job.status).toBe("cancelled");
    expect(lastCall("cancelJob")!.args[1]).toEqual(OWNER);
  });

  it("cancels a map pass's policy chain as the owner", async () => {
    core.jobs.find((j) => j.id === "job-demo")!.chain = { budgetUsd: 5, state: "pending" };
    const res = await call("POST", "/api/jobs/job-demo/cancel-chain");
    expect((await res.json()).job.chain).toEqual({ budgetUsd: 5, state: "cancelled" });
    expect(lastCall("cancelChain")!.args[1]).toEqual(OWNER);
    expect((await call("POST", "/api/jobs/job-demo/cancel-chain")).status).toBe(409);
    expect((await call("POST", "/api/jobs/job-demo/cancel-chain", undefined, MANAGER_TOKEN)).status).toBe(401);
  });
});

describe("a project's chat", () => {
  it("streams a turn as server-sent events, progress and text then done, as the owner", async () => {
    const res = await call("POST", "/api/projects/demo/chat", { message: "What should we build next?" });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/event-stream");
    const events = (await res.text())
      .trim()
      .split("\n\n")
      .map((block) => {
        const [event, data] = block.split("\n");
        return { event: event!.replace("event: ", ""), data: JSON.parse(data!.replace("data: ", "")) };
      });
    expect(events.map((e) => e.event)).toEqual(["progress", "text", "text", "done"]);
    expect(events[0]!.data).toEqual({ type: "progress", message: "Reading README.md" });
    expect(events[3]!.data.turn).toMatchObject({ status: "succeeded", reply: "Hello there.", spentUsd: 0.02 });
    expect(lastCall("sendChat")!.args.slice(0, 3)).toEqual(["demo", "What should we build next?", OWNER]);
  });

  it("refuses a missing message, a budget field and an agent's token on every chat endpoint", async () => {
    for (const body of [{}, { message: "  " }, { message: "Hi", budgetUsd: 1 }]) {
      expect((await call("POST", "/api/projects/demo/chat", body)).status).toBe(400);
    }
    expect((await call("POST", "/api/projects/demo/chat", { message: "Hi" }, MANAGER_TOKEN)).status).toBe(401);
    expect((await call("POST", "/api/projects/demo/chat/cancel", undefined, MANAGER_TOKEN)).status).toBe(401);
    expect((await call("GET", "/api/projects/demo/chat", undefined, MANAGER_TOKEN)).status).toBe(401);
    expect(core.calls.filter((c) => c.method === "sendChat" || c.method === "cancelChat")).toEqual([]);
  });

  it("refuses a second message while a turn runs, with a reason, and cancels the running turn", async () => {
    core.chat.push({ id: "chat-1", projectId: "demo", message: "First", status: "running", spentUsd: 0, createdAt: NOW });
    const refused = await call("POST", "/api/projects/demo/chat", { message: "Second" });
    expect(refused.status).toBe(409);
    expect((await refused.json()).error.message).toBe("The agent is still answering the last message. Wait for the reply, or cancel it.");

    const cancelled = await call("POST", "/api/projects/demo/chat/cancel");
    expect((await cancelled.json()).turn).toMatchObject({ id: "chat-1", status: "cancelled" });
    expect(lastCall("cancelChat")!.args).toEqual(["demo", OWNER]);
    expect((await call("POST", "/api/projects/demo/chat/cancel")).status).toBe(409);
  });

  it("sends a turn to an earlier conversation, and refuses an unknown one", async () => {
    core.chat.push({ id: "chat-1", projectId: "demo", conversationId: "chat-1", message: "First", reply: "An answer", status: "succeeded", spentUsd: 0.12, createdAt: NOW });
    const res = await call("POST", "/api/projects/demo/chat", { message: "More", conversationId: "chat-1" });
    expect(res.status).toBe(200);
    await res.text();
    expect(lastCall("sendChat")!.args[4]).toBe("chat-1");
    expect(core.chat[1]).toMatchObject({ conversationId: "chat-1" });
    expect((await call("POST", "/api/projects/demo/chat", { message: "More", conversationId: "chat-404" })).status).toBe(404);
    expect((await call("POST", "/api/projects/demo/chat", { message: "More", conversationId: "" })).status).toBe(400);
  });

  it("lists the project's turns from the core", async () => {
    core.chat.push({ id: "chat-1", projectId: "demo", message: "First", reply: "An answer", status: "succeeded", spentUsd: 0.12, createdAt: NOW });
    const res = await call("GET", "/api/projects/demo/chat");
    expect((await res.json()).turns).toEqual([core.chat[0]]);
    expect((await call("GET", "/api/projects/ghost/chat")).status).toBe(404);
  });

  it("refuses to start a chat job through the jobs API", async () => {
    const res = await call("POST", "/api/projects/demo/jobs", { type: "chat", params: { message: "Hi" } });
    expect(res.status).toBe(400);
    expect(core.jobs.some((job) => job.type === "chat")).toBe(false);
  });
});

describe("activity", () => {
  it("lists with projectId and limit", async () => {
    const body = await (await call("GET", "/api/activity?projectId=demo&limit=5")).json();
    expect(body.activity).toHaveLength(1);
    expect(lastCall("listActivity")!.args[0]).toEqual({ projectId: "demo", limit: 5 });
    expect((await call("GET", "/api/activity?limit=lots")).status).toBe(400);
  });

  it("passes offset to the core, and no longer takes hideQuiet", async () => {
    const res = await call("GET", "/api/activity?offset=10&limit=20");
    expect(res.status).toBe(200);
    expect(lastCall("listActivity")!.args[0]).toEqual({ offset: 10, limit: 20 });

    // An old address with hideQuiet is still answered, with every line.
    expect((await call("GET", "/api/activity?hideQuiet=true")).status).toBe(200);
    expect(lastCall("listActivity")!.args[0]).toEqual({});

    expect((await call("GET", "/api/activity?offset=-1")).status).toBe(400);
    expect((await call("GET", "/api/activity?offset=1.5")).status).toBe(400);
  });
});

describe("intake state", () => {
  it("returns the project's last intake read, or null before the first", async () => {
    expect(await (await call("GET", "/api/projects/demo/intake-state")).json()).toEqual({ intakeState: null });
    const state = { at: "2026-12-29T10:00:00.000Z", status: "succeeded" as const, summary: "Checked acme/demo: 0 work items created." };
    core.intakeStates.set("demo", state);
    expect(await (await call("GET", "/api/projects/demo/intake-state")).json()).toEqual({ intakeState: state });
    expect((await call("GET", "/api/projects/nope/intake-state")).status).toBe(404);
  });
});

describe("unexpected failures", () => {
  it("returns 500 without leaking the error", async () => {
    core.listProjects = async () => {
      throw new Error("secret detail");
    };
    const original = console.error;
    console.error = () => undefined;
    try {
      const res = await call("GET", "/api/projects");
      expect(res.status).toBe(500);
      expect(JSON.stringify(await res.json())).not.toContain("secret detail");
    } finally {
      console.error = original;
    }
  });
});

describe("web app and tokens on disk", () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), "shipyard-server-"));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("says so when the web app is not built", async () => {
    const res = await app.request("/");
    expect(res.status).toBe(404);
    expect(await res.text()).toMatch(/not been built/);
  });

  it("serves built files, falls back to index.html and blocks traversal", async () => {
    const dist = path.join(dir, "dist");
    await mkdir(path.join(dist, "assets"), { recursive: true });
    await writeFile(path.join(dist, "index.html"), "<h1>Shipyard</h1>");
    await writeFile(path.join(dist, "assets", "app.js"), "console.log(1)");
    await writeFile(path.join(dir, "secret.txt"), "secret");
    const web = createApp({ core, tokens: TOKENS, webDist: dist });

    const index = await web.request("/");
    expect(index.headers.get("content-type")).toMatch(/text\/html/);
    expect(await index.text()).toContain("Shipyard");

    const js = await web.request("/assets/app.js");
    expect(js.headers.get("content-type")).toMatch(/javascript/);

    const route = await web.request("/projects/demo/queue");
    expect(route.status).toBe(200);
    expect(await route.text()).toContain("Shipyard");

    const escape = await web.request("/..%2Fsecret.txt");
    expect(await escape.text()).not.toContain("secret");

    // The API is never shadowed by the fallback.
    expect((await web.request("/api/projects")).status).toBe(401);
  });

  it("creates tokens.json once, private to the user, and reuses it", async () => {
    const first = await loadOrCreateTokens(dir);
    expect(first.ownerToken.length).toBeGreaterThan(20);
    expect(first.agents).toHaveLength(1);
    expect(first.agents[0]).toMatchObject({ id: "local-agent", manage: true, projects: "*" });
    expect(first.agents[0]!.token).not.toBe(first.ownerToken);
    expect((await stat(tokensPath(dir))).mode & 0o777).toBe(0o600);

    const second = await loadOrCreateTokens(dir);
    expect(second).toEqual(first);
    expect(JSON.parse(await readFile(tokensPath(dir), "utf8"))).toEqual(first);
  });

  it("with the real core, a job whose transcript retention removed still opens unchanged", async () => {
    const yardPath = path.join(dir, "yard");
    const repoPath = path.join(dir, "repo");
    await mkdir(repoPath, { recursive: true });
    const real = await createCore({ yardPath, worker: createFakeWorker(), handlers: [relearnMapHandler] });
    try {
      const web = createApp({ core: real, tokens: TOKENS });
      const get = (url: string, token: string | null = OWNER_TOKEN) =>
        web.request(url, token ? { headers: { authorization: `Bearer ${token}` } } : {});
      await real.createProject({ id: "demo", name: "Demo", owner: { name: "Owner" }, entry: "relearn", repo: { path: repoPath } }, OWNER as never);

      const jobsDir = path.join(yardPath, ".state", "jobs");
      const records = Array.from({ length: 51 }, (_, i) => ({
        id: `job-20260101-old${String(i).padStart(3, "0")}`,
        projectId: "demo",
        type: "relearn-map",
        status: "succeeded",
        budgetUsd: 1,
        spentUsd: 0.1,
        worker: "fake",
        startedBy: OWNER,
        createdAt: new Date(Date.UTC(2026, 0, 1, 0, 0, i)).toISOString(),
        summary: `old ${i}`,
        itemIds: [],
        log: [],
        hasTranscript: true,
      }));
      for (const record of records) {
        await writeFile(path.join(jobsDir, `${record.id}.json`), JSON.stringify(record));
        await writeFile(path.join(jobsDir, `${record.id}.transcript.jsonl`), `${JSON.stringify({ at: NOW, kind: "task", task: "old" })}\n`);
      }

      const started = await real.startJob({ projectId: "demo", type: "relearn-map", budgetUsd: 1 }, OWNER as never);
      const oldest = path.join(jobsDir, `${records[0]!.id}.transcript.jsonl`);
      for (let i = 0; i < 400; i++) {
        const job = await real.getJob(started.id);
        if (!["queued", "running"].includes(job.status) && !(await stat(oldest).then(() => true, () => false))) break;
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      await new Promise((resolve) => setTimeout(resolve, 20));

      const files = (await readdir(jobsDir)).filter((file) => file.endsWith(".transcript.jsonl"));
      expect(files).toHaveLength(50);
      expect(files).toContain(`${started.id}.transcript.jsonl`);
      expect(files).not.toContain(`${records[0]!.id}.transcript.jsonl`);
      expect(files).not.toContain(`${records[1]!.id}.transcript.jsonl`);

      const res = await get(`/api/jobs/${records[0]!.id}`);
      expect(res.status).toBe(200);
      expect((await res.json()).job).toEqual(records[0]);
      const removed = await (await get(`/api/jobs/${records[0]!.id}/transcript`)).json();
      expect(removed.transcript).toEqual({ available: false, reason: "removed" });

      const page = await (await get(`/api/jobs/${started.id}/transcript?offset=0&limit=2`)).json();
      expect(page.transcript).toMatchObject({ available: true, total: 5, offset: 0 });
      expect(page.transcript.messages.map((line: { kind: string }) => line.kind)).toEqual(["task", "message"]);
      expect((await get(`/api/jobs/${started.id}/transcript`, MANAGER_TOKEN)).status).toBe(401);
      expect((await get(`/api/jobs/${started.id}/transcript`, null)).status).toBe(401);
    } finally {
      await shutdownCore(real);
    }
  });

  it("refuses a malformed tokens file and leaves it in place", async () => {
    await mkdir(path.join(dir, ".state"), { recursive: true });
    await writeFile(tokensPath(dir), '{"ownerToken": 1}');
    await expect(loadOrCreateTokens(dir)).rejects.toThrow(/expected shape/);
    expect(await readFile(tokensPath(dir), "utf8")).toBe('{"ownerToken": 1}');
  });
});

describe("changes after the first run", () => {
  it("returns pending and memory counts with the project list", async () => {
    const body = await (await call("GET", "/api/projects")).json();
    expect(body.counts).toEqual({
      demo: { pending: 3, memory: 2, work: 2 },
      shipyard: { pending: 1, memory: 1, work: 1 },
    });
  });

  it("rejects a repo path that is not absolute, without calling the core", async () => {
    const input = { id: "rel-path", name: "Rel", owner: { name: "Me" }, entry: "relearn" };
    const res = await call("POST", "/api/projects", { ...input, repo: { path: "." } });
    expect(res.status).toBe(400);
    expect((await res.json()).error.message).toContain("repo.path");
    expect(lastCall("createProject")).toBeUndefined();
    expect((await call("POST", "/api/projects", { ...input, repo: { path: "/srv/checkouts/rel" } })).status).toBe(201);
  });

  it("returns a job with a summary of the items it proposed, in the job's order", async () => {
    core.jobs[0]!.itemIds = ["q-area", "q-gone", "q-map"];
    const body = await (await call("GET", "/api/jobs/job-demo")).json();
    expect(body.job.id).toBe("job-demo");
    expect(body.items).toEqual([
      { id: "q-area", title: "area q-area", kind: "area", status: "pending" },
      { id: "q-map", title: "system-map q-map", kind: "system-map", status: "pending" },
    ]);
    expect((await (await call("GET", "/api/jobs/job-ship")).json()).items).toEqual([]);
  });

  it("updates a memory entry as the owner", async () => {
    const res = await call("PATCH", "/api/projects/demo/memory/decision/why-stripe", { title: "Why Stripe", body: "New body" });
    expect(res.status).toBe(200);
    const { entry } = await res.json();
    expect(entry.title).toBe("Why Stripe");
    expect(entry.acceptance).toMatchObject({ mode: "human-web", edited: true });
    const args = lastCall("updateMemoryEntry")!.args;
    expect(args.slice(0, 4)).toEqual(["demo", "decision", "why-stripe", { title: "Why Stripe", body: "New body" }]);
    expect(args[4]).toEqual(OWNER);
  });

  it("validates a memory update and maps not found", async () => {
    expect((await call("PATCH", "/api/projects/demo/memory/decision/why-stripe", {})).status).toBe(400);
    expect((await call("PATCH", "/api/projects/demo/memory/decision/why-stripe", { title: " " })).status).toBe(400);
    expect((await call("PATCH", "/api/projects/demo/memory/nonsense/why-stripe", { body: "x" })).status).toBe(400);
    expect(lastCall("updateMemoryEntry")).toBeUndefined();
    expect((await call("PATCH", "/api/projects/demo/memory/decision/ghost", { body: "x" })).status).toBe(404);
  });

  it("retires a memory entry with a reason and answers 204", async () => {
    const url = "/api/projects/demo/memory/decision/why-stripe";
    expect((await call("DELETE", url)).status).toBe(400);
    expect((await call("DELETE", url, { reason: "  " })).status).toBe(400);
    expect(lastCall("retireMemoryEntry")).toBeUndefined();

    const res = await call("DELETE", url, { reason: "It was wrong." });
    expect(res.status).toBe(204);
    expect(await res.text()).toBe("");
    const args = lastCall("retireMemoryEntry")!.args;
    expect(args).toEqual(["demo", "decision", "why-stripe", { reason: "It was wrong." }, OWNER]);
    expect(core.memory.some((e) => e.id === "why-stripe")).toBe(false);
    expect((await call("DELETE", url, { reason: "Again." })).status).toBe(404);
    expect((await call("DELETE", "/api/projects/demo/memory/nonsense/x", { reason: "r" })).status).toBe(400);
  });

  it("never lets an agent token update or retire memory", async () => {
    const url = "/api/projects/demo/memory/decision/why-stripe";
    expect((await call("PATCH", url, { body: "x" }, MANAGER_TOKEN)).status).toBe(401);
    expect((await call("DELETE", url, { reason: "r" }, MANAGER_TOKEN)).status).toBe(401);
    expect(core.calls).toHaveLength(0);
  });
});

describe("policy pass, work items and Shape", () => {
  it("updates a project as the owner, passing only the fields given", async () => {
    const res = await call("PATCH", "/api/projects/shipyard", {
      description: "The shipyard itself.",
      signals: [{ kind: "github", ref: "arcturus/software-shipyard", excludeLabels: ["human-needed", "wontfix"] }],
      mode: { access: "act" },
    });
    expect(res.status).toBe(200);
    const { project } = await res.json();
    expect(project.mode).toEqual({ storage: "overlay", access: "act" });
    expect(project.signals[0].excludeLabels).toEqual(["human-needed", "wontfix"]);
    expect(lastCall("updateProject")!.args).toEqual([
      "shipyard",
      {
        description: "The shipyard itself.",
        signals: [{ kind: "github", ref: "arcturus/software-shipyard", excludeLabels: ["human-needed", "wontfix"] }],
        mode: { access: "act" },
      },
      OWNER,
    ]);
  });

  it("checks the shape of a project update before calling the core", async () => {
    const bad: unknown[] = [
      {},
      { id: "renamed" },
      { entry: "shape" },
      { name: "  " },
      { repo: { path: "relative/path" } },
      { signals: [{ kind: "github", ref: "not-a-repo" }] },
      { signals: [{ kind: "github", ref: "owner/repo/extra" }] },
      { signals: [{ kind: "jira", ref: "DEMO", excludeLabels: ["x"] }] },
      { signals: [{ kind: "github", ref: "a/b", excludeLabels: [""] }] },
      { mode: { access: "everything" } },
    ];
    for (const body of bad) {
      const res = await call("PATCH", "/api/projects/demo", body);
      expect(res.status, JSON.stringify(body)).toBe(400);
    }
    expect(lastCall("updateProject")).toBeUndefined();
    expect((await call("PATCH", "/api/projects/nope", { name: "X" })).status).toBe(404);
  });

  it("applies the same signal checks when creating a project", async () => {
    const base = { id: "fresh", name: "Fresh", owner: { name: "O" }, entry: "relearn" };
    const res = await call("POST", "/api/projects", { ...base, signals: [{ kind: "github", ref: "nope" }] });
    expect(res.status).toBe(400);
    expect(lastCall("createProject")).toBeUndefined();
    const ok = await call("POST", "/api/projects", { ...base, signals: [{ kind: "github", ref: "acme/fresh" }] });
    expect(ok.status).toBe(201);
  });

  it("lists work items, with an optional status", async () => {
    const all = await (await call("GET", "/api/projects/demo/work")).json();
    expect(all.items.map((w: { id: string }) => w.id)).toEqual(["w-issue", "w-review", "w-done"]);
    expect(lastCall("listWorkItems")!.args).toEqual(["demo", {}]);
    const fresh = await (await call("GET", "/api/projects/demo/work?status=new")).json();
    expect(fresh.items.map((w: { id: string }) => w.id)).toEqual(["w-issue"]);
    expect(lastCall("listWorkItems")!.args).toEqual(["demo", { status: "new" }]);
    expect((await call("GET", "/api/projects/demo/work?status=")).status).toBe(200);
    expect((await call("GET", "/api/projects/demo/work?status=sleeping")).status).toBe(400);
    expect((await call("GET", "/api/projects/nope/work")).status).toBe(404);
  });

  it("creates a work item by hand as the owner, always with a manual source", async () => {
    const res = await call("POST", "/api/projects/demo/work", { title: " Export to CSV ", intent: "People ask for it." });
    expect(res.status).toBe(201);
    const { item } = await res.json();
    expect(item.status).toBe("new");
    expect(item.source).toEqual({ type: "manual" });
    expect(lastCall("createWorkItem")!.args).toEqual([
      "demo",
      { title: "Export to CSV", intent: "People ask for it." },
      OWNER,
    ]);

    expect((await call("POST", "/api/projects/demo/work", { title: "No intent" })).status).toBe(400);
    expect((await call("POST", "/api/projects/demo/work", { title: " ", intent: "x" })).status).toBe(400);
    const forged = await call("POST", "/api/projects/demo/work", {
      title: "T",
      intent: "I",
      source: { type: "github-issue", repo: "a/b", number: 1, url: "u", labels: [] },
    });
    expect(forged.status).toBe(400);
  });

  it("returns a work item with its accepted spec or its spec under review", async () => {
    const plain = await (await call("GET", "/api/projects/demo/work/w-issue")).json();
    expect(plain.item.source.number).toBe(12);
    expect(plain.spec).toBeUndefined();
    expect(plain.specItem).toBeUndefined();

    const reviewing = await (await call("GET", "/api/projects/demo/work/w-review")).json();
    expect(reviewing.specItem.id).toBe("q-spec");
    expect(reviewing.specItem.payload.workItemId).toBe("w-review");

    const ready = await (await call("GET", "/api/projects/shipyard/work/w-ship")).json();
    expect(ready.spec.acceptanceCriteria).toEqual(["It works."]);

    expect((await call("GET", "/api/projects/demo/work/w-nope")).status).toBe(404);
  });

  it("still returns a work item whose spec review item has gone", async () => {
    core.work.find((w) => w.id === "w-review")!.specItemId = "q-missing";
    const res = await call("GET", "/api/projects/demo/work/w-review");
    expect(res.status).toBe(200);
    expect((await res.json()).specItem).toBeUndefined();
  });

  it("drops a work item with a reason, as the owner", async () => {
    const url = "/api/projects/demo/work/w-issue/drop";
    expect((await call("POST", url)).status).toBe(400);
    expect((await call("POST", url, { reason: "  " })).status).toBe(400);
    expect(lastCall("dropWorkItem")).toBeUndefined();

    const res = await call("POST", url, { reason: "Duplicate of #9." });
    expect(res.status).toBe(200);
    expect((await res.json()).item.status).toBe("dropped");
    expect(lastCall("dropWorkItem")!.args).toEqual(["demo", "w-issue", { reason: "Duplicate of #9." }, OWNER]);
    expect((await call("POST", "/api/projects/demo/work/w-done/drop", { reason: "r" })).status).toBe(409);
  });

  it("passes the drop's optional closeIssue flag through, and rejects a non-boolean", async () => {
    const url = "/api/projects/demo/work/w-issue/drop";
    expect((await call("POST", url, { reason: "Duplicate.", closeIssue: "yes" })).status).toBe(400);
    expect(lastCall("dropWorkItem")).toBeUndefined();

    expect((await call("POST", url, { reason: "Duplicate.", closeIssue: true })).status).toBe(200);
    expect(lastCall("dropWorkItem")!.args).toEqual(["demo", "w-issue", { reason: "Duplicate.", closeIssue: true }, OWNER]);
  });

  it("removes a failed build's branch, as the owner only", async () => {
    const url = "/api/projects/demo/work/w-issue/failed-build";
    expect((await call("DELETE", url)).status).toBe(409);
    core.work.find((w) => w.id === "w-issue")!.failedBuild = {
      branch: "shipyard/w-issue-failed",
      commit: "abc",
      command: "npm test",
      excerpt: "[E] x",
      jobId: "job-demo",
      at: NOW,
    };
    expect((await call("DELETE", url, undefined, MANAGER_TOKEN)).status).toBe(401);
    const res = await call("DELETE", url);
    expect(res.status).toBe(200);
    expect((await res.json()).item.failedBuild).toBeUndefined();
    expect(lastCall("removeFailedBuild")!.args).toEqual(["demo", "w-issue", OWNER]);
  });

  it("starts, edits, accepts and skips an incident review as the owner only", async () => {
    const base = "/api/projects/demo/work/w-issue/incident";
    const edit = { summary: "It broke.", whys: [{ question: "Why?", answer: "Because.", evidence: ["a.ts:1"], confirmed: true }], factors: [], actions: [] };
    for (const token of [MANAGER_TOKEN, null]) {
      expect((await call("POST", `${base}/start`, undefined, token)).status).toBe(401);
      expect((await call("POST", `${base}/edit`, edit, token)).status).toBe(401);
      expect((await call("POST", `${base}/accept`, { actions: [] }, token)).status).toBe(401);
      expect((await call("POST", `${base}/skip`, { reason: "No" }, token)).status).toBe(401);
    }
    expect(lastCall("startIncidentReview")).toBeUndefined();

    expect((await call("POST", `${base}/start`)).status).toBe(200);
    expect(lastCall("startIncidentReview")!.args).toEqual(["demo", "w-issue", OWNER]);
    expect((await call("POST", `${base}/edit`, edit)).status).toBe(200);
    expect(lastCall("editIncidentReview")!.args).toEqual(["demo", "w-issue", edit, OWNER]);
    expect((await call("POST", `${base}/skip`, { reason: " " })).status).toBe(400);
    expect((await call("POST", `${base}/accept`, { actions: [-1] })).status).toBe(400);
    const accepted = await call("POST", `${base}/accept`, { actions: [0] });
    expect(accepted.status).toBe(200);
    expect((await accepted.json()).review.state).toBe("accepted");
    expect(lastCall("acceptIncidentReview")!.args).toEqual(["demo", "w-issue", { actions: [0] }, OWNER]);
    expect((await call("POST", `${base}/skip`, { reason: "Labelled by mistake" })).status).toBe(200);
    expect(lastCall("skipIncidentReview")!.args).toEqual(["demo", "w-issue", { reason: "Labelled by mistake" }, OWNER]);
  });

  it("previews and restores a dropped work item, as the owner", async () => {
    const url = "/api/projects/demo/work/w-issue/restore";
    expect((await call("GET", url)).status).toBe(409);
    await call("POST", "/api/projects/demo/work/w-issue/drop", { reason: "By mistake." });
    const preview = await call("GET", url);
    expect(preview.status).toBe(200);
    expect(await preview.json()).toMatchObject({ status: "ready", issueState: "closed" });
    expect(lastCall("restorePreview")!.args).toEqual(["demo", "w-issue", OWNER]);
    const res = await call("POST", url);
    expect(res.status).toBe(200);
    expect((await res.json()).item.status).toBe("ready");
    expect(lastCall("restoreWorkItem")!.args).toEqual(["demo", "w-issue", OWNER]);
    expect((await call("POST", url)).status).toBe(409);
  });

  it("reshapes a ready work item with instructions and a budget, as the owner", async () => {
    const url = "/api/projects/shipyard/work/w-ship/reshape";
    expect((await call("POST", url)).status).toBe(400);
    expect((await call("POST", url, { instructions: "  ", budgetUsd: 2 })).status).toBe(400);
    expect((await call("POST", url, { instructions: "Use CSV.", budgetUsd: 0 })).status).toBe(400);
    expect((await call("POST", url, { instructions: "Use CSV." })).status).toBe(400);
    expect((await call("POST", url, { instructions: "Use CSV.", budgetUsd: 2 }, MANAGER_TOKEN)).status).toBe(401);
    expect(lastCall("reshapeWorkItem")).toBeUndefined();

    const res = await call("POST", url, { instructions: "Use CSV.", budgetUsd: 2 });
    expect(res.status).toBe(202);
    const body = await res.json();
    expect(body.job).toMatchObject({ type: "shape", params: { workItemId: "w-ship", reshape: "Use CSV." } });
    expect(body.item.status).toBe("new");
    expect(lastCall("reshapeWorkItem")!.args).toEqual(["shipyard", "w-ship", { instructions: "Use CSV.", budgetUsd: 2 }, OWNER]);
    expect((await call("POST", "/api/projects/demo/work/w-done/reshape", { instructions: "r", budgetUsd: 1 })).status).toBe(409);
  });

  it("reads a work item's issue again, as the owner", async () => {
    const res = await call("POST", "/api/projects/demo/work/w-issue/reread");
    expect(res.status).toBe(200);
    expect((await res.json()).changed).toBe(false);
    expect(lastCall("rereadIssue")!.args).toEqual(["demo", "w-issue", OWNER]);
    expect((await call("POST", "/api/projects/demo/work/w-done/reread")).status).toBe(400);
  });

  it("serves a work item's stored image with its checked type, and nothing it does not list", async () => {
    core.work.find((w) => w.id === "w-issue")!.images = [{ file: "abc.png", link: "https://github.com/user-attachments/assets/x", type: "image/png" }];
    const res = await call("GET", "/api/projects/demo/work/w-issue/images/abc.png");
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("image/png");
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(new Uint8Array(await res.arrayBuffer()).slice(0, 4)).toEqual(new Uint8Array([0x89, 0x50, 0x4e, 0x47]));
    expect(lastCall("getWorkImage")!.args).toEqual(["demo", "w-issue", "abc.png"]);
    expect((await call("GET", "/api/projects/demo/work/w-issue/images/item.md")).status).toBe(404);
  });

  it("serves a kept screenshot only to the owner, with its stored type and nosniff", async () => {
    const url = "/api/projects/demo/work/w-issue/proof/job-proof/01.webp";
    expect((await call("GET", url, undefined, null)).status).toBe(401);
    expect((await call("GET", url, undefined, MANAGER_TOKEN)).status).toBe(401);
    const res = await call("GET", url);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("image/webp");
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(lastCall("getProofImage")!.args).toEqual(["demo", "w-issue", "job-proof", "01.webp"]);
    expect((await call("GET", "/api/projects/demo/work/w-issue/proof/job-proof/item.md")).status).toBe(404);
  });

  it("starts an intake job with no budget", async () => {
    const res = await call("POST", "/api/projects/demo/jobs", { type: "intake" });
    expect(res.status).toBe(202);
    expect((await res.json()).job).toMatchObject({ type: "intake", budgetUsd: 0 });
    expect(lastCall("startJob")!.args).toEqual([{ projectId: "demo", type: "intake" }, OWNER]);
  });

  it("passes params through when starting a shape job, and leaves the rules to the core", async () => {
    const res = await call("POST", "/api/projects/demo/jobs", {
      type: "shape",
      budgetUsd: 2,
      params: { workItemId: "w-issue" },
    });
    expect(res.status).toBe(202);
    expect((await res.json()).job.params).toEqual({ workItemId: "w-issue" });
    expect(lastCall("startJob")!.args[0]).toEqual({
      projectId: "demo",
      type: "shape",
      budgetUsd: 2,
      params: { workItemId: "w-issue" },
    });

    core.jobs.length = 0;
    expect((await call("POST", "/api/projects/demo/jobs", { type: "shape", budgetUsd: 2 })).status).toBe(400);
    expect((await call("POST", "/api/projects/demo/jobs", { type: "shape", params: { workItemId: "w-issue" } })).status).toBe(400);
    expect(
      (await call("POST", "/api/projects/demo/jobs", { type: "shape", budgetUsd: 2, params: { workItemId: "w-done" } })).status,
    ).toBe(409);
    expect((await call("POST", "/api/projects/demo/jobs", { type: "relearn-policy", budgetUsd: 1 })).status).toBe(202);
    expect((await call("POST", "/api/projects/shipyard/jobs", { type: "relearn-policy", budgetUsd: -1 })).status).toBe(400);
    expect((await call("POST", "/api/projects/shipyard/jobs", { type: "intake", params: "nope" })).status).toBe(400);
  });

  it("never lets an agent token update a project or touch work items", async () => {
    expect((await call("PATCH", "/api/projects/demo", { name: "X" }, MANAGER_TOKEN)).status).toBe(401);
    expect((await call("POST", "/api/projects/demo/work", { title: "T", intent: "I" }, MANAGER_TOKEN)).status).toBe(401);
    expect((await call("POST", "/api/projects/demo/work/w-issue/drop", { reason: "r" }, MANAGER_TOKEN)).status).toBe(401);
    expect(core.calls).toHaveLength(0);
  });

  it("shapes the issues of the first read as the owner, and refuses an agent token or a bad body", async () => {
    const body = { workItemIds: ["w-issue"], budgetUsd: 5 };
    expect((await call("POST", "/api/projects/demo/work/shape-first-read", body, MANAGER_TOKEN)).status).toBe(401);
    expect((await call("POST", "/api/projects/demo/work/shape-first-read", { workItemIds: [], budgetUsd: 5 })).status).toBe(400);
    expect((await call("POST", "/api/projects/demo/work/shape-first-read", { workItemIds: ["w-issue"], budgetUsd: 0 })).status).toBe(400);
    expect(lastCall("shapeFirstRead")).toBeUndefined();

    const res = await call("POST", "/api/projects/demo/work/shape-first-read", body);
    expect(res.status).toBe(202);
    const result = await res.json();
    expect(result.started).toEqual([expect.objectContaining({ type: "shape", budgetUsd: 5, params: { workItemId: "w-issue" } })]);
    expect(result.waiting).toEqual([]);
    expect(lastCall("shapeFirstRead")!.args).toEqual(["demo", body, OWNER]);
  });
});

describe("build under tiers", () => {
  it("returns the diff of a change item", async () => {
    seedChange(core);
    const res = await call("GET", "/api/projects/shipyard/queue/q-change/diff");
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toEqual({ diff: expect.stringContaining("+hello"), truncated: false, available: true });
    expect(lastCall("getChangeDiff")!.args).toEqual(["shipyard", "q-change"]);
  });

  it("says when a change's commits are gone, and maps the core's errors on the diff route", async () => {
    seedChange(core);
    core.diffs.clear();
    expect(await (await call("GET", "/api/projects/shipyard/queue/q-change/diff")).json()).toEqual({
      diff: "",
      truncated: false,
      available: false,
    });
    expect((await call("GET", "/api/projects/shipyard/queue/q-nope/diff")).status).toBe(404);
    expect((await call("GET", "/api/projects/nope/queue/q-change/diff")).status).toBe(404);
    expect((await call("GET", "/api/projects/shipyard/queue/q-ship/diff")).status).toBe(400);
  });

  it("still serves the item itself beside its diff route", async () => {
    seedChange(core);
    const body = await (await call("GET", "/api/projects/shipyard/queue/q-change")).json();
    expect(body.item.kind).toBe("change");
    expect(body.item.payload.files[0].path).toBe("docs/hello.md");
    expect(body.permission.allowed).toBe(true);
  });

  it("lists change items through the queue's kind filter", async () => {
    seedChange(core);
    const body = await (await call("GET", "/api/queue?kind=change")).json();
    expect(body.items.map((i: { id: string }) => i.id)).toEqual(["q-change"]);
  });

  it("passes build commands through on a project update, as the owner", async () => {
    const build = { setup: ["npm ci"], checks: ["npm run typecheck", "npm test"] };
    const res = await call("PATCH", "/api/projects/shipyard", { build, mode: { access: "act" } });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.project.build).toEqual(build);
    expect(body.project.mode.access).toBe("act");
    expect(lastCall("updateProject")!.args).toEqual(["shipyard", { build, mode: { access: "act" } }, OWNER]);
  });

  it("passes sandbox.localSockets through as a boolean, and refuses any other type before calling the core", async () => {
    for (const localSockets of ["yes", 1, null]) {
      const body = { sandbox: { enabled: true, allowedDomains: [], localSockets } };
      expect((await call("PATCH", "/api/projects/shipyard", body)).status, JSON.stringify(body)).toBe(400);
    }
    expect(lastCall("updateProject")).toBeUndefined();
    const sandbox = { enabled: true, allowedDomains: [], localSockets: true };
    expect((await call("PATCH", "/api/projects/shipyard", { sandbox })).status).toBe(200);
    expect(lastCall("updateProject")!.args).toEqual(["shipyard", { sandbox }, OWNER]);
  });

  it("passes sandbox.macosCertificateService through as a boolean, and refuses any other type before calling the core", async () => {
    for (const macosCertificateService of ["yes", 1, null]) {
      const body = { sandbox: { enabled: true, allowedDomains: [], macosCertificateService } };
      expect((await call("PATCH", "/api/projects/shipyard", body)).status, JSON.stringify(body)).toBe(400);
    }
    expect(lastCall("updateProject")).toBeUndefined();
    const sandbox = { enabled: true, allowedDomains: [], macosCertificateService: true };
    expect((await call("PATCH", "/api/projects/shipyard", { sandbox })).status).toBe(200);
    expect(lastCall("updateProject")!.args).toEqual(["shipyard", { sandbox }, OWNER]);
  });

  it("passes sandbox.localPorts through as a boolean, and refuses any other type before calling the core", async () => {
    for (const localPorts of ["yes", 1, null]) {
      const body = { sandbox: { enabled: true, allowedDomains: [], localPorts } };
      expect((await call("PATCH", "/api/projects/shipyard", body)).status, JSON.stringify(body)).toBe(400);
    }
    expect(lastCall("updateProject")).toBeUndefined();
    const sandbox = { enabled: true, allowedDomains: [], localPorts: true };
    expect((await call("PATCH", "/api/projects/shipyard", { sandbox })).status).toBe(200);
    expect(lastCall("updateProject")!.args).toEqual(["shipyard", { sandbox }, OWNER]);
  });

  it("checks the shape of build commands before calling the core", async () => {
    const bad: unknown[] = [
      { build: { setup: ["npm ci"] } },
      { build: { checks: ["npm test"] } },
      { build: { setup: [], checks: [""] } },
      { build: { setup: [], checks: ["   "] } },
      { build: { setup: "npm ci", checks: [] } },
      { build: { setup: [], checks: [], shell: "bash" } },
      { build: { setup: [], checks: Array.from({ length: 11 }, (_, i) => `echo ${i}`) } },
    ];
    for (const body of bad) {
      const res = await call("PATCH", "/api/projects/shipyard", body);
      expect(res.status, JSON.stringify(body)).toBe(400);
    }
    expect(lastCall("updateProject")).toBeUndefined();
    expect((await call("PATCH", "/api/projects/shipyard", { build: { setup: [], checks: [] } })).status).toBe(200);
  });

  it("refuses an automation switch turned on without a budget greater than 0, before calling the core", async () => {
    const bad: unknown[] = [
      { automation: { buildOnSpecAccepted: { enabled: true } } },
      { automation: { buildOnSpecAccepted: { enabled: true, budgetUsd: 0 } } },
      { automation: { shapeOnArrival: { enabled: true, budgetUsd: -1 } } },
      { automation: { shapeOnArrival: { enabled: "yes", budgetUsd: 2 } } },
      { automation: { deployOnMerge: { enabled: true, budgetUsd: 2 } } },
    ];
    for (const body of bad) {
      const res = await call("PATCH", "/api/projects/shipyard", body);
      expect(res.status, JSON.stringify(body)).toBe(400);
    }
    expect(lastCall("updateProject")).toBeUndefined();
    const automation = { buildOnSpecAccepted: { enabled: true, budgetUsd: 5 }, shapeOnArrival: { enabled: false, budgetUsd: 0 } };
    expect((await call("PATCH", "/api/projects/shipyard", { automation })).status).toBe(200);
    expect(lastCall("updateProject")!.args).toEqual(["shipyard", { automation }, OWNER]);
  });

  it("takes acceptTier1Specs turned on with a budget of 0, since it starts no job", async () => {
    for (const body of [
      { automation: { acceptTier1Specs: { enabled: true, budgetUsd: -1 } } },
      { automation: { acceptTier1Specs: { enabled: "yes", budgetUsd: 0 } } },
    ]) {
      expect((await call("PATCH", "/api/projects/shipyard", body)).status, JSON.stringify(body)).toBe(400);
    }
    expect(lastCall("updateProject")).toBeUndefined();
    const automation = { acceptTier1Specs: { enabled: true, budgetUsd: 0 } };
    expect((await call("PATCH", "/api/projects/shipyard", { automation })).status).toBe(200);
    expect(lastCall("updateProject")!.args).toEqual(["shipyard", { automation }, OWNER]);
  });

  it("takes assumeInTier1 turned on with a budget of 0, only with the owner's token", async () => {
    expect((await call("PATCH", "/api/projects/shipyard", { automation: { assumeInTier1: { enabled: "yes", budgetUsd: 0 } } })).status).toBe(400);
    const automation = { assumeInTier1: { enabled: true, budgetUsd: 0 } };
    expect((await call("PATCH", "/api/projects/shipyard", { automation }, MANAGER_TOKEN)).status).toBe(401);
    expect(lastCall("updateProject")).toBeUndefined();
    expect((await call("PATCH", "/api/projects/shipyard", { automation })).status).toBe(200);
    expect(lastCall("updateProject")!.args).toEqual(["shipyard", { automation }, OWNER]);
  });

  it("passes the Getting started hide flag to the core with the owner's token; only a boolean", async () => {
    expect((await call("PATCH", "/api/projects/shipyard", { gettingStartedHidden: "yes" })).status).toBe(400);
    expect((await call("PATCH", "/api/projects/shipyard", { gettingStartedHidden: true }, MANAGER_TOKEN)).status).toBe(401);
    expect(lastCall("updateProject")).toBeUndefined();
    for (const gettingStartedHidden of [true, false]) {
      expect((await call("PATCH", "/api/projects/shipyard", { gettingStartedHidden })).status).toBe(200);
      expect(lastCall("updateProject")!.args).toEqual(["shipyard", { gettingStartedHidden }, OWNER]);
    }
  });

  it("refuses jobs at a time outside 1 to 4, before calling the core; only the owner's token may set it", async () => {
    for (const concurrency of [0, 5, -1, 2.5, "2", null]) {
      const res = await call("PATCH", "/api/projects/shipyard", { concurrency });
      expect(res.status, JSON.stringify(concurrency)).toBe(400);
    }
    expect(lastCall("updateProject")).toBeUndefined();
    expect((await call("PATCH", "/api/projects/shipyard", { concurrency: 3 }, MANAGER_TOKEN)).status).toBe(401);
    expect(lastCall("updateProject")).toBeUndefined();
    for (const concurrency of [1, 4]) {
      expect((await call("PATCH", "/api/projects/shipyard", { concurrency })).status).toBe(200);
      expect(lastCall("updateProject")!.args).toEqual(["shipyard", { concurrency }, OWNER]);
    }
  });

  it("refuses a schedule interval below 5 minutes or not a whole number, before calling the core; only the owner's token may set it", async () => {
    const bad: unknown[] = [
      { schedule: { intake: { enabled: true, everyMinutes: 4 } } },
      { schedule: { intake: { enabled: true, everyMinutes: 0 } } },
      { schedule: { intake: { enabled: true, everyMinutes: -10 } } },
      { schedule: { intake: { enabled: true, everyMinutes: 7.5 } } },
      { schedule: { intake: { enabled: true, everyMinutes: "10" } } },
      { schedule: { intake: { enabled: true } } },
      { schedule: { intake: { enabled: "yes", everyMinutes: 10 } } },
      { schedule: { relearn: { enabled: true, everyMinutes: 60 } } },
    ];
    for (const body of bad) {
      const res = await call("PATCH", "/api/projects/shipyard", body);
      expect(res.status, JSON.stringify(body)).toBe(400);
    }
    expect(lastCall("updateProject")).toBeUndefined();
    const schedule = { intake: { enabled: true, everyMinutes: 5 } };
    expect((await call("PATCH", "/api/projects/shipyard", { schedule }, MANAGER_TOKEN)).status).toBe(401);
    expect(lastCall("updateProject")).toBeUndefined();
    expect((await call("PATCH", "/api/projects/shipyard", { schedule })).status).toBe(200);
    expect(lastCall("updateProject")!.args).toEqual(["shipyard", { schedule }, OWNER]);
  });

  it("starts a build job with the work item's id, and maps the core's refusals", async () => {
    const url = "/api/projects/shipyard/jobs";
    const body = { type: "build", budgetUsd: 3, params: { workItemId: "w-ship" } };
    const observe = await call("POST", url, body);
    expect(observe.status).toBe(403);
    expect((await observe.json()).error.message).toMatch(/observe/);

    core.projects.get("shipyard")!.mode.access = "act";
    expect((await call("POST", url, { type: "build", params: { workItemId: "w-ship" } })).status).toBe(400);
    expect((await call("POST", url, { type: "build", budgetUsd: 3 })).status).toBe(400);
    const started = await call("POST", url, body);
    expect(started.status).toBe(202);
    expect((await started.json()).job.type).toBe("build");
    expect(lastCall("startJob")!.args).toEqual([{ projectId: "shipyard", ...body }, OWNER]);

    core.projects.get("demo")!.mode.access = "act";
    const notReady = await call("POST", "/api/projects/demo/jobs", { type: "build", budgetUsd: 3, params: { workItemId: "w-issue" } });
    expect(notReady.status).toBe(409);
  });

  it("returns a work item with the review item holding its built change", async () => {
    seedChange(core);
    const body = await (await call("GET", "/api/projects/shipyard/work/w-built")).json();
    expect(body.item.status).toBe("change-review");
    expect(body.changeItem.id).toBe("q-change");
    expect(body.changeItem.payload.branch).toBe("shipyard/w-built");
    expect(body.specItem).toBeUndefined();

    core.work.find((w) => w.id === "w-built")!.changeItemId = "q-missing";
    const gone = await call("GET", "/api/projects/shipyard/work/w-built");
    expect(gone.status).toBe(200);
    expect((await gone.json()).changeItem).toBeUndefined();

    expect((await (await call("GET", "/api/projects/demo/work/w-issue")).json()).changeItem).toBeUndefined();
  });

  it("decides a change as the owner and passes a conflict from the merge through in full", async () => {
    seedChange(core, 3);
    const url = "/api/projects/shipyard/queue/q-change/decision";
    const accepted = await call("POST", url, { decision: "accept" });
    expect(accepted.status).toBe(200);
    expect(lastCall("decideQueueItem")!.args).toEqual(["shipyard", "q-change", { decision: "accept" }, OWNER]);

    const message = "The checkout has uncommitted changes to tracked files. Commit or stash them, then accept again.";
    core.decideQueueItem = async () => {
      throw new (await import("../src/core/types.js")).ShipyardError("conflict", message);
    };
    const refused = await call("POST", url, { decision: "accept" });
    expect(refused.status).toBe(409);
    expect((await refused.json()).error).toEqual({ code: "conflict", message });
  });

  it("passes keepBranch on a reject to the core, as the owner", async () => {
    seedChange(core, 3);
    const url = "/api/projects/shipyard/queue/q-change/decision";
    const res = await call("POST", url, { decision: "reject", note: "Nearly.", keepBranch: true });
    expect(res.status).toBe(200);
    expect(lastCall("decideQueueItem")!.args).toEqual(["shipyard", "q-change", { decision: "reject", note: "Nearly.", keepBranch: true }, OWNER]);
    expect((await call("POST", url, { decision: "reject", keepBranch: "yes" })).status).toBe(400);
  });

  it("never lets an agent token read a diff, set build commands or start a build", async () => {
    seedChange(core);
    expect((await call("GET", "/api/projects/shipyard/queue/q-change/diff", undefined, MANAGER_TOKEN)).status).toBe(401);
    expect(
      (await call("PATCH", "/api/projects/shipyard", { build: { setup: [], checks: ["true"] } }, MANAGER_TOKEN)).status,
    ).toBe(401);
    expect(
      (await call("POST", "/api/projects/shipyard/jobs", { type: "build", budgetUsd: 1, params: { workItemId: "w-ship" } }, MANAGER_TOKEN))
        .status,
    ).toBe(401);
    expect((await call("GET", "/api/projects/shipyard/queue/q-change/diff", undefined, null)).status).toBe(401);
    expect(core.calls).toHaveLength(0);
  });
});

describe("the review pipeline", () => {
  it("returns a work item's change and its jobs, oldest first", async () => {
    seedPipeline(core);
    const res = await call("GET", "/api/projects/shipyard/work/w-loop");
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.item.status).toBe("in-review");
    expect(body.change.next).toBe("revise");
    expect(body.change.pr).toEqual({
      repo: "arcturus/software-shipyard",
      number: 7,
      url: "https://github.com/arcturus/software-shipyard/pull/7",
    });
    expect(body.change.reviews[0].passed).toBe(false);
    expect(body.change.reviews[0].findings[0].severity).toBe("blocking");
    expect(body.jobs.map((j: { id: string }) => j.id)).toEqual(["job-build-1", "job-review-1"]);
    expect(body.changeItem).toBeUndefined();
  });

  it("returns an empty job list and no change for a work item that was never built", async () => {
    const body = await (await call("GET", "/api/projects/shipyard/work/w-ship")).json();
    expect(body.jobs).toEqual([]);
    expect(body.change).toBeUndefined();
  });

  it("finds the review item through the change when the work item does not name it", async () => {
    seedChange(core);
    const work = core.work.find((w) => w.id === "w-built")!;
    delete work.changeItemId;
    core.changes.set("shipyard/w-built", { ...seedPipeline(core, "decision"), workItemId: "w-built", itemId: "q-change" });
    const body = await (await call("GET", "/api/projects/shipyard/work/w-built")).json();
    expect(body.changeItem.id).toBe("q-change");
    expect(body.change.next).toBe("decision");
  });

  it("returns a change's diff by work item, before any review item exists", async () => {
    seedPipeline(core);
    const res = await call("GET", "/api/projects/shipyard/work/w-loop/diff");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ diff: expect.stringContaining("+hello"), truncated: false, available: true });
    expect(lastCall("getWorkChangeDiff")!.args).toEqual(["shipyard", "w-loop"]);

    core.workDiffs.clear();
    expect(await (await call("GET", "/api/projects/shipyard/work/w-loop/diff")).json()).toEqual({
      diff: "",
      truncated: false,
      available: false,
    });
  });

  it("maps the core's errors on the work item diff route", async () => {
    seedPipeline(core);
    expect((await call("GET", "/api/projects/shipyard/work/w-nope/diff")).status).toBe(404);
    expect((await call("GET", "/api/projects/nope/work/w-loop/diff")).status).toBe(404);
    expect((await call("GET", "/api/projects/shipyard/work/w-ship/diff")).status).toBe(400);
  });

  it("starts each chain task as the owner, passing the work item and the budget through", async () => {
    for (const [type, budgetUsd] of [
      ["open-pr", undefined],
      ["review", 2],
      ["revise", 3],
      ["merge", undefined],
    ] as const) {
      core = seededCore();
      app = createApp({ core, tokens: TOKENS });
      seedPipeline(core, type);
      const res = await call("POST", "/api/projects/shipyard/jobs", {
        type,
        ...(budgetUsd !== undefined ? { budgetUsd } : {}),
        params: { workItemId: "w-loop" },
      });
      expect(res.status, type).toBe(202);
      const body = await res.json();
      expect(body.job.type).toBe(type);
      expect(lastCall("startJob")!.args).toEqual([
        { projectId: "shipyard", type, ...(budgetUsd !== undefined ? { budgetUsd } : {}), params: { workItemId: "w-loop" } },
        OWNER,
      ]);
    }
  });

  it("returns the core's refusal when the task is not the change's next one", async () => {
    seedPipeline(core, "revise");
    const res = await call("POST", "/api/projects/shipyard/jobs", { type: "merge", params: { workItemId: "w-loop" } });
    expect(res.status).toBe(409);
    expect((await res.json()).error.message).toMatch(/revise/);

    const noBudget = await call("POST", "/api/projects/shipyard/jobs", { type: "revise", params: { workItemId: "w-loop" } });
    expect(noBudget.status).toBe(400);
  });

  it("refuses an unknown job type before calling the core", async () => {
    const before = core.calls.length;
    const res = await call("POST", "/api/projects/shipyard/jobs", { type: "deploy", params: { workItemId: "w-loop" } });
    expect(res.status).toBe(400);
    expect(core.calls.length).toBe(before);
  });

  it("refuses an agent token on every pipeline route, without calling the core", async () => {
    seedPipeline(core, "review");
    const before = core.calls.length;
    for (const token of [MANAGER_TOKEN, null, "nonsense"]) {
      expect((await call("GET", "/api/projects/shipyard/work/w-loop", undefined, token)).status).toBe(401);
      expect((await call("GET", "/api/projects/shipyard/work/w-loop/diff", undefined, token)).status).toBe(401);
      for (const type of ["open-pr", "review", "revise", "merge"]) {
        const res = await call("POST", "/api/projects/shipyard/jobs", { type, budgetUsd: 2, params: { workItemId: "w-loop" } }, token);
        expect(res.status).toBe(401);
      }
    }
    expect(core.calls.length).toBe(before);
  });
});

describe("setting a code area's tier", () => {
  it("sets the tier as the owner and returns the policy", async () => {
    const res = await call("POST", "/api/projects/demo/areas/backend/tier", { to: 1, note: "Well tested." });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.policy.codeAreas.find((a: { id: string }) => a.id === "backend").tierInEffect).toBe(1);
    expect(lastCall("setAreaTier")!.args).toEqual(["demo", "backend", 1, "Well tested.", OWNER]);
  });

  it("passes no note when none is given", async () => {
    expect((await call("POST", "/api/projects/demo/areas/billing/tier", { to: 2 })).status).toBe(200);
    expect(lastCall("setAreaTier")!.args).toEqual(["demo", "billing", 2, undefined, OWNER]);
  });

  it("refuses an agent token without calling the core", async () => {
    for (const token of [MANAGER_TOKEN, null]) {
      const res = await call("POST", "/api/projects/demo/areas/backend/tier", { to: 1 }, token);
      expect(res.status).toBe(401);
    }
    expect(lastCall("setAreaTier")).toBeUndefined();
  });

  it("returns 400 for a tier outside 0 to 3 or an unknown area", async () => {
    for (const to of [-1, 4, 1.5, "2"]) {
      const res = await call("POST", "/api/projects/demo/areas/backend/tier", { to });
      expect(res.status, String(to)).toBe(400);
      expect((await res.json()).error.code).toBe("invalid");
    }
    expect(lastCall("setAreaTier")).toBeUndefined();
    const unknown = await call("POST", "/api/projects/demo/areas/ghost/tier", { to: 2 });
    expect(unknown.status).toBe(400);
    expect((await unknown.json()).error.code).toBe("invalid");
  });
});

describe("files in no area", () => {
  it("returns 404 for an unknown project", async () => {
    const res = await call("GET", "/api/projects/ghost/unmapped-files");
    expect(res.status).toBe(404);
    expect((await res.json()).error.code).toBe("not_found");
  });

  it("returns an empty list with a reason for a project without a checkout", async () => {
    const res = await call("GET", "/api/projects/demo/unmapped-files");
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toMatchObject({ files: [], total: 0 });
    expect(body.reason).toContain("checkout");
    expect(lastCall("unmappedFiles")!.args).toEqual(["demo"]);
  });

  it("returns the files and the total for a project with a checkout", async () => {
    core.projects.get("demo")!.repo = { path: "/tmp/demo" };
    const body = await (await call("GET", "/api/projects/demo/unmapped-files")).json();
    expect(body).toEqual({ files: [{ path: "src/schemas.ts", suggestedAreaId: "backend" }, { path: "notes.txt" }], total: 2 });
  });

  it("refuses an agent token without calling the core", async () => {
    for (const token of [MANAGER_TOKEN, null]) {
      const res = await call("GET", "/api/projects/demo/unmapped-files", undefined, token);
      expect(res.status).toBe(401);
    }
    expect(lastCall("unmappedFiles")).toBeUndefined();
  });
});

describe("managing code areas", () => {
  const ids = async (res: Response) => ((await res.json()).policy.codeAreas as { id: string }[]).map((area) => area.id);

  it("creates, edits, splits and deletes areas as the owner", async () => {
    const created = await call("POST", "/api/projects/demo/areas", { id: "web", name: "Web", paths: ["web/**"], tier: 1 });
    expect(created.status).toBe(200);
    expect(await ids(created)).toContain("web");
    expect(lastCall("createArea")!.args).toEqual(["demo", { id: "web", name: "Web", paths: ["web/**"] }, 1, OWNER]);

    expect((await call("PATCH", "/api/projects/demo/areas/web", { name: "Front end" })).status).toBe(200);
    expect(lastCall("editArea")!.args).toEqual(["demo", "web", { name: "Front end" }, OWNER]);

    await call("PATCH", "/api/projects/demo/areas/web", { paths: ["web/**", "web/mock/**"] });
    const split = await call("POST", "/api/projects/demo/areas/web/split", { id: "mock", name: "Mock", paths: ["web/mock/**"] });
    expect(split.status).toBe(200);
    expect(lastCall("splitArea")!.args).toEqual(["demo", "web", { id: "mock", name: "Mock", paths: ["web/mock/**"] }, OWNER]);

    await call("PATCH", "/api/projects/demo/areas/web", { paths: ["web/**", "web/e2e/**"] });
    const tiered = await call("POST", "/api/projects/demo/areas/web/split", { id: "e2e", name: "E2E", paths: ["web/e2e/**"], tier: 3 });
    expect(tiered.status).toBe(200);
    expect(lastCall("splitArea")!.args).toEqual(["demo", "web", { id: "e2e", name: "E2E", paths: ["web/e2e/**"], tier: 3 }, OWNER]);

    const deleted = await call("DELETE", "/api/projects/demo/areas/mock");
    expect(deleted.status).toBe(200);
    expect(await ids(deleted)).not.toContain("mock");
    expect(lastCall("deleteArea")!.args).toEqual(["demo", "mock", OWNER]);
  });

  it("previews a change", async () => {
    const res = await call("POST", "/api/projects/demo/areas/preview", { action: "delete", id: "billing" });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ files: [], total: 0 });
    expect(lastCall("previewAreaChange")!.args).toEqual(["demo", { action: "delete", id: "billing" }]);
    await call("PATCH", "/api/projects/demo/areas/backend", { paths: ["backend", "backend/api/**"] });
    const split = { action: "split", fromAreaId: "backend", id: "api", name: "API", paths: ["backend/api/**"], tier: 1 };
    expect((await call("POST", "/api/projects/demo/areas/preview", split)).status).toBe(200);
    expect(lastCall("previewAreaChange")!.args).toEqual(["demo", split]);
  });

  it("refuses an id change, a missing tier, a tie and an agent token", async () => {
    expect((await call("PATCH", "/api/projects/demo/areas/backend", { id: "api" })).status).toBe(400);
    expect((await call("POST", "/api/projects/demo/areas", { id: "web", name: "Web", paths: ["web/**"] })).status).toBe(400);
    expect(lastCall("editArea")).toBeUndefined();
    expect(lastCall("createArea")).toBeUndefined();
    for (const tier of [4, -1, "2"]) {
      const bad = await call("POST", "/api/projects/demo/areas/backend/split", { id: "api", name: "API", paths: ["backend"], tier });
      expect(bad.status).toBe(400);
      expect((await bad.json()).error.code).toBe("invalid");
    }
    expect(lastCall("splitArea")).toBeUndefined();
    const tie = await call("POST", "/api/projects/demo/areas", { id: "web", name: "Web", paths: ["backend"], tier: 1 });
    expect(tie.status).toBe(409);
    expect((await tie.json()).error.message).toContain('"Backend" (backend)');
    for (const token of [MANAGER_TOKEN, null]) {
      expect((await call("DELETE", "/api/projects/demo/areas/backend", undefined, token)).status).toBe(401);
      expect((await call("POST", "/api/projects/demo/areas/preview", { action: "delete", id: "backend" }, token)).status).toBe(401);
    }
    expect(lastCall("deleteArea")).toBeUndefined();
  });
});

describe("setting a code area's paths", () => {
  it("sets the paths as the owner and returns the policy", async () => {
    const res = await call("POST", "/api/projects/demo/areas/backend/paths", { paths: ["src/**", " lib/x.ts "] });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.policy.codeAreas.find((a: { id: string }) => a.id === "backend").paths).toEqual(["src/**", "lib/x.ts"]);
    expect(lastCall("setAreaPaths")!.args).toEqual(["demo", "backend", ["src/**", "lib/x.ts"], OWNER]);
  });

  it("refuses an agent token without calling the core", async () => {
    for (const token of [MANAGER_TOKEN, null]) {
      const res = await call("POST", "/api/projects/demo/areas/backend/paths", { paths: ["src/**"] }, token);
      expect(res.status).toBe(401);
    }
    expect(lastCall("setAreaPaths")).toBeUndefined();
  });

  it("returns 400 for no paths, an empty path or a path outside the repository", async () => {
    for (const paths of [[], [""], ["  "], "src/**"]) {
      const res = await call("POST", "/api/projects/demo/areas/backend/paths", { paths });
      expect(res.status, JSON.stringify(paths)).toBe(400);
    }
    expect(lastCall("setAreaPaths")).toBeUndefined();
    const escaping = await call("POST", "/api/projects/demo/areas/backend/paths", { paths: ["../outside"] });
    expect(escaping.status).toBe(400);
    expect((await escaping.json()).error.code).toBe("invalid");
  });
});

describe("updating a checkout", () => {
  it("passes discardLocal as the owner and returns what happened", async () => {
    const res = await call("POST", "/api/projects/demo/checkout", { discardLocal: true });
    expect(res.status).toBe(200);
    expect((await res.json()).checkout).toMatchObject({ branch: "main", reset: true });
    expect(lastCall("updateCheckout")!.args).toEqual(["demo", { discardLocal: true }, OWNER]);
    expect((await call("POST", "/api/projects/demo/checkout")).status).toBe(200);
    expect(lastCall("updateCheckout")!.args).toEqual(["demo", { discardLocal: undefined }, OWNER]);
  });

  it("returns 400 for a discardLocal that is not a boolean, 409 while a job runs and 401 for an agent token", async () => {
    expect((await call("POST", "/api/projects/demo/checkout", { discardLocal: "yes" })).status).toBe(400);
    core.jobs.push({ ...core.jobs[0]!, id: "job-busy", status: "queued" });
    const busy = await call("POST", "/api/projects/demo/checkout", {});
    expect(busy.status).toBe(409);
    expect((await busy.json()).error.code).toBe("conflict");
    const calls = core.calls.length;
    expect((await call("POST", "/api/projects/demo/checkout", {}, MANAGER_TOKEN)).status).toBe(401);
    expect(core.calls.length).toBe(calls);
  });
});

describe("guides", () => {
  it("lists the guides, the waiting guide items and which projects use each guide", async () => {
    seedGuide(core);
    const res = await call("GET", "/api/guides");
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.guides.map((g: { id: string }) => g.id)).toEqual(["ponytail"]);
    expect(body.pending).toEqual([]);
    expect(body.usage).toEqual({ ponytail: [{ projectId: "shipyard", name: expect.any(String), role: "build" }] });

    const one = await (await call("GET", "/api/guides/ponytail")).json();
    expect(one.guide.id).toBe("ponytail");
    expect(one.usedBy).toEqual([{ projectId: "shipyard", name: expect.any(String), role: "build" }]);
    expect((await call("GET", "/api/guides/ghost")).status).toBe(404);
  });

  it("adds a guide as a pending guide item, as the owner", async () => {
    const res = await call("POST", "/api/guides", { repo: "acme/skills", path: "small/SKILL.md", role: "build" });
    expect(res.status).toBe(201);
    const { item } = await res.json();
    expect(item).toMatchObject({ kind: "guide", status: "pending", projectId: "" });
    expect(lastCall("addGuide")!.args).toEqual([{ repo: "acme/skills", path: "small/SKILL.md", role: "build" }, OWNER]);
    expect(core.guides).toEqual([]);

    expect((await call("GET", "/api/guides/items?status=pending")).status).toBe(200);
    expect((await (await call("GET", "/api/guides/items?status=pending")).json()).items.map((i: { id: string }) => i.id)).toEqual([item.id]);
    expect((await (await call("GET", `/api/guides/items/${item.id}`)).json()).item.id).toBe(item.id);

    const decided = await call("POST", `/api/guides/items/${item.id}/decision`, { decision: "accept", note: "Read it." });
    expect(decided.status).toBe(200);
    expect(lastCall("decideGuideItem")!.args).toEqual([item.id, { decision: "accept", note: "Read it." }, OWNER]);
  });

  it("refuses a bad body before calling the core", async () => {
    const before = core.calls.length;
    for (const body of [
      { repo: "not a repo", path: "a.md", role: "build" },
      { repo: "acme/skills", path: "a.md", role: "deploy" },
      { repo: "acme/skills", role: "build" },
      { repo: "acme/skills", path: "a.md", role: "build", extra: true },
    ]) {
      const res = await call("POST", "/api/guides", body);
      expect(res.status, JSON.stringify(body)).toBe(400);
    }
    expect((await call("PUT", "/api/projects/shipyard/guides", { deploy: ["x"] })).status).toBe(400);
    expect((await call("PUT", "/api/projects/shipyard/guides", { build: "x" })).status).toBe(400);
    expect((await call("POST", "/api/guides/items/q-1/decision", { decision: "maybe" })).status).toBe(400);
    expect((await call("GET", "/api/guides/items?status=open")).status).toBe(400);
    expect(core.calls.length).toBe(before);
  });

  it("checks for an update, removes a guide and sets a project's guides, as the owner", async () => {
    seedGuide(core);
    const checked = await call("POST", "/api/guides/ponytail/check");
    expect(checked.status).toBe(200);
    expect((await checked.json()).message).toMatch(/Nothing changed/);
    expect(lastCall("checkGuideUpdate")!.args).toEqual(["ponytail", OWNER]);

    const set = await call("PUT", "/api/projects/demo/guides", { build: ["ponytail"] });
    expect(set.status).toBe(200);
    expect((await set.json()).project.guides).toEqual({ build: ["ponytail"] });
    expect(lastCall("setProjectGuides")!.args).toEqual(["demo", { build: ["ponytail"] }, OWNER]);

    expect((await call("DELETE", "/api/guides/ponytail")).status).toBe(204);
    expect(lastCall("removeGuide")!.args).toEqual(["ponytail", OWNER]);
    expect(core.projects.get("demo")!.guides?.build).toEqual([]);
    expect(core.projects.get("shipyard")!.guides?.build).toEqual([]);
  });

  it("refuses an agent token, or none, on every guide route without calling the core", async () => {
    seedGuide(core);
    await core.addGuide({ repo: "acme/skills", path: "a.md", role: "review" }, OWNER as never);
    const before = core.calls.length;
    for (const token of [MANAGER_TOKEN, null, "nonsense"]) {
      const routes: [string, string, unknown?][] = [
        ["GET", "/api/guides"],
        ["POST", "/api/guides", { repo: "acme/skills", path: "b.md", role: "build" }],
        ["GET", "/api/guides/items"],
        ["GET", "/api/guides/items/q-guide-1"],
        ["POST", "/api/guides/items/q-guide-1/decision", { decision: "accept" }],
        ["GET", "/api/guides/ponytail"],
        ["POST", "/api/guides/ponytail/check"],
        ["DELETE", "/api/guides/ponytail"],
        ["PUT", "/api/projects/shipyard/guides", { build: [] }],
      ];
      for (const [method, url, body] of routes) {
        expect((await call(method, url, body, token)).status, `${method} ${url}`).toBe(401);
      }
    }
    expect(core.calls.length).toBe(before);
    expect(core.guides.map((g) => g.id)).toEqual(["ponytail"]);
    expect(core.guideItems[0]!.status).toBe("pending");
  });
});

describe("project secrets", () => {
  it("lists, sets and removes as the owner, and refuses an agent token", async () => {
    expect((await call("GET", "/api/projects/shipyard/secrets")).status).toBe(200);
    expect(lastCall("listSecrets")!.args).toEqual(["shipyard", OWNER]);
    const set = await call("PUT", "/api/projects/shipyard/secrets/API_TEST_KEY", { value: "s3cr3t-value-123" });
    expect(set.status).toBe(200);
    expect(await set.json()).toEqual({ secret: { name: "API_TEST_KEY", setAt: NOW } });
    expect((await call("PUT", "/api/projects/shipyard/secrets/API_TEST_KEY", { value: "x", extra: 1 })).status).toBe(400);
    expect((await call("DELETE", "/api/projects/shipyard/secrets/API_TEST_KEY")).status).toBe(204);
    expect(lastCall("removeSecret")!.args).toEqual(["shipyard", "API_TEST_KEY", OWNER]);

    const before = core.calls.length;
    for (const [method, body] of [["GET"], ["PUT", { value: "s3cr3t-value-123" }], ["DELETE"]] as const) {
      const url = method === "GET" ? "/api/projects/shipyard/secrets" : "/api/projects/shipyard/secrets/API_TEST_KEY";
      expect((await call(method, url, body, MANAGER_TOKEN)).status).toBe(401);
    }
    expect(core.calls.length).toBe(before);
  });

  it("with the real core, no response of the server contains a value", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "shipyard-secrets-"));
    const real = await createCore({ yardPath: path.join(dir, "yard"), worker: createFakeWorker(), handlers: [relearnMapHandler] });
    try {
      const web = createApp({ core: real, tokens: TOKENS });
      const send = (method: string, url: string, body?: unknown) =>
        web.request(url, {
          method,
          headers: { authorization: `Bearer ${OWNER_TOKEN}`, "content-type": "application/json" },
          ...(body ? { body: JSON.stringify(body) } : {}),
        });
      await mkdir(path.join(dir, "repo"));
      await real.createProject({ id: "demo", name: "Demo", owner: { name: "Owner" }, entry: "relearn", repo: { path: path.join(dir, "repo") } }, OWNER as never);

      const refused = await send("PUT", "/api/projects/demo/secrets/API_TEST_KEY", { value: "s3cr3t-value-123" });
      expect(refused.status).toBe(409);
      expect((await refused.json()).error.message).toMatch(/sandbox/);
      await real.updateProject("demo", { sandbox: { enabled: true, allowedDomains: [] } }, OWNER as never);
      expect((await send("PUT", "/api/projects/demo/secrets/API_TEST_KEY", { value: "s3cr3t-value-123" })).status).toBe(200);
      const short = await send("PUT", "/api/projects/demo/secrets/OTHER", { value: "short" });
      expect(short.status).toBe(400);

      const texts: string[] = [];
      for (const url of ["/api/projects/demo/secrets", "/api/projects/demo", "/api/projects", "/api/jobs", "/api/activity?projectId=demo"]) {
        const res = await send("GET", url);
        expect(res.status).toBe(200);
        texts.push(await res.text());
      }
      expect(JSON.parse(texts[0]!)).toEqual({ secrets: [{ name: "API_TEST_KEY", setAt: expect.any(String) }] });
      expect(texts.join("\n")).toContain("API_TEST_KEY");
      expect(texts.join("\n")).not.toContain("s3cr3t-value-123");
    } finally {
      await shutdownCore(real);
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("shipyard settings", () => {
  it("reads and replaces the shipyard's hosts as the owner, and refuses a bad body before calling the core", async () => {
    const empty = await call("GET", "/api/shipyard/settings");
    expect(empty.status).toBe(200);
    expect((await empty.json()).settings).toEqual({ allowedDomains: [], skills: [], bugSignal: { windowDays: 30, threshold: 3, quietDays: 30 } });

    const set = await call("PUT", "/api/shipyard/settings", { allowedDomains: ["github.com"] });
    expect(set.status).toBe(200);
    expect((await set.json()).settings).toEqual({ allowedDomains: ["github.com"], skills: [], bugSignal: { windowDays: 30, threshold: 3, quietDays: 30 } });
    expect(lastCall("setShipyardHosts")!.args).toEqual([["github.com"], OWNER]);

    const before = core.calls.length;
    for (const body of [{}, { allowedDomains: "github.com" }, { allowedDomains: [1] }, { allowedDomains: [], enabled: true }]) {
      expect((await call("PUT", "/api/shipyard/settings", body)).status, JSON.stringify(body)).toBe(400);
    }
    expect(core.calls.length).toBe(before);
  });

  it("reads and replaces the skills, refusing a bad entry before calling the core", async () => {
    const skills = [{ name: "pdf", source: "user", roles: ["build", "review"], always: true }];
    const set = await call("PUT", "/api/shipyard/settings", { allowedDomains: [], skills });
    expect(set.status).toBe(200);
    expect((await set.json()).settings).toEqual({ allowedDomains: [], skills, bugSignal: { windowDays: 30, threshold: 3, quietDays: 30 } });
    expect(lastCall("setShipyardSkills")!.args).toEqual([skills, OWNER]);
    expect((await (await call("GET", "/api/shipyard/settings")).json()).settings.skills).toEqual(skills);

    // Without skills, the hosts are saved and the skills left alone.
    const skillCalls = core.calls.filter((c) => c.method === "setShipyardSkills").length;
    expect((await call("PUT", "/api/shipyard/settings", { allowedDomains: ["github.com"] })).status).toBe(200);
    expect(core.calls.filter((c) => c.method === "setShipyardSkills").length).toBe(skillCalls);

    const before = core.calls.length;
    const bad = [
      { name: 3, source: "user", roles: ["build"] },
      { name: "pdf", source: "user", roles: ["deploy"] },
      { name: "pdf", source: "user", roles: [] },
      { name: "pdf", source: "user" },
      { name: "pdf", roles: ["build"] },
      { name: "pdf", source: "user", roles: ["build"], path: "/etc" },
      { name: "pdf", source: "user", roles: ["build"], always: "yes" },
      { name: "pdf", source: "user", roles: ["build"], always: ["review"] },
    ];
    for (const entry of bad) {
      expect((await call("PUT", "/api/shipyard/settings", { allowedDomains: [], skills: [entry] })).status, JSON.stringify(entry)).toBe(400);
    }
    expect(core.calls.length).toBe(before);
  });

  it("lists the installed skills for the owner", async () => {
    const response = await call("GET", "/api/shipyard/skills");
    expect(response.status).toBe(200);
    expect((await response.json()).skills).toEqual([{ name: "pdf", description: "Reads PDF files.", source: "user", size: 120, refs: [] }]);
    expect(lastCall("listInstalledSkills")!.args).toEqual([OWNER]);
  });

  it("refuses an agent token, or none, without calling the core", async () => {
    const before = core.calls.length;
    for (const token of [MANAGER_TOKEN, null, "nonsense"]) {
      expect((await call("GET", "/api/shipyard/skills", undefined, token)).status).toBe(401);
      expect((await call("GET", "/api/shipyard/settings", undefined, token)).status).toBe(401);
      expect((await call("PUT", "/api/shipyard/settings", { allowedDomains: ["github.com"] }, token)).status).toBe(401);
    }
    expect(core.calls.length).toBe(before);
  });
});

describe("flow metrics", () => {
  it("defaults to 30 days and accepts 7, 30, 90 and all", async () => {
    const res = await call("GET", "/api/projects/shipyard/metrics");
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.days).toBe(30);
    expect(body.headline).toEqual(expect.objectContaining({ merged: expect.any(Number), dropped: expect.any(Number) }));
    for (const [days, expected] of [["7", 7], ["30", 30], ["90", 90], ["all", "all"]] as const) {
      const r = await call("GET", `/api/projects/shipyard/metrics?days=${days}`);
      expect(r.status).toBe(200);
      const m = await r.json();
      expect(m.days).toBe(expected);
      expect("previous" in m).toBe(days !== "all");
    }
  });

  it("refuses any other days with 400, without reading the project", async () => {
    const before = core.calls.length;
    for (const days of ["14", "0", "-7", "7.0", "ALL", "abc"]) {
      const res = await call("GET", `/api/projects/shipyard/metrics?days=${days}`);
      expect(res.status, days).toBe(400);
      expect((await res.json()).error.code).toBe("invalid");
    }
    expect(core.calls.length).toBe(before);
  });

  it("returns 404 for an unknown project", async () => {
    expect((await call("GET", "/api/projects/nope/metrics")).status).toBe(404);
  });

  it("refuses an agent token, or none, without calling the core", async () => {
    for (const token of [MANAGER_TOKEN, null]) {
      const res = await call("GET", "/api/projects/shipyard/metrics", undefined, token);
      expect(res.status).toBe(401);
      expect((await res.json()).error.code).toBe("unauthorized");
    }
    expect(core.calls).toHaveLength(0);
  });
});

describe("readConfig folders", () => {
  let home: string;
  beforeEach(async () => {
    home = await mkdtemp(path.join(os.tmpdir(), "shipyard-home-"));
  });
  afterEach(async () => {
    await rm(home, { recursive: true, force: true });
  });

  const YARD_MESSAGE = "A yard exists at ~/playground/shipyard-yard, which is no longer the default. Set SHIPYARD_YARD to keep using it.";
  const CHECKOUTS_MESSAGE =
    "A checkouts folder exists at ~/playground/shipyard-checkouts, which is no longer the default. Set SHIPYARD_CHECKOUTS to keep using it.";

  it("defaults to ~/.shipyard/yard and ~/.shipyard/checkouts, creating nothing", async () => {
    const config = readConfig({}, home);
    expect(config.yardPath).toBe(path.join(home, ".shipyard/yard"));
    expect(config.checkoutsRoot).toBe(path.join(home, ".shipyard/checkouts"));
    expect(await readdir(home)).toEqual([]);
  });

  it("refuses to start when only the legacy yard exists", async () => {
    await mkdir(path.join(home, "playground/shipyard-yard"), { recursive: true });
    expect(() => readConfig({}, home)).toThrow(new Error(YARD_MESSAGE));
  });

  it("refuses to start when only the legacy checkouts folder exists", async () => {
    await mkdir(path.join(home, "playground/shipyard-checkouts"), { recursive: true });
    expect(() => readConfig({}, home)).toThrow(new Error(CHECKOUTS_MESSAGE));
  });

  it("reports both legacy folders at once", async () => {
    await mkdir(path.join(home, "playground/shipyard-yard"), { recursive: true });
    await mkdir(path.join(home, "playground/shipyard-checkouts"), { recursive: true });
    expect(() => readConfig({}, home)).toThrow(new Error(`${YARD_MESSAGE}\n${CHECKOUTS_MESSAGE}`));
  });

  it("starts with the new default once it exists, even beside a legacy folder", async () => {
    await mkdir(path.join(home, "playground/shipyard-yard"), { recursive: true });
    await mkdir(path.join(home, ".shipyard/yard"), { recursive: true });
    expect(readConfig({}, home).yardPath).toBe(path.join(home, ".shipyard/yard"));
  });

  it("uses the variables when set, whatever folders exist", async () => {
    await mkdir(path.join(home, "playground/shipyard-yard"), { recursive: true });
    await mkdir(path.join(home, "playground/shipyard-checkouts"), { recursive: true });
    const config = readConfig({ SHIPYARD_YARD: "~/playground/shipyard-yard", SHIPYARD_CHECKOUTS: "/srv/clones" }, home);
    expect(config.yardPath).toBe(path.join(home, "playground/shipyard-yard"));
    expect(config.checkoutsRoot).toBe("/srv/clones");
  });

  it("still refuses a checkouts folder inside the yard", () => {
    expect(() => readConfig({ SHIPYARD_YARD: "/srv/yard", SHIPYARD_CHECKOUTS: "/srv/yard/clones" }, home)).toThrow(/outside the yard/);
  });
});

describe("readConfig public URL", () => {
  let home: string;
  beforeEach(async () => {
    home = await mkdtemp(path.join(os.tmpdir(), "shipyard-home-"));
  });
  afterEach(async () => {
    await rm(home, { recursive: true, force: true });
  });

  it("leaves publicUrl undefined when unset or blank, and changes nothing else", () => {
    const plain = readConfig({}, home);
    expect(plain.publicUrl).toBeUndefined();
    expect(readConfig({ SHIPYARD_PUBLIC_URL: "  " }, home)).toEqual(plain);
  });

  it("keeps the URL without trailing slashes, and keeps a path prefix", () => {
    expect(readConfig({ SHIPYARD_PUBLIC_URL: "http://localhost:4780" }, home).publicUrl).toBe("http://localhost:4780");
    expect(readConfig({ SHIPYARD_PUBLIC_URL: " http://localhost:4780/ " }, home).publicUrl).toBe("http://localhost:4780");
    expect(readConfig({ SHIPYARD_PUBLIC_URL: "https://host/shipyard//" }, home).publicUrl).toBe("https://host/shipyard");
  });

  it.each(["localhost:4780", "ftp://x", "not a url", "http://x/?a=1", "http://x/#top"])("refuses %s", (value) => {
    expect(() => readConfig({ SHIPYARD_PUBLIC_URL: value }, home)).toThrow(
      new Error(`SHIPYARD_PUBLIC_URL must be an http(s) URL, got "${value}".`),
    );
  });
});

describe("setup check", () => {
  const EMAIL = "someone@example.com";
  const GH_TOKEN = "gho_abcdefghijklmnopqrstuvwxyz0123456789";
  /** Answers like a machine where everything is signed in, with an email and a token in the tools' own output. */
  const signedIn: SetupExec = async (file, args) => {
    if (file === "gh" && args[0] === "auth") return { code: 0, stdout: "", stderr: `Logged in to github.com account ${EMAIL}\n  Token: ${GH_TOKEN}` };
    if (file === "gh" && args[0] === "pr") return { code: 0, stdout: "  -F, --body-file file\n      --attach file", stderr: "" };
    if (file === "gh" && args[0] === "repo") return { code: 0, stdout: JSON.stringify({ viewerPermission: "READ" }), stderr: "" };
    if (file === "claude") return { code: 0, stdout: JSON.stringify({ loggedIn: true, authMethod: "claude.ai", email: EMAIL, orgName: "Acme" }), stderr: "" };
    return { code: 0, stdout: `${file} version 1`, stderr: "" };
  };
  const base = { env: { PATH: "" }, workerName: "claude", githubWrite: true, projects: [], exec: signedIn, claudePath: "claude" };
  const byName = (checks: SetupCheck[], name: string) => checks.find((check) => check.name === name)!;

  it("reports both gh checks as missing with the reason when gh is not installed, and never throws", async () => {
    const noGh: SetupExec = async (file, args) => {
      if (file === "gh") throw new Error("gh could not be run (ENOENT)");
      return signedIn(file, args);
    };
    const checks = await runSetupChecks({ ...base, exec: noGh });
    for (const name of ["gh installed", "gh signed in"]) {
      expect(byName(checks, name)).toMatchObject({ state: "missing", required: true, found: expect.stringContaining("ENOENT") });
      expect(byName(checks, name).todo).toContain("gh auth login");
    }
    // Every command failing still gives a report, so the server's background check cannot stop it.
    const broken = createSetupService({ ...base, exec: async () => Promise.reject(new Error("nothing runs")), listProjects: async () => [] });
    const report = await broken.check(false);
    expect(report.checkedAt).toBeDefined();
    expect(byName(report.checks, "git installed").state).toBe("missing");
  });

  it("skips the Claude check for the fake worker, saying it needs no login and spends nothing", async () => {
    const claude = byName(await runSetupChecks({ ...base, workerName: "fake" }), "Claude signed in");
    expect(claude).toMatchObject({ state: "skipped", required: false });
    expect(claude.found).toMatch(/fake worker.*needs no login and spends nothing/);
  });

  it("does not require gh when GitHub writing is off and no project uses GitHub", async () => {
    const off = await runSetupChecks({ ...base, githubWrite: false, projects: [makeProject("demo")] });
    expect(byName(off, "gh installed").required).toBe(false);
    expect(byName(off, "gh signed in").required).toBe(false);
    const signal = { ...makeProject("demo"), signals: [{ kind: "github" as const, ref: "acme/demo" }] };
    expect(byName(await runSetupChecks({ ...base, githubWrite: false, projects: [signal] }), "gh signed in").required).toBe(true);
  });

  it("names the browser and its path when found, and gives advice that fits the platform when not", async () => {
    const browser = (checks: SetupCheck[]) => byName(checks, "Browser for screenshots");
    const linux = { ...base, env: { PATH: "/usr/bin" }, platform: "linux" as const, home: "/home/ana" };
    const found = browser(await runSetupChecks({ ...linux, isExecutable: (file) => file === "/usr/bin/chromium" }));
    expect(found).toMatchObject({ state: "ok", required: false, found: "chromium is at /usr/bin/chromium." });

    const none = () => false;
    const onLinux = browser(await runSetupChecks({ ...linux, isExecutable: none }));
    expect(onLinux.state).toBe("missing");
    expect(onLinux.todo).toContain("apt install chromium");
    const onMac = browser(await runSetupChecks({ ...base, platform: "darwin", home: "/Users/ana", isExecutable: none }));
    expect(onMac.state).toBe("missing");
    expect(onMac.todo).toContain("Install Google Chrome or set `SHIPYARD_BROWSER`");
    expect(onMac.todo).not.toContain("apt");

    const unset = browser(await runSetupChecks({ ...linux, env: { PATH: "/usr/bin", SHIPYARD_BROWSER: "/nowhere/chrome" }, isExecutable: (file) => file === "/usr/bin/chromium" }));
    expect(unset).toMatchObject({ state: "missing", found: expect.stringContaining("/nowhere/chrome") });

    // Found under the home folder: named, with a warning that the sandbox cannot start it.
    const app = "/Users/ana/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
    const inHome = browser(await runSetupChecks({ ...base, platform: "darwin", home: "/Users/ana", isExecutable: (file) => file === app }));
    expect(inHome.found).toContain(app);
    expect(inHome.found).toMatch(/under the home folder/);
  });

  describe("Web app built", () => {
    const OLD = "1111111aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    const NEW = "2222222bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
    let root: string;
    /** git as a stand-in: HEAD at `commit`, and the web app's sources are web/package.json and web/src/main.tsx. */
    const git =
      (commit = NEW): SetupExec =>
      async (file, args) => {
        if (file !== "git") return signedIn(file, args);
        if (args.includes("rev-parse")) return { code: 0, stdout: `${commit}\n`, stderr: "" };
        if (args.includes("ls-files")) return { code: 0, stdout: "web/src/main.tsx\0web/package.json\0", stderr: "" };
        return { code: 0, stdout: "git version 2", stderr: "" };
      };
    const noGit: SetupExec = async (file, args) => (file === "git" ? { code: 128, stdout: "", stderr: "fatal: not a git repository" } : signedIn(file, args));
    const check = async (exec: SetupExec) => byName(await runSetupChecks({ ...base, root, exec }), "Web app built");

    beforeEach(async () => {
      root = await mkdtemp(path.join(os.tmpdir(), "shipyard-web-"));
      await mkdir(path.join(root, "web/src"), { recursive: true });
      await mkdir(path.join(root, "web/dist"), { recursive: true });
      await writeFile(path.join(root, "web/package.json"), "{}");
      await writeFile(path.join(root, "web/src/main.tsx"), "export {};");
      await writeFile(path.join(root, "web/dist/index.html"), "<html></html>");
    });
    afterEach(async () => {
      await rm(root, { recursive: true, force: true });
    });

    it("writes the stamp with the commit and a hash of the web sources, and nothing without git", async () => {
      const info = await writeBuildInfo(root, git(), new Date(NOW));
      expect(info).toMatchObject({ commit: NEW, hash: expect.stringMatching(/^[0-9a-f]{64}$/) });
      expect(JSON.parse(await readFile(path.join(root, "web/dist/build-info.json"), "utf8"))).toEqual(info);
      expect(readBuildInfo(root)).toEqual(info);
      // An edit to a source changes the hash; the commit alone does not.
      expect((await webSources(root, git(OLD)))?.hash).toBe(info!.hash);
      await writeFile(path.join(root, "web/src/main.tsx"), "export const edited = 1;");
      expect((await webSources(root, git()))?.hash).not.toBe(info!.hash);

      await rm(path.join(root, "web/dist/build-info.json"));
      expect(await writeBuildInfo(root, noGit)).toBeUndefined();
      expect(readBuildInfo(root)).toBeUndefined();
    });

    it("is missing when the web app is not built", async () => {
      await rm(path.join(root, "web/dist/index.html"));
      expect(await check(git())).toMatchObject({ state: "missing", required: false, found: "The web app is not built." });
    });

    it("is ok when the stamp matches the current sources, even at another commit", async () => {
      await writeBuildInfo(root, git(OLD));
      expect(await check(git())).toMatchObject({ state: "ok", required: false, found: "The web app is built from the current sources." });
    });

    it("is missing, naming both commits and npm run update, when the sources changed since the build", async () => {
      await writeBuildInfo(root, git(OLD));
      await writeFile(path.join(root, "web/src/main.tsx"), "export const setting = 'Extra folders the sandbox may write';");
      const stale = await check(git());
      expect(stale).toMatchObject({ state: "missing", required: false });
      expect(stale.found).toContain("built from an older version of the code");
      expect(stale.found).toContain("1111111");
      expect(stale.found).toContain("2222222");
      expect(stale.todo).toContain("npm run update");
    });

    it("is ok but says it could not tell how old it is with no stamp or no git", async () => {
      const noStamp = await check(git());
      expect(noStamp).toMatchObject({ state: "ok", required: false, found: expect.stringContaining("could not tell how old it is") });
      expect(noStamp.found).toContain("carries no build stamp");
      expect(noStamp.found).toContain("as in the Docker image");
      await writeBuildInfo(root, git(OLD));
      const withoutGit = await check(noGit);
      expect(withoutGit).toMatchObject({ state: "ok", required: false, found: expect.stringContaining("could not tell how old it is") });
      expect(withoutGit.found).toContain("no git checkout to compare it with");
      expect(withoutGit.found).not.toContain("Docker");
    });
  });

  it("reports a check whose command never returns as missing after 10 seconds", async () => {
    vi.useFakeTimers();
    try {
      const hanging: SetupExec = (file, args) => (file === "git" ? new Promise(() => {}) : signedIn(file, args));
      const pending = runSetupChecks({ ...base, exec: hanging });
      await vi.advanceTimersByTimeAsync(10_000);
      const git = byName(await pending, "git installed");
      expect(git).toMatchObject({ state: "missing", required: true });
      expect(git.found).toMatch(/timed out.*10 seconds/);
    } finally {
      vi.useRealTimers();
    }
  });

  it("reports a missing push check for a project in act mode whose login cannot push", async () => {
    const project = { ...makeProject("demo"), repo: { remote: "https://github.com/acme/demo.git" }, mode: { storage: "overlay" as const, access: "act" as const } };
    const [read, push] = await runProjectChecks(project, signedIn);
    expect(read).toMatchObject({ name: "Read acme/demo", state: "ok" });
    expect(push).toMatchObject({ name: "Push to acme/demo", state: "missing", required: true });
    // In observe mode nothing is pushed; with write access the check passes.
    expect((await runProjectChecks({ ...project, mode: { ...project.mode, access: "observe" } }, signedIn))[1]!.state).toBe("skipped");
    const writer: SetupExec = async (file, args) => (args[0] === "repo" ? { code: 0, stdout: JSON.stringify({ viewerPermission: "WRITE" }), stderr: "" } : signedIn(file, args));
    expect((await runProjectChecks(project, writer))[1]!.state).toBe("ok");
    expect(await runProjectChecks(makeProject("local"), signedIn)).toEqual([]);
  });

  it("serves the results to the owner only, with no email address or token in them", async () => {
    core.projects.set("demo", { ...core.projects.get("demo")!, repo: { remote: "git@github.com:acme/demo.git" }, mode: { storage: "overlay", access: "act" } });
    const setup = createSetupService({ ...base, listProjects: () => core.listProjects() });
    app = createApp({ core, tokens: TOKENS, setup });

    for (const [method, url] of [["GET", "/api/setup"], ["POST", "/api/setup/check"]] as const) {
      expect((await call(method, url, undefined, MANAGER_TOKEN)).status).toBe(401);
      expect((await call(method, url, undefined, null)).status).toBe(401);
    }
    expect((await (await call("GET", "/api/setup")).json()).setup).toEqual({ checks: [], projects: [] });

    const all = await call("POST", "/api/setup/check");
    expect(all.status).toBe(200);
    const text = await all.text();
    expect(text).not.toContain(EMAIL);
    expect(text).not.toContain(GH_TOKEN);
    expect(text).not.toMatch(/[\w.+-]+@[\w-]+\.[\w.]+/);
    const body = JSON.parse(text);
    expect(byName(body.setup.checks, "Claude signed in")).toMatchObject({ state: "ok", found: "Claude Code is signed in (method: claude.ai)." });
    expect(body.setup.projects).toEqual([{ projectId: "demo", name: "DEMO", checks: expect.any(Array) }]);
    expect(byName(body.setup.projects[0].checks, "Push to acme/demo").state).toBe("missing");

    // One project only, kept with the latest results.
    const one = await (await call("POST", "/api/setup/check", { projectId: "demo" })).json();
    expect(one.setup.projects[0].projectId).toBe("demo");
    expect((await call("POST", "/api/setup/check", { projectId: "nope" })).status).toBe(404);
    expect(JSON.stringify(await (await call("GET", "/api/setup")).json())).not.toContain(EMAIL);
  });
});
