import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  MAX_GUIDE_CHARS,
  ShipyardError,
  createCore,
  shutdownCore,
  type Actor,
  type GuidePayload,
  type GuideSource,
  type ShipyardCore,
  type Worker,
} from "../src/core/index.js";
import { textDiff } from "../src/core/core.js";
import { createApp } from "../src/server/app.js";
import { MANAGER_TOKEN, TOKENS } from "./server.stub.js";

/**
 * Guides in the core, over a real yard. GitHub is a test double: nothing here touches the network.
 */

const owner: Actor = { kind: "human", id: "owner", via: "web" };
const ownerOverMcp: Actor = { kind: "human", id: "owner", via: "mcp" };
const agent: Actor = { kind: "agent", id: "local-agent", via: "mcp" };
const system: Actor = { kind: "system", id: "pipeline", via: "job" };

const A = "a".repeat(40);
const B = "b".repeat(40);
const REPO = "acme/skills";
const FILE = "small/SKILL.md";
const V1 = "---\nname: small-steps\ndescription: Work in small steps.\n---\n\n# Small steps\n\nMake one change at a time.\n";
const V2 = "---\nname: small-steps\ndescription: Work in small steps.\n---\n\n# Small steps\n\nMake one change at a time.\nRun the tests after each.\n";

const fakeWorker: Worker = {
  name: "fake",
  async run() {
    return { output: {}, costUsd: 0, stoppedForBudget: false };
  },
};

/** GitHub as a map from `repo:path@commit` to text. Records every call. */
class FakeGuideSource implements GuideSource {
  calls: string[] = [];
  files = new Map<string, string>();
  latest = new Map<string, string>();
  unreadable = new Set<string>();
  licence: string | undefined = "MIT";

  put(repo: string, file: string, commit: string, text: string): void {
    this.files.set(`${repo}:${file}@${commit}`, text);
    this.latest.set(`${repo}:${file}`, commit);
  }

  async getFile(repo: string, file: string, commit: string): Promise<{ text: string; commit: string; licence?: string }> {
    this.calls.push(`getFile ${repo} ${file} ${commit}`);
    if (this.unreadable.has(repo)) throw new Error("HTTP 404: Not Found (https://api.github.com/repos/acme/secret)");
    const text = this.files.get(`${repo}:${file}@${commit}`);
    if (text === undefined) throw new ShipyardError("not_found", "Not Found");
    return { text, commit, ...(this.licence ? { licence: this.licence } : {}) };
  }

  async latestCommit(repo: string, file: string): Promise<string> {
    this.calls.push(`latestCommit ${repo} ${file}`);
    if (this.unreadable.has(repo)) throw new Error("HTTP 404: Not Found (https://api.github.com/repos/acme/secret)");
    const commit = this.latest.get(`${repo}:${file}`);
    if (!commit) throw new ShipyardError("not_found", "Not Found");
    return commit;
  }
}

let yardPath: string;
let source: FakeGuideSource;
let core: ShipyardCore;

async function expectCode(promise: Promise<unknown>, code: string): Promise<ShipyardError> {
  const error = await promise.then(
    () => undefined,
    (caught: unknown) => caught,
  );
  expect(error).toBeInstanceOf(ShipyardError);
  expect((error as ShipyardError).code).toBe(code);
  return error as ShipyardError;
}

/** Adds and accepts a guide as the owner. Returns its id. */
async function acceptedGuide(role: "build" | "review" = "build", file = FILE): Promise<string> {
  const item = await core.addGuide({ repo: REPO, path: file, role }, owner);
  await core.decideGuideItem(item.id, { decision: "accept" }, owner);
  return (item.payload as GuidePayload).guideId;
}

