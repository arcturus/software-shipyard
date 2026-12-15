import { spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdtempSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type { BuildSandbox, CheckResult } from "../src/core/types.js";
import type { CommandRunner, RunOptions } from "../src/jobs/runner.js";
import { createPodmanRunner, createProjectRunner, podmanArgs, type Spawn } from "../src/jobs/sandbox.js";

const sandbox: BuildSandbox = { enabled: true, image: "docker.io/library/node:26-slim", memoryMb: 2048, cpus: 1.5 };
const worktree = "/yard/.state/worktrees/app/w-1";

/** `["a", "b"]` appears in `args` as neighbours. */
const hasPair = (args: string[], a: string, b: string) => args.some((arg, i) => arg === a && args[i + 1] === b);

describe("podman arguments", () => {
  it("runs the image by digest when one is stored, and the plain image otherwise", () => {
    const digest = `sha256:${"a".repeat(64)}`;
    const pinned = podmanArgs({ name: "n", sandbox: { ...sandbox, digest }, worktree, command: "true", kind: "check" });
    expect(pinned).toContain(`docker.io/library/node:26-slim@${digest}`);
    expect(pinned).not.toContain("docker.io/library/node:26-slim");
    const plain = podmanArgs({ name: "n", sandbox, worktree, command: "true", kind: "check" });
    expect(plain).toContain("docker.io/library/node:26-slim");
    expect(plain.some((arg) => arg.includes("@sha256:"))).toBe(false);
  });

  it("runs setup in a removed, read-only container with only the worktree mounted, limits set and the network on", () => {
    const args = podmanArgs({ name: "shipyard-x", sandbox, worktree, command: "npm ci", kind: "setup" });
    expect(args[0]).toBe("run");
    expect(args).toContain("--rm");
    expect(args).toContain("--pull=missing");
    expect(hasPair(args, "--userns", "keep-id")).toBe(true);
    expect(args).toContain("--read-only");
    expect(hasPair(args, "--name", "shipyard-x")).toBe(true);
    expect(hasPair(args, "--memory", "2048m")).toBe(true);
    expect(hasPair(args, "--cpus", "1.5")).toBe(true);
    expect(hasPair(args, "-v", `${worktree}:${worktree}`)).toBe(true);
    expect(hasPair(args, "-w", worktree)).toBe(true);
    expect(args.filter((arg) => arg === "-v")).toHaveLength(1);
    expect(args).not.toContain("none");
    expect(hasPair(args, "--network", "none")).toBe(false);
    expect(args.slice(-4)).toEqual([sandbox.image, "sh", "-c", "npm ci"]);
  });

  it("uses the default limits when none are set", () => {
    const args = podmanArgs({ name: "n", sandbox: { enabled: true, image: "img" }, worktree, command: "true", kind: "setup" });
    expect(hasPair(args, "--memory", "4096m")).toBe(true);
    expect(hasPair(args, "--cpus", "2")).toBe(true);
  });

  it("runs checks with no network and passes no host environment", () => {
    const args = podmanArgs({ name: "n", sandbox, worktree, command: "npm test", kind: "check" });
    expect(hasPair(args, "--network", "none")).toBe(true);
    expect(args).not.toContain("--env-host");
    expect(args.some((arg) => arg.startsWith("--env"))).toBe(false);
    const host = new Set(Object.entries(process.env).map(([key, value]) => `${key}=${value}`));
    const envValues = args.filter((_, i) => args[i - 1] === "-e");
    for (const value of envValues) {
      // A bare `-e NAME` would copy the host's value; each one here sets its own.
      expect(value).toMatch(/^[A-Z_]+=.+/);
      expect(host.has(value), value).toBe(false);
    }
    // The command comes after the image, so it can never be read as a podman option.
    expect(args.indexOf("npm test")).toBeGreaterThan(args.indexOf(sandbox.image));
  });
});

class FakeProcess extends EventEmitter {
  stdout = new EventEmitter();
  stderr = new EventEmitter();
  killedWith: string[] = [];
  kill(signal?: NodeJS.Signals) {
    this.killedWith.push(signal ?? "SIGTERM");
    setImmediate(() => this.emit("close", null));
    return true;
  }
}

/** `onRun` drives the `podman run` process; any other call (`podman rm`) closes with 0. */
function fakeSpawner(onRun: (proc: FakeProcess) => void) {
  const calls: { command: string; args: string[]; proc: FakeProcess }[] = [];
  const spawn: Spawn = (command, args) => {
    const proc = new FakeProcess();
    calls.push({ command, args, proc });
    setImmediate(() => (args[0] === "run" ? onRun(proc) : proc.emit("close", 0)));
    return proc;
  };
  return { spawn, calls };
}

const options = (overrides: Partial<RunOptions> = {}): RunOptions => ({
  timeoutMs: 60_000,
  signal: new AbortController().signal,
  kind: "check",
  sandbox,
  ...overrides,
});

describe("podman runner", () => {
  it("returns the command's exit code and output", async () => {
    const { spawn, calls } = fakeSpawner((proc) => {
      proc.stdout.emit("data", Buffer.from("all good\n"));
      proc.emit("close", 0);
    });
    const result = await createPodmanRunner(spawn).run("npm test", worktree, options());
    expect(result).toMatchObject({ command: "npm test", ok: true, exitCode: 0 });
    expect(result.outputTail).toContain("all good");
    expect(calls.map((call) => call.command)).toEqual(["podman"]);
    expect(hasPair(calls[0]!.args, "--network", "none")).toBe(true);
  });

  it("kills the client and removes the container on timeout", async () => {
    const { spawn, calls } = fakeSpawner(() => undefined);
    const result = await createPodmanRunner(spawn).run("sleep 999", worktree, options({ timeoutMs: 20 }));
    expect(result.ok).toBe(false);
    expect(result.outputTail).toMatch(/ran longer than/);
    const run = calls[0]!;
    const name = run.args[run.args.indexOf("--name") + 1]!;
    expect(run.proc.killedWith).toEqual(["SIGKILL"]);
    expect(calls.slice(1).map((call) => [call.command, ...call.args])).toEqual([["podman", "rm", "-f", name]]);
  });

  it("kills the client and removes the container on cancel", async () => {
    const controller = new AbortController();
    const { spawn, calls } = fakeSpawner(() => controller.abort());
    const result = await createPodmanRunner(spawn).run("sleep 999", worktree, options({ signal: controller.signal }));
    expect(result.ok).toBe(false);
    expect(result.outputTail).toMatch(/Cancelled/);
    const name = calls[0]!.args[calls[0]!.args.indexOf("--name") + 1]!;
    expect(calls[0]!.proc.killedWith).toEqual(["SIGKILL"]);
    expect(calls.slice(1).map((call) => [call.command, ...call.args])).toEqual([["podman", "rm", "-f", name]]);
  });

  it("does not start when already cancelled", async () => {
    const controller = new AbortController();
    controller.abort();
    const { spawn, calls } = fakeSpawner(() => undefined);
    const result = await createPodmanRunner(spawn).run("true", worktree, options({ signal: controller.signal }));
    expect(result.ok).toBe(false);
    expect(calls).toHaveLength(0);
  });

  it("fails with a plain message when podman is missing, and runs nothing on the host", async () => {
    const calls: string[] = [];
    const spawn: Spawn = (command) => {
      calls.push(command);
      const proc = new FakeProcess();
      setImmediate(() => proc.emit("error", Object.assign(new Error("spawn podman ENOENT"), { code: "ENOENT" })));
      return proc;
    };
    const result = await createPodmanRunner(spawn).run("npm test", worktree, options());
    expect(result.ok).toBe(false);
    expect(result.exitCode).toBeNull();
    expect(result.outputTail).toMatch(/Podman is not installed/);
    expect(calls).toEqual(["podman"]);
  });

  it("fails naming the image when podman cannot start the container (exit 125)", async () => {
    const { spawn, calls } = fakeSpawner((proc) => {
      proc.stderr.emit("data", Buffer.from("Error: initializing source docker://nope: manifest unknown\n"));
      proc.emit("close", 125);
    });
    const result = await createPodmanRunner(spawn).run("npm ci", worktree, options({ kind: "setup", sandbox: { enabled: true, image: "nope" } }));
    expect(result.ok).toBe(false);
    expect(result.exitCode).toBe(125);
    expect(result.outputTail).toMatch(/manifest unknown/);
    expect(result.outputTail).toMatch(/image nope could not be pulled/);
    expect(calls.map((call) => call.command)).toEqual(["podman"]);
  });
});

describe("project runner", () => {
  const recording = (label: string, seen: string[]): CommandRunner => ({
    async run(command): Promise<CheckResult> {
      seen.push(label);
      return { command, ok: true, exitCode: 0, durationMs: 0, outputTail: "" };
    },
  });

  it("uses the host shell when the sandbox is absent or off, and Podman when it is on", async () => {
    const seen: string[] = [];
    const runner = createProjectRunner(recording("shell", seen), recording("podman", seen));
    await runner.run("true", worktree, options({ sandbox: undefined }));
    await runner.run("true", worktree, options({ sandbox: { ...sandbox, enabled: false } }));
    await runner.run("true", worktree, options());
    expect(seen).toEqual(["shell", "shell", "podman"]);
  });
});

const hasPodman = spawnSync("podman", ["--version"], { stdio: "ignore" }).status === 0;
const realImage = process.env.SHIPYARD_SANDBOX_TEST_IMAGE ?? "docker.io/library/node:26-slim";

describe.skipIf(!hasPodman)("podman runner, with a real podman", () => {
  const runner = createPodmanRunner();
  const real: BuildSandbox = { enabled: true, image: realImage };
  const reach = `node -e "fetch('https://registry.npmjs.org/').then(() => process.exit(0), () => process.exit(1))"`;

  it("a check cannot read host files outside the worktree nor reach the network; a setup can reach it; files stay ours", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "shipyard-sandbox-"));
    const outside = mkdtempSync(path.join(tmpdir(), "shipyard-outside-"));
    const secret = path.join(outside, "secret.txt");
    writeFileSync(secret, "host secret\n");

    const setup = await runner.run(reach, dir, options({ kind: "setup", sandbox: real, timeoutMs: 300_000 }));
    expect(setup.ok, setup.outputTail).toBe(true);

    const offline = await runner.run(reach, dir, options({ kind: "check", sandbox: real }));
    expect(offline.ok).toBe(false);

    const peek = await runner.run(`cat ${JSON.stringify(secret)}`, dir, options({ sandbox: real }));
    expect(peek.ok).toBe(false);
    expect(peek.outputTail).not.toContain("host secret");

    const write = await runner.run("echo made > made.txt", dir, options({ sandbox: real }));
    expect(write.ok, write.outputTail).toBe(true);
    expect(statSync(path.join(dir, "made.txt")).uid).toBe(process.getuid!());
  }, 600_000);
});
