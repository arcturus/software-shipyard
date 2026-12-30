import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  NoAttachError,
  PROOF_LIMITS,
  createCore,
  shutdownCore,
  proofByCriterion,
  type Actor,
  type ChangeHost,
  type CheckResult,
  type Job,
  type JobContext,
  type JobHandler,
  type ProofInput,
  type PullRequestRef,
  type ReviewInput,
  type ShipyardCore,
  type StagedProof,
  type Tier,
  type WorkChange,
  type Worker,
} from "../src/core/index.js";
import { NO_PROOF_SANDBOX, NO_PROOF_SOCKETS, PROOF_SECRETS_SENTENCE, pullRequestBody } from "../src/core/core.js";

const owner: Actor = { kind: "human", id: "owner", via: "web" };
const agent: Actor = { kind: "agent", id: "local-agent", via: "mcp" };
const fakeWorker: Worker = { name: "fake", run: async () => ({ output: {}, costUsd: 0, stoppedForBudget: false }) };
const passed: CheckResult[] = [{ command: "npm test", ok: true, exitCode: 0, durationMs: 5, outputTail: "ok" }];
const CRITERIA = ["The page greets", "The greeting is blue"];
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
const pass: ReviewInput = { summary: "Fine.", findings: [], criteria: CRITERIA.map((criterion) => ({ criterion, met: true, evidence: "src" })) };
const fail: ReviewInput = { summary: "No.", findings: [{ severity: "blocking", title: "Wrong", detail: "No." }], criteria: pass.criteria };

let yardPath: string;
let repoPath: string;
let core: ShipyardCore;
/** What the building or revising agent does in its proof folder, and the proof it hands over. */
let prove: (dir: string | undefined) => { proof?: ProofInput[]; proofNote?: string };
let reviewOf: () => ReviewInput;
let staged: StagedProof[] | undefined;
let checksRun: CheckResult[];
const submittedBy: Record<string, WorkChange> = {};
/** Called by the build job before it commits, and the secrets each job type was given. */
let during: (ctx: JobContext) => void;
const secretsOf: Record<string, JobContext["secrets"]> = {};

const wid = (ctx: JobContext): string => String(ctx.job.params?.workItemId);
const handlers: JobHandler[] = [
  {
    type: "build",
    run: async (ctx) => {
      secretsOf.build = ctx.secrets;
      const workspace = await ctx.openWorkspace(wid(ctx));
      during(ctx);
      fs.writeFileSync(path.join(workspace.path, "docs", `${wid(ctx)}.md`), "hello\n");
      await ctx.commitWorkspace(wid(ctx), "Build");
      submittedBy[ctx.job.id] = await ctx.submitChange(wid(ctx), { account: "Done.", checks: checksRun, ...prove(ctx.proofDir) });
      return { summary: "built" };
    },
  },
  {
    type: "review",
    run: async (ctx) => {
      secretsOf.review = ctx.secrets;
      await ctx.getWorkspace(wid(ctx));
      staged = await ctx.stageProof?.(wid(ctx));
      await ctx.recordReview(wid(ctx), reviewOf());
      return { summary: "reviewed" };
    },
  },
  {
    type: "revise",
    run: async (ctx) => {
      const workspace = await ctx.getWorkspace(wid(ctx), { reset: true });
      fs.appendFileSync(path.join(workspace.path, "docs", `${wid(ctx)}.md`), "again\n");
      await ctx.commitWorkspace(wid(ctx), "Revise");
      submittedBy[ctx.job.id] = await ctx.submitChange(wid(ctx), { account: "Revised.", checks: passed, ...prove(ctx.proofDir) });
      return { summary: "revised" };
    },
  },
  {
    type: "open-pr",
    usesWorker: false,
    run: async (ctx) => {
      await ctx.openPullRequest(wid(ctx));
      return { summary: "opened" };
    },
  },
  { type: "merge", usesWorker: false, run: async (ctx) => ({ summary: String((await ctx.finalizeChange(wid(ctx))).merged) }) },
];

function git(args: string[], cwd = repoPath): string {
  return execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@localhost", "-c", "commit.gpgsign=false", ...args], { cwd, stdio: ["ignore", "pipe", "pipe"] })
    .toString()
    .trim();
}