beforeEach(async () => {
  yardPath = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "shipyard-yard-")), "yard");
  source = new FakeGuideSource();
  source.put(REPO, FILE, A, V1);
  core = await createCore({ yardPath, worker: fakeWorker, handlers: [], guideSource: source });
  await core.createProject({ id: "ship", name: "Ship", owner: { name: "F" }, entry: "shape" }, owner);
  await core.createProject({ id: "dock", name: "Dock", owner: { name: "F" }, entry: "shape" }, owner);
});

afterEach(async () => {
  await shutdownCore(core);
  fs.rmSync(path.dirname(yardPath), { recursive: true, force: true });
});

describe("adding a guide", () => {
  it("creates a pending guide item with the full text, and no guide until the owner accepts it", async () => {
    const item = await core.addGuide({ repo: REPO, path: FILE, role: "build" }, owner);
    expect(item).toMatchObject({ kind: "guide", status: "pending", projectId: "", tier: 3 });
    expect(item.body).toBe(V1.trimEnd());
    const payload = item.payload as GuidePayload;
    expect(payload).toMatchObject({ action: "add", guideId: "small-steps", repo: REPO, path: FILE, role: "build", commit: A, licence: "MIT" });
    expect(payload.text).toBe(V1.trimEnd());
    expect(item.evidence).toEqual([`https://github.com/${REPO}/blob/${A}/small/SKILL.md`]);

    // Nothing is a guide yet, and the item is not in any project's queue.
    expect(await core.listGuides()).toEqual([]);
    expect(await core.listQueue({ status: "pending" })).toEqual([]);
    expect((await core.listGuideItems({ status: "pending" })).map((i) => i.id)).toEqual([item.id]);
    expect((await core.getGuideItem(item.id)).body).toBe(V1.trimEnd());

    await core.decideGuideItem(item.id, { decision: "accept", note: "Read it all." }, owner);
    const [guide] = await core.listGuides();
    expect(guide).toMatchObject({ id: "small-steps", title: "small-steps", repo: REPO, path: FILE, commit: A, role: "build", licence: "MIT" });
    expect(guide!.text).toBe(V1.trimEnd());
    expect(guide!.versions).toEqual([{ commit: A, acceptedBy: owner, acceptedAt: expect.any(String), itemId: item.id }]);
    expect(fs.existsSync(path.join(yardPath, "guides", "small-steps.md"))).toBe(true);
    expect(await core.getGuideItem(item.id)).toMatchObject({ status: "accepted", decision: { mode: "human-web", note: "Read it all." } });
  });

  it("keeps nothing when the owner rejects the item", async () => {
    const item = await core.addGuide({ repo: REPO, path: FILE, role: "build" }, owner);
    await core.decideGuideItem(item.id, { decision: "reject" }, owner);
    expect(await core.listGuides()).toEqual([]);
    expect((await core.getGuideItem(item.id)).status).toBe("rejected");
    await expectCode(core.decideGuideItem(item.id, { decision: "accept" }, owner), "conflict");
  });

  it("pins the commit the owner gives instead of the latest one", async () => {
    source.put(REPO, FILE, B, V2);
    const item = await core.addGuide({ repo: REPO, path: FILE, role: "review", commit: A }, owner);
    expect(item.payload).toMatchObject({ commit: A, role: "review" });
    expect(source.calls).toEqual([`getFile ${REPO} ${FILE} ${A}`]);
  });

  it("refuses the same file for the same role twice, while waiting and once accepted", async () => {
    const item = await core.addGuide({ repo: REPO, path: FILE, role: "build" }, owner);
    await expectCode(core.addGuide({ repo: REPO, path: FILE, role: "build" }, owner), "conflict");
    await core.decideGuideItem(item.id, { decision: "accept" }, owner);
    expect((await expectCode(core.addGuide({ repo: REPO, path: FILE, role: "build" }, owner), "conflict")).message).toMatch(/Check it for an update/);
    // The same file for the other role is a separate guide, with its own id.
    const review = await core.addGuide({ repo: REPO, path: FILE, role: "review" }, owner);
    expect((review.payload as GuidePayload).guideId).toBe("small-steps-2");
  });

  it("fails with a distinct message for a file that is too large, missing, or in a repository that cannot be read", async () => {
    source.put(REPO, "big.md", A, "x".repeat(MAX_GUIDE_CHARS + 1));
    const large = await expectCode(core.addGuide({ repo: REPO, path: "big.md", role: "build" }, owner), "invalid");
    expect(large.message).toMatch(/too large/);
    expect(large.message).toContain("20,001 characters");
    expect(large.message).toContain("20,000");

    const missing = await expectCode(core.addGuide({ repo: REPO, path: "nope.md", role: "build" }, owner), "not_found");
    expect(missing.message).toMatch(/No file nope\.md/);
    const missingAt = await expectCode(core.addGuide({ repo: REPO, path: "nope.md", role: "build", commit: A }, owner), "not_found");
    expect(missingAt.message).toContain(`at commit ${A}`);

    source.unreadable.add("acme/secret");
    const unreadable = await expectCode(core.addGuide({ repo: "acme/secret", path: FILE, role: "build" }, owner), "conflict");
    expect(unreadable.message).toMatch(/cannot be read/);
    expect(unreadable.message).toMatch(/public GitHub repository/);

    expect(new Set([large.message, missing.message, unreadable.message]).size).toBe(3);
    expect(await core.listGuideItems()).toEqual([]);
  });

  it("accepts a file of exactly the limit", async () => {
    source.put(REPO, "edge.md", A, "y".repeat(MAX_GUIDE_CHARS));
    const item = await core.addGuide({ repo: REPO, path: "edge.md", role: "build" }, owner);
    expect((item.payload as GuidePayload).text).toHaveLength(MAX_GUIDE_CHARS);
  });

  it("refuses bad input before reading GitHub", async () => {
    await expectCode(core.addGuide({ repo: "not a repo", path: FILE, role: "build" }, owner), "invalid");
    await expectCode(core.addGuide({ repo: REPO, path: "../etc/passwd", role: "build" }, owner), "invalid");
    await expectCode(core.addGuide({ repo: REPO, path: FILE, role: "deploy" as never }, owner), "invalid");
    await expectCode(core.addGuide({ repo: REPO, path: FILE, role: "build", commit: "main" }, owner), "invalid");
    expect(source.calls).toEqual([]);
  });
});

