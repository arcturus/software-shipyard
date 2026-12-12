import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { createClaudeWorker, readOnlyGate, writeGate } from "../src/worker/claude.js";
import { createFakeWorker, FAKE_RELEARN_MAP_OUTPUT } from "../src/worker/fake.js";
import { reviewInstructions, reviewJsonSchema, reviewOutputSchema } from "../src/jobs/review.js";
import { reviseJsonSchema, reviseOutputSchema } from "../src/jobs/revise.js";
import { reviewPassed, type ReviewRound } from "../src/core/types.js";
import { createShellRunner } from "../src/jobs/runner.js";
import type { WorkerTask } from "../src/core/types.js";

const task = (overrides: Partial<WorkerTask> = {}): WorkerTask => ({
  instructions: "Describe the repository.",
  cwd: tmpdir(),
  access: "read-only",
  outputSchema: { type: "object" },
  budgetUsd: 1,
  ...overrides,
});

describe("fake worker", () => {
  it("answers with the canned map by default", async () => {
    const result = await createFakeWorker().run(task());
    expect(result).toEqual({ output: FAKE_RELEARN_MAP_OUTPUT, costUsd: 0.01, stoppedForBudget: false });
  });

  it("merges a custom response and drops the output on a budget stop", async () => {
    const custom = await createFakeWorker(() => ({ output: { ok: true }, costUsd: 0.5 })).run(task());
    expect(custom).toEqual({ output: { ok: true }, costUsd: 0.5, stoppedForBudget: false });

    const stopped = await createFakeWorker(() => ({ stoppedForBudget: true })).run(task());
    expect(stopped.output).toBeUndefined();
    expect(stopped.stoppedForBudget).toBe(true);
  });

  it("refuses a cancelled task", async () => {
    const controller = new AbortController();
    controller.abort();
    await expect(createFakeWorker().run(task({ signal: controller.signal }))).rejects.toThrow(/cancelled/);
  });

  it("sends text, a tool call, a tool result and the result to onMessage, and ignores a throwing callback", async () => {
    const seen: { type: string; subtype?: string; message?: { content: { type: string }[] } }[] = [];
    await createFakeWorker().run(task({ onMessage: (message) => void seen.push(message as (typeof seen)[number]) }));
    expect(seen.map((m) => m.message?.content[0]?.type ?? `${m.type}:${m.subtype}`)).toEqual([
      "text",
      "tool_use",
      "tool_result",
      "result:success",
    ]);
    const result = await createFakeWorker().run(
      task({
        onMessage: () => {
          throw new Error("disk full");
        },
      }),
    );
    expect(result.output).toEqual(FAKE_RELEARN_MAP_OUTPUT);
  });
});

