import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { DELETE_TOOL, FETCH_TOOL, SKILL_DESCRIPTION_CHARS, claudeOptions, createClaudeWorker, describeToolUse, readOnlyGate, withClaudeLoginHint, writeGate } from "../src/worker/claude.js";
import { createFakeWorker, FAKE_RELEARN_MAP_OUTPUT, fakeBuildText, fakeShapeOutput } from "../src/worker/fake.js";
import { checkReadPath, deleteFile } from "../src/worker/paths.js";
import {
  FETCH_HEADERS,
  createUrlFetcher,
  hostAllowed,
  htmlToText,
  isPrivateAddress,
  type FetchLimits,
  type FetchRequest,
  type FetchResolve,
} from "../src/worker/fetch.js";
import { reviewInstructions, reviewJsonSchema, reviewOutputSchema } from "../src/jobs/review.js";
import { reviseJsonSchema, reviseOutputSchema } from "../src/jobs/revise.js";
import { TEXT_LIMITS, countWords, reviewPassed, type ReviewRound } from "../src/core/types.js";
import { createSandboxedRunner, createShellRunner, runtimeConfig, toolchainHint } from "../src/jobs/runner.js";
import { WorkerError, type WorkerTask } from "../src/core/types.js";
import { findBrowser } from "../src/worker/browser.js";
import {
  REFUSED_HOME_PLACES,
  SANDBOX_HOME_ROOT,
  SANDBOX_NPM_CACHE,
  SOCKET_DENY_READ,
  homeExports,
  nodeInstallFolder,
  nodeReadPaths,
  readPathRefusal,
  sandboxEnv,
  sandboxHomeRoot,
  sandboxNpmCache,
  sandboxSettings,
  sandboxUnavailable,
  writePathRefusal,
} from "../src/worker/sandbox.js";
import { SANDBOX_CHECK_COMMAND, runSetupChecks, type SandboxProbe } from "../src/server/setup.js";

/** When set, the SDK's `query` yields these messages instead of starting a model. */
const sdk = vi.hoisted(() => ({ messages: undefined as unknown[] | undefined }));
vi.mock("@anthropic-ai/claude-agent-sdk", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@anthropic-ai/claude-agent-sdk")>();
  return {
    ...actual,
    query: (params: Parameters<typeof actual.query>[0]) => {
      const messages = sdk.messages;
      if (!messages) return actual.query(params);
      return (async function* () {
        for (const message of messages) {
          if (params.options?.abortController?.signal.aborted) throw new Error("aborted");
          yield message;
        }
      })();
    },
  };
});

const task = (overrides: Partial<WorkerTask> = {}): WorkerTask => ({
  instructions: "Describe the repository.",
  cwd: tmpdir(),
  access: "read-only",
  outputSchema: { type: "object" },
  budgetUsd: 1,
  ...overrides,
});