describe("who may change guides", () => {
  it("refuses agents, the system and the owner outside the web app on every guide action", async () => {
    const id = await acceptedGuide();
    source.put(REPO, FILE, B, V2);
    const { item } = await core.checkGuideUpdate(id, owner);
    source.calls = [];
    for (const actor of [agent, system, ownerOverMcp]) {
      await expectCode(core.addGuide({ repo: REPO, path: "other.md", role: "build" }, actor), "forbidden");
      await expectCode(core.checkGuideUpdate(id, actor), "forbidden");
      await expectCode(core.decideGuideItem(item!.id, { decision: "accept" }, actor), "forbidden");
      await expectCode(core.decideGuideItem(item!.id, { decision: "reject" }, actor), "forbidden");
      await expectCode(core.removeGuide(id, actor), "forbidden");
      await expectCode(core.setProjectGuides("ship", { build: [id] }, actor), "forbidden");
    }
    expect(source.calls).toEqual([]);
    expect((await core.getGuideItem(item!.id)).status).toBe("pending");
    expect((await core.getGuide(id)).commit).toBe(A);
    expect((await core.getProject("ship")).guides).toBeUndefined();
  });

  it("does not let a guide item be proposed or decided through the project queue", async () => {
    const item = await core.addGuide({ repo: REPO, path: FILE, role: "build" }, owner);
    await expectCode(core.propose("ship", { kind: "guide", title: "T", body: "B" }, agent), "forbidden");
    await expectCode(core.decideQueueItem("ship", item.id, { decision: "accept" }, agent), "not_found");
    await expectCode(core.decideQueueItem("ship", item.id, { decision: "accept" }, owner), "not_found");
    expect((await core.getGuideItem(item.id)).status).toBe("pending");
    expect(await core.listGuides()).toEqual([]);
  });

  it("refuses an agent deciding a guide item over MCP, and offers no guide tool", async () => {
    const item = await core.addGuide({ repo: REPO, path: FILE, role: "build" }, owner);
    const app = createApp({ core, tokens: TOKENS });
    const transport = new StreamableHTTPClientTransport(new URL("http://shipyard.test/mcp"), {
      requestInit: { headers: { authorization: `Bearer ${MANAGER_TOKEN}` } },
      fetch: (input, init) => Promise.resolve(app.request(input as string | URL | Request, init as RequestInit)),
    });
    const client = new Client({ name: "test-client", version: "0.0.0" });
    await client.connect(transport);
    try {
      const { tools } = await client.listTools();
      expect(tools.filter((tool) => /guide/i.test(tool.name))).toEqual([]);
      for (const projectId of ["ship", ""]) {
        const result = await client
          .callTool({ name: "decide_queue_item", arguments: { projectId, itemId: item.id, decision: "accept" } })
          .catch((error: Error) => ({ isError: true, content: [{ type: "text", text: error.message }] }));
        expect(result.isError).toBe(true);
      }
    } finally {
      await client.close().catch(() => undefined);
    }
    expect((await core.getGuideItem(item.id)).status).toBe("pending");
    expect(await core.listGuides()).toEqual([]);
  });

  it("reads nothing from GitHub when the core starts", async () => {
    await acceptedGuide();
    source.calls = [];
    await shutdownCore(core);
    core = await createCore({ yardPath, worker: fakeWorker, handlers: [], guideSource: source });
    expect((await core.listGuides()).map((g) => g.id)).toEqual(["small-steps"]);
    expect(source.calls).toEqual([]);
  });

  it("refuses to fetch when the shipyard has no guide source", async () => {
    await shutdownCore(core);
    core = await createCore({ yardPath, worker: fakeWorker, handlers: [] });
    await expectCode(core.addGuide({ repo: REPO, path: FILE, role: "build" }, owner), "invalid");
  });
});