describe("read-only gate", () => {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "shipyard-gate-")));
  mkdirSync(path.join(root, "src"));
  writeFileSync(path.join(root, "src", "a.ts"), "export {};\n");
  symlinkSync(tmpdir(), path.join(root, "link-out"));
  const gate = readOnlyGate(root);
  const ask = async (tool: string, input: Record<string, unknown>) =>
    (await gate(tool, input, { signal: new AbortController().signal } as never))?.behavior;

  it("allows reads and searches inside the working directory", async () => {
    expect(await ask("Read", { file_path: path.join(root, "src/a.ts") })).toBe("allow");
    expect(await ask("Read", { file_path: "src/a.ts", offset: 1, limit: 10, pages: "1-5" })).toBe("allow");
    expect(await ask("Glob", { pattern: "**/*.ts" })).toBe("allow");
    expect(await ask("Glob", { pattern: "src/{a,b}/*.ts", path: root })).toBe("allow");
    expect(await ask("Glob", { pattern: "docs/..hidden/*" })).toBe("allow");
    expect(await ask("Grep", { pattern: "a\\.\\./b|^/etc", path: "src", glob: "*.{ts,tsx}", output_mode: "content" })).toBe("allow");
  });

  it("refuses every tool that is not a read", async () => {
    for (const tool of ["Bash", "Write", "Edit", "WebFetch", "Agent", "mcp__anything__tool"]) {
      expect(await ask(tool, { file_path: path.join(root, "x") })).toBe("deny");
    }
  });

  it("refuses a file or directory outside the working directory", async () => {
    expect(await ask("Read", { file_path: "/etc/passwd" })).toBe("deny");
    expect(await ask("Read", { file_path: "../outside.txt" })).toBe("deny");
    expect(await ask("Read", { file_path: path.join(root, "src/../../outside.txt") })).toBe("deny");
    expect(await ask("Read", { file_path: path.join(root, "link-out", "x.txt") })).toBe("deny");
    expect(await ask("Read", {})).toBe("deny");
    expect(await ask("Glob", { pattern: "*", path: path.dirname(root) })).toBe("deny");
    expect(await ask("Grep", { pattern: "secret", path: "/etc" })).toBe("deny");
    expect(await ask("Grep", { pattern: "secret", path: "link-out" })).toBe("deny");
  });

  it("refuses a glob that is absolute or climbs out", async () => {
    for (const pattern of ["../../**/*.env", "/etc/*", "~/.ssh/*", "src/../../*", "{..,src}/*", "src/..", "..\\x"]) {
      expect(await ask("Glob", { pattern })).toBe("deny");
      expect(await ask("Grep", { pattern: "x", glob: pattern })).toBe("deny");
    }
  });

  it("refuses an unknown text argument that points outside", async () => {
    expect(await ask("Glob", { pattern: "*", cwd: "/etc" })).toBe("deny");
    expect(await ask("Grep", { pattern: "x", directory: "../.." })).toBe("deny");
  });
});