async function waitForJob(jobId: string): Promise<Job> {
  for (let i = 0; i < 1000; i++) {
    const job = await core.getJob(jobId);
    if (!["queued", "running"].includes(job.status)) return job;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("job did not finish");
}

async function settle(): Promise<void> {
  for (let i = 0; i < 1000; i++) {
    if (!(await core.listJobs({ projectId: "ship" })).some((job) => ["queued", "running"].includes(job.status))) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("the chain did not settle");
}

async function area(id: string, paths: string[], tier: Tier): Promise<void> {
  const item = await core.propose("ship", { kind: "area", title: id, body: "", payload: { id, name: id, paths, description: id } }, agent);
  await core.decideQueueItem("ship", item.id, { decision: "accept" }, owner);
  const change = await core.propose("ship", { kind: "tier", title: id, body: "", payload: { target: { type: "code", areaId: id }, from: 0, to: tier } }, agent);
  await core.decideQueueItem("ship", change.id, { decision: "accept" }, owner);
}

async function readyWork(): Promise<string> {
  const work = await core.createWorkItem("ship", { title: "Greet", intent: "Say hello" }, owner);
  const spec = await core.propose(
    "ship",
    {
      kind: "spec",
      title: "Spec",
      body: "Greet.",
      payload: { workItemId: work.id, acceptanceCriteria: CRITERIA, areaIds: ["docs"], tier: 1, openQuestions: [], outOfScope: [], memoryRefs: [] },
    },
    agent,
  );
  await core.decideQueueItem("ship", spec.id, { decision: "accept" }, owner);
  return work.id;
}

/** Builds the work item and lets the chain run; returns the build job and the change. */
async function build(workItemId: string): Promise<{ job: Job; change: WorkChange }> {
  const started = await core.startJob({ projectId: "ship", type: "build", budgetUsd: 1, params: { workItemId } }, owner);
  const job = await waitForJob(started.id);
  await settle();
  return { job: await core.getJob(job.id), change: (await core.getWorkItem("ship", workItemId)).change! };
}

const sockets = (localSockets: boolean, enabled = true) =>
  core.updateProject("ship", { sandbox: { enabled, allowedDomains: [], localSockets } }, owner);

beforeEach(async () => {
  yardPath = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "shipyard-yard-")), "yard");
  repoPath = fs.mkdtempSync(path.join(os.tmpdir(), "shipyard-repo-"));
  git(["init", "-q", "-b", "main"]);
  fs.mkdirSync(path.join(repoPath, "docs"));
  fs.writeFileSync(path.join(repoPath, "docs", "readme.md"), "# Readme\n");
  git(["add", "-A"]);
  git(["commit", "-q", "-m", "first"]);
  prove = () => ({});
  during = () => undefined;
  reviewOf = () => pass;
  staged = undefined;
  checksRun = passed;
  core = await createCore({ yardPath, worker: fakeWorker, handlers });
  await core.createProject({ id: "ship", name: "Ship", owner: { name: "F" }, entry: "relearn", repo: { path: repoPath }, mode: { access: "act" } }, owner);
  await core.updateProject("ship", { build: { setup: [], checks: ["npm test"] } }, owner);
  await area("docs", ["docs"], 1);
  await sockets(true);
});

afterEach(async () => {
  await shutdownCore(core);
  fs.rmSync(path.dirname(yardPath), { recursive: true, force: true });
  fs.rmSync(repoPath, { recursive: true, force: true });
});