describe("checking a guide for an update", () => {
  it("creates no item and says nothing changed when there is no newer commit", async () => {
    const id = await acceptedGuide();
    const result = await core.checkGuideUpdate(id, owner);
    expect(result.item).toBeUndefined();
    expect(result.message).toMatch(/Nothing changed/);
    expect(result.message).toMatch(/No item was created/);
    expect(await core.listGuideItems({ status: "pending" })).toEqual([]);
  });

  it("creates a guide item showing a diff and both commits when there is a newer commit", async () => {
    const id = await acceptedGuide();
    source.put(REPO, FILE, B, V2);
    const { item, message } = await core.checkGuideUpdate(id, owner);
    expect(message).toContain("bbbbbbb");
    expect(item).toMatchObject({ kind: "guide", status: "pending", projectId: "" });
    const payload = item!.payload as GuidePayload;
    expect(payload).toMatchObject({ action: "update", guideId: id, commit: B, previousCommit: A });
    expect(payload.diff).toContain("+Run the tests after each.");
    expect(payload.diff).toContain(" Make one change at a time.");
    expect(item!.body).toContain(A);
    expect(item!.body).toContain(B);
    expect(item!.body).toContain("+Run the tests after each.");

    // Asking again returns the same waiting item instead of a second one.
    const again = await core.checkGuideUpdate(id, owner);
    expect(again.item!.id).toBe(item!.id);
    expect(await core.listGuideItems({ status: "pending" })).toHaveLength(1);

    // The guide stays pinned to A until the owner accepts.
    expect((await core.getGuide(id)).commit).toBe(A);
    await core.decideGuideItem(item!.id, { decision: "accept" }, owner);
    const guide = await core.getGuide(id);
    expect(guide).toMatchObject({ commit: B, text: V2.trimEnd() });
    expect(guide.versions.map((v) => v.commit)).toEqual([A, B]);
    expect((await core.checkGuideUpdate(id, owner)).item).toBeUndefined();
  });

  it("refuses to accept an update made for a commit the guide is no longer pinned to", async () => {
    const id = await acceptedGuide();
    source.put(REPO, FILE, B, V2);
    const first = (await core.checkGuideUpdate(id, owner)).item!;
    const C = "c".repeat(40);
    source.put(REPO, FILE, C, `${V2}More.\n`);
    const second = (await core.checkGuideUpdate(id, owner)).item!;
    await core.decideGuideItem(second.id, { decision: "accept" }, owner);
    await expectCode(core.decideGuideItem(first.id, { decision: "accept" }, owner), "conflict");
    expect((await core.getGuide(id)).commit).toBe(C);
  });
});

