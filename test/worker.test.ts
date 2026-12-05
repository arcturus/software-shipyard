import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { createClaudeWorker, readOnlyGate } from "../src/worker/claude.js";
import { createFakeWorker, FAKE_RELEARN_MAP_OUTPUT } from "../src/worker/fake.js";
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