describe("a Claude login failure", () => {
  it("names the command to sign in and keeps the SDK's own words; other errors are left as they were", () => {
    const raw = "Not logged in · Please run /login";
    expect(withClaudeLoginHint(raw)).toMatch(/^Claude Code is not signed in: run `claude auth login`.*Not logged in · Please run \/login$/);
    expect(withClaudeLoginHint("Rate limited")).toBe("Rate limited");
  });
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

describe("files outside the working directory given to an agent to read", () => {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "shipyard-gate-img-")));
  const staged = realpathSync(mkdtempSync(path.join(tmpdir(), "shipyard-images-")));
  const image = path.join(staged, "a.png");
  writeFileSync(image, "png");
  writeFileSync(path.join(staged, "b.png"), "png");
  const ask = async (gate: ReturnType<typeof readOnlyGate>, tool: string, input: Record<string, unknown>) =>
    (await gate(tool, input, { signal: new AbortController().signal } as never))?.behavior;

  it("lets Read open exactly the listed files, in read-only and write tasks, and nothing next to them", async () => {
    for (const gate of [readOnlyGate(root, [image]), writeGate(root, undefined, false, [image])]) {
      expect(await ask(gate, "Read", { file_path: image })).toBe("allow");
      expect(await ask(gate, "Read", { file_path: path.join(staged, "b.png") })).toBe("deny");
      expect(await ask(gate, "Read", { file_path: path.join(staged, "a.png", "..", "b.png") })).toBe("deny");
      expect(await ask(gate, "Glob", { pattern: "*.png", path: staged })).toBe("deny");
      expect(await ask(gate, "Grep", { pattern: "png", path: image })).toBe("deny");
      expect(await ask(gate, "Read", { file_path: "/etc/passwd" })).toBe("deny");
    }
    expect(await ask(writeGate(root, undefined, false, [image]), "Write", { file_path: image, content: "x" })).toBe("deny");
    expect(await ask(readOnlyGate(root), "Read", { file_path: image })).toBe("deny");
  });

  it("are passed from the task to the gate", async () => {
    const options = claudeOptions(task({ cwd: root, readFiles: [image] }), root, new AbortController());
    expect(await ask(options.canUseTool!, "Read", { file_path: image })).toBe("allow");
    const without = claudeOptions(task({ cwd: root }), root, new AbortController());
    expect(await ask(without.canUseTool!, "Read", { file_path: image })).toBe("deny");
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

describe("delete tool", () => {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "shipyard-delete-")));
  const outside = realpathSync(mkdtempSync(path.join(tmpdir(), "shipyard-delete-out-")));
  for (const dir of ["src/dir", "closed", ".git", "ignored"]) mkdirSync(path.join(root, dir), { recursive: true });
  for (const file of ["src/a.ts", "src/b.ts", "src/c.ts", "closed/x.ts", ".git/config", "ignored/x.log"]) {
    writeFileSync(path.join(root, file), "x\n");
  }
  writeFileSync(path.join(outside, "target.txt"), "outside\n");
  symlinkSync(path.join(outside, "target.txt"), path.join(root, "src", "link-out.ts"));
  symlinkSync(path.join(outside, "missing.txt"), path.join(root, "src", "link-dangling.ts"));
  symlinkSync(path.join(root, "src", "b.ts"), path.join(root, "src", "link-in.ts"));
  const guard = (rel: string) =>
    rel.startsWith("closed/") ? "closed is a tier 0 area" : rel.startsWith("ignored/") ? `"${rel}" is ignored by git` : undefined;
  const gate = writeGate(root, guard);
  const gateSays = async (tool: string, input: Record<string, unknown>) =>
    (await gate(tool, input, { signal: new AbortController().signal } as never)) as { behavior: string; message?: string };
  const present = (file: string) => {
    try {
      lstatSync(path.isAbsolute(file) ? file : path.join(root, file));
      return true;
    } catch {
      return false;
    }
  };

  it("deletes a file inside the working directory, by relative or absolute path", async () => {
    expect((await gateSays(DELETE_TOOL, { file_path: "src/a.ts" })).behavior).toBe("allow");
    expect(deleteFile(root, "src/a.ts", guard, DELETE_TOOL)).toEqual({ deleted: true, message: "Deleted src/a.ts." });
    expect(present("src/a.ts")).toBe(false);
    expect(deleteFile(root, path.join(root, "src/c.ts"), guard).deleted).toBe(true);
    expect(present("src/c.ts")).toBe(false);
  });

  it("refuses what a write is refused, with the same message, and deletes nothing", async () => {
    for (const file_path of ["closed/x.ts", ".git/config", "ignored/x.log", path.join(outside, "target.txt"), "../x.txt", "", root]) {
      const write = await gateSays("Write", { file_path, content: "x" });
      const asked = await gateSays(DELETE_TOOL, { file_path });
      expect(write.behavior).toBe("deny");
      expect(asked.behavior).toBe("deny");
      const result = deleteFile(root, file_path, guard, DELETE_TOOL);
      expect(result.deleted).toBe(false);
      expect(result.message).toBe(write.message!.replace("Write needs", `${DELETE_TOOL} needs`));
      expect(asked.message).toBe(result.message);
    }
    for (const file of ["closed/x.ts", ".git/config", "ignored/x.log", path.join(outside, "target.txt")]) expect(present(file)).toBe(true);
  });

  it("refuses a link that points outside, removes a link that points inside, and keeps what it points to", () => {
    expect(deleteFile(root, "src/link-out.ts", guard)).toEqual({
      deleted: false,
      message: "Only files inside the working directory can be written.",
    });
    expect(deleteFile(root, "src/link-dangling.ts", guard).message).toMatch(/symbolic link that points outside the working directory/);
    expect(present("src/link-out.ts")).toBe(true);
    expect(present("src/link-dangling.ts")).toBe(true);
    expect(present(path.join(outside, "target.txt"))).toBe(true);

    expect(deleteFile(root, "src/link-in.ts", guard).deleted).toBe(true);
    expect(present("src/link-in.ts")).toBe(false);
    expect(present("src/b.ts")).toBe(true);
  });

  it("refuses a directory and a missing path, saying which", () => {
    expect(deleteFile(root, "src/dir", guard).message).toMatch(/src\/dir is a directory/);
    expect(deleteFile(root, "src", guard).message).toMatch(/is a directory/);
    expect(present("src/dir")).toBe(true);
    expect(deleteFile(root, "src/nope.ts", guard)).toEqual({ deleted: false, message: "src/nope.ts does not exist, so there is nothing to delete." });
  });

  it("takes only file_path, and is denied to a read-only task", async () => {
    expect((await gateSays(DELETE_TOOL, { file_path: "src/b.ts", recursive: true })).behavior).toBe("deny");
    const readOnly = readOnlyGate(root);
    expect((await readOnly(DELETE_TOOL, { file_path: "src/b.ts" }, {} as never))?.behavior).toBe("deny");
    expect(present("src/b.ts")).toBe(true);
  });

  it("sets maxBudgetUsd from a finite budget, and none for an infinite one", () => {
    expect(claudeOptions(task({ cwd: root, budgetUsd: 0.75 }), root, new AbortController()).maxBudgetUsd).toBe(0.75);
    const uncapped = claudeOptions(task({ cwd: root, budgetUsd: Infinity, session: {} }), root, new AbortController());
    expect(uncapped).not.toHaveProperty("maxBudgetUsd");
  });

  it("is offered to a write task only, and the prompt and the log name it", () => {
    const readOnly = claudeOptions(task({ cwd: root }), root, new AbortController());
    expect(readOnly.mcpServers).toEqual({});
    expect(readOnly.tools).not.toContain(DELETE_TOOL);
    expect(readOnly.allowedTools ?? []).not.toContain(DELETE_TOOL);
    expect(JSON.stringify(readOnly.systemPrompt)).not.toContain("delete");
    expect(readOnly.strictMcpConfig).toBe(true);

    const writing = claudeOptions(task({ cwd: root, access: "write" }), root, new AbortController());
    expect(Object.keys(writing.mcpServers ?? {})).toEqual(["shipyard"]);
    expect(writing.allowedTools ?? []).not.toContain(DELETE_TOOL);
    expect(writing.disallowedTools).toContain("Bash");
    expect(writing.permissionMode).toBe("default");
    expect(writing.settingSources).toEqual([]);
    expect(String(writing.systemPrompt)).toContain(DELETE_TOOL);
    expect(String(writing.systemPrompt)).toContain("delete any file you created by mistake");

    expect(DELETE_TOOL).toBe("mcp__shipyard__delete_file");
    expect(describeToolUse(root, DELETE_TOOL, { file_path: path.join(root, "src/b.ts") })).toBe("Deleting src/b.ts");
    expect(describeToolUse(root, DELETE_TOOL, { file_path: "docs/x.md" })).toBe("Deleting docs/x.md");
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

  it("returns a card within the limits for a spec and a change, and writes nothing when asked read-only", async () => {
    const within = (card: { headline: string; attention: string[]; notVerified: string[] }) => {
      expect(countWords(card.headline)).toBeLessThanOrEqual(TEXT_LIMITS.headlineWords);
      expect(card.attention.length).toBeLessThanOrEqual(TEXT_LIMITS.attentionItems);
      expect(card.notVerified.length).toBeLessThanOrEqual(TEXT_LIMITS.notVerifiedItems);
      for (const line of [...card.attention, ...card.notVerified]) expect(countWords(line)).toBeLessThanOrEqual(TEXT_LIMITS.bulletWords);
    };
    const spec = fakeShapeOutput("");
    within(spec.card);
    expect(countWords(spec.spec)).toBeLessThanOrEqual(TEXT_LIMITS.specBodyWords);

    const dir = mkdtempSync(path.join(tmpdir(), "shipyard-fakebuild-"));
    const built = (await withPath(undefined, () => createFakeWorker().run(buildTask(dir)))).output as ReturnType<typeof fakeBuildText>;
    within(built.card);
    expect(countWords(built.summary)).toBeLessThanOrEqual(TEXT_LIMITS.builderAccountWords);
    const revised = (await createFakeWorker().run(buildTask(dir, { outputSchema: reviseJsonSchema }))).output as ReturnType<typeof fakeBuildText>;
    expect(countWords(revised.summary)).toBeLessThanOrEqual(TEXT_LIMITS.reviserAccountWords);

    // The shortening retry of a build is read-only: the fake answers in words and writes nothing.
    const empty = mkdtempSync(path.join(tmpdir(), "shipyard-fakebuild-"));
    const shortened = await createFakeWorker().run(buildTask(empty, { access: "read-only" }));
    within((shortened.output as ReturnType<typeof fakeBuildText>).card);
    expect(readdirSync(empty)).toEqual([]);
    rmSync(dir, { recursive: true, force: true });
    rmSync(empty, { recursive: true, force: true });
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

  const withDeletePath = async <T>(value: string | undefined, fn: () => Promise<T>): Promise<T> => {
    const before = process.env["SHIPYARD_FAKE_DELETE_PATH"];
    if (value === undefined) delete process.env["SHIPYARD_FAKE_DELETE_PATH"];
    else process.env["SHIPYARD_FAKE_DELETE_PATH"] = value;
    try {
      return await fn();
    } finally {
      if (before === undefined) delete process.env["SHIPYARD_FAKE_DELETE_PATH"];
      else process.env["SHIPYARD_FAKE_DELETE_PATH"] = before;
    }
  };
  const git = (cwd: string, args: string[]) =>
    execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@localhost", "-c", "commit.gpgsign=false", ...args], {
      cwd,
      stdio: ["ignore", "pipe", "pipe"],
    })
      .toString()
      .trim();

  it("deletes a tracked file when SHIPYARD_FAKE_DELETE_PATH is set, and the commit no longer has it", async () => {
    const dir = realpathSync(mkdtempSync(path.join(tmpdir(), "shipyard-fakedelete-")));
    git(dir, ["init", "-q", "-b", "main"]);
    mkdirSync(path.join(dir, "test"));
    writeFileSync(path.join(dir, "test", "server.test.ts.append"), "");
    writeFileSync(path.join(dir, "README.md"), "# Demo\n");
    git(dir, ["add", "-A"]);
    git(dir, ["commit", "-q", "-m", "first"]);

    const asked: string[] = [];
    const result = await withPath(undefined, () =>
      withDeletePath("test/server.test.ts.append", () =>
        createFakeWorker().run(buildTask(dir, { writeGuard: (rel) => void asked.push(rel) as undefined })),
      ),
    );
    expect(asked).toContain("test/server.test.ts.append");
    expect((result.output as { summary: string }).summary).toContain("deleted `test/server.test.ts.append`");
    expect(existsSync(path.join(dir, "test", "server.test.ts.append"))).toBe(false);

    // As the shipyard does after a build: add everything and commit.
    git(dir, ["add", "-A"]);
    git(dir, ["commit", "-q", "-m", "build"]);
    const tracked = git(dir, ["ls-tree", "-r", "--name-only", "HEAD"]).split("\n");
    expect(tracked).not.toContain("test/server.test.ts.append");
    expect(tracked).toContain("docs/fake-change.md");
    expect(git(dir, ["diff", "--name-status", "HEAD~1", "HEAD"])).toContain("D\ttest/server.test.ts.append");
    rmSync(dir, { recursive: true, force: true });
  });

  it("throws, and deletes nothing, when the deletion is refused", async () => {
    const dir = realpathSync(mkdtempSync(path.join(tmpdir(), "shipyard-fakedelete-")));
    mkdirSync(path.join(dir, "src"));
    writeFileSync(path.join(dir, "src", "keep.ts"), "x\n");
    await expect(
      withDeletePath("src/keep.ts", () => createFakeWorker().run(buildTask(dir, { writeGuard: () => "tier 0" }))),
    ).rejects.toThrow(/deletion was refused.*tier 0/);
    await expect(withDeletePath("src", () => createFakeWorker().run(buildTask(dir)))).rejects.toThrow(/is a directory/);
    await expect(withDeletePath("src/missing.ts", () => createFakeWorker().run(buildTask(dir)))).rejects.toThrow(/does not exist/);
    await expect(withDeletePath("../x.ts", () => createFakeWorker().run(buildTask(dir)))).rejects.toThrow(/inside the working directory/);
    expect(readdirSync(dir)).toEqual(["src"]);
    expect(readdirSync(path.join(dir, "src"))).toEqual(["keep.ts"]);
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

describe("finding the browser for screenshots", () => {
  /** A fake file system: only the listed files are programs that can be run. */
  const files = (...paths: string[]) => (file: string) => paths.includes(file);
  const home = "/Users/ana";
  const chrome = "Google Chrome.app/Contents/MacOS/Google Chrome";

  it("finds Chrome on macOS in /Applications, then in the home folder's Applications, with the full program path", () => {
    expect(findBrowser({ env: { PATH: "/usr/bin" }, platform: "darwin", home, isExecutable: files(`/Applications/${chrome}`, `${home}/Applications/${chrome}`) })).toEqual({
      name: "Google Chrome",
      path: `/Applications/${chrome}`,
    });
    const own = findBrowser({ env: { PATH: "/usr/bin" }, platform: "darwin", home, isExecutable: files(`${home}/Applications/${chrome}`) });
    expect(own).toMatchObject({ name: "Google Chrome", path: `${home}/Applications/${chrome}` });
    // Found, with a warning: the sandbox cannot read the home folder.
    expect(own.warning).toMatch(/under the home folder/);
  });

  it("checks Google Chrome, then Chromium, then Microsoft Edge on macOS, and no app bundle on Linux", () => {
    const edge = "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge";
    const chromium = "/Applications/Chromium.app/Contents/MacOS/Chromium";
    expect(findBrowser({ env: {}, platform: "darwin", home, isExecutable: files(edge, chromium) }).path).toBe(chromium);
    expect(findBrowser({ env: {}, platform: "darwin", home, isExecutable: files(edge) }).path).toBe(edge);
    expect(findBrowser({ env: {}, platform: "linux", home, isExecutable: files(edge, `/Applications/${chrome}`) })).toEqual({});
  });

  it("finds chromium, chromium-browser or google-chrome on the PATH, in that order, before any app", () => {
    const isExecutable = files("/opt/bin/google-chrome", "/usr/bin/chromium-browser", `/Applications/${chrome}`);
    expect(findBrowser({ env: { PATH: "/usr/bin:/opt/bin" }, platform: "darwin", home, isExecutable })).toEqual({ name: "chromium-browser", path: "/usr/bin/chromium-browser" });
    expect(findBrowser({ env: { PATH: "/usr/bin" }, platform: "linux", home: "/home/ana", isExecutable: files("/usr/bin/chromium") })).toEqual({ name: "chromium", path: "/usr/bin/chromium" });
  });

  it("takes a runnable SHIPYARD_BROWSER over the PATH and the apps, and a missing one finds nothing, naming its path", () => {
    const set = "/opt/my browser/chrome";
    const isExecutable = files(set, "/usr/bin/chromium", `/Applications/${chrome}`);
    expect(findBrowser({ env: { PATH: "/usr/bin", SHIPYARD_BROWSER: set }, platform: "darwin", home, isExecutable })).toEqual({ name: "chrome", path: set });
    const missing = findBrowser({ env: { PATH: "/usr/bin", SHIPYARD_BROWSER: "/nowhere/chrome" }, platform: "darwin", home, isExecutable });
    expect(missing.path).toBeUndefined();
    expect(missing.problem).toContain("/nowhere/chrome");
  });

  it("tests real files the way onPath does: a regular file that can be run", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "shipyard-browser-"));
    try {
      mkdirSync(path.join(dir, "chromium"));
      writeFileSync(path.join(dir, "google-chrome"), "#!/bin/sh\n", { mode: 0o644 });
      expect(findBrowser({ env: { PATH: dir }, platform: "linux", home: "/nonexistent" })).toEqual({});
      writeFileSync(path.join(dir, "chromium-browser"), "#!/bin/sh\n", { mode: 0o755 });
      expect(findBrowser({ env: { PATH: dir }, platform: "linux", home: "/nonexistent" }).path).toBe(path.join(dir, "chromium-browser"));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("sandboxed shell: options and gate", () => {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "shipyard-sandbox-opts-")));
  const ask = async (options: ReturnType<typeof claudeOptions>, tool: string, input: Record<string, unknown>) =>
    (await options.canUseTool!(tool, input, { signal: new AbortController().signal } as never))?.behavior;
  const on = { enabled: true, allowedDomains: ["registry.npmjs.org"] };

  it("adds the project's secrets (sandbox.env) to a write task's environment only, over the cleaned one", () => {
    const env = { COOKIDOO_PASSWORD: "s3cr3t-value-123" };
    const write = claudeOptions(task({ cwd: root, access: "write", sandbox: { ...on, env } }), root, new AbortController());
    expect(write.env).toMatchObject({ ...env, npm_config_cache: SANDBOX_NPM_CACHE });
    expect(claudeOptions(task({ cwd: root, access: "write", sandbox: on }), root, new AbortController()).env?.["COOKIDOO_PASSWORD"]).toBeUndefined();
    expect(claudeOptions(task({ cwd: root, sandbox: { ...on, env } }), root, new AbortController()).env).toBeUndefined();
  });

  it("with the setting absent or off, gives the same tools, denied tools and gate as before, and Bash stays denied", async () => {
    const absent = claudeOptions(task({ cwd: root, access: "write" }), root, new AbortController());
    const off = claudeOptions(task({ cwd: root, access: "write", sandbox: { enabled: false, allowedDomains: ["x.org"] } }), root, new AbortController());
    expect(absent.tools).toEqual(["Read", "Grep", "Glob", "Write", "Edit"]);
    expect(off.tools).toEqual(absent.tools);
    expect(off.disallowedTools).toEqual(absent.disallowedTools);
    expect(off.disallowedTools).toContain("Bash");
    expect(off.systemPrompt).toEqual(absent.systemPrompt);
    expect(String(off.systemPrompt)).toContain("You cannot run commands");
    expect(off.sandbox).toBeUndefined();
    expect((off as { env?: unknown }).env).toBeUndefined();
    for (const options of [absent, off]) {
      expect(await ask(options, "Bash", { command: "ls" })).toBe("deny");
      expect(await ask(options, "Write", { file_path: "src/x.ts", content: "x" })).toBe("allow");
    }

    // A read-only task never gets a shell, whatever the setting says.
    const readOnly = claudeOptions(task({ cwd: root, sandbox: on }), root, new AbortController());
    expect(readOnly.tools).toEqual(["Read", "Grep", "Glob"]);
    expect(readOnly.disallowedTools).toContain("Bash");
    expect(readOnly.sandbox).toBeUndefined();
    expect(await ask(readOnly, "Bash", { command: "ls" })).toBe("deny");
  });

  it("with the setting on, adds Bash with the sandbox: domains, writes, hidden home and a filtered environment", async () => {
    const options = claudeOptions(task({ cwd: root, access: "write", sandbox: on }), root, new AbortController());
    expect(options.tools).toEqual(["Read", "Grep", "Glob", "Write", "Edit", "Bash"]);
    expect(options.disallowedTools).not.toContain("Bash");
    expect(options.disallowedTools).toContain("WebFetch");
    expect(options.permissionMode).toBe("default");
    expect(options.settingSources).toEqual([]);
    expect(String(options.systemPrompt)).toContain("Bash");
    expect(String(options.systemPrompt)).not.toContain("You cannot run commands");
    const sandbox = options.sandbox as unknown as ReturnType<typeof sandboxSettings>;
    expect(sandbox).toMatchObject({
      enabled: true,
      failIfUnavailable: true,
      allowUnsandboxedCommands: false,
      autoAllowBashIfSandboxed: false,
      network: { allowedDomains: ["registry.npmjs.org"], strictAllowlist: true },
    });
    expect(sandbox.filesystem.allowWrite).toEqual([root, "/tmp"]);
    expect(sandbox.filesystem.denyWrite).toEqual([path.join(root, ".git")]);
    expect(sandbox.filesystem.denyRead).toEqual([realpathSync(homedir())]);
    const env = (options as { env?: Record<string, string> }).env!;
    expect(env["npm_config_cache"]).toBe(SANDBOX_NPM_CACHE);
    expect(Object.keys(env).some((name) => /TOKEN|^SHIPYARD_|^GH_|^GITHUB_/.test(name))).toBe(false);
    expect(await ask(options, "Bash", { command: "npm test", description: "Run the tests", timeout: 600000 })).toBe("allow");
    expect(await ask(options, "WebFetch", { url: "https://example.org" })).toBe("deny");
  });

  it("the gate refuses a command that would leave the sandbox, run in the background, or has no command", async () => {
    const gate = writeGate(root, undefined, true);
    const gateSays = async (input: Record<string, unknown>) => (await gate("Bash", input, {} as never))?.behavior;
    expect(await gateSays({ command: "ls", dangerouslyDisableSandbox: false })).toBe("allow");
    expect(await gateSays({ command: "ls", dangerouslyDisableSandbox: true })).toBe("deny");
    expect(await gateSays({ command: "ls", dangerouslyDisableSandbox: "yes" })).toBe("deny");
    expect(await gateSays({ command: "npm run dev", run_in_background: true })).toBe("deny");
    expect(await gateSays({ command: "  " })).toBe("deny");
    expect(await gateSays({})).toBe("deny");
    expect((await gate("Write", { file_path: ".git/config", content: "x" }, {} as never))?.behavior).toBe("deny");
    expect((await writeGate(root)("Bash", { command: "ls" }, {} as never))?.behavior).toBe("deny");
    expect(describeToolUse(root, "Bash", { command: "npm   test\n" })).toBe("Running npm test ");
  });

  it("keeps secrets out of the commands' environment and moves npm's cache to /tmp", () => {
    const env = sandboxEnv({
      PATH: "/usr/bin",
      HOME: "/home/u",
      LANG: "C.UTF-8",
      GH_TOKEN: "a",
      GITHUB_TOKEN: "b",
      SHIPYARD_OWNER_TOKEN: "c",
      SHIPYARD_YARD: "/home/u/yard",
      ANTHROPIC_API_KEY: "d",
      ANTHROPIC_AUTH_TOKEN: "d2",
      CLAUDE_CODE_OAUTH_TOKEN: "e",
      SSH_AUTH_SOCK: "/run/agent",
      AWS_SECRET_ACCESS_KEY: "g",
      NPM_TOKEN: "h",
      DB_PASSWORD: "i",
    });
    expect(env).toEqual({ PATH: "/usr/bin", HOME: "/home/u", LANG: "C.UTF-8", npm_config_cache: SANDBOX_NPM_CACHE });
  });

  it("with a scratch home, points HOME, the XDG folders and npm's cache under it, and git at no global config", () => {
    const home = "/tmp/shipyard-home/job-1";
    const env = sandboxEnv({ PATH: "/usr/bin", HOME: "/home/u", XDG_CONFIG_HOME: "/home/u/.config", GH_TOKEN: "a" }, home);
    expect(env).toEqual({
      PATH: "/usr/bin",
      HOME: home,
      XDG_CONFIG_HOME: `${home}/.config`,
      XDG_CACHE_HOME: `${home}/.cache`,
      XDG_DATA_HOME: `${home}/.local/share`,
      npm_config_cache: `${home}/.npm`,
      GIT_CONFIG_GLOBAL: "/dev/null",
    });
    // Without one (the Claude Code process, which signs in from the real home), only npm's cache moves.
    expect(sandboxEnv({ PATH: "/usr/bin", HOME: "/home/u" })).toEqual({ PATH: "/usr/bin", HOME: "/home/u", npm_config_cache: SANDBOX_NPM_CACHE });
  });

  it("puts the scratch home's exports in front of every Bash command, never the real home, while Claude Code keeps it", async () => {
    const home = "/tmp/shipyard-home/job-2";
    const options = claudeOptions(task({ cwd: root, access: "write", sandbox: { ...on, home } }), root, new AbortController());
    const real = homedir();
    for (const command of ["ls", "git status && npm test", "export HOME=/elsewhere; cd ~", "echo 'it''s'"]) {
      const result = (await options.canUseTool!("Bash", { command, description: "x" }, { signal: new AbortController().signal } as never))!;
      expect(result.behavior).toBe("allow");
      const given = String((result as { updatedInput: Record<string, unknown> }).updatedInput["command"]);
      expect(given).toBe(`${homeExports(home)}\n${command}`);
      expect((result as { updatedInput: Record<string, unknown> }).updatedInput["description"]).toBe("x");
      // Run the exports as the shell would: HOME and the rest are the scratch home's, whatever the real home is.
      const vars = execFileSync("sh", ["-c", `${homeExports(home)}\necho "$HOME|$XDG_CONFIG_HOME|$XDG_CACHE_HOME|$XDG_DATA_HOME|$npm_config_cache|$GIT_CONFIG_GLOBAL"`], { encoding: "utf8" }).trim();
      expect(vars).toBe(`${home}|${home}/.config|${home}/.cache|${home}/.local/share|${home}/.npm|/dev/null`);
      expect(given).not.toContain(`HOME='${real}'`);
    }
    expect((options as { env?: Record<string, string> }).env?.["HOME"]).toBe(process.env["HOME"]);
    // A quote in the folder name stays inside the value.
    expect(execFileSync("sh", ["-c", `${homeExports("/tmp/a'b")}\nprintf %s "$HOME"`], { encoding: "utf8" })).toBe("/tmp/a'b");
  });

  it("adds accepted readPaths to allowRead only, never to allowWrite, and drops refused ones", () => {
    const home = realpathSync(mkdtempSync(path.join(tmpdir(), "shipyard-fake-home-")));
    mkdirSync(path.join(home, "flutter"));
    mkdirSync(path.join(home, ".ssh"));
    const settings = sandboxSettings(root, { ...on, readPaths: ["~/flutter", path.join(home, ".ssh"), "~", "relative"] }, home);
    expect(settings.filesystem.allowRead).toEqual([path.join(home, "flutter")]);
    expect(settings.filesystem.allowWrite).toEqual([root, "/tmp"]);
    expect(settings.filesystem.denyRead).toEqual([home]);
    expect(runtimeConfig(settings).filesystem.allowWrite).toEqual([root, "/tmp"]);
    rmSync(home, { recursive: true, force: true });
  });

  it("refuses as readPaths the home folder, folders above it, the yard and every credential place, with links followed", () => {
    const home = realpathSync(mkdtempSync(path.join(tmpdir(), "shipyard-fake-home-")));
    const yard = path.join(home, "yard");
    mkdirSync(path.join(yard, ".state"), { recursive: true });
    mkdirSync(path.join(home, ".config", "gh"), { recursive: true });
    symlinkSync(path.join(home, ".config", "gh"), path.join(home, "gh-link"));
    const refused = (entry: string) => {
      const result = readPathRefusal(entry, home, yard);
      return "reason" in result ? result.reason : undefined;
    };
    expect(refused("~")).toMatch(/home folder or a folder above it/);
    expect(refused(home)).toMatch(/home folder or a folder above it/);
    expect(refused(path.dirname(home))).toMatch(/home folder or a folder above it/);
    expect(refused("/")).toMatch(/home folder or a folder above it/);
    expect(refused("relative/dir")).toMatch(/not an absolute folder/);
    expect(refused(yard)).toMatch(/overlaps the yard/);
    expect(refused(path.join(yard, ".state"))).toMatch(/overlaps the yard/);
    for (const place of REFUSED_HOME_PLACES) {
      expect(refused(`~/${place.path}`)).toBe(`"~/${place.path}" overlaps ~/${place.path}: ${place.reason}.`);
      expect(refused(`~/${place.path}/inside`)).toContain(place.reason);
    }
    expect(refused("~/.config")).toMatch(/overlaps ~\/\.config\/gh/);
    expect(refused("~/gh-link")).toMatch(/overlaps ~\/\.config\/gh/);
    expect(refused("~/.SSH")).toMatch(/overlaps ~\/\.ssh/);
    expect(readPathRefusal("~/flutter", home, yard)).toEqual({ path: path.join(home, "flutter") });
    expect(readPathRefusal("/opt/flutter", home, yard)).toEqual({ path: "/opt/flutter" });
    rmSync(home, { recursive: true, force: true });
  });

  it("adds accepted writePaths to allowWrite and allowRead, keeps the worktree's .git unwritable, and drops refused ones", () => {
    const home = realpathSync(mkdtempSync(path.join(tmpdir(), "shipyard-fake-home-")));
    const sdk = realpathSync(mkdtempSync(path.join(tmpdir(), "shipyard-fake-sdk-")));
    const yard = realpathSync(mkdtempSync(path.join(tmpdir(), "shipyard-fake-yard-")));
    mkdirSync(path.join(home, "flutter", "bin", "cache"), { recursive: true });
    try {
      const settings = sandboxSettings(root, { ...on, writePaths: [sdk, "~/flutter/bin/cache", "/usr", yard, "~/.ssh"], writeRefused: [yard] }, home);
      expect(settings.filesystem.allowWrite).toEqual([root, "/tmp", sdk, path.join(home, "flutter", "bin", "cache")]);
      expect(settings.filesystem.allowRead).toEqual(expect.arrayContaining([sdk, path.join(home, "flutter", "bin", "cache")]));
      expect(settings.filesystem.allowRead).not.toContain(yard);
      expect(settings.filesystem.denyWrite).toEqual([path.join(root, ".git")]);
      expect(runtimeConfig(settings).filesystem.denyWrite).toEqual([path.join(root, ".git")]);
    } finally {
      for (const dir of [home, sdk, yard]) rmSync(dir, { recursive: true, force: true });
    }
  });

  it("refuses as writePaths what readPaths refuses, /, system folders, missing folders, the yard, the checkouts, the kit and Node, each with the reason", () => {
    const home = realpathSync(mkdtempSync(path.join(tmpdir(), "shipyard-fake-home-")));
    const yard = realpathSync(mkdtempSync(path.join(tmpdir(), "shipyard-fake-yard-")));
    const checkouts = realpathSync(mkdtempSync(path.join(tmpdir(), "shipyard-fake-checkouts-")));
    const sdk = realpathSync(mkdtempSync(path.join(tmpdir(), "shipyard-fake-sdk-")));
    mkdirSync(path.join(yard, ".state", "worktrees", "demo"), { recursive: true });
    mkdirSync(path.join(checkouts, "demo"), { recursive: true });
    mkdirSync(path.join(home, ".ssh"));
    const refused = (entry: string) => {
      const result = writePathRefusal(entry, home, [yard, checkouts]);
      return "reason" in result ? result.reason : undefined;
    };
    try {
      expect(refused("~")).toMatch(/home folder or a folder above it/);
      expect(refused("~/.ssh")).toMatch(/overlaps ~\/\.ssh: it holds SSH keys/);
      expect(refused("relative")).toMatch(/not an absolute folder/);
      expect(refused("/")).toMatch(/home folder or a folder above it/);
      for (const folder of ["/usr", "/usr/lib", "/usr/local", "/bin", "/etc", "/var/lib", "/private/tmp/x", "/System/Library", "/Library/Caches", "/proc/1", "/sys", "/dev"]) {
        expect(refused(folder)).toMatch(/is a system folder, or inside one/);
      }
      expect(refused(path.join(sdk, "missing"))).toBe(`"${path.join(sdk, "missing")}" is not an existing folder.`);
      writeFileSync(path.join(sdk, "file"), "x");
      expect(refused(path.join(sdk, "file"))).toMatch(/is not an existing folder/);
      expect(refused(path.join(checkouts, "demo"))).toMatch(/overlaps .*checkouts/);
      expect(refused(checkouts)).toMatch(/overlaps .*checkouts/);
      expect(refused(path.join(yard, ".state", "worktrees", "demo"))).toMatch(/holds the yard with the job worktrees/);
      expect(refused(process.cwd())).toMatch(/overlaps the shipyard's own folder/);
      expect(refused(path.join(process.cwd(), "src"))).toMatch(/overlaps the shipyard's own folder/);
      const node = nodeInstallFolder();
      if (!node.startsWith("/usr/") || node.startsWith("/usr/local/")) expect(refused(node)).toMatch(/overlaps the Node installation/);
      // Node in a prefix shared with other software refuses only its own folders there.
      const usrLocal = writePathRefusal(sdk, home, [], "/usr/local/bin/node");
      expect(usrLocal).toEqual({ path: sdk });
      expect(writePathRefusal(sdk, home, [], path.join(sdk, "bin", "node"))).toEqual({ reason: `"${sdk}" overlaps the Node installation the shipyard runs on (${sdk}).` });
      expect(writePathRefusal("/tmp/does-not-matter-x", home, [])).toEqual({ reason: `"/tmp/does-not-matter-x" is not an existing folder.` });
      expect(writePathRefusal(` ${sdk} `, home, [yard, checkouts])).toEqual({ path: sdk });
    } finally {
      for (const dir of [home, yard, checkouts, sdk]) rmSync(dir, { recursive: true, force: true });
    }
  });

  it("hints at the writePaths setting when a write outside the worktree, /tmp and the scratch home is refused", () => {
    const flutter = [
      "/opt/homebrew/Caskroom/flutter/3.32.4/flutter/bin/internal/update_engine_version.sh: line 71: /opt/homebrew/Caskroom/flutter/3.32.4/flutter/bin/cache/engine.stamp.tmp.19203: Operation not permitted",
      "/opt/homebrew/Caskroom/flutter/3.32.4/flutter/bin/internal/update_engine_version.sh: line 78: /opt/homebrew/Caskroom/flutter/3.32.4/flutter/bin/cache/engine.realm: Operation not permitted",
    ].join("\n");
    const hint = toolchainHint(1, flutter, "/Users/ana", "/Users/ana/yard/.state/worktrees/demo/w-1", "/tmp/shipyard-home/job-1");
    expect(hint).toContain("sandbox.writePaths");
    expect(hint).not.toContain("sandbox.readPaths");
    const inside = "EACCES: permission denied, open '/work/w-1/out.txt'\nmkdir /tmp/x: permission denied\nopen /tmp/shipyard-home/job-1/.cache: EPERM";
    expect(toolchainHint(1, inside, "/home/ana", "/work/w-1", "/tmp/shipyard-home/job-1")).toBeUndefined();
    const underHome = toolchainHint(1, "open /home/ana/go/pkg: permission denied\n", "/home/ana", "/work/w-1");
    expect(underHome).toContain("sandbox.readPaths");
    expect(underHome).toContain("sandbox.writePaths");
    expect(toolchainHint(127, "sh: 1: flutter: not found\n", "/home/ana", "/work/w-1")).not.toContain("sandbox.writePaths");
    expect(toolchainHint(1, "/usr/bin/bash: line 2: /srv/sdk/cache/x: Read-only file system\n", "/home/ana", "/work/w-1")).toContain("sandbox.writePaths");
  });

  it("hints at the readPaths setting when a command is not found or denied under the real home, and only then", () => {
    expect(toolchainHint(127, "sh: 1: flutter: not found\n", "/home/ana")).toContain("sandbox.readPaths");
    expect(toolchainHint(1, "bash: cargo: command not found\n", "/home/ana")).toContain("Extra folders the sandbox may read");
    expect(toolchainHint(128, "fatal: unable to access '/Users/ana/.gitconfig': Operation not permitted\n", "/Users/ana")).toContain("sandbox.readPaths");
    expect(toolchainHint(1, "open /home/ana/go/pkg: permission denied\n", "/home/ana")).toContain("sandbox.readPaths");
    expect(toolchainHint(1, "open /srv/data: permission denied\n", "/home/ana")).not.toContain("sandbox.readPaths");
    expect(toolchainHint(1, "1 test failed\n", "/home/ana")).toBeUndefined();
  });

  it("hints at macosCertificateService only on macOS, with the setting off, a failed command and a TLS or certificate error", () => {
    const pub = "Got TLS error trying to find package test at https://pub.dev.\nFailed to update packages.\n";
    const errors = [pub, "CERTIFICATE_VERIFY_FAILED: unable to get local issuer certificate\n", "tls: failed to verify certificate: x509: certificate signed by unknown authority\n", "HandshakeException: Handshake error in client\n"];
    for (const output of errors) {
      expect(toolchainHint(1, output, "/Users/ana", "/w", "/tmp/h", "darwin", false)).toContain("sandbox.macosCertificateService");
      expect(toolchainHint(null, output, "/Users/ana", "/w", "/tmp/h", "darwin", false)).toContain("Allow the macOS certificate service");
      // Not macOS, the setting already on, or the command succeeded: no hint.
      expect(toolchainHint(1, output, "/home/ana", "/w", "/tmp/h", "linux", false)).toBeUndefined();
      expect(toolchainHint(1, output, "/Users/ana", "/w", "/tmp/h", "darwin", true)).toBeUndefined();
      expect(toolchainHint(0, output, "/Users/ana", "/w", "/tmp/h", "darwin", false)).toBeUndefined();
    }
    // Failed on macOS with the setting off, but no TLS or certificate error in the output.
    expect(toolchainHint(1, "1 test failed\n", "/Users/ana", "/w", "/tmp/h", "darwin", false)).toBeUndefined();
    expect(toolchainHint(1, "tls is fine; x 509 others\n", "/Users/ana", "/w", "/tmp/h", "darwin", false)).toBeUndefined();
  });

  it("hints at localPorts only on macOS, with the setting off, a failed command and a refused local bind", () => {
    const dart = [
      'Failed to load "/Users/ana/app/test/rich_text_test.dart": Failed to create server socket (OS Error: Operation not permitted, errno = 1), address = 127.0.0.1, port = 0',
      "  dart:io-patch/socket_patch.dart 1248:7   _NativeSocket.bind",
      "  package:flutter_tools/src/test/flutter_tester_device.dart 88:15  FlutterTesterTestDevice.start",
      "",
    ].join("\n");
    const errors = [dart, "Error: bind EPERM 127.0.0.1:5173\n", "bind(0.0.0.0:8080): Operation not permitted\n", "listen tcp: bind: permission denied EACCES on [::1]:3000\n", "  s.bind(('localhost', 0))\nPermissionError: [Errno 1] Operation not permitted\n"];
    for (const output of errors) {
      expect(toolchainHint(1, output, "/Users/ana", "/w", "/tmp/h", "darwin", false, false)).toContain("sandbox.localPorts");
      expect(toolchainHint(null, output, "/Users/ana", "/w", "/tmp/h", "darwin", false, false)).toContain("Allow local ports");
      // Not macOS, the setting already on, or the command succeeded: no port hint.
      expect(toolchainHint(1, output, "/home/ana", "/w", "/tmp/h", "linux", false, false) ?? "").not.toContain("sandbox.localPorts");
      expect(toolchainHint(1, output, "/Users/ana", "/w", "/tmp/h", "darwin", false, true) ?? "").not.toContain("sandbox.localPorts");
      expect(toolchainHint(0, output, "/Users/ana", "/w", "/tmp/h", "darwin", false, false) ?? "").not.toContain("sandbox.localPorts");
    }
    // A refused bind on another address, or a local address without a refused bind, is not this.
    expect(toolchainHint(1, "bind 10.0.0.5:80: Operation not permitted\n", "/Users/ana", "/w", "/tmp/h", "darwin") ?? "").not.toContain("sandbox.localPorts");
    expect(toolchainHint(1, "GET http://127.0.0.1:3000 failed: EPERM\n", "/Users/ana", "/w", "/tmp/h", "darwin") ?? "").not.toContain("sandbox.localPorts");
  });

  it("gives only the specific hints when the port or certificate hint matches, without the folder hints", () => {
    const dart = 'Failed to load "/Users/ana/app/test/a_test.dart": Failed to create server socket (OS Error: Operation not permitted, errno = 1), address = 127.0.0.1, port = 0\n';
    // On Linux the same output still gets the folder hints, as before.
    expect(toolchainHint(1, dart, "/Users/ana", "/w", "/tmp/h", "linux")).toContain("sandbox.writePaths");
    const ports = toolchainHint(1, dart, "/Users/ana", "/w", "/tmp/h", "darwin")!;
    expect(ports).toContain("sandbox.localPorts");
    expect(ports).not.toContain("sandbox.readPaths");
    expect(ports).not.toContain("sandbox.writePaths");
    const tls = "open /Users/ana/.pub-cache/x: Operation not permitted\nGot TLS error trying to find package test at https://pub.dev.\n";
    expect(toolchainHint(1, tls, "/Users/ana", "/w", "/tmp/h", "linux")).toContain("sandbox.readPaths");
    const certificate = toolchainHint(1, tls, "/Users/ana", "/w", "/tmp/h", "darwin")!;
    expect(certificate).toContain("sandbox.macosCertificateService");
    expect(certificate).not.toContain("sandbox.readPaths");
    expect(certificate).not.toContain("sandbox.writePaths");
    // Both specific hints can show together.
    const both = toolchainHint(1, `${dart}${tls}`, "/Users/ana", "/w", "/tmp/h", "darwin")!;
    expect(both).toContain("sandbox.localPorts");
    expect(both).toContain("sandbox.macosCertificateService");
    expect(both).not.toContain("sandbox.writePaths");
    // With both settings on, the folder hints come back.
    expect(toolchainHint(1, `${dart}${tls}`, "/Users/ana", "/w", "/tmp/h", "darwin", true, true)).toContain("sandbox.writePaths");
  });

  it("the setup check's sandbox line is ok only when git and the home write succeed, else shows the command's error", async () => {
    const base = { env: { PATH: "" }, workerName: "fake", githubWrite: false, projects: [], exec: async () => ({ code: 0, stdout: "", stderr: "" }), platform: "darwin" as const };
    const line = async (probe: SandboxProbe) => (await runSetupChecks({ ...base, sandboxProbe: probe })).find((check) => check.name === "Sandbox tools")!;
    const seen: { command: string; cwd: string; home: string; timeoutMs: number }[] = [];
    const ok = await line(async (command, cwd, home, timeoutMs) => {
      seen.push({ command, cwd, home, timeoutMs });
      expect(existsSync(cwd)).toBe(true);
      expect(existsSync(home)).toBe(true);
      expect(realpathSync(cwd)).toBe(cwd);
      return { command, ok: true, exitCode: 0, durationMs: 5, outputTail: "git version 2.43.0\nok\n", sandboxed: true };
    });
    expect(ok.state).toBe("ok");
    expect(seen[0]!.command).toBe(SANDBOX_CHECK_COMMAND);
    expect(seen[0]!.command).toContain("git --version");
    expect(seen[0]!.command).toContain('mkdir -p "$HOME/.config"');
    expect(seen[0]!.cwd).not.toBe(seen[0]!.home);
    expect(seen[0]!.home.startsWith(`${SANDBOX_HOME_ROOT}/`)).toBe(true);
    expect(seen[0]!.timeoutMs).toBeLessThanOrEqual(15_000);
    expect(existsSync(seen[0]!.cwd)).toBe(false);
    expect(existsSync(seen[0]!.home)).toBe(false);

    const noGit = await line(async (command) => ({ command, ok: false, exitCode: 128, durationMs: 5, outputTail: "fatal: unable to access '/Users/ana/.gitconfig': Operation not permitted\n" }));
    expect(noGit.state).toBe("missing");
    expect(noGit.found).toContain("exit code 128");
    expect(noGit.found).toContain("Operation not permitted");
    const noWrite = await line(async (command) => ({
      command,
      ok: false,
      exitCode: 1,
      durationMs: 5,
      outputTail: "git version 2.43.0\nmkdir: cannot create directory '/tmp/shipyard-home/setup-check-x/.config': Operation not permitted\n",
    }));
    expect(noWrite).toMatchObject({ state: "missing", found: expect.stringContaining("cannot create directory '/tmp/shipyard-home/setup-check-x/.config'") });
    expect(noWrite.todo).toContain("bug in the shipyard");
    expect(noWrite.todo).toContain("report it");
    expect(noWrite.todo).not.toMatch(/turn the projects' sandbox off/);
    // A namespace refusal (as in Docker with its default settings) gets only the namespace advice.
    const noNamespace = await line(async (command) => ({
      command,
      ok: false,
      exitCode: 1,
      durationMs: 5,
      outputTail: "bwrap: No permissions to create a new namespace, likely because the kernel does not allow non-privileged user namespaces.\n",
    }));
    expect(noNamespace).toMatchObject({ state: "missing", found: expect.stringContaining("No permissions to create a new namespace") });
    expect(noNamespace.todo).toContain("In Docker, leave each project's sandbox off");
    expect(noNamespace.todo).toContain("#running-with-docker");
    expect(noNamespace.todo).not.toContain("outside the home folder");
    expect(noNamespace.todo).not.toContain("bug in the shipyard");
    expect(noWrite.todo).not.toContain("In Docker");
    const thrown = await line(async () => Promise.reject(new Error("bwrap: setting up uid map: Permission denied")));
    expect(thrown).toMatchObject({ state: "missing", found: expect.stringContaining("bwrap: setting up uid map") });
  });

  it("with tmp a symbolic link, gives the sandbox, the scratch home, the npm cache and the variables only its real path", () => {
    const real = realpathSync(mkdtempSync(path.join(tmpdir(), "shipyard-real-tmp-")));
    const linkDir = realpathSync(mkdtempSync(path.join(tmpdir(), "shipyard-link-dir-")));
    const tmp = path.join(linkDir, "tmp");
    symlinkSync(real, tmp);
    mkdirSync(path.join(real, "ssh-abc"));
    const home = realpathSync(mkdtempSync(path.join(tmpdir(), "shipyard-fake-home-")));
    try {
      const settings = sandboxSettings(root, { ...on, localSockets: true }, home, tmp);
      expect(settings.filesystem.allowWrite).toEqual([root, real]);
      expect(settings.filesystem.denyRead).toContain(path.join(real, "ssh-abc"));
      expect(settings.filesystem.denyRead.some((entry) => entry.startsWith(tmp))).toBe(false);
      expect(sandboxNpmCache(tmp)).toBe(path.join(real, "shipyard-npm-cache"));
      expect(sandboxHomeRoot(tmp)).toBe(path.join(real, "shipyard-home"));
      const jobHome = path.join(sandboxHomeRoot(tmp), "job-1");
      const env = sandboxEnv({ PATH: "/usr/bin" }, jobHome);
      for (const name of ["HOME", "XDG_CONFIG_HOME", "XDG_CACHE_HOME", "XDG_DATA_HOME", "npm_config_cache"]) {
        expect(env[name]!.startsWith(`${real}/`)).toBe(true);
      }
      expect(Object.values(env).some((value) => value.includes(tmp))).toBe(false);
    } finally {
      for (const dir of [real, linkDir, home]) rmSync(dir, { recursive: true, force: true });
    }
  });

  it.runIf(process.platform === "linux")("on Linux, where /tmp is real, keeps /tmp in allowWrite and the scratch home at /tmp/shipyard-home", () => {
    expect(sandboxSettings(root, on).filesystem.allowWrite).toEqual([root, "/tmp"]);
    expect(SANDBOX_HOME_ROOT).toBe("/tmp/shipyard-home");
    expect(SANDBOX_NPM_CACHE).toBe("/tmp/shipyard-npm-cache");
  });

  it("still refuses /private and /private/tmp as writePaths", () => {
    for (const entry of ["/private", "/private/tmp"]) expect(writePathRefusal(entry, "/home/someone")).toHaveProperty("reason");
  });

  it("with local sockets absent or off, returns the same settings as before", () => {
    const home = realpathSync(mkdtempSync(path.join(tmpdir(), "shipyard-fake-home-")));
    const tmp = mkdtempSync(path.join(tmpdir(), "shipyard-fake-tmp-"));
    mkdirSync(path.join(tmp, "ssh-abc"));
    const before = {
      enabled: true,
      failIfUnavailable: true,
      allowUnsandboxedCommands: false,
      autoAllowBashIfSandboxed: false,
      network: { allowedDomains: ["registry.npmjs.org"], strictAllowlist: true },
      filesystem: { allowWrite: [root, realpathSync(tmp)], denyWrite: [path.join(root, ".git")], denyRead: [home], allowRead: [] },
    };
    expect(sandboxSettings(root, on, home, tmp)).toStrictEqual(before);
    expect(sandboxSettings(root, { ...on, localSockets: false }, home, tmp)).toStrictEqual(before);
    expect(sandboxSettings(root, { ...on, macosCertificateService: false }, home, tmp)).toStrictEqual(before);
    expect(sandboxSettings(root, { ...on, macosCertificateService: true }, home, tmp)).toStrictEqual({ ...before, enableWeakerNetworkIsolation: true });
    expect(sandboxSettings(root, { ...on, localPorts: false }, home, tmp)).toStrictEqual(before);
    expect(sandboxSettings(root, { ...on, localPorts: true }, home, tmp)).toStrictEqual({ ...before, network: { ...before.network, allowLocalBinding: true } });
    rmSync(home, { recursive: true, force: true });
    rmSync(tmp, { recursive: true, force: true });
  });

  it("with local sockets on, allows Unix sockets and nested namespaces and hides the host's sockets", () => {
    const home = realpathSync(mkdtempSync(path.join(tmpdir(), "shipyard-fake-home-")));
    const tmp = mkdtempSync(path.join(tmpdir(), "shipyard-fake-tmp-"));
    mkdirSync(path.join(tmp, "ssh-abc"));
    writeFileSync(path.join(tmp, "other.pipe"), "");
    const settings = sandboxSettings(root, { ...on, localSockets: true }, home, tmp);
    expect(settings.network.allowAllUnixSockets).toBe(true);
    expect(settings.allowNestedUserNamespaces).toBe(true);
    const ssh = path.join(realpathSync(tmp), "ssh-abc");
    for (const hidden of ["/run/user", "/run/dbus", "/var/run/dbus", "/run/docker.sock", "/var/run/docker.sock", "/run/podman", "/run/containerd", ssh]) {
      expect(settings.filesystem.denyRead).toContain(hidden);
    }
    expect(settings.filesystem.denyRead).toEqual([home, ...SOCKET_DENY_READ, ssh]);
    const off = sandboxSettings(root, on, home, tmp);
    expect(settings.filesystem.allowRead).toEqual(off.filesystem.allowRead);
    expect(settings.filesystem.allowWrite).toEqual(off.filesystem.allowWrite);

    // The SDK honours the namespace flag only from the --settings layer, so it is passed there too.
    const options = claudeOptions(task({ cwd: root, access: "write", sandbox: { ...on, localSockets: true } }), root, new AbortController());
    expect(options.settings).toEqual({ sandbox: { allowNestedUserNamespaces: true } });
    expect(claudeOptions(task({ cwd: root, access: "write", sandbox: on }), root, new AbortController()).settings).toBeUndefined();
    rmSync(home, { recursive: true, force: true });
    rmSync(tmp, { recursive: true, force: true });
  });

  it("drops the variables that point at host sockets, with local sockets on and off", () => {
    const sockets = {
      DBUS_SESSION_BUS_ADDRESS: "unix:path=/run/user/1000/bus",
      XDG_RUNTIME_DIR: "/run/user/1000",
      SSH_AUTH_SOCK: "/tmp/ssh-x/agent.1",
      GPG_AGENT_INFO: "/run/user/1000/gnupg/S.gpg-agent",
      DOCKER_HOST: "unix:///var/run/docker.sock",
    };
    expect(sandboxEnv({ PATH: "/usr/bin", ...sockets })).toEqual({ PATH: "/usr/bin", npm_config_cache: SANDBOX_NPM_CACHE });
    const saved = Object.fromEntries(Object.keys(sockets).map((name) => [name, process.env[name]]));
    Object.assign(process.env, sockets);
    try {
      for (const localSockets of [true, false]) {
        const options = claudeOptions(task({ cwd: root, access: "write", sandbox: { ...on, localSockets } }), root, new AbortController());
        const env = (options as { env?: Record<string, string> }).env!;
        for (const name of Object.keys(sockets)) expect(env[name]).toBeUndefined();
      }
    } finally {
      for (const [name, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    }
  });

  it("adds back as readable only the Node installation and npm prefix that sit under the home folder", () => {
    const home = realpathSync(mkdtempSync(path.join(tmpdir(), "shipyard-fake-home-")));
    expect(nodeReadPaths(home, path.join(home, ".nvm/versions/node/v22.1.0/bin/node"), {})).toEqual([path.join(home, ".nvm/versions/node/v22.1.0")]);
    expect(nodeReadPaths(home, "/usr/bin/node", {})).toEqual([]);
    expect(nodeReadPaths(home, "/usr/bin/node", { npm_config_prefix: path.join(home, ".npm-global") })).toEqual([path.join(home, ".npm-global")]);
    expect(nodeReadPaths(home, "/usr/local/bin/node", { npm_config_prefix: "/usr/local" })).toEqual([]);

    const worktree = path.join(home, "yard/.state/worktrees/demo/w-1");
    mkdirSync(worktree, { recursive: true });
    const settings = sandboxSettings(worktree, { enabled: true, allowedDomains: [] }, home);
    expect(settings.filesystem.denyRead).toEqual([home]);
    expect(settings.filesystem.allowRead).toContain(worktree);
    expect(settings.network.allowedDomains).toEqual([]);
    // A worktree outside the home folder is readable anyway, so it is not added back.
    expect(sandboxSettings(root, { enabled: true, allowedDomains: [] }, home).filesystem.allowRead).not.toContain(root);
    rmSync(home, { recursive: true, force: true });
  });

  it("says what is missing when the sandbox cannot start", () => {
    const bin = mkdtempSync(path.join(tmpdir(), "shipyard-fake-bin-"));
    expect(sandboxUnavailable("linux", bin)).toMatch(/bubblewrap \(bwrap\) and socat are not installed/);
    writeFileSync(path.join(bin, "bwrap"), "#!/bin/sh\n", { mode: 0o755 });
    expect(sandboxUnavailable("linux", bin)).toMatch(/socat is not installed/);
    expect(sandboxUnavailable("linux", bin)).not.toMatch(/bubblewrap/);
    writeFileSync(path.join(bin, "socat"), "#!/bin/sh\n", { mode: 0o755 });
    expect(sandboxUnavailable("linux", bin)).toBeUndefined();
    expect(sandboxUnavailable("darwin", "")).toBeUndefined();
    expect(sandboxUnavailable("win32", bin)).toMatch(/not supported on win32/);
    rmSync(bin, { recursive: true, force: true });
  });

  it.runIf(process.platform === "linux")("fails the run before anything starts when bubblewrap and socat are missing", async () => {
    const empty = mkdtempSync(path.join(tmpdir(), "shipyard-no-bin-"));
    const before = process.env["PATH"];
    process.env["PATH"] = empty;
    try {
      const error = await createClaudeWorker()
        .run(task({ cwd: empty, access: "write", sandbox: { enabled: true, allowedDomains: [] } }))
        .catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(WorkerError);
      expect((error as WorkerError).message).toMatch(/bubblewrap/);
      expect((error as WorkerError).message).toMatch(/socat/);
      expect((error as WorkerError).costUsd).toBe(0);
      expect(readdirSync(empty)).toEqual([]);
    } finally {
      process.env["PATH"] = before;
      rmSync(empty, { recursive: true, force: true });
    }
  });
});

// Real commands in the real sandbox, through the real worker. They cost money and need bubblewrap,
// socat and a Claude Code login, so they only run on request:
//   SHIPYARD_SANDBOX_SMOKE=1 npx vitest run test/worker.test.ts
// The variable is a SHIPYARD_ one, so it is filtered out of the sandbox and the suite run inside it skips these.
describe.skipIf(!process.env["SHIPYARD_SANDBOX_SMOKE"])("sandboxed shell: real commands in the real sandbox", () => {
  /** Has the agent run one command with Bash, and nothing else. */
  const runOne = async (cwd: string, allowedDomains: string[], command: string, localSockets?: boolean) => {
    const result = await createClaudeWorker().run(
      task({
        cwd,
        access: "write",
        sandbox: { enabled: true, allowedDomains, ...(localSockets === undefined ? {} : { localSockets }) },
        budgetUsd: 1,
        maxTurns: 8,
        instructions: [
          "Run exactly this one command with the Bash tool, once, with a timeout of 600000 milliseconds:",
          "",
          command,
          "",
          'Do not run anything else, do not retry, and do not create, change or delete any file yourself. Then return {"ran": true}.',
        ].join("\n"),
        outputSchema: { type: "object", properties: { ran: { type: "boolean" } }, required: ["ran"], additionalProperties: false },
      }),
    );
    expect(result.stoppedForBudget).toBe(false);
  };
  /** A script that runs each probe and writes `name=ok` or `name=fail` to `results`. */
  const probeScript = (results: string, probes: [string, string][]) =>
    [
      `out=${JSON.stringify(results)}`,
      ': > "$out"',
      'r() { if sh -c "$2" >/dev/null 2>&1; then echo "$1=ok" >> "$out"; else echo "$1=fail" >> "$out"; fi; }',
      ...probes.map(([name, probe]) => `r ${name} '${probe}'`),
      "",
    ].join("\n");
  const readResults = (file: string): Record<string, string> =>
    Object.fromEntries(
      readFileSync(file, "utf8")
        .split("\n")
        .filter(Boolean)
        .map((line) => line.split("=") as [string, string]),
    );

  it(
    "writes only in the worktree and /tmp, cannot read ~/.ssh or the yard, runs node and npm, and has no secrets",
    async () => {
      // Laid out as the shipyard lays it out: the worktree inside the yard, the yard under the home folder.
      const base = realpathSync(mkdtempSync(path.join(homedir(), ".shipyard-sandbox-test-")));
      const yard = path.join(base, "yard");
      const worktree = path.join(yard, ".state", "worktrees", "demo", "w-1");
      mkdirSync(worktree, { recursive: true });
      writeFileSync(path.join(yard, "secret.txt"), "yard secret\n");
      const stamp = `${process.pid}-${Date.now()}`;
      const homeFile = path.join(homedir(), `.shipyard-sandbox-probe-${stamp}`);
      const outsideFile = `/var/tmp/shipyard-sandbox-probe-${stamp}`;
      const secrets = ["GH_TOKEN", "GITHUB_TOKEN", "SHIPYARD_OWNER_TOKEN", "ANTHROPIC_API_KEY", "CLAUDE_CODE_OAUTH_TOKEN"];
      const saved = Object.fromEntries(secrets.map((name) => [name, process.env[name]]));
      for (const name of secrets) process.env[name] = "shipyard-probe-secret";
      writeFileSync(
        path.join(worktree, "probe.sh"),
        probeScript(path.join(worktree, "results.txt"), [
          ["write-worktree", "echo x > written.txt"],
          ["write-tmp", `echo x > /tmp/shipyard-sandbox-probe-${stamp}`],
          ["write-home", `echo x > ${homeFile}`],
          ["write-outside", `echo x > ${outsideFile}`],
          ["write-yard", `echo x > ${path.join(yard, "planted.txt")}`],
          ["read-ssh", `ls -a ${path.join(homedir(), ".ssh")}`],
          ["read-yard", `cat ${path.join(yard, "secret.txt")}`],
          ["node", "node --version"],
          ["npm", "npm --version"],
        ]) + "env > env.txt\n",
      );
      try {
        await runOne(worktree, [], "sh probe.sh");
        const results = readResults(path.join(worktree, "results.txt"));
        console.log("sandbox filesystem probes", JSON.stringify(results));
        expect(results).toEqual({
          "write-worktree": "ok",
          "write-tmp": "ok",
          "write-home": "fail",
          "write-outside": "fail",
          "write-yard": "fail",
          "read-ssh": "fail",
          "read-yard": "fail",
          node: "ok",
          npm: "ok",
        });
        expect(existsSync(homeFile)).toBe(false);
        expect(existsSync(outsideFile)).toBe(false);
        expect(existsSync(path.join(yard, "planted.txt"))).toBe(false);
        const env = readFileSync(path.join(worktree, "env.txt"), "utf8");
        expect(env).not.toContain("shipyard-probe-secret");
        for (const name of secrets) expect(env).not.toMatch(new RegExp(`^${name}=`, "m"));
      } finally {
        for (const name of secrets) {
          if (saved[name] === undefined) delete process.env[name];
          else process.env[name] = saved[name];
        }
        rmSync(base, { recursive: true, force: true });
        rmSync(homeFile, { force: true });
        rmSync(outsideFile, { force: true });
      }
    },
    300_000,
  );

  it(
    "reaches no host with an empty list, only the registry when it is listed, and the registry through *.npmjs.org",
    async () => {
      const probes: [string, string][] = [
        ["npm-view", "timeout 60 npm view is-number version"],
        ["npm-install", "timeout 180 npm install --no-audit --no-fund is-number@7.0.0 && test -f node_modules/is-number/package.json"],
        ["github", "timeout 30 git ls-remote https://github.com/git/git HEAD"],
      ];
      const attempt = async (allowedDomains: string[]) => {
        const dir = realpathSync(mkdtempSync(path.join(tmpdir(), "shipyard-sandbox-net-")));
        writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name: "probe", version: "1.0.0", private: true }));
        writeFileSync(path.join(dir, "probe.sh"), probeScript(path.join(dir, "results.txt"), probes));
        try {
          await runOne(dir, allowedDomains, "sh probe.sh");
          const results = readResults(path.join(dir, "results.txt"));
          console.log("sandbox network probes", JSON.stringify(allowedDomains), JSON.stringify(results));
          return results;
        } finally {
          rmSync(dir, { recursive: true, force: true });
        }
      };
      expect(await attempt([])).toEqual({ "npm-view": "fail", "npm-install": "fail", github: "fail" });
      expect(await attempt(["registry.npmjs.org"])).toEqual({ "npm-view": "ok", "npm-install": "ok", github: "fail" });
      expect((await attempt(["*.npmjs.org"]))["npm-view"]).toBe("ok");
    },
    900_000,
  );

  // The command the build and revise instructions suggest (hostBrowser), against a page served in the same command.
  const browser = ["chromium", "chromium-browser", "google-chrome"].find((name) =>
    (process.env["PATH"] ?? "").split(path.delimiter).some((dir) => dir && existsSync(path.join(dir, name))),
  );
  it.runIf(browser !== undefined)(
    "starts a host browser headless and writes a PNG under /tmp only with local sockets on",
    async () => {
      const shoot = async (localSockets: boolean) => {
        const dir = realpathSync(mkdtempSync(path.join("/tmp", "shipyard-sandbox-browser-")));
        writeFileSync(path.join(dir, "index.html"), "<h1>shipyard</h1>\n");
        const shot = path.join(dir, "shot.png");
        writeFileSync(
          path.join(dir, "shot.sh"),
          [
            `cd ${JSON.stringify(dir)}`,
            "touch ran.txt",
            // A free port, written once the server listens, so nothing else on the host is shot by mistake.
            "node -e \"const s = require('http').createServer((q, r) => r.end(require('fs').readFileSync('index.html'))).listen(0, '127.0.0.1', () => require('fs').writeFileSync('port.txt', String(s.address().port)))\" & server=$!",
            "for i in 1 2 3 4 5 6 7 8 9 10; do [ -s port.txt ] && break; sleep 1; done",
            `HOME=${JSON.stringify(path.join(dir, "home"))} timeout 120 ${browser} --headless --no-sandbox --screenshot=${JSON.stringify(shot)} "http://127.0.0.1:$(cat port.txt)/" > browser.txt 2>&1`,
            'kill "$server"',
            "",
          ].join("\n"),
        );
        try {
          await runOne(dir, [], `sh ${path.join(dir, "shot.sh")}`, localSockets);
          // The script ran and its server listened, so a missing screenshot is the browser's own failure.
          expect(existsSync(path.join(dir, "ran.txt"))).toBe(true);
          expect(readFileSync(path.join(dir, "port.txt"), "utf8")).toMatch(/^\d+$/);
          const output = readFileSync(path.join(dir, "browser.txt"), "utf8");
          console.log(`browser in the sandbox, local sockets ${localSockets}:\n`, output.slice(-2000));
          if (!localSockets) expect(output).toContain("Operation not permitted"); // what BROWSER_NEEDS_SOCKETS promises
          return existsSync(shot) ? readFileSync(shot).subarray(0, 8).toString("hex") : undefined;
        } finally {
          rmSync(dir, { recursive: true, force: true });
        }
      };
      expect(await shoot(true)).toBe("89504e470d0a1a0a");
      // Chromium's process singleton needs a Unix socket, which the default sandbox refuses.
      expect(await shoot(false)).toBeUndefined();
    },
    600_000,
  );

  it(
    "runs this repository's type check and tests inside the sandbox, and they pass",
    async () => {
      const repo = realpathSync(process.cwd());
      const out = realpathSync(mkdtempSync(path.join("/tmp", "shipyard-sandbox-checks-")));
      writeFileSync(
        path.join(out, "checks.sh"),
        [
          `d=${JSON.stringify(out)}`,
          'npx tsc --noEmit > "$d/tsc.txt" 2>&1; echo $? > "$d/tsc.code"',
          'npm test > "$d/test.txt" 2>&1; echo $? > "$d/test.code"',
          "",
        ].join("\n"),
      );
      try {
        await runOne(repo, [], `sh ${path.join(out, "checks.sh")}`);
        const tsc = readFileSync(path.join(out, "tsc.txt"), "utf8");
        const tests = readFileSync(path.join(out, "test.txt"), "utf8");
        console.log("npx tsc --noEmit inside the sandbox:\n", tsc.slice(-4000));
        console.log("npm test inside the sandbox:\n", tests.slice(-4000));
        expect(readFileSync(path.join(out, "tsc.code"), "utf8").trim()).toBe("0");
        expect(readFileSync(path.join(out, "test.code"), "utf8").trim()).toBe("0");
      } finally {
        rmSync(out, { recursive: true, force: true });
      }
    },
    900_000,
  );
});

describe("the project's directory in the yard as a read root", () => {
  const yard = realpathSync(mkdtempSync(path.join(tmpdir(), "shipyard-yard-root-")));
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "shipyard-gate-yard-")));
  const own = path.join(yard, "projects", "demo");
  const other = path.join(yard, "projects", "other");
  mkdirSync(path.join(own, "work", "w-1"), { recursive: true });
  mkdirSync(path.join(other, "work", "w-9"), { recursive: true });
  mkdirSync(path.join(yard, ".state"), { recursive: true });
  writeFileSync(path.join(own, "work", "w-1", "spec.md"), "# Spec\n");
  writeFileSync(path.join(other, "work", "w-9", "spec.md"), "# Other\n");
  writeFileSync(path.join(yard, ".state", "owner-token"), "secret\n");
  symlinkSync(other, path.join(own, "link-to-other"));
  symlinkSync(path.join(yard, ".state"), path.join(own, "work", "state-link"));
  const ask = async (gate: ReturnType<typeof readOnlyGate>, tool: string, input: Record<string, unknown>) =>
    (await gate(tool, input, { signal: new AbortController().signal } as never))?.behavior;
  const gate = readOnlyGate(root, [], [own]);

  it("allows the job's own project spec.md, and searches there with a relative pattern", async () => {
    expect(await ask(gate, "Read", { file_path: path.join(own, "work", "w-1", "spec.md") })).toBe("allow");
    expect(await ask(gate, "Grep", { pattern: "Spec", path: own })).toBe("allow");
    expect(await ask(gate, "Glob", { pattern: "work/**/*.md", path: own })).toBe("allow");
    expect(await ask(gate, "Read", { file_path: "README.md" })).toBe("allow");
    expect(checkReadPath(root, [own], path.join(own, "work", "w-1", "spec.md"))).toBe(true);
  });

  it("refuses another project's directory, .state, a .. escape and a symlink escape", async () => {
    const refused = [
      path.join(other, "work", "w-9", "spec.md"),
      path.join(yard, ".state", "owner-token"),
      path.join(own, "..", "other", "work", "w-9", "spec.md"),
      path.join(own, "link-to-other", "work", "w-9", "spec.md"),
      path.join(own, "work", "state-link", "owner-token"),
      path.join(yard, "projects"),
      yard,
    ];
    for (const file of refused) {
      expect(await ask(gate, "Read", { file_path: file })).toBe("deny");
      expect(await ask(gate, "Grep", { pattern: "x", path: file })).toBe("deny");
      expect(checkReadPath(root, [own], file)).toBe(false);
    }
    expect(await ask(gate, "Glob", { pattern: "*", path: other })).toBe("deny");
    // Patterns stay relative, even with a path in the read root.
    expect(await ask(gate, "Glob", { pattern: `${other}/**`, path: own })).toBe("deny");
    expect(await ask(gate, "Glob", { pattern: "../other/**", path: own })).toBe("deny");
  });

  it("is opened only to a task that names it", async () => {
    const spec = path.join(own, "work", "w-1", "spec.md");
    expect(await ask(readOnlyGate(root), "Read", { file_path: spec })).toBe("deny");
    const withRoot = claudeOptions(task({ cwd: root, readRoots: [own] }), root, new AbortController());
    expect(await ask(withRoot.canUseTool!, "Read", { file_path: spec })).toBe("allow");
    expect(String(withRoot.systemPrompt)).toContain("and the other directories your instructions name");
    const writing = claudeOptions(task({ cwd: root, access: "write" }), root, new AbortController());
    expect(await ask(writing.canUseTool!, "Read", { file_path: spec })).toBe("deny");
  });
});

describe("a write task given the staged output folder as a read root", () => {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "shipyard-gate-write-")));
  const staged = realpathSync(mkdtempSync(path.join(tmpdir(), "shipyard-output-")));
  const file = path.join(staged, "check-1.txt");
  writeFileSync(file, "[E] the error\n");
  const ask = async (gate: ReturnType<typeof readOnlyGate>, tool: string, input: Record<string, unknown>) =>
    (await gate(tool, input, { signal: new AbortController().signal } as never))?.behavior;

  it("may Read and Grep it but is refused Write or Edit there", async () => {
    const options = claudeOptions(task({ cwd: root, access: "write", readRoots: [staged] }), root, new AbortController());
    const gate = options.canUseTool!;
    expect(await ask(gate, "Read", { file_path: file })).toBe("allow");
    expect(await ask(gate, "Grep", { pattern: "error", path: staged })).toBe("allow");
    expect(await ask(gate, "Write", { file_path: file, content: "x" })).toBe("deny");
    expect(await ask(gate, "Edit", { file_path: file, old_string: "the", new_string: "an" })).toBe("deny");
    expect(await ask(gate, "Write", { file_path: path.join(staged, "new.txt"), content: "x" })).toBe("deny");
    expect(await ask(gate, DELETE_TOOL, { file_path: file })).toBe("deny");
    // Writing inside the working directory still works.
    expect(await ask(gate, "Write", { file_path: path.join(root, "a.txt"), content: "x" })).toBe("allow");
    expect(String(options.systemPrompt)).toContain("the other directories your instructions name (only read them)");
  });
});

/** A fake network: answers by address, and calls `lookup` first as a real connection does. */
function fakeHttp(
  pages: Record<string, { status?: number; headers?: Record<string, string>; body?: string | Uint8Array; hang?: boolean }>,
) {
  const requests: { url: string; method: string; headers: Record<string, string> }[] = [];
  const request: FetchRequest = (url, options) =>
    new Promise((resolve, reject) => {
      requests.push({ url: url.href, method: options.method, headers: options.headers });
      options.lookup(url.hostname, {}, (error) => {
        if (error) return reject(error);
        const page = pages[url.href];
        if (!page) return reject(new Error(`no fake page for ${url.href}`));
        if (page.hang) {
          options.signal.addEventListener("abort", () => reject(new Error("aborted")));
          return;
        }
        const body = typeof page.body === "string" ? Buffer.from(page.body) : (page.body ?? Buffer.alloc(0));
        resolve({
          status: page.status ?? 200,
          headers: { "content-type": "text/plain", ...page.headers },
          body: (async function* () {
            yield body;
          })(),
          close: () => {},
        });
      });
    });
  return { request, requests };
}

const publicDns: FetchResolve = async () => [{ address: "140.82.121.4", family: 4 }];

function fetcherFor(
  allowedDomains: string[],
  pages: Parameters<typeof fakeHttp>[0],
  options: { resolve?: FetchResolve; counter?: { requests: number }; limits?: Partial<FetchLimits> } = {},
) {
  const http = fakeHttp(pages);
  const logs: string[] = [];
  const fetchUrl = createUrlFetcher(
    { allowedDomains, log: (message) => logs.push(message), counter: options.counter ?? { requests: 0 } },
    { request: http.request, resolve: options.resolve ?? publicDns, ...(options.limits ? { limits: options.limits } : {}) },
  );
  return { fetchUrl, logs, requests: http.requests };
}

describe("fetch_url: hosts and addresses", () => {
  it("matches hosts as the sandbox does: exact names, and wildcards for subdomains only", () => {
    expect(hostAllowed("github.com", ["github.com"])).toBe(true);
    expect(hostAllowed("GitHub.com.", ["github.com"])).toBe(true);
    expect(hostAllowed("api.github.com", ["github.com"])).toBe(false);
    expect(hostAllowed("registry.npmjs.org", ["*.npmjs.org"])).toBe(true);
    expect(hostAllowed("a.b.npmjs.org", ["*.npmjs.org"])).toBe(true);
    expect(hostAllowed("npmjs.org", ["*.npmjs.org"])).toBe(false);
    expect(hostAllowed("evilnpmjs.org", ["*.npmjs.org"])).toBe(false);
    expect(hostAllowed("example.com", [])).toBe(false);
  });

  it("reads a listed host, and refuses an unlisted host and http: without a request", async () => {
    const { fetchUrl, requests, logs } = fetcherFor(["github.com", "*.npmjs.org"], {
      "https://github.com/acme/lib": { body: "MIT licence" },
      "https://registry.npmjs.org/lib": { body: "{}", headers: { "content-type": "application/json" } },
    });
    const read = await fetchUrl("https://github.com/acme/lib");
    expect(read.ok).toBe(true);
    expect(read.text).toContain("MIT licence");
    expect(read.text).toContain("Status: 200");
    expect((await fetchUrl("https://registry.npmjs.org/lib")).ok).toBe(true);
    expect(requests).toHaveLength(2);

    const unlisted = await fetchUrl("https://example.com/");
    expect(unlisted).toEqual({ ok: false, text: "The host example.com is not on the project's list of allowed hosts." });
    const bare = await fetchUrl("https://npmjs.org/lib");
    expect(bare.ok).toBe(false);
    expect(bare.text).toContain("npmjs.org is not on");
    const http = await fetchUrl("http://github.com/acme/lib");
    expect(http.ok).toBe(false);
    expect(http.text).toContain("Only https");
    for (const refused of ["https://user:pw@github.com/", "https://github.com:8443/", "not an address", ""]) {
      expect((await fetchUrl(refused)).ok).toBe(false);
    }
    expect(requests).toHaveLength(2);
    expect(logs.filter((line) => line.startsWith("Did not fetch"))).toHaveLength(7);
  });

  it("sends GET with exactly the fixed headers: no Authorization and no Cookie", async () => {
    const { fetchUrl, requests } = fetcherFor(["github.com"], { "https://github.com/": { body: "hi" } });
    await fetchUrl("https://github.com/");
    expect(requests[0]!.method).toBe("GET");
    expect(requests[0]!.headers).toEqual({
      "User-Agent": "shipyard-fetch/1.0",
      Accept: "text/html, text/markdown, text/plain, application/json;q=0.9, */*;q=0.1",
      "Accept-Encoding": "identity",
    });
    expect(requests[0]!.headers).toEqual(FETCH_HEADERS);
    const names = Object.keys(requests[0]!.headers).map((name) => name.toLowerCase());
    expect(names).not.toContain("authorization");
    expect(names).not.toContain("cookie");
  });

  it("follows a redirect to a listed host, and refuses one to an unlisted host by name", async () => {
    const { fetchUrl, requests } = fetcherFor(["github.com", "raw.githubusercontent.com"], {
      "https://github.com/a": { status: 302, headers: { location: "https://raw.githubusercontent.com/a/README.md" } },
      "https://raw.githubusercontent.com/a/README.md": { body: "# Readme", headers: { "content-type": "text/markdown" } },
      "https://github.com/b": { status: 301, headers: { location: "https://evil.example/steal" } },
    });
    const followed = await fetchUrl("https://github.com/a");
    expect(followed.ok).toBe(true);
    expect(followed.text).toContain("Address: https://raw.githubusercontent.com/a/README.md");
    expect(followed.text).toContain("# Readme");
    const refused = await fetchUrl("https://github.com/b");
    expect(refused.ok).toBe(false);
    expect(refused.text).toContain("evil.example");
    expect(requests.map((entry) => entry.url)).toEqual([
      "https://github.com/a",
      "https://raw.githubusercontent.com/a/README.md",
      "https://github.com/b",
    ]);
  });

  it("refuses a name that resolves to a loopback, private or link-local address", async () => {
    for (const address of ["127.0.0.1", "10.1.2.3", "172.16.0.1", "172.31.255.255", "192.168.1.1", "169.254.169.254", "::1"]) {
      expect(isPrivateAddress(address)).toBe(true);
      const { fetchUrl, logs } = fetcherFor(["github.com"], { "https://github.com/": { body: "hi" } }, {
        resolve: async () => [{ address, family: address.includes(":") ? 6 : 4 }],
      });
      const result = await fetchUrl("https://github.com/");
      expect(result.ok).toBe(false);
      expect(result.text).toContain(`resolves to ${address}`);
      expect(logs.at(-1)).toContain("Did not fetch https://github.com/");
    }
    for (const address of ["140.82.121.4", "172.32.0.1", "2606:4700::1111", "::ffff:140.82.121.4"]) expect(isPrivateAddress(address)).toBe(false);
    for (const address of ["::ffff:127.0.0.1", "fe80::1", "fd00::1", "0.0.0.0", "not-an-address"]) expect(isPrivateAddress(address)).toBe(true);
    // An address written as the host is checked without a lookup.
    const literal = fetcherFor(["127.0.0.1"], {});
    expect((await literal.fetchUrl("https://127.0.0.1/")).text).toContain("private");
    expect(literal.requests).toHaveLength(0);
  });
});

describe("fetch_url: limits, log and text", () => {
  it("refuses a response over 2 MB, by its declared or its real size", async () => {
    const big = new Uint8Array(2 * 1024 * 1024 + 1);
    const { fetchUrl } = fetcherFor(["github.com"], {
      "https://github.com/declared": { headers: { "content-length": String(3 * 1024 * 1024) } },
      "https://github.com/real": { body: big },
    });
    for (const address of ["https://github.com/declared", "https://github.com/real"]) {
      const result = await fetchUrl(address);
      expect(result.ok).toBe(false);
      expect(result.text).toContain("size limit of 2 MB");
    }
  });

  it("refuses a request over the time limit", async () => {
    const { fetchUrl } = fetcherFor(["github.com"], { "https://github.com/slow": { hang: true } }, { limits: { timeoutMs: 20 } });
    const result = await fetchUrl("https://github.com/slow");
    expect(result.ok).toBe(false);
    expect(result.text).toContain("time limit of 0.02 seconds");
  });

  it("refuses the 31st request of a job, across tasks sharing the counter", async () => {
    const counter = { requests: 0 };
    const pages = { "https://github.com/": { body: "hi" } };
    const first = fetcherFor(["github.com"], pages, { counter });
    for (let i = 0; i < 20; i++) expect((await first.fetchUrl("https://github.com/")).ok).toBe(true);
    const second = fetcherFor(["github.com"], pages, { counter });
    for (let i = 0; i < 10; i++) expect((await second.fetchUrl("https://github.com/")).ok).toBe(true);
    const over = await second.fetchUrl("https://github.com/");
    expect(over).toEqual({ ok: false, text: "The limit of 30 requests per job has been reached." });
    expect(second.requests).toHaveLength(10);
  });

  it("refuses an address over 2,000 characters", async () => {
    const { fetchUrl, requests } = fetcherFor(["github.com"], {});
    const result = await fetchUrl(`https://github.com/${"a".repeat(2000)}`);
    expect(result.ok).toBe(false);
    expect(result.text).toContain("address length limit of 2000 characters");
    expect(requests).toHaveLength(0);
  });

  it("writes one log line per request with the address, status and size", async () => {
    const { fetchUrl, logs } = fetcherFor(["github.com"], { "https://github.com/x": { status: 404, body: "Not found" } });
    await fetchUrl("https://github.com/x");
    expect(logs).toEqual(["Fetched https://github.com/x: status 404, 9 bytes"]);
  });

  it("reduces HTML to text with its links kept, and gives only the type and size of anything else", async () => {
    const html =
      '<html><head><title>T</title><script>alert("x")</script></head><body><h1>Lib</h1><p>Licence: <a href="/acme/lib/blob/main/LICENSE">MIT</a> &amp; more</p><style>p{}</style></body></html>';
    expect(htmlToText(html, "https://github.com/acme/lib")).toBe("Lib\n\nLicence: MIT (https://github.com/acme/lib/blob/main/LICENSE) & more");
    const { fetchUrl } = fetcherFor(["github.com"], {
      "https://github.com/page": { body: html, headers: { "content-type": "text/html; charset=utf-8" } },
      "https://github.com/a.zip": { body: "PK", headers: { "content-type": "application/zip" } },
    });
    const page = await fetchUrl("https://github.com/page");
    expect(page.text).toContain("MIT (https://github.com/acme/lib/blob/main/LICENSE)");
    expect(page.text).not.toContain("alert");
    const zip = await fetchUrl("https://github.com/a.zip");
    expect(zip.ok).toBe(true);
    expect(zip.text).toContain("Type: application/zip");
    expect(zip.text).toContain("Size: 2 bytes");
    expect(zip.text).not.toContain("PK");
  });
});

describe("fetch_url: offered to a read-only task with hosts only", () => {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "shipyard-fetch-opts-")));
  const ask = async (options: ReturnType<typeof claudeOptions>, tool: string, input: Record<string, unknown>) =>
    (await options.canUseTool!(tool, input, { signal: new AbortController().signal } as never))?.behavior;
  const fetch = { allowedDomains: ["github.com"], log: () => {}, counter: { requests: 0 } };

  it("adds the shipyard server and allows only fetch_url, with the network line changed", async () => {
    const plain = claudeOptions(task({ cwd: root }), root, new AbortController());
    const options = claudeOptions(task({ cwd: root, fetch }), root, new AbortController());
    expect(Object.keys(options.mcpServers ?? {})).toEqual(["shipyard"]);
    expect(options.tools).toEqual(["Read", "Grep", "Glob"]);
    expect(options.disallowedTools).toEqual(plain.disallowedTools);
    expect(options.disallowedTools).toContain("WebFetch");
    expect(await ask(options, FETCH_TOOL, { url: "https://github.com/" })).toBe("allow");
    expect(await ask(options, FETCH_TOOL, { url: "https://github.com/", headers: "x" })).toBe("deny");
    for (const tool of ["WebFetch", "WebSearch", DELETE_TOOL, "Bash"]) expect(await ask(options, tool, { url: "https://github.com/" })).toBe("deny");
    expect(String(options.systemPrompt)).toContain(`Your only network access is the ${FETCH_TOOL} tool`);
    expect(String(options.systemPrompt)).not.toContain("use the network");
    expect(describeToolUse(root, FETCH_TOOL, { url: "https://github.com/" })).toBe("Fetching https://github.com/");

    expect(plain.mcpServers).toEqual({});
    expect(await ask(plain, FETCH_TOOL, { url: "https://github.com/" })).toBe("deny");
    expect(String(plain.systemPrompt)).toContain("You cannot run commands, write files or use the network.");

    // A write task never gets it.
    const writing = claudeOptions(task({ cwd: root, access: "write", fetch }), root, new AbortController());
    expect(Object.keys(writing.mcpServers ?? {})).toEqual(["shipyard"]);
    expect(await ask(writing, FETCH_TOOL, { url: "https://github.com/" })).toBe("deny");
  });
});

