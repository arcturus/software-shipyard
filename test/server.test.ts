import { mkdtemp, mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../src/server/app.js";
import { loadOrCreateTokens, tokensPath } from "../src/server/tokens.js";
import { MANAGER_TOKEN, OWNER_TOKEN, TOKENS, seededCore, type StubCore } from "./server.stub.js";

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
    expect(body.projects.map((p: { id: string }) => p.id)).toEqual(["mike", "shipyard"]);
  });

  it("creates a project as the owner", async () => {
    const res = await call("POST", "/api/projects", { id: "new-one", name: "New", owner: { name: "Me" }, entry: "shape" });
    expect(res.status).toBe(201);
    expect((await res.json()).project.id).toBe("new-one");
    expect(lastCall("createProject")!.args[1]).toEqual(OWNER);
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
    const dup = await call("POST", "/api/projects", { id: "mike", name: "X", owner: { name: "Me" }, entry: "relearn" });
    expect(dup.status).toBe(409);
    expect((await dup.json()).error.code).toBe("conflict");
  });

  it("returns a project with its policy and counts", async () => {
    const body = await (await call("GET", "/api/projects/mike")).json();
    expect(body.project.id).toBe("mike");
    expect(body.policy.codeAreas).toHaveLength(3);
    expect(body.counts).toEqual({ pending: 2, memory: 2 });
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
    expect(all.items).toHaveLength(3);
    const filtered = await (await call("GET", "/api/queue?status=pending&projectId=mike&kind=area")).json();
    expect(filtered.items.map((i: { id: string }) => i.id)).toEqual(["q-area"]);
    expect(lastCall("listQueue")!.args[0]).toEqual({ status: "pending", projectId: "mike", kind: "area" });
  });

  it("treats empty query values as absent and rejects unknown ones", async () => {
    expect((await call("GET", "/api/queue?status=&projectId=&kind=")).status).toBe(200);
    expect(lastCall("listQueue")!.args[0]).toEqual({});
    const res = await call("GET", "/api/queue?status=maybe");
    expect(res.status).toBe(400);
  });

  it("returns one item with the owner's permission", async () => {
    const body = await (await call("GET", "/api/projects/mike/queue/q-area")).json();
    expect(body.item.id).toBe("q-area");
    expect(body.permission.allowed).toBe(true);
    expect(lastCall("canDecide")!.args[2]).toEqual(OWNER);
    expect((await call("GET", "/api/projects/mike/queue/nope")).status).toBe(404);
  });

  it("decides an item as the owner, passing edits through", async () => {
    const res = await call("POST", "/api/projects/mike/queue/q-map/decision", {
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

  it("returns 409 when the item was already decided and 400 for a bad decision", async () => {
    await call("POST", "/api/projects/mike/queue/q-map/decision", { decision: "reject" });
    const again = await call("POST", "/api/projects/mike/queue/q-map/decision", { decision: "accept" });
    expect(again.status).toBe(409);
    const bad = await call("POST", "/api/projects/mike/queue/q-area/decision", { decision: "maybe" });
    expect(bad.status).toBe(400);
  });

  it("maps a forbidden error from the core to 403", async () => {
    core.decideQueueItem = async () => {
      const { ShipyardError } = await import("../src/core/types.js");
      throw new ShipyardError("forbidden", "Not allowed by the policy.");
    };
    const res = await call("POST", "/api/projects/mike/queue/q-area/decision", { decision: "accept" });
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: { code: "forbidden", message: "Not allowed by the policy." } });
  });
});

describe("memory", () => {
  it("lists with filters", async () => {
    const all = await (await call("GET", "/api/projects/mike/memory")).json();
    expect(all.entries).toHaveLength(2);
    const decisions = await (await call("GET", "/api/projects/mike/memory?kind=decision&areaId=billing")).json();
    expect(decisions.entries.map((e: { id: string }) => e.id)).toEqual(["why-stripe"]);
  });

  it("searches with q and still applies the other filters", async () => {
    const found = await (await call("GET", "/api/projects/mike/memory?q=STRIPE")).json();
    expect(found.entries.map((e: { id: string }) => e.id)).toEqual(["why-stripe"]);
    expect(lastCall("searchMemory")!.args).toEqual(["mike", "STRIPE"]);
    const none = await (await call("GET", "/api/projects/mike/memory?q=stripe&kind=system-map")).json();
    expect(none.entries).toEqual([]);
  });

  it("reads one entry, and rejects an unknown kind", async () => {
    const body = await (await call("GET", "/api/projects/mike/memory/decision/why-stripe")).json();
    expect(body.entry.title).toBe("Entry why-stripe");
    expect((await call("GET", "/api/projects/mike/memory/decision/ghost")).status).toBe(404);
    expect((await call("GET", "/api/projects/mike/memory/gossip/x")).status).toBe(400);
    expect((await call("GET", "/api/projects/mike/memory?kind=gossip")).status).toBe(400);
  });
});