describe("proof of work", () => {
  it("keeps the listed screenshots with their job, commit, criterion, caption, address and window, grouped by criterion", async () => {
    let folder: string | undefined;
    prove = (dir) => {
      folder ??= dir;
      fs.writeFileSync(path.join(dir!, "home.png"), PNG);
      fs.writeFileSync(path.join(dir!, "wide.png"), PNG);
      return {
        proof: [
          { file: "home.png", criterion: 1, caption: "The page says hello.", url: "http://127.0.0.1:4173/", viewport: "1280x800" },
          { file: "wide.png", criterion: 1, caption: "The same, wide.", url: "http://127.0.0.1:4173/", viewport: "1920x1080" },
        ],
      };
    };
    reviewOf = () => fail; // stop before the merge, so the change stays open
    const workItemId = await readyWork();
    const { job, change } = await build(workItemId);
    expect(job.status).toBe("succeeded");
    expect(folder).toBe(`/tmp/shipyard-proof/${job.id}`);
    // The folder is removed with the job.
    expect(fs.existsSync(folder!)).toBe(false);

    const set = change.proofs![0]!;
    expect(set).toMatchObject({ jobId: job.id, commit: submittedBy[job.id]!.headCommit });
    expect(set.shots).toEqual([
      { file: "01.png", type: "image/png", criterion: 1, caption: "The page says hello.", url: "http://127.0.0.1:4173/", viewport: "1280x800" },
      { file: "02.png", type: "image/png", criterion: 1, caption: "The same, wide.", url: "http://127.0.0.1:4173/", viewport: "1920x1080" },
    ]);
    const grouped = proofByCriterion(CRITERIA, change.proofs!.at(-1));
    expect(grouped.map((group) => [group.criterion, group.shots.map((shot) => shot.caption)])).toEqual([
      ["The page greets", ["The page says hello.", "The same, wide."]],
      ["The greeting is blue", []],
    ]);
    const image = await core.getProofImage("ship", workItemId, job.id, "01.png");
    expect(image.type).toBe("image/png");
    expect(Buffer.from(image.data)).toEqual(PNG);
    await expect(core.getProofImage("ship", workItemId, job.id, "../change.yaml")).rejects.toMatchObject({ code: "not_found" });

    // Kept under the ignored .state folder: never in the yard's history.
    expect(fs.existsSync(path.join(yardPath, ".state", "proof", "ship", workItemId, job.id, "01.png"))).toBe(true);
    expect(git(["ls-files"], yardPath)).not.toMatch(/proof|\.png/);
    expect(git(["status", "--porcelain"], yardPath)).not.toMatch(/\.png/);
    // The reviewer was given copies of the head commit's screenshots.
    expect(staged!.map((shot) => [shot.criterion, shot.caption])).toEqual([
      [1, "The page says hello."],
      [1, "The same, wide."],
    ]);
  });

  it("skips oversize, other-type, missing, outside-folder and thirteenth files with a reason, and the job still submits", async () => {
    const outside = path.join(os.tmpdir(), `shipyard-outside-${process.pid}.png`);
    fs.writeFileSync(outside, PNG);
    prove = (dir) => {
      const proof: ProofInput[] = [];
      const add = (file: string, criterion = 1) => proof.push({ file, criterion, caption: file, url: "http://127.0.0.1/", viewport: "800x600" });
      fs.writeFileSync(path.join(dir!, "big.png"), Buffer.concat([PNG, Buffer.alloc(PROOF_LIMITS.bytes)]));
      add("big.png");
      fs.writeFileSync(path.join(dir!, "anim.gif"), Buffer.from("GIF89a....."));
      add("anim.gif");
      fs.writeFileSync(path.join(dir!, "fake.png"), "not an image");
      add("fake.png");
      add("gone.png");
      add("../escape.png");
      add(outside);
      fs.symlinkSync(outside, path.join(dir!, "link.png"));
      add("link.png");
      fs.writeFileSync(path.join(dir!, "ok.png"), PNG);
      add("ok.png", 9);
      for (let i = 1; i <= 13; i++) {
        fs.writeFileSync(path.join(dir!, `s${i}.png`), PNG);
        add(`s${i}.png`, 2);
      }
      return { proof };
    };
    const workItemId = await readyWork();
    const { job, change } = await build(workItemId);
    fs.rmSync(outside, { force: true });
    expect(job.status).toBe("succeeded");
    const set = change.proofs![0]!;
    expect(set.shots).toHaveLength(12);
    const reasons = Object.fromEntries(set.skipped!.map((entry) => [entry.file, entry.reason]));
    expect(reasons["big.png"]).toMatch(/over the limit of 2 MB/);
    expect(reasons["anim.gif"]).toMatch(/not a PNG, JPEG or WebP/);
    expect(reasons["fake.png"]).toMatch(/not a PNG, JPEG or WebP/);
    expect(reasons["gone.png"]).toMatch(/missing/);
    expect(reasons["../escape.png"]).toMatch(/outside the proof folder/);
    expect(reasons[outside]).toMatch(/outside the proof folder/);
    expect(reasons["link.png"]).toMatch(/outside the proof folder/);
    expect(reasons["ok.png"]).toMatch(/no acceptance criterion/);
    expect(reasons["s13.png"]).toMatch(/already has 12 screenshots/);
    expect(set.skipped).toHaveLength(9);
    // Each skipped file is in the job's log, with the reason.
    const log = job.log.map((line) => line.message).join("\n");
    expect(log).toContain('Skipped the screenshot "s13.png": the job already has 12 screenshots');
    expect(log).toContain('Skipped the screenshot "big.png": it is over the limit of 2 MB');
  });

  it("records the agent's note when it lists none, and the shipyard's own reason when the sandbox or local sockets are off", async () => {
    prove = () => ({ proof: [], proofNote: "The change has nothing to see in a browser." });
    const first = await build(await readyWork());
    expect(first.change.proofs![0]).toMatchObject({ shots: [], note: "The change has nothing to see in a browser.", noteBy: "agent" });

    let given: string | undefined = "unset";
    prove = (dir) => {
      given = dir;
      return { proof: [{ file: "x.png", criterion: 1, caption: "x", url: "", viewport: "" }] };
    };
    await sockets(false);
    const noSockets = await build(await readyWork());
    expect(given).toBeUndefined();
    expect(noSockets.change.proofs![0]).toMatchObject({ shots: [], note: NO_PROOF_SOCKETS, noteBy: "shipyard" });

    await sockets(false, false);
    const noSandbox = await build(await readyWork());
    expect(noSandbox.change.proofs![0]).toMatchObject({ shots: [], note: NO_PROOF_SANDBOX, noteBy: "shipyard" });
  });

  it("shows the revise job's screenshots after a revision, and keeps the build job's reachable by its job id", async () => {
    prove = (dir) => {
      fs.writeFileSync(path.join(dir!, "a.png"), PNG);
      return { proof: [{ file: "a.png", criterion: 2, caption: `Taken in ${path.basename(dir!)}.`, url: "http://127.0.0.1/", viewport: "800x600" }] };
    };
    let round = 0;
    reviewOf = () => (++round === 1 ? fail : pass);
    const workItemId = await readyWork();
    const { job, change } = await build(workItemId);
    const revise = (await core.listJobs({ projectId: "ship" })).find((entry) => entry.type === "revise")!;
    expect(revise.status).toBe("succeeded");
    expect(change.proofs!.map((set) => set.jobId)).toEqual([job.id, revise.id]);
    const latest = change.proofs!.at(-1)!;
    expect(latest.shots[0]!.caption).toBe(`Taken in ${revise.id}.`);
    expect(latest.commit).toBe(submittedBy[revise.id]!.headCommit);
    expect(change.proofs![0]!.commit).not.toBe(latest.commit);
    expect(Buffer.from((await core.getProofImage("ship", workItemId, job.id, "01.png")).data)).toEqual(PNG);
    expect(Buffer.from((await core.getProofImage("ship", workItemId, revise.id, "01.png")).data)).toEqual(PNG);
  });

  it("gives the same tier and tier reasons with and without screenshots", async () => {
    // No check ran: a tier 1 change waits for that reason, with or without screenshots.
    checksRun = [];
    reviewOf = () => fail;
    prove = () => ({ proof: [], proofNote: "Nothing to see." });
    const without = await build(await readyWork());
    prove = (dir) => {
      fs.writeFileSync(path.join(dir!, "a.png"), PNG);
      return { proof: [{ file: "a.png", criterion: 1, caption: "Hello.", url: "http://127.0.0.1/", viewport: "800x600" }] };
    };
    const withProof = await build(await readyWork());
    expect(withProof.change.proofs![0]!.shots).toHaveLength(1);
    const a = submittedBy[without.job.id]!;
    const b = submittedBy[withProof.job.id]!;
    expect(b.tier).toBe(a.tier);
    expect(b.tierReasons).toEqual(a.tierReasons);
    expect(a.tierReasons?.map((reason) => reason.code)).toEqual(["checks"]);
  });
});