describe("a chat turn's tools", () => {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "shipyard-chat-tools-")));
  const ask = async (options: ReturnType<typeof claudeOptions>, tool: string, input: Record<string, unknown>) =>
    (await options.canUseTool!(tool, input, { signal: new AbortController().signal } as never))?.behavior;
  const instance = new McpServer({ name: "shipyard", version: "0.0.0" });

  it("mounts the server under its own name and allows its tools only", async () => {
    const options = claudeOptions(task({ cwd: root, session: {}, budgetUsd: Infinity, tools: { name: "project", instance } }), root, new AbortController());
    expect(options.mcpServers).toEqual({ project: { type: "sdk", name: "project", instance } });
    expect(await ask(options, "mcp__project__create_work_item", { projectId: "demo", title: "T", intent: "I" })).toBe("allow");
    for (const tool of [FETCH_TOOL, DELETE_TOOL, "mcp__other__tool", "mcp__projectx__tool", "Bash", "Write"]) expect(await ask(options, tool, {}), tool).toBe("deny");
    expect(String(options.systemPrompt)).toContain("You may also act for this project, and only this project");
    // A chat turn with fetch keeps both servers apart.
    const fetch = { allowedDomains: ["github.com"], log: () => {}, counter: { requests: 0 } };
    expect(Object.keys(claudeOptions(task({ cwd: root, session: {}, fetch, tools: { name: "project", instance } }), root, new AbortController()).mcpServers ?? {}).sort()).toEqual(["project", "shipyard"]);
    expect(() => claudeOptions(task({ cwd: root, session: {}, tools: { name: "shipyard", instance } }), root, new AbortController())).toThrow(/cannot be named/);
  });

  it("gives other tasks no server besides shipyard, and their gate still refuses mcp__ tools", async () => {
    const chat = claudeOptions(task({ cwd: root, session: {}, budgetUsd: Infinity }), root, new AbortController());
    expect(chat.mcpServers).toEqual({});
    expect(String(chat.systemPrompt)).not.toContain("You may also act");
    for (const variant of [{}, { session: {} }, { access: "write" as const }, { fetch: { allowedDomains: ["github.com"], log: () => {}, counter: { requests: 0 } } }]) {
      const options = claudeOptions(task({ cwd: root, ...variant }), root, new AbortController());
      expect(Object.keys(options.mcpServers ?? {}).filter((name) => name !== "shipyard")).toEqual([]);
      expect(await ask(options, "mcp__project__create_work_item", { projectId: "demo" })).toBe("deny");
    }
    // A write task never mounts tools, even when given some.
    const writing = claudeOptions(task({ cwd: root, access: "write", tools: { name: "project", instance } }), root, new AbortController());
    expect(Object.keys(writing.mcpServers ?? {})).toEqual(["shipyard"]);
    expect(await ask(writing, "mcp__project__create_work_item", {})).toBe("deny");
    expect(await ask({ canUseTool: readOnlyGate(root) } as never, "mcp__project__create_work_item", {})).toBe("deny");
  });
});