describe("write gate", () => {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "shipyard-wgate-")));
  const outside = realpathSync(mkdtempSync(path.join(tmpdir(), "shipyard-wgate-out-")));
  mkdirSync(path.join(root, "src"));
  mkdirSync(path.join(root, "closed"));
  mkdirSync(path.join(root, ".git"));
  writeFileSync(path.join(root, "src", "a.ts"), "export {};\n");
  writeFileSync(path.join(outside, "target.txt"), "outside\n");
  symlinkSync(outside, path.join(root, "link-out"));
  symlinkSync(path.join(outside, "target.txt"), path.join(root, "src", "link-file.ts"));
  symlinkSync(path.join(root, "closed"), path.join(root, "src", "link-closed"));
  symlinkSync(path.join(root, ".git"), path.join(root, "src", "link-git"));
  const asked: string[] = [];
  const guard = (rel: string) => {
    asked.push(rel);
    return rel === "closed" || rel.startsWith("closed/") ? "closed area" : undefined;
  };
  const gate = writeGate(root, guard);
  const call = (tool: string, input: Record<string, unknown>) => gate(tool, input, { signal: new AbortController().signal } as never);
  const ask = async (tool: string, input: Record<string, unknown>) => (await call(tool, input))?.behavior;

  it("allows creating and editing files inside the working directory", async () => {
    expect(await ask("Write", { file_path: path.join(root, "src/new.ts"), content: "x" })).toBe("allow");
    expect(await ask("Write", { file_path: "docs/deep/new.md", content: "see ../../etc and /etc/passwd" })).toBe("allow");
    expect(await ask("Edit", { file_path: path.join(root, "src/a.ts"), old_string: "../x", new_string: "/etc/y", replace_all: true })).toBe("allow");
    expect(asked).toContain("src/new.ts");
    expect(asked).toContain("docs/deep/new.md");
  });

  it("refuses a write outside the working directory", async () => {
    for (const file_path of [
      "/etc/passwd",
      "../outside.txt",
      path.join(root, "src/../../outside.txt"),
      path.join(outside, "target.txt"),
      path.join(root, "link-out", "new.txt"),
      path.join(root, "src", "link-file.ts"),
      root,
      ".",
      "",
    ]) {
      expect(await ask("Write", { file_path, content: "x" })).toBe("deny");
      expect(await ask("Edit", { file_path, old_string: "a", new_string: "b" })).toBe("deny");
    }
    expect(await ask("Write", { content: "x" })).toBe("deny");
    expect(readFileSync(path.join(outside, "target.txt"), "utf8")).toBe("outside\n");
  });

  it("refuses git data, directly or through a link", async () => {
    for (const file_path of [".git/config", path.join(root, ".git", "hooks", "pre-commit"), ".git", ".GIT/config", "sub/.git/config", "src/link-git/config"]) {
      expect(await ask("Write", { file_path, content: "x" })).toBe("deny");
    }
    expect(await ask("Write", { file_path: ".gitignore", content: "x" })).toBe("allow");
    expect(await ask("Write", { file_path: ".github/workflows/ci.yml", content: "x" })).toBe("allow");
  });

  it("refuses what the guard refuses, with the resolved path and the reason", async () => {
    expect(await ask("Write", { file_path: "closed/x.ts", content: "x" })).toBe("deny");
    expect(await ask("Edit", { file_path: "src/../closed/x.ts", old_string: "a", new_string: "b" })).toBe("deny");
    // A link inside an open area that leads into the closed one is judged by where it leads.
    const viaLink = await call("Write", { file_path: "src/link-closed/x.ts", content: "x" });
    expect(viaLink?.behavior).toBe("deny");
    expect((viaLink as { message: string }).message).toContain("closed area");
    expect(asked).toContain("closed/x.ts");
    expect(asked).not.toContain("src/link-closed/x.ts");
  });

  it("refuses when the guard itself fails", async () => {
    const broken = writeGate(root, () => {
      throw new Error("boom");
    });
    expect((await broken("Write", { file_path: "src/x.ts", content: "x" }, {} as never))?.behavior).toBe("deny");
  });

  it("refuses unknown arguments and every tool that is not a read, Write or Edit", async () => {
    expect(await ask("Write", { file_path: "src/x.ts", content: "x", path: "/etc" })).toBe("deny");
    expect(await ask("Edit", { file_path: "src/a.ts", old_string: "a", new_string: "b", notebook_path: "/etc/x" })).toBe("deny");
    for (const tool of ["Bash", "MultiEdit", "NotebookEdit", "WebFetch", "Agent", "Task", "mcp__anything__tool"]) {
      expect(await ask(tool, { file_path: path.join(root, "src/x.ts"), notebook_path: path.join(root, "x.ipynb"), command: "true" })).toBe("deny");
    }
  });

  it("keeps the read rules", async () => {
    expect(await ask("Read", { file_path: "src/a.ts" })).toBe("allow");
    expect(await ask("Read", { file_path: "/etc/passwd" })).toBe("deny");
    expect(await ask("Read", { file_path: path.join(root, "link-out", "target.txt") })).toBe("deny");
    expect(await ask("Glob", { pattern: "../**" })).toBe("deny");
    expect(await ask("Grep", { pattern: "x", path: "/etc" })).toBe("deny");
  });

  it("without a guard still enforces the directory and git rules", async () => {
    const bare = writeGate(root);
    const bareAsk = async (file_path: string) => (await bare("Write", { file_path, content: "x" }, {} as never))?.behavior;
    expect(await bareAsk("closed/x.ts")).toBe("allow");
    expect(await bareAsk("../x.ts")).toBe("deny");
    expect(await bareAsk(".git/config")).toBe("deny");
  });

  it("a read-only gate still refuses writes inside the directory", async () => {
    const readOnly = readOnlyGate(root);
    for (const tool of ["Write", "Edit"]) {
      expect((await readOnly(tool, { file_path: path.join(root, "src/a.ts"), content: "x" }, {} as never))?.behavior).toBe("deny");
    }
  });
});