describe("project secrets", () => {
  const VALUE = "s3cr3t-value-123";
  const add = (name: string, value = VALUE, actor: Actor = owner) => core.setSecret("ship", { name, value }, actor);
  const refused = async (promise: Promise<unknown>, pattern: RegExp) => {
    const error = await promise.then(() => undefined, (caught: unknown) => caught);
    expect((error as Error).message).toMatch(pattern);
    expect((error as Error).message).not.toContain(VALUE);
  };

  it("keeps the value in .state/secrets.json (mode 0600) and shows only names and dates; history has the name only", async () => {
    const added = await add("COOKIDOO_PASSWORD");
    expect(added).toEqual({ name: "COOKIDOO_PASSWORD", setAt: expect.any(String) });
    await core.setSecret("ship", { name: "COOKIDOO_PASSWORD", value: "another-value-456", replace: true }, owner);
    await add("API_KEY_TEST");
    await core.removeSecret("ship", "API_KEY_TEST", owner);

    const listed = await core.listSecrets("ship", owner);
    expect(listed).toEqual([{ name: "COOKIDOO_PASSWORD", setAt: expect.any(String) }]);
    expect(JSON.stringify(await core.getProject("ship"))).not.toContain("another-value-456");

    const file = path.join(yardPath, ".state", "secrets.json");
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    expect(JSON.parse(fs.readFileSync(file, "utf8")).ship[0]).toMatchObject({ name: "COOKIDOO_PASSWORD", value: "another-value-456" });

    const actions = (await core.listActivity({ projectId: "ship" })).filter((entry) => entry.action.startsWith("project.secret-"));
    expect(actions.map((entry) => `${entry.action} ${entry.detail}`).sort()).toEqual([
      "project.secret-added API_KEY_TEST",
      "project.secret-added COOKIDOO_PASSWORD",
      "project.secret-removed API_KEY_TEST",
      "project.secret-replaced COOKIDOO_PASSWORD",
    ]);
    const history = execFileSync("git", ["log", "-p", "--all"], { cwd: yardPath }).toString();
    expect(history).toContain("project.secret-replaced ship COOKIDOO_PASSWORD");
    expect(history).not.toContain(VALUE);
    expect(history).not.toContain("another-value-456");
    expect(execFileSync("git", ["ls-files"], { cwd: yardPath }).toString()).not.toContain("secrets.json");
  });

  it("refuses an agent, a bad or reserved name, a name in use, a short or long value, a 21st secret and a project without the sandbox", async () => {
    await refused(add("TEST_KEY", VALUE, agent), /Only the owner/);
    await refused(core.listSecrets("ship", agent), /Only the owner/);
    await refused(add("lower_case"), /environment variable name/);
    await refused(add("1ST"), /environment variable name/);
    await refused(add("GITHUB_TOKEN"), /uses for itself/);
    await refused(add("SHIPYARD_X"), /uses for itself/);
    await refused(add("PATH"), /uses for itself/);
    await refused(add("SSH_AUTH_SOCK"), /uses for itself/);
    await refused(add("SHORT", "1234567"), /8 to 8192 characters/);
    await refused(add("LONG", "x".repeat(8193)), /8 to 8192 characters/);
    await add("TEST_KEY");
    await refused(add("TEST_KEY"), /already has a secret named TEST_KEY/);
    await refused(core.setSecret("ship", { name: "NONE", value: VALUE, replace: true }, owner), /no secret named NONE/);
    for (let i = 1; i < 20; i++) await add(`KEY_${i}`);
    await refused(add("KEY_20"), /at most 20 secrets/);
    await sockets(false, false);
    await refused(add("OTHER"), /sandbox/);
  });

  it("are given to build but not review, and their values are hidden in the log, transcript, notes and captions", async () => {
    await add("COOKIDOO_PASSWORD");
    during = (ctx) => {
      ctx.log(`Signed in with ${VALUE}`);
      ctx.transcript.append({ type: "assistant", text: `the value is ${VALUE}` });
    };
    prove = (dir) => {
      fs.writeFileSync(path.join(dir!, "a.png"), PNG);
      return {
        proof: [{ file: "a.png", criterion: 1, caption: `Signed in as ${VALUE}`, url: "http://127.0.0.1/", viewport: "800x600" }],
        proofNote: `used ${VALUE}`,
      };
    };
    reviewOf = () => fail; // stop before the merge
    const workItemId = await readyWork();
    const { job, change } = await build(workItemId);
    expect(job.status).toBe("succeeded");
    expect(secretsOf.build).toEqual([{ name: "COOKIDOO_PASSWORD", value: VALUE }]);
    expect(secretsOf.review).toBeUndefined();

    expect(change.builtWithSecrets).toBe(true);
    expect(change.proofs!.at(-1)!.shots[0]!.caption).toBe("Signed in as [secret COOKIDOO_PASSWORD]");
    expect(job.log.map((line) => line.message)).toContain("Signed in with [secret COOKIDOO_PASSWORD]");
    const transcript = await core.getJobTranscript(job.id);
    expect(JSON.stringify(transcript)).toContain("the value is [secret COOKIDOO_PASSWORD]");
    for (const text of [job, change, transcript, await core.getWorkItem("ship", workItemId), await core.listJobs({ projectId: "ship" })]) {
      expect(JSON.stringify(text)).not.toContain(VALUE);
    }
  });

  it("are not given to a project whose sandbox is off, and its change is not marked", async () => {
    await add("COOKIDOO_PASSWORD");
    await sockets(false, false);
    reviewOf = () => fail;
    const { change } = await build(await readyWork());
    expect(secretsOf.build).toBeUndefined();
    expect(change.builtWithSecrets).toBeUndefined();
  });
});