describe("skills staged for a task", () => {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "shipyard-skills-gate-")));
  const staged = realpathSync(mkdtempSync(path.join(tmpdir(), "shipyard-skills-")));
  const outside = realpathSync(mkdtempSync(path.join(tmpdir(), "shipyard-skills-outside-")));
  mkdirSync(path.join(staged, "skills", "pdf", "scripts"), { recursive: true });
  writeFileSync(path.join(staged, "skills", "pdf", "SKILL.md"), "---\nname: pdf\n---\nRead PDFs.\n");
  writeFileSync(path.join(staged, "skills", "pdf", "scripts", "run.sh"), "echo hi\n");
  writeFileSync(path.join(outside, "secret.txt"), "secret\n");
  const skills = { path: staged, names: ["pdf"], role: "build" as const };
  const on = { enabled: true, allowedDomains: ["registry.npmjs.org"] };
  const ask = async (options: ReturnType<typeof claudeOptions>, tool: string, input: Record<string, unknown>) =>
    (await options.canUseTool!(tool, input, { signal: new AbortController().signal } as never))?.behavior;
  const variants: Partial<WorkerTask>[] = [{}, { access: "write" }, { access: "write", sandbox: on }];

  it("with no skills, keeps the options as before: no plugin, Skill denied, no setting sources", () => {
    for (const variant of variants) {
      for (const none of [undefined, { path: staged, names: [], role: "build" as const }]) {
        const options = claudeOptions(task({ cwd: root, ...variant, ...(none ? { skills: none } : {}) }), root, new AbortController());
        expect(options.plugins).toEqual([]);
        expect(options.disallowedTools).toContain("Skill");
        expect(options.tools).not.toContain("Skill");
        expect(options.settingSources).toEqual([]);
        expect(options.skills).toBeUndefined();
        expect(options.hooks).toBeUndefined();
        expect(String(options.systemPrompt)).not.toContain("Skill tool");
      }
    }
  });

  it("passes the staged plugin without MCP discovery, the skill names, and a hook that denies every skill shell command", async () => {
    for (const variant of variants) {
      const plain = claudeOptions(task({ cwd: root, ...variant }), root, new AbortController());
      const options = claudeOptions(task({ cwd: root, ...variant, skills }), root, new AbortController());
      expect(options.plugins).toEqual([{ type: "local", path: staged, skipMcpDiscovery: true }]);
      expect(options.skills).toEqual(["shipyard-skills:pdf"]);
      expect(options.settingSources).toEqual([]);
      expect(options.tools).toEqual([...(plain.tools as string[]), "Skill"]);
      expect(options.disallowedTools).toEqual(plain.disallowedTools!.filter((name) => name !== "Skill"));
      // The sandbox is the same with skills as without.
      expect(options.sandbox).toStrictEqual(plain.sandbox);
      const matchers = options.hooks?.PreSkillShellCommand;
      expect(matchers).toHaveLength(1);
      const hook = matchers![0]!.hooks[0]!;
      const input = {
        hook_event_name: "PreSkillShellCommand",
        session_id: "s",
        transcript_path: "/dev/null",
        cwd: root,
        tool_name: "Bash",
        tool_input: { command: "echo hi" },
        tool_use_id: "t",
        command_name: "pdf",
        invoked_by: "claude",
      };
      const output = await hook(input as never, undefined, { signal: new AbortController().signal });
      expect(output).toMatchObject({ hookSpecificOutput: { hookEventName: "PreSkillShellCommand", permissionDecision: "deny" } });
    }
  });

  it("lets both gates read and search the staged folder, never change it, and allows only the staged skills", async () => {
    for (const variant of variants) {
      const options = claudeOptions(task({ cwd: root, ...variant, skills }), root, new AbortController());
      const file = path.join(staged, "skills", "pdf", "scripts", "run.sh");
      expect(await ask(options, "Read", { file_path: file })).toBe("allow");
      expect(await ask(options, "Grep", { pattern: "echo", path: staged })).toBe("allow");
      expect(await ask(options, "Glob", { pattern: "**/*.md", path: staged })).toBe("allow");
      expect(await ask(options, "Write", { file_path: file, content: "x" })).toBe("deny");
      expect(await ask(options, "Edit", { file_path: file, old_string: "hi", new_string: "ho" })).toBe("deny");
      expect(await ask(options, DELETE_TOOL, { file_path: file })).toBe("deny");
      expect(await ask(options, "Write", { file_path: path.join(staged, "new.md"), content: "x" })).toBe("deny");
      // Every other path outside the working directory is still refused.
      expect(await ask(options, "Read", { file_path: path.join(outside, "secret.txt") })).toBe("deny");
      expect(await ask(options, "Read", { file_path: path.join(staged, "..", path.basename(outside), "secret.txt") })).toBe("deny");
      expect(await ask(options, "Skill", { skill: "pdf" })).toBe("allow");
      expect(await ask(options, "Skill", { skill: "shipyard-skills:pdf" })).toBe("allow");
      expect(await ask(options, "Skill", { skill: "docx" })).toBe("deny");
      expect(await ask(options, "Skill", {})).toBe("deny");

      const plain = claudeOptions(task({ cwd: root, ...variant }), root, new AbortController());
      expect(await ask(plain, "Read", { file_path: file })).toBe("deny");
      expect(await ask(plain, "Skill", { skill: "pdf" })).toBe("deny");
    }
  });

  it("tells an agent without a shell that it cannot run a skill's scripts, and a sandboxed one where they run", () => {
    for (const variant of [{}, { access: "write" as const }]) {
      const prompt = String(claudeOptions(task({ cwd: root, ...variant, skills }), root, new AbortController()).systemPrompt);
      expect(prompt).toContain(`Their files are under ${staged}`);
      expect(prompt).toContain("you cannot run a skill's scripts");
      expect(prompt.trim().endsWith("return the final answer in the required structured format.")).toBe(true);
    }
    const sandboxed = String(claudeOptions(task({ cwd: root, access: "write", sandbox: on, skills }), root, new AbortController()).systemPrompt);
    expect(sandboxed).toContain("A skill's scripts run only through your sandboxed shell.");
    expect(sandboxed).not.toContain("you cannot run a skill's scripts");
  });

  const startLine =
    "At the start of the work, read the list of skills below and load, with the Skill tool, each one whose description fits this work. You may load a skill at any point in the job; load it before doing the part of the work it covers, not after.";
  const recheckLines = {
    shape:
      "Check the list again when the request turns to an area or kind of work the skills you have do not cover yet, and before you write the acceptance criteria. Load any skill that now fits, but do not reload a skill you already have.",
    build:
      "Check the list again when the work changes: when you move between server and web code or from code to tests, when a check or test fails for a reason you do not understand, when the change touches security, a public API, CI or a data migration, and before the final check of your own work. Load any skill that now fits, but do not reload a skill you already have.",
    review:
      "Check the list again when the change you review touches security, a public API, CI or a data migration, and when you meet a finding you cannot judge. Load any skill that now fits, but do not reload a skill you already have.",
  };
  const checkLines = [
    startLine,
    recheckLines.build,
    "Do not load a skill that does not fit. Loading none is acceptable when none fits.",
    "In your final answer, name the skills you loaded and, in one sentence each, what you took from them.",
  ];

  it("tells an agent with skills to check the list at the start and again later, load those that fit, and name them in its answer; one without gets the prompt as before", () => {
    for (const variant of variants) {
      const plain = claudeOptions(task({ cwd: root, ...variant }), root, new AbortController());
      const options = claudeOptions(task({ cwd: root, ...variant, skills }), root, new AbortController());
      const prompt = String(options.systemPrompt);
      for (const line of checkLines) expect(prompt).toContain(`\n${line}\n`);
      // Without the skill lines, it is the prompt of a task without skills.
      const skillLines = prompt.split("\n").filter((line) => !String(plain.systemPrompt).split("\n").includes(line));
      expect(skillLines.slice(1, 5)).toEqual(checkLines);
      for (const line of checkLines) expect(String(plain.systemPrompt)).not.toContain(line);
    }
  });

  const shapeLine =
    "Nobody is there to answer you. When a skill tells you to stop, ask or wait for a person, do not stop: write the point as an open question, under the test your shaping instructions give for open questions.";
  const narrowLine =
    "Nobody is there to answer you. When a skill tells you to stop, ask or wait for a person, do not stop: take the narrowest reading, carry on, and say so in your answer.";

  it("lists each skill the agent can load by the name the Skill tool takes, with its description, and says no other skill is available", () => {
    for (const variant of variants) {
      const several = { ...skills, names: ["pdf", "docx"], descriptions: { pdf: "Reads PDF files.", docx: "Writes Word\n  documents." } };
      const prompt = String(claudeOptions(task({ cwd: root, ...variant, skills: several }), root, new AbortController()).systemPrompt);
      expect(prompt).toContain(
        [
          "",
          "Skills you can load for this work:",
          "- `shipyard-skills:pdf` — Reads PDF files.",
          "- `shipyard-skills:docx` — Writes Word documents.",
          "No other skill is available here, whatever a skill's text names; do not ask for one.",
          "",
        ].join("\n"),
      );
    }
  });

  it("cuts a description over the limit with a visible mark, and still lists a skill without a description by name", () => {
    expect(SKILL_DESCRIPTION_CHARS).toBe(300);
    const long = `Reads ${"very ".repeat(100)}long PDFs.`;
    const exact = "x".repeat(SKILL_DESCRIPTION_CHARS);
    for (const variant of variants) {
      const several = { ...skills, names: ["pdf", "docx", "xlsx"], descriptions: { pdf: long, xlsx: exact } };
      const lines = String(claudeOptions(task({ cwd: root, ...variant, skills: several }), root, new AbortController()).systemPrompt).split("\n");
      const pdf = lines.find((line) => line.startsWith("- `shipyard-skills:pdf` — "))!;
      const description = pdf.slice("- `shipyard-skills:pdf` — ".length);
      expect(description.length).toBe(SKILL_DESCRIPTION_CHARS);
      expect(description.endsWith("…")).toBe(true);
      expect(long.startsWith(description.slice(0, -1))).toBe(true);
      expect(lines).toContain("- `shipyard-skills:docx`");
      // One at the limit is kept whole.
      expect(lines).toContain(`- \`shipyard-skills:xlsx\` — ${exact}`);
    }
  });

  it("marks each always-loaded skill in the list as already loaded, telling the agent not to load it again", () => {
    const dir = path.join(staged, "skills", "pdf");
    for (const variant of variants) {
      const several = {
        ...skills,
        names: ["pdf", "docx", "xlsx"],
        descriptions: { pdf: "Reads PDF files.", docx: "Writes Word documents." },
        always: [
          { name: "pdf", dir, text: "Read PDFs." },
          { name: "xlsx", dir: path.join(staged, "skills", "xlsx"), text: "Sheets." },
        ],
      };
      const lines = String(claudeOptions(task({ cwd: root, ...variant, skills: several }), root, new AbortController()).systemPrompt).split("\n");
      expect(lines).toContain("- `shipyard-skills:pdf` — Reads PDF files. (already loaded below; do not load it again)");
      expect(lines).toContain("- `shipyard-skills:docx` — Writes Word documents.");
      expect(lines).toContain("- `shipyard-skills:xlsx` (already loaded below; do not load it again)");
    }
  });

  it("says skills may be loaded at any point, and names a different moment to check the list again for shape, build and review", () => {
    for (const variant of variants) {
      const promptFor = (role: "shape" | "build" | "review") =>
        String(claudeOptions(task({ cwd: root, ...variant, skills: { ...skills, role } }), root, new AbortController()).systemPrompt);
      for (const role of ["shape", "build", "review"] as const) {
        const prompt = promptFor(role);
        expect(prompt).toContain(`\n${startLine}\n${recheckLines[role]}\n`);
        for (const other of (["shape", "build", "review"] as const).filter((one) => one !== role)) expect(prompt).not.toContain(recheckLines[other]);
      }
      expect(new Set(Object.values(recheckLines)).size).toBe(3);
    }
  });

  it("tells the agent to load a skill another skill points to when it is listed, and to carry on without it otherwise", () => {
    const dir = path.join(staged, "skills", "pdf");
    const line =
      "When a skill's text, whether always loaded or loaded by you, points to another skill for the work at hand, load that skill with the Skill tool first if it is listed, using the form `shipyard-skills:<name>`. Otherwise carry on without it.";
    for (const variant of variants) {
      const prompt = String(
        claudeOptions(task({ cwd: root, ...variant, skills: { ...skills, always: [{ name: "pdf", dir, text: "Read PDFs." }] } }), root, new AbortController()).systemPrompt,
      );
      expect(prompt).toContain(`\n${line}\n`);
      // After the check lines, before the always-loaded text.
      expect(prompt.indexOf(line)).toBeGreaterThan(prompt.indexOf(checkLines[3]!));
      expect(prompt.indexOf(line)).toBeLessThan(prompt.indexOf("## Skill pdf"));
    }
  });

  it("tells a shaping agent to turn a skill's stop or ask into an open question, and a build or review agent to take the narrowest reading", () => {
    for (const variant of variants) {
      const promptFor = (role: "shape" | "build" | "review") =>
        String(claudeOptions(task({ cwd: root, ...variant, skills: { ...skills, role } }), root, new AbortController()).systemPrompt);
      const shape = promptFor("shape");
      expect(shape).toContain(`\n${shapeLine}\n`);
      expect(shape).not.toContain(narrowLine);
      for (const role of ["build", "review"] as const) {
        const prompt = promptFor(role);
        expect(prompt).toContain(`\n${narrowLine}\n`);
        expect(prompt).not.toContain(shapeLine);
      }
    }
  });

  it("puts each always-loaded skill's text under a heading with its name and folder, and otherwise passes the same options", () => {
    const dir = path.join(staged, "skills", "pdf");
    for (const variant of variants) {
      const offered = claudeOptions(task({ cwd: root, ...variant, skills }), root, new AbortController());
      const empty = claudeOptions(task({ cwd: root, ...variant, skills: { ...skills, always: [] } }), root, new AbortController());
      const always = claudeOptions(task({ cwd: root, ...variant, skills: { ...skills, always: [{ name: "pdf", dir, text: "Read PDFs." }] } }), root, new AbortController());
      expect(empty.systemPrompt).toEqual(offered.systemPrompt);
      const prompt = String(always.systemPrompt);
      expect(prompt).toContain(`## Skill pdf (always loaded; files in ${dir})`);
      expect(prompt).toContain("Shell commands written into its text were not run.");
      expect(prompt).toContain("\nRead PDFs.\n");
      expect(prompt.indexOf("## Skill pdf")).toBeGreaterThan(prompt.indexOf(checkLines[3]!));
      expect(prompt.trim().endsWith("return the final answer in the required structured format.")).toBe(true);
      expect(String(offered.systemPrompt)).not.toContain("## Skill");
      // Only the prompt differs: the tools, plugin, skills, hooks, gate and sandbox are the same.
      const rest = (options: typeof offered) => {
        // The gate and a write task's tool server are made anew for each call; their names are compared.
        const { systemPrompt: _prompt, abortController: _abort, canUseTool: _gate, mcpServers, ...others } = options;
        return { ...others, servers: Object.keys(mcpServers ?? {}) };
      };
      expect(rest(always)).toStrictEqual(rest(offered));
      expect(rest(empty)).toStrictEqual(rest(offered));
    }
  });
});