describe("jobs", () => {
  it("lists jobs, optionally by project", async () => {
    expect((await (await call("GET", "/api/jobs")).json()).jobs).toHaveLength(2);
    const one = await (await call("GET", "/api/jobs?projectId=mike")).json();
    expect(one.jobs.map((j: { id: string }) => j.id)).toEqual(["job-mike"]);
  });

  it("starts a job with 202 and the owner as actor", async () => {
    const res = await call("POST", "/api/projects/mike/jobs", { type: "relearn-map", budgetUsd: 3 });
    expect(res.status).toBe(202);
    expect((await res.json()).job.budgetUsd).toBe(3);
    const args = lastCall("startJob")!.args;
    expect(args[0]).toEqual({ projectId: "mike", type: "relearn-map", budgetUsd: 3 });
    expect(args[1]).toEqual(OWNER);
  });

  it("validates the job input and maps a conflict", async () => {
    expect((await call("POST", "/api/projects/mike/jobs", { type: "relearn-map", budgetUsd: 0 })).status).toBe(400);
    expect((await call("POST", "/api/projects/mike/jobs", { type: "nope", budgetUsd: 1 })).status).toBe(400);
    await call("POST", "/api/projects/mike/jobs", { type: "relearn-map", budgetUsd: 1 });
    expect((await call("POST", "/api/projects/mike/jobs", { type: "relearn-map", budgetUsd: 1 })).status).toBe(409);
  });

  it("gets and cancels a job", async () => {
    expect((await (await call("GET", "/api/jobs/job-mike")).json()).job.id).toBe("job-mike");
    expect((await call("GET", "/api/jobs/ghost")).status).toBe(404);
    const res = await call("POST", "/api/jobs/job-mike/cancel");
    expect((await res.json()).job.status).toBe("cancelled");
    expect(lastCall("cancelJob")!.args[1]).toEqual(OWNER);
  });
});

describe("activity", () => {
  it("lists with projectId and limit", async () => {
    const body = await (await call("GET", "/api/activity?projectId=mike&limit=5")).json();
    expect(body.activity).toHaveLength(1);
    expect(lastCall("listActivity")!.args[0]).toEqual({ projectId: "mike", limit: 5 });
    expect((await call("GET", "/api/activity?limit=lots")).status).toBe(400);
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

    const route = await web.request("/projects/mike/queue");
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
    expect(body.counts).toEqual({ mike: { pending: 2, memory: 2 }, shipyard: { pending: 1, memory: 1 } });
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
    const body = await (await call("GET", "/api/jobs/job-mike")).json();
    expect(body.job.id).toBe("job-mike");
    expect(body.items).toEqual([
      { id: "q-area", title: "area q-area", kind: "area", status: "pending" },
      { id: "q-map", title: "system-map q-map", kind: "system-map", status: "pending" },
    ]);
    expect((await (await call("GET", "/api/jobs/job-ship")).json()).items).toEqual([]);
  });

  it("updates a memory entry as the owner", async () => {
    const res = await call("PATCH", "/api/projects/mike/memory/decision/why-stripe", { title: "Why Stripe", body: "New body" });
    expect(res.status).toBe(200);
    const { entry } = await res.json();
    expect(entry.title).toBe("Why Stripe");
    expect(entry.acceptance).toMatchObject({ mode: "human-web", edited: true });
    const args = lastCall("updateMemoryEntry")!.args;
    expect(args.slice(0, 4)).toEqual(["mike", "decision", "why-stripe", { title: "Why Stripe", body: "New body" }]);
    expect(args[4]).toEqual(OWNER);
  });

  it("validates a memory update and maps not found", async () => {
    expect((await call("PATCH", "/api/projects/mike/memory/decision/why-stripe", {})).status).toBe(400);
    expect((await call("PATCH", "/api/projects/mike/memory/decision/why-stripe", { title: " " })).status).toBe(400);
    expect((await call("PATCH", "/api/projects/mike/memory/nonsense/why-stripe", { body: "x" })).status).toBe(400);
    expect(lastCall("updateMemoryEntry")).toBeUndefined();
    expect((await call("PATCH", "/api/projects/mike/memory/decision/ghost", { body: "x" })).status).toBe(404);
  });

  it("retires a memory entry with a reason and answers 204", async () => {
    const url = "/api/projects/mike/memory/decision/why-stripe";
    expect((await call("DELETE", url)).status).toBe(400);
    expect((await call("DELETE", url, { reason: "  " })).status).toBe(400);
    expect(lastCall("retireMemoryEntry")).toBeUndefined();

    const res = await call("DELETE", url, { reason: "It was wrong." });
    expect(res.status).toBe(204);
    expect(await res.text()).toBe("");
    const args = lastCall("retireMemoryEntry")!.args;
    expect(args).toEqual(["mike", "decision", "why-stripe", { reason: "It was wrong." }, OWNER]);
    expect(core.memory.some((e) => e.id === "why-stripe")).toBe(false);
    expect((await call("DELETE", url, { reason: "Again." })).status).toBe(404);
    expect((await call("DELETE", "/api/projects/mike/memory/nonsense/x", { reason: "r" })).status).toBe(400);
  });

  it("never lets an agent token update or retire memory", async () => {
    const url = "/api/projects/mike/memory/decision/why-stripe";
    expect((await call("PATCH", url, { body: "x" }, MANAGER_TOKEN)).status).toBe(401);
    expect((await call("DELETE", url, { reason: "r" }, MANAGER_TOKEN)).status).toBe(401);
    expect(core.calls).toHaveLength(0);
  });
});