// A full build → review → revise → open-pr chain per build: ~110 git subprocesses each, mostly yard commits; 0.55–0.65 s locally (1.5–1.75 s for three builds), past 5 s on CI.
describe("proof of work on the pull request", { timeout: 15_000 }, () => {
  /** A GitHub that records what is posted; `refuse` makes the picture upload fail. */
  class FakeHost implements ChangeHost {
    calls: string[] = [];
    prBody = "";
    texts: string[] = [];
    withImages: { body: string; images: { path: string; alt: string }[]; found: boolean[] }[] = [];
    refuse: Error | undefined;
    async fetchBranch(): Promise<string> {
      return git(["rev-parse", "main"]);
    }
    async pushBranch(): Promise<void> {}
    async openPullRequest(repo: string, input: { body: string }): Promise<PullRequestRef> {
      this.calls.push("open");
      this.prBody = input.body;
      return { repo, number: 1, url: `https://github.com/${repo}/pull/1` };
    }
    async comment(_pr: PullRequestRef, body: string): Promise<void> {
      this.calls.push("comment");
      this.texts.push(body);
    }
    async commentWithImages(_pr: PullRequestRef, body: string, images: { path: string; alt: string }[]): Promise<void> {
      this.calls.push("commentWithImages");
      if (this.refuse) throw this.refuse;
      this.withImages.push({ body, images, found: images.map((image) => fs.existsSync(image.path)) });
    }
    async getState(): Promise<{ state: "open" }> {
      return { state: "open" };
    }
    async merge(): Promise<{ mergeCommit: string }> {
      this.calls.push("merge");
      throw new Error("not in this test");
    }
    async close(): Promise<void> {
      this.calls.push("close");
    }
    async deleteBranch(): Promise<void> {
      this.calls.push("delete");
    }
  }
  let host: FakeHost;
  const shots = (count: number) => (dir: string | undefined) => {
    const proof: ProofInput[] = [];
    for (let i = 1; i <= count; i++) {
      fs.writeFileSync(path.join(dir!, `s${i}.png`), PNG);
      proof.push({ file: `s${i}.png`, criterion: i === 1 ? 1 : 2, caption: `Shot ${i} in ${path.basename(dir!)}.`, url: "http://127.0.0.1/", viewport: "800x600" });
    }
    return { proof };
  };
  const jobOf = async (type: string) => (await core.listJobs({ projectId: "ship" })).filter((job) => job.type === type);

  beforeEach(async () => {
    host = new FakeHost();
    await shutdownCore(core);
    core = await createCore({ yardPath, worker: fakeWorker, handlers, changeHost: host });
    await core.updateProject("ship", { repo: { path: repoPath, remote: "https://github.com/acme/ship.git", defaultBranch: "main" } }, owner);
    reviewOf = () => fail; // stop before the merge
  });

  it("posts one comment with the three pictures under their criteria, captions as alt text, and the commit", async () => {
    prove = shots(3);
    const { job, change } = await build(await readyWork());
    expect(job.status).toBe("succeeded");
    const posted = host.withImages[0]!;
    const set = change.proofs![0]!;
    expect(posted.images.map((image) => [path.basename(image.path), image.alt])).toEqual([
      ["01.png", `Shot 1 in ${job.id}.`],
      ["02.png", `Shot 2 in ${job.id}.`],
      ["03.png", `Shot 3 in ${job.id}.`],
    ]);
    expect(posted.found).toEqual([true, true, true]);
    expect(posted.body.split("\n")[0]).toBe(`Proof of work: screenshots by the building agent at commit \`${set.commit.slice(0, 12)}\``);
    expect(posted.body).toContain(`### Criterion 1: The page greets\n\n![Shot 1 in ${job.id}.](./01.png)\n\nShot 1 in ${job.id}.`);
    expect(posted.body).toContain(`### Criterion 2: The greeting is blue\n\n![Shot 2 in ${job.id}.](./02.png)`);
    expect(posted.body).toContain(`![Shot 3 in ${job.id}.](./03.png)`);
    // The open-pr job posted it once, after opening the pull request.
    expect(host.calls.slice(0, 2)).toEqual(["open", "commentWithImages"]);
    const [openPr] = await jobOf("open-pr");
    expect(openPr!.log.map((line) => line.message)).toContain("Posted 3 screenshots in a comment on https://github.com/acme/ship/pull/1.");
  });

  it("posts one more comment for each revise job with shots, and never edits or deletes the earlier ones", async () => {
    prove = shots(1);
    await build(await readyWork());
    const revises = await jobOf("revise");
    expect(revises.length).toBeGreaterThan(0);
    expect(host.withImages).toHaveLength(1 + revises.length);
    const first = host.withImages[0]!.body;
    const latest = host.withImages.at(-1)!;
    expect(latest.images[0]!.alt).toMatch(/^Shot 1 in job-/);
    expect(latest.images[0]!.alt).not.toBe(host.withImages[0]!.images[0]!.alt);
    expect(host.withImages[0]!.body).toBe(first);
    expect(host.calls.filter((call) => !["open", "comment", "commentWithImages"].includes(call))).toEqual([]);
  });

  it("says why there are no pictures for a change built with secrets, and passes no image", async () => {
    await core.setSecret("ship", { name: "COOKIDOO_PASSWORD", value: "s3cr3t-value-123" }, owner);
    prove = shots(2);
    const { change } = await build(await readyWork());
    expect(change.builtWithSecrets).toBe(true);
    expect(host.withImages).toEqual([]);
    expect(host.calls).not.toContain("commentWithImages");
    const proofComments = host.texts.filter((text) => text.startsWith("Proof of work:"));
    // One for the build, one for each revise.
    expect(proofComments).toHaveLength(1 + (await jobOf("revise")).length);
    for (const text of proofComments) {
      expect(text).toContain(PROOF_SECRETS_SENTENCE);
      expect(text).not.toContain("![");
    }
  });

  it("posts no proof comment when the latest set has no shots", async () => {
    prove = () => ({ proof: [], proofNote: "Nothing to see." });
    await build(await readyWork());
    expect(host.calls).not.toContain("commentWithImages");
    expect(host.texts.filter((text) => text.startsWith("Proof of work:"))).toEqual([]);
  });

  it("finishes with the same tier and reasons when gh has no --attach or the upload fails, and logs what was not posted", async () => {
    prove = shots(2);
    const posted = await build(await readyWork());
    host.refuse = new NoAttachError("GitHub: the installed gh has no --attach option, so it cannot upload pictures.");
    const noAttach = await build(await readyWork());
    host.refuse = new Error("upload failed: HTTP 500");
    const failed = await build(await readyWork());
    const opens = await jobOf("open-pr");
    expect(opens.map((job) => job.status)).toEqual(["succeeded", "succeeded", "succeeded"]);
    const logOf = (workItemId: string) =>
      opens.find((job) => job.params?.workItemId === workItemId)!.log.map((line) => line.message).filter((message) => /not posted|No screenshot/.test(message));
    expect(logOf(noAttach.change.workItemId)).toEqual([expect.stringMatching(/^No screenshot was posted on .*no --attach option/)]);
    expect(logOf(failed.change.workItemId)).toEqual([
      expect.stringMatching(/^The screenshot "01\.png" was not posted on .*upload failed: HTTP 500/),
      expect.stringMatching(/^The screenshot "02\.png" was not posted on .*upload failed: HTTP 500/),
    ]);
    // The same as the change whose pictures were posted.
    for (const { change } of [noAttach, failed]) {
      expect(change.tier).toBe(posted.change.tier);
      expect(change.tierReasons).toEqual(posted.change.tierReasons);
    }
    expect(posted.change.tierReasons?.length).toBeGreaterThan(0);
  });

  it("says in the pull request description that the screenshots are in a comment below and in the shipyard", async () => {
    prove = shots(2);
    const { change } = await build(await readyWork());
    expect(host.prBody).toContain("**Proof of work:** 2 screenshots by the building agent, in a comment below and in the Software Shipyard (link above).");
    const work = (await core.getWorkItem("ship", change.workItemId)).item;
    expect(pullRequestBody(work, undefined, change, "acme/ship")).toContain("in a comment below and in the Software Shipyard");
  });
});