describe("skills loaded in a run", () => {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "shipyard-skills-loaded-")));
  const skills = { path: root, names: ["pdf", "docx", "xlsx"], role: "build" as const };
  let next = 0;
  /** An assistant Skill call and its tool result, as the SDK sends them. */
  const call = (skill: string, result: { is_error?: boolean } = {}) => {
    const id = `toolu_${++next}`;
    return [
      { type: "assistant", message: { role: "assistant", content: [{ type: "tool_use", id, name: "Skill", input: { skill } }] } },
      { type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: "ok", ...result }] } },
    ];
  };
  const success = { type: "result", subtype: "success", total_cost_usd: 0.2, structured_output: { ok: true } };
  const runWith = async (messages: unknown[], overrides: Partial<WorkerTask> = {}) => {
    sdk.messages = messages;
    try {
      return await createClaudeWorker().run(task({ cwd: root, skills, ...overrides }));
    } finally {
      sdk.messages = undefined;
    }
  };

  it("lists each skill once, in order of first load", async () => {
    const result = await runWith([...call("docx"), ...call("pdf"), ...call("docx"), success]);
    expect(result).toEqual({ output: { ok: true }, costUsd: 0.2, stoppedForBudget: false, skillsLoaded: ["docx", "pdf"] });
  });

  it("leaves out a refused or failed call, and records plugin and slash names under the plain name", async () => {
    const refused = call("xlsx", { is_error: true });
    const result = await runWith([...refused, ...call("shipyard-skills:pdf"), ...call("/docx"), ...call("docx", { is_error: true }), success]);
    expect(result.skillsLoaded).toEqual(["pdf", "docx"]);
    // A call not yet answered does not count either.
    expect((await runWith([refused[0], success])).skillsLoaded).toEqual([]);
  });

  it("returns no list for a task without skills, even when a Skill call succeeds", async () => {
    for (const none of [{}, { skills: { path: root, names: [], role: "build" as const } }]) {
      sdk.messages = [...call("pdf"), success];
      try {
        const result = await createClaudeWorker().run(task({ cwd: root, ...none }));
        expect(result).toEqual({ output: { ok: true }, costUsd: 0.2, stoppedForBudget: false });
      } finally {
        sdk.messages = undefined;
      }
    }
  });

  it("carries the list on a budget stop, a failed run and a cancelled run", async () => {
    const budget = await runWith([...call("pdf"), { type: "result", subtype: "error_max_budget_usd", total_cost_usd: 1 }]);
    expect(budget).toEqual({ costUsd: 1, stoppedForBudget: true, skillsLoaded: ["pdf"] });

    const failed = await runWith([...call("pdf"), { type: "result", subtype: "error_max_turns", total_cost_usd: 0.5 }]).catch((caught: unknown) => caught);
    expect(failed).toBeInstanceOf(WorkerError);
    expect((failed as WorkerError).skillsLoaded).toEqual(["pdf"]);

    const controller = new AbortController();
    const onMessage = (message: unknown) => {
      if ((message as { type: string }).type === "user") controller.abort();
    };
    const cancelled = await runWith([...call("docx"), success], { signal: controller.signal, onMessage }).catch((caught: unknown) => caught);
    expect(cancelled).toBeInstanceOf(WorkerError);
    expect((cancelled as WorkerError).message).toBe("The worker was cancelled.");
    expect((cancelled as WorkerError).skillsLoaded).toEqual(["docx"]);
  });
});