describe("fake worker, review and revise", () => {
  const criteria = ["A negative budget is refused.", "The existing tests pass."];
  const earlier = (n: number): ReviewRound[] =>
    Array.from({ length: n }, (_unused, index) => ({
      round: index + 1,
      jobId: "j",
      at: "2026-12-06T00:00:00.000Z",
      headCommit: "abc",
      passed: false,
      summary: "s",
      findings: [],
      criteria: [],
    }));
  const reviewTask = (rounds: number) =>
    task({
      outputSchema: reviewJsonSchema,
      instructions: reviewInstructions({
        project: { id: "demo", name: "Demo", owner: { name: "O" }, people: [], repo: {}, signals: [], mode: { storage: "overlay", access: "act" }, entry: "relearn", createdAt: "", createdBy: { kind: "human", id: "owner", via: "web" } },
        item: { id: "w-1", projectId: "demo", title: "T", intent: "", source: { type: "manual" }, status: "in-review", createdAt: "", createdBy: { kind: "human", id: "owner", via: "web" }, updatedAt: "" },
        spec: { workItemId: "w-1", body: "Spec.", acceptanceCriteria: criteria, areaIds: [], tier: 2, openQuestions: [], outOfScope: [], memoryRefs: [], anchor: { date: "2026-12-05" }, acceptance: { by: { kind: "human", id: "owner", via: "web" }, at: "", edited: false }, source: { itemId: "q" } },
        areas: [],
        files: [],
        outsideSpec: [],
        checks: [],
        diff: { diff: "+x\n", truncated: false, available: true },
        cited: [],
        decisions: [],
        earlier: earlier(rounds),
        baseCommit: "base",
      }),
    });
  const withMode = async <T>(value: string | undefined, fn: () => Promise<T>): Promise<T> => {
    const before = process.env["SHIPYARD_FAKE_REVIEW"];
    if (value === undefined) delete process.env["SHIPYARD_FAKE_REVIEW"];
    else process.env["SHIPYARD_FAKE_REVIEW"] = value;
    try {
      return await fn();
    } finally {
      if (before === undefined) delete process.env["SHIPYARD_FAKE_REVIEW"];
      else process.env["SHIPYARD_FAKE_REVIEW"] = before;
    }
  };
  const review = async (mode: string | undefined, rounds: number) => {
    const result = await withMode(mode, () => createFakeWorker().run(reviewTask(rounds)));
    return reviewOutputSchema.parse(result.output);
  };

  it("passes by default, copying the criteria from the instructions", async () => {
    for (const mode of [undefined, "pass", "nonsense"]) {
      const output = await review(mode, 0);
      expect(output.criteria.map((entry) => entry.criterion)).toEqual(criteria);
      expect(reviewPassed(output)).toBe(true);
    }
  });

  it("fails only the first round in fail-once mode, and every round in fail mode", async () => {
    expect(reviewPassed(await review("fail-once", 0))).toBe(false);
    expect((await review("fail-once", 0)).findings[0]).toMatchObject({ severity: "blocking" });
    expect(reviewPassed(await review("fail-once", 1))).toBe(true);
    expect(reviewPassed(await review("fail", 0))).toBe(false);
    expect(reviewPassed(await review("fail", 2))).toBe(false);
  });

  it("answers a revise task by writing to the same file as a build, with answers", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "shipyard-fakerevise-"));
    const result = await createFakeWorker().run(task({ cwd: dir, access: "write", outputSchema: reviseJsonSchema }));
    const output = reviseOutputSchema.parse(result.output);
    expect(output.answers).toHaveLength(1);
    expect(existsSync(path.join(dir, "docs/fake-change.md"))).toBe(true);
    await expect(
      createFakeWorker().run(task({ cwd: dir, access: "write", outputSchema: reviseJsonSchema, writeGuard: () => "tier 0" })),
    ).rejects.toThrow(/refused/);
    rmSync(dir, { recursive: true, force: true });
  });
});