describe("a project's guides", () => {
  it("turns guides on per role, in order, and checks the ids and roles", async () => {
    const build = await acceptedGuide("build");
    source.put(REPO, "review/SKILL.md", A, "# Careful review\n\nRead every line.\n");
    const review = await acceptedGuide("review", "review/SKILL.md");

    const project = await core.setProjectGuides("ship", { build: [build], review: [review] }, owner);
    expect(project.guides).toEqual({ build: [build], review: [review] });
    expect((await core.getProject("ship")).guides).toEqual({ build: [build], review: [review] });

    await expectCode(core.setProjectGuides("ship", { build: ["ghost"] }, owner), "invalid");
    await expectCode(core.setProjectGuides("ship", { build: [review] }, owner), "invalid");
    await expectCode(core.setProjectGuides("ship", { build: [build, build] }, owner), "invalid");
    await expectCode(core.setProjectGuides("ship", { deploy: [build] } as never, owner), "invalid");
    await expectCode(core.setProjectGuides("ghost", { build: [build] }, owner), "not_found");

    // Replacing the setting: a role left out means none.
    expect((await core.setProjectGuides("ship", { review: [review] }, owner)).guides).toEqual({ review: [review] });
    expect((await core.setProjectGuides("ship", {}, owner)).guides).toBeUndefined();
  });

  it("removing a guide deletes it from every project's guide list", async () => {
    const build = await acceptedGuide("build");
    source.put(REPO, "other.md", A, "# Other\n\nAnother build guide.\n");
    const other = await acceptedGuide("build", "other.md");
    await core.setProjectGuides("ship", { build: [build, other] }, owner);
    await core.setProjectGuides("dock", { build: [build] }, owner);

    await core.removeGuide(build, owner);
    expect((await core.listGuides()).map((g) => g.id)).toEqual([other]);
    expect((await core.getProject("ship")).guides).toEqual({ build: [other] });
    expect((await core.getProject("dock")).guides).toBeUndefined();
    expect(fs.existsSync(path.join(yardPath, "guides", `${build}.md`))).toBe(false);
    await expectCode(core.getGuide(build), "not_found");
    await expectCode(core.removeGuide(build, owner), "not_found");

    const activity = await core.listActivity({ limit: 10 });
    expect(activity.map((a) => a.action)).toContain("guide.removed");
  });
});

describe("textDiff", () => {
  it("writes a unified diff with the unchanged lines around the change", () => {
    const diff = textDiff("a.md", "one\ntwo\nthree", "one\n2\nthree\nfour");
    expect(diff.split("\n")).toEqual([
      "diff --git a/a.md b/a.md",
      "--- a/a.md",
      "+++ b/a.md",
      "@@ -1,3 +1,4 @@",
      " one",
      "-two",
      "+2",
      " three",
      "+four",
    ]);
  });
});