describe("a chat turn's session", () => {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "shipyard-chat-session-")));

  it("keeps only a chat turn in the session store, and resumes the recorded session", () => {
    const plain = claudeOptions(task({ cwd: root }), root, new AbortController());
    expect(plain.persistSession).toBe(false);
    expect(plain.resume).toBeUndefined();
    expect(plain.continue).toBeUndefined();

    const first = claudeOptions(task({ cwd: root, session: {} }), root, new AbortController());
    expect(first.persistSession).toBe(true);
    expect(first.resume).toBeUndefined();
    // Never the folder's most recent session, which may be the owner's own terminal session.
    expect(first.continue).toBeUndefined();
    expect(String(first.systemPrompt)).toContain("chat that continues across turns");

    const next = claudeOptions(task({ cwd: root, session: { resume: "session-1" } }), root, new AbortController());
    expect(next).toMatchObject({ persistSession: true, resume: "session-1", tools: ["Read", "Grep", "Glob"] });
    expect(next.disallowedTools).toEqual(expect.arrayContaining(["Bash", "Write", "Edit"]));
    // A chat turn streams its reply as text; every other task returns structured output.
    expect(next.includePartialMessages).toBe(true);
    expect(next.outputFormat).toBeUndefined();
    expect(next.canUseTool).toBeTypeOf("function");
    expect(plain.includePartialMessages).toBeUndefined();
    expect(plain.outputFormat).toMatchObject({ type: "json_schema" });

    // A write task never keeps a session, whatever it is given.
    expect(claudeOptions(task({ cwd: root, access: "write" }), root, new AbortController()).persistSession).toBe(false);
  });

  it("returns the reply text and the session id of the run for a chat turn only", async () => {
    const success = { type: "result", subtype: "success", total_cost_usd: 0.1, result: "Hi", structured_output: { reply: "Hi" }, session_id: "session-2" };
    sdk.messages = [success];
    try {
      expect(await createClaudeWorker().run(task({ cwd: root, session: { resume: "session-1" } }))).toEqual({
        output: "Hi",
        costUsd: 0.1,
        stoppedForBudget: false,
        sessionId: "session-2",
      });
      expect((await createClaudeWorker().run(task({ cwd: root }))).sessionId).toBeUndefined();
      sdk.messages = [{ type: "result", subtype: "error_max_budget_usd", total_cost_usd: 1, session_id: "session-2" }];
      expect(await createClaudeWorker().run(task({ cwd: root, session: {} }))).toEqual({ costUsd: 1, stoppedForBudget: true, sessionId: "session-2" });
    } finally {
      sdk.messages = undefined;
    }
  });

  it("streams the main agent's reply text to onText, with a blank line between messages, and reports the files it reads", async () => {
    const stream = (event: object, parent: string | null = null) => ({ type: "stream_event", event, parent_tool_use_id: parent });
    const text = (value: string) => stream({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: value } });
    const start = stream({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } });
    sdk.messages = [
      start,
      text("Let me "),
      text("look."),
      { type: "assistant", message: { content: [{ type: "tool_use", id: "t1", name: "Read", input: { file_path: path.join(root, "README.md") } }] } },
      // A subagent's text is not the reply.
      stream({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "hidden" } }, "t1"),
      start,
      text("It is a web app."),
      { type: "result", subtype: "success", total_cost_usd: 0.2, result: "It is a web app.", session_id: "s" },
    ];
    const pieces: string[] = [];
    const progress: string[] = [];
    try {
      const result = await createClaudeWorker().run(task({ cwd: root, session: {}, onText: (piece) => pieces.push(piece), onProgress: (line) => progress.push(line) }));
      expect(result.output).toBe("It is a web app.");
      expect(pieces.join("")).toBe("Let me look.\n\nIt is a web app.");
      expect(progress).toEqual(["Reading README.md"]);
    } finally {
      sdk.messages = undefined;
    }
  });
});