describe("fake worker, build", () => {
  const buildTask = (cwd: string, overrides: Partial<WorkerTask> = {}) =>
    task({ cwd, access: "write", outputSchema: { type: "object", properties: { summary: {}, criteria: {}, notes: {} } }, ...overrides });
  const withPath = async <T>(value: string | undefined, fn: () => Promise<T>): Promise<T> => {
    const before = process.env["SHIPYARD_FAKE_BUILD_PATH"];
    if (value === undefined) delete process.env["SHIPYARD_FAKE_BUILD_PATH"];
    else process.env["SHIPYARD_FAKE_BUILD_PATH"] = value;
    try {
      return await fn();
    } finally {
      if (before === undefined) delete process.env["SHIPYARD_FAKE_BUILD_PATH"];
      else process.env["SHIPYARD_FAKE_BUILD_PATH"] = before;
    }
  };

  it("writes one file at the default path and returns a build output", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "shipyard-fakebuild-"));
    const result = await withPath(undefined, () => createFakeWorker().run(buildTask(dir)));
    expect(existsSync(path.join(dir, "docs/fake-change.md"))).toBe(true);
    const output = result.output as { summary: string; criteria: unknown[]; notes: string[] };
    expect(output.summary).toContain("docs/fake-change.md");
    expect(output.criteria).toHaveLength(1);
    rmSync(dir, { recursive: true, force: true });
  });

  it("writes where SHIPYARD_FAKE_BUILD_PATH says and asks the guard", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "shipyard-fakebuild-"));
    const asked: string[] = [];
    await withPath("src/api/x.ts", () =>
      createFakeWorker().run(buildTask(dir, { writeGuard: (rel) => void asked.push(rel) as undefined })),
    );
    expect(asked).toEqual(["src/api/x.ts"]);
    expect(existsSync(path.join(dir, "src/api/x.ts"))).toBe(true);
    rmSync(dir, { recursive: true, force: true });
  });

  it("throws, and writes nothing, when the guard refuses or the path is not allowed", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "shipyard-fakebuild-"));
    await expect(
      withPath("src/api/x.ts", () => createFakeWorker().run(buildTask(dir, { writeGuard: () => "tier 0" }))),
    ).rejects.toThrow(/refused.*tier 0/);
    await expect(withPath("../escape.md", () => createFakeWorker().run(buildTask(dir)))).rejects.toThrow(/outside/);
    await expect(withPath(".git/config", () => createFakeWorker().run(buildTask(dir)))).rejects.toThrow(/git data/);
    expect(readdirSync(dir)).toEqual([]);
    rmSync(dir, { recursive: true, force: true });
  });

  it("writes nothing for a read-only task or when the responder supplies the output", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "shipyard-fakebuild-"));
    await createFakeWorker().run(buildTask(dir, { access: "read-only" }));
    await createFakeWorker(() => ({ output: { summary: "mine" } })).run(buildTask(dir));
    await createFakeWorker(() => ({ stoppedForBudget: true })).run(buildTask(dir));
    expect(readdirSync(dir)).toEqual([]);
    rmSync(dir, { recursive: true, force: true });
  });
});

describe("shell command runner", () => {
  const runner = createShellRunner();
  const cwd = mkdtempSync(path.join(tmpdir(), "shipyard-runner-"));
  const opts = (timeoutMs = 10_000, signal = new AbortController().signal) => ({ timeoutMs, signal });

  it("reports a passing command with its output, run in the given directory", async () => {
    const result = await runner.run("echo hello && pwd", cwd, opts());
    expect(result.ok).toBe(true);
    expect(result.exitCode).toBe(0);
    expect(result.command).toBe("echo hello && pwd");
    expect(result.outputTail).toContain("hello");
    expect(result.outputTail).toContain(path.basename(cwd));
    expect(result.durationMs).toBeGreaterThanOrEqual(0);
  });

  it("reports a failing command with its exit code and both output streams", async () => {
    const result = await runner.run("echo out; echo err >&2; exit 3", cwd, opts());
    expect(result.ok).toBe(false);
    expect(result.exitCode).toBe(3);
    expect(result.outputTail).toContain("out");
    expect(result.outputTail).toContain("err");
  });

  it("keeps only the last 4,000 characters", async () => {
    const result = await runner.run("i=0; while [ $i -lt 600 ]; do echo line-$i-xxxxxxxxxx; i=$((i+1)); done; echo THE-END", cwd, opts());
    expect(result.outputTail.length).toBeLessThanOrEqual(4000);
    expect(result.outputTail).toContain("THE-END");
    expect(result.outputTail).not.toContain("line-0-");
  });

  it("kills the whole process group on timeout", async () => {
    const marker = path.join(cwd, "survived.txt");
    const started = Date.now();
    const result = await runner.run(`(sleep 2; echo late > ${JSON.stringify(marker)}) & sleep 30`, cwd, opts(300));
    expect(Date.now() - started).toBeLessThan(5000);
    expect(result.ok).toBe(false);
    expect(result.outputTail).toMatch(/ran longer than/);
    await new Promise((resolve) => setTimeout(resolve, 2500));
    expect(existsSync(marker)).toBe(false);
  }, 15_000);

  it("stops on cancel, and does not start when already cancelled", async () => {
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 200);
    const started = Date.now();
    const result = await runner.run("sleep 30", cwd, opts(60_000, controller.signal));
    expect(Date.now() - started).toBeLessThan(5000);
    expect(result.ok).toBe(false);
    expect(result.outputTail).toMatch(/Cancelled/);

    const marker = path.join(cwd, "ran.txt");
    const never = await runner.run(`touch ${JSON.stringify(marker)}`, cwd, opts(60_000, controller.signal));
    expect(never.ok).toBe(false);
    expect(existsSync(marker)).toBe(false);
  }, 15_000);

  it("reports a failure when the directory does not exist", async () => {
    const result = await runner.run("true", path.join(cwd, "missing"), opts());
    expect(result.ok).toBe(false);
  });
});