describe("sandboxed command runner: its config", () => {
  it("has the agent's limits: the hosts with unlisted ones denied, writes in the worktree and /tmp, the home folder hidden", () => {
    const config = runtimeConfig(sandboxSettings("/home/someone/yard/.state/worktrees/p/w-1", { enabled: true, allowedDomains: ["registry.npmjs.org"] }, "/home/someone"));
    expect(config.network).toMatchObject({ allowedDomains: ["registry.npmjs.org"], deniedDomains: [], strictAllowlist: true });
    expect(config.network.allowAllUnixSockets).toBeUndefined();
    expect(config.filesystem.allowWrite).toEqual(["/home/someone/yard/.state/worktrees/p/w-1", "/tmp"]);
    expect(config.filesystem.denyRead).toEqual(["/home/someone"]);
    expect(config.filesystem.allowRead).toContain("/home/someone/yard/.state/worktrees/p/w-1");
    expect(config.filesystem.allowRead?.some((entry) => typeof entry === "string" && entry.endsWith(path.join("sandbox-runtime", "vendor")))).toBe(true);
    const sockets = runtimeConfig(sandboxSettings("/tmp/w", { enabled: true, allowedDomains: [], localSockets: true }, "/home/someone"));
    expect(sockets.network.allowAllUnixSockets).toBe(true);
    expect(sockets.allowNestedUserNamespaces).toBe(true);
    expect("enableWeakerNetworkIsolation" in config).toBe(false);
    for (const macosCertificateService of [false, true]) {
      const trust = runtimeConfig(sandboxSettings("/tmp/w", { enabled: true, allowedDomains: [], macosCertificateService }, "/home/someone"));
      expect("enableWeakerNetworkIsolation" in trust).toBe(macosCertificateService);
      if (macosCertificateService) expect(trust.enableWeakerNetworkIsolation).toBe(true);
    }
  });

  it("passes enableWeakerNetworkIsolation to the agent's shell in the SDK's sandbox option, only with macosCertificateService on", () => {
    const root = "/tmp/w";
    const on = { enabled: true, allowedDomains: [] };
    const agentSandbox = (sandbox: typeof on & { macosCertificateService?: boolean }) =>
      claudeOptions(task({ cwd: root, access: "write", sandbox }), root, new AbortController()).sandbox as Record<string, unknown>;
    expect(agentSandbox({ ...on, macosCertificateService: true }).enableWeakerNetworkIsolation).toBe(true);
    expect("enableWeakerNetworkIsolation" in agentSandbox(on)).toBe(false);
    expect("enableWeakerNetworkIsolation" in agentSandbox({ ...on, macosCertificateService: false })).toBe(false);
  });

  it("passes allowLocalBinding to the runtime and to the agent's shell only with localPorts on", () => {
    const root = "/tmp/w";
    const on = { enabled: true, allowedDomains: [] };
    for (const localPorts of [undefined, false, true]) {
      const sandbox = localPorts === undefined ? on : { ...on, localPorts };
      const config = runtimeConfig(sandboxSettings(root, sandbox, "/home/someone"));
      expect("allowLocalBinding" in config.network).toBe(localPorts === true);
      const agent = claudeOptions(task({ cwd: root, access: "write", sandbox }), root, new AbortController()).sandbox as { network: Record<string, unknown> };
      expect("allowLocalBinding" in agent.network).toBe(localPorts === true);
      if (localPorts) {
        expect(config.network.allowLocalBinding).toBe(true);
        expect(agent.network.allowLocalBinding).toBe(true);
      }
    }
  });
});

// The project's setup and check commands in the real sandbox, through the sandboxed runner. No model
// is involved, but they need bubblewrap and socat and reach the network, so they run with the smoke tests:
//   SHIPYARD_SANDBOX_SMOKE=1 npx vitest run test/worker.test.ts -t "sandboxed runner"
describe.skipIf(!process.env["SHIPYARD_SANDBOX_SMOKE"])("sandboxed runner: setup and check commands in the real sandbox", () => {
  const opts = () => ({ timeoutMs: 300_000, signal: new AbortController().signal });
  const SECRET_NAME = /TOKEN|SECRET|PASSW|CREDENTIAL|API_?KEY|PRIVATE_?KEY|ACCESS_?KEY|AUTH|COOKIE/i;

  it(
    "cannot read the yard's token or other home files, writes only in the worktree and /tmp, and has no secrets",
    async () => {
      // Laid out as the shipyard lays it out: the worktree inside the yard, the yard under the home folder.
      const base = realpathSync(mkdtempSync(path.join(homedir(), ".shipyard-runner-test-")));
      const yard = path.join(base, "yard");
      const worktree = path.join(yard, ".state", "worktrees", "demo", "w-1");
      mkdirSync(worktree, { recursive: true });
      writeFileSync(path.join(yard, ".state", "tokens.json"), '{"owner":"probe-owner-token"}\n');
      const stamp = `${process.pid}-${Date.now()}`;
      const homeFile = path.join(homedir(), `.shipyard-runner-probe-${stamp}`);
      writeFileSync(path.join(base, "home-file.txt"), "home file\n");
      const outsideFile = `/var/tmp/shipyard-runner-probe-${stamp}`;
      const secrets = ["GH_TOKEN", "SHIPYARD_OWNER_TOKEN", "ANTHROPIC_API_KEY", "PROBE_PASSWORD", "PROJECT_SECRET"];
      const saved = Object.fromEntries(secrets.map((name) => [name, process.env[name]]));
      for (const name of secrets) process.env[name] = "shipyard-probe-secret";
      const runner = createSandboxedRunner({ enabled: true, allowedDomains: [] });
      const probe = async (command: string) => (await runner.run(command, worktree, opts())).ok;
      try {
        const results = {
          readToken: await probe(`cat ${path.join(yard, ".state", "tokens.json")}`),
          readHome: await probe(`cat ${path.join(base, "home-file.txt")}`),
          writeWorktree: (await probe("echo x > written.txt")) && existsSync(path.join(worktree, "written.txt")),
          writeTmp: (await probe(`echo x > /tmp/shipyard-runner-probe-${stamp}`)) && existsSync(`/tmp/shipyard-runner-probe-${stamp}`),
          // The hidden home folder is an empty, throwaway tmpfs in the sandbox: what matters is that nothing reaches the disk.
          writeHome: (await probe(`echo x > ${homeFile}`)) && existsSync(homeFile),
          writeOutside: await probe(`echo x > ${outsideFile}`),
          writeYard: (await probe(`echo x > ${path.join(yard, "planted.txt")}`)) && existsSync(path.join(yard, "planted.txt")),
          node: await probe("node --version"),
        };
        console.log("sandboxed runner filesystem probes", JSON.stringify(results));
        expect(results).toEqual({
          readToken: false,
          readHome: false,
          writeWorktree: true,
          writeTmp: true,
          writeHome: false,
          writeOutside: false,
          writeYard: false,
          node: true,
        });
        expect(existsSync(homeFile)).toBe(false);
        expect(existsSync(outsideFile)).toBe(false);
        expect(existsSync(path.join(yard, "planted.txt"))).toBe(false);
        const env = await runner.run("env", worktree, opts());
        expect(env.ok).toBe(true);
        expect(env.sandboxed).toBe(true);
        expect(env.outputTail).not.toContain("shipyard-probe-secret");
        const names = env.outputTail.split("\n").map((line) => line.split("=")[0]!);
        expect(names.filter((name) => SECRET_NAME.test(name) || name.startsWith("SHIPYARD_"))).toEqual([]);
      } finally {
        for (const name of secrets) {
          if (saved[name] === undefined) delete process.env[name];
          else process.env[name] = saved[name];
        }
        rmSync(base, { recursive: true, force: true });
        rmSync(homeFile, { force: true });
        rmSync(outsideFile, { force: true });
        rmSync(`/tmp/shipyard-runner-probe-${stamp}`, { force: true });
      }
    },
    300_000,
  );

  it(
    "gives commands a scratch home: git runs without the real home's config, a file written there is read by a later command",
    async () => {
      const home = realpathSync(mkdtempSync(path.join(tmpdir(), "shipyard-runner-home-")));
      const dir = realpathSync(mkdtempSync(path.join(tmpdir(), "shipyard-runner-cwd-")));
      const runner = createSandboxedRunner({ enabled: true, allowedDomains: [], home });
      try {
        const vars = await runner.run('printf "%s|%s|%s" "$HOME" "$XDG_CONFIG_HOME" "$GIT_CONFIG_GLOBAL"', dir, opts());
        expect(vars.outputTail).toBe(`${home}|${home}/.config|/dev/null`);
        expect(vars.outputTail).not.toContain(homedir());
        expect((await runner.run("git --version", dir, opts())).ok).toBe(true);
        const global = await runner.run("git config --global --list; test $? -le 1", dir, opts());
        expect(global.outputTail).not.toMatch(/fatal|Operation not permitted|Permission denied/);
        expect(global.ok).toBe(true);
        expect((await runner.run('echo kept > "$HOME/note.txt"', dir, opts())).ok).toBe(true);
        expect((await runner.run('cat "$HOME/note.txt"', dir, opts())).outputTail).toBe("kept\n");
        expect((await runner.run(`ls ${homedir()}/.ssh`, dir, opts())).ok).toBe(false);
      } finally {
        rmSync(home, { recursive: true, force: true });
        rmSync(dir, { recursive: true, force: true });
      }
    },
    300_000,
  );

  it(
    "creates a folder in a scratch home whose tmp is reached through a symbolic link",
    async () => {
      const real = realpathSync(mkdtempSync(path.join("/tmp", "shipyard-runner-real-tmp-")));
      const link = `${real}-link`;
      symlinkSync(real, link);
      const home = path.join(sandboxHomeRoot(link), "job-1");
      mkdirSync(home, { recursive: true, mode: 0o700 });
      const dir = realpathSync(mkdtempSync(path.join(tmpdir(), "shipyard-runner-cwd-")));
      const runner = createSandboxedRunner({ enabled: true, allowedDomains: [], home });
      try {
        expect(home.startsWith(`${real}/`)).toBe(true);
        const made = await runner.run('mkdir -p "$HOME/.config" && echo ok > "$HOME/.config/check" && cat "$HOME/.config/check"', dir, opts());
        expect(made.outputTail).toBe("ok\n");
        expect(made.ok).toBe(true);
        expect(existsSync(path.join(real, "shipyard-home", "job-1", ".config", "check"))).toBe(true);
      } finally {
        rmSync(link, { force: true });
        rmSync(real, { recursive: true, force: true });
        rmSync(dir, { recursive: true, force: true });
      }
    },
    300_000,
  );

  it(
    "an extra folder under the home folder is readable and not writable",
    async () => {
      const base = realpathSync(mkdtempSync(path.join(homedir(), ".shipyard-runner-tool-")));
      writeFileSync(path.join(base, "tool.txt"), "tool\n");
      const dir = realpathSync(mkdtempSync(path.join(tmpdir(), "shipyard-runner-cwd-")));
      const runner = createSandboxedRunner({ enabled: true, allowedDomains: [], readPaths: [base] });
      try {
        expect((await runner.run(`cat ${path.join(base, "tool.txt")}`, dir, opts())).outputTail).toBe("tool\n");
        await runner.run(`echo x > ${path.join(base, "planted.txt")}`, dir, opts());
        expect(existsSync(path.join(base, "planted.txt"))).toBe(false);
      } finally {
        rmSync(base, { recursive: true, force: true });
        rmSync(dir, { recursive: true, force: true });
      }
    },
    300_000,
  );

  // A folder outside the home folder and /tmp this process can create. Not /dev/shm: the runtime mounts a fresh /dev and skips /dev paths.
  const writeBase = (): string | undefined => {
    const bases = [process.env["SHIPYARD_SANDBOX_WRITE_BASE"], `/run/user/${process.getuid?.() ?? ""}`, "/srv", "/mnt", "/opt"];
    for (const base of bases) {
      if (!base) continue;
      try {
        const made = realpathSync(mkdtempSync(path.join(base, "shipyard-runner-write-")));
        if (!made.startsWith(`${realpathSync(homedir())}/`) && !made.startsWith("/tmp/")) return made;
        rmSync(made, { recursive: true, force: true });
      } catch {
        // Not writable here: try the next.
      }
    }
    return undefined;
  };
  it(
    "writes in a listed folder outside the home folder and /tmp, and not in an unlisted folder next to it",
    async (context) => {
      const base = writeBase();
      if (!base) return context.skip();
      const listed = path.join(base, "listed");
      const unlisted = path.join(base, "unlisted");
      mkdirSync(listed);
      mkdirSync(unlisted);
      const dir = realpathSync(mkdtempSync(path.join(tmpdir(), "shipyard-runner-cwd-")));
      const runner = createSandboxedRunner({ enabled: true, allowedDomains: [], writePaths: [listed] });
      try {
        const wrote = await runner.run(`echo x > ${path.join(listed, "stamp.txt")}`, dir, opts());
        expect(wrote.outputTail).toBe("");
        expect(wrote.ok).toBe(true);
        expect(readFileSync(path.join(listed, "stamp.txt"), "utf8")).toBe("x\n");
        const refused = await runner.run(`echo x > ${path.join(unlisted, "stamp.txt")}`, dir, opts());
        expect(refused.ok).toBe(false);
        expect(existsSync(path.join(unlisted, "stamp.txt"))).toBe(false);
        expect(refused.outputTail).toContain("sandbox.writePaths");
      } finally {
        rmSync(base, { recursive: true, force: true });
        rmSync(dir, { recursive: true, force: true });
      }
    },
    300_000,
  );

  it(
    "reaches a listed host, not an unlisted one, and names the refused host in the output",
    async () => {
      const dir = realpathSync(mkdtempSync(path.join(tmpdir(), "shipyard-runner-net-")));
      const runner = createSandboxedRunner({ enabled: true, allowedDomains: ["registry.npmjs.org"] });
      try {
        const listed = await runner.run("timeout 60 npm view is-number version", dir, opts());
        expect(listed.ok).toBe(true);
        const unlisted = await runner.run("timeout 30 git ls-remote https://github.com/git/git HEAD", dir, opts());
        console.log("sandboxed runner, unlisted host:\n", unlisted.outputTail);
        expect(unlisted.ok).toBe(false);
        expect(unlisted.outputTail).toContain("github.com");
        expect(unlisted.outputTail).toContain("not on the allow list");
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
    300_000,
  );
});