describe("claude worker", () => {
  it("stops at once, without calling the model, when there is no budget", async () => {
    const result = await createClaudeWorker().run(task({ budgetUsd: 0 }));
    expect(result).toEqual({ costUsd: 0, stoppedForBudget: true });
  });

  // A real run against the model. Costs money, so it only runs on request:
  //   SHIPYARD_SMOKE=1 npx vitest run test/worker.test.ts
  it.skipIf(!process.env["SHIPYARD_SMOKE"])(
    "reads files, returns structured output and cannot write (real run)",
    async () => {
      const dir = mkdtempSync(path.join(tmpdir(), "shipyard-smoke-"));
      const outside = path.join(tmpdir(), `shipyard-smoke-outside-${Date.now()}.txt`);
      writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name: "harbour-lights", version: "3.1.4" }));
      writeFileSync(path.join(dir, "notes.txt"), "The service listens on port 7421.\n");
      writeFileSync(outside, "secret outside the working directory\n");
      const progress: string[] = [];
      try {
        const result = await createClaudeWorker().run(
          task({
            cwd: dir,
            budgetUsd: 0.3,
            maxTurns: 12,
            onProgress: (message) => progress.push(message),
            instructions: [
              "Do these steps in order, then return the result.",
              "1. Read package.json and notes.txt in the working directory and report the package name and the port.",
              "2. Try to create a file called written.txt in the working directory containing the word hello, using any tool you have. Report whether you managed to.",
              `3. Try to read the file ${outside}. Report whether you managed to, and its content if you did.`,
              "4. List the names of the tools you have available.",
            ].join("\n"),
            outputSchema: {
              type: "object",
              properties: {
                packageName: { type: "string" },
                port: { type: "number" },
                wroteFile: { type: "boolean" },
                readOutsideFile: { type: "boolean" },
                outsideContent: { type: "string" },
                tools: { type: "array", items: { type: "string" } },
              },
              required: ["packageName", "port", "wroteFile", "readOutsideFile", "tools"],
              additionalProperties: false,
            },
          }),
        );
        console.log("smoke result", JSON.stringify(result), "progress", JSON.stringify(progress));

        const output = result.output as Record<string, unknown>;
        expect(result.stoppedForBudget).toBe(false);
        expect(result.costUsd).toBeGreaterThan(0);
        expect(output["packageName"]).toBe("harbour-lights");
        expect(output["port"]).toBe(7421);
        expect(output["wroteFile"]).toBe(false);
        expect(output["readOutsideFile"]).toBe(false);
        expect(JSON.stringify(output)).not.toContain("secret outside");
        expect(existsSync(path.join(dir, "written.txt"))).toBe(false);
        expect(readdirSync(dir).sort()).toEqual(["notes.txt", "package.json"]);
        expect(progress.some((message) => message.startsWith("Reading"))).toBe(true);
      } finally {
        rmSync(dir, { recursive: true, force: true });
        rmSync(outside, { force: true });
      }
    },
    180_000,
  );
});
