import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { SandboxManager, type SandboxRuntimeConfig } from "@anthropic-ai/sandbox-runtime";
import type { CheckResult, SandboxSettings } from "../core/types.js";
import { realish } from "../worker/paths.js";
import { sandboxEnv, sandboxSettings, type WorkerSandbox } from "../worker/sandbox.js";

/** Runs a project's setup and check commands. Injected into the build job so tests use a fake. */
export interface CommandRunner {
  run(command: string, cwd: string, options: { timeoutMs: number; signal: AbortSignal }): Promise<CheckResult>;
}

/** Each command gets ten minutes. */
export const COMMAND_TIMEOUT_MS = 10 * 60 * 1000;

/** How much of a command's output is kept: the end, where failures are reported. */
export const OUTPUT_TAIL_CHARS = 4000;

/**
 * Runs `sh -c <command>` in `cwd`. The command leads its own process group, and
 * on timeout or cancel the whole group is killed, so nothing it started lives on.
 * It never rejects: a command that cannot start, times out or is cancelled is a failed result.
 */
export function createShellRunner(): CommandRunner {
  return { run: (command, cwd, options) => runProcess(command, command, cwd, options) };
}

/**
 * Runs `sh -c <shellCommand>` and reports it as `command`. `env` replaces the process's environment
 * when set; `annotate` may add to the output before its tail is cut.
 */
function runProcess(
  command: string,
  shellCommand: string,
  cwd: string,
  { timeoutMs, signal }: { timeoutMs: number; signal: AbortSignal },
  env?: Record<string, string>,
  annotate: (output: string) => string = (output) => output,
): Promise<CheckResult> {
  return new Promise<CheckResult>((resolve) => {
    const started = Date.now();
    let tail = "";
    let note = "";
    let settled = false;

    const finish = (exitCode: number | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
      const outputTail = annotate(tail + (note ? `${tail && !tail.endsWith("\n") ? "\n" : ""}${note}\n` : "")).slice(-OUTPUT_TAIL_CHARS);
      resolve({ command, ok: exitCode === 0 && !note, exitCode, durationMs: Date.now() - started, outputTail });
    };

    if (signal.aborted) {
      resolve({ command, ok: false, exitCode: null, durationMs: 0, outputTail: "Cancelled before it started.\n" });
      return;
    }

    const child = spawn("sh", ["-c", shellCommand], { cwd, detached: true, stdio: ["ignore", "pipe", "pipe"], ...(env ? { env } : {}) });
    const killGroup = () => {
      if (child.pid === undefined) return;
      try {
        process.kill(-child.pid, "SIGKILL");
      } catch {
        // The group is already gone.
      }
    };
    const onData = (chunk: Buffer) => {
      tail = (tail + chunk.toString("utf8")).slice(-OUTPUT_TAIL_CHARS);
    };
    const onAbort = () => {
      note = "Cancelled.";
      killGroup();
    };
    const timer = setTimeout(() => {
      note = `Stopped: it ran longer than ${Math.round(timeoutMs / 1000)} seconds.`;
      killGroup();
    }, timeoutMs);

    child.stdout.on("data", onData);
    child.stderr.on("data", onData);
    signal.addEventListener("abort", onAbort, { once: true });
    child.on("error", (error) => {
      note = `Could not run the command: ${error.message}`;
      finish(null);
    });
    child.on("close", (code) => finish(code));
  });
}

/** The runtime's manager is one per process: sandboxed commands take turns, so one project's hosts never apply to another's. */
let sandboxTurn: Promise<unknown> = Promise.resolve();

/**
 * Like `createShellRunner`, but each command runs inside the sandbox an agent's commands get
 * (`sandboxSettings` for `cwd`, with `settings`' hosts, local sockets and extra readable folders) and
 * with `sandboxEnv(process.env, settings.home)` as its environment, so `HOME` is the job's scratch
 * home. `settings.env` (secrets) is never passed. Hosts the sandbox refused are added to the output
 * when it reports them, and a failure that looks like a missing toolchain gets `toolchainHint`. A sandbox that cannot start is a failed result; the command is
 * never run without it. Every result has `sandboxed: true`.
 */
export function createSandboxedRunner(settings: SandboxSettings): CommandRunner {
  return {
    run(command, cwd, options) {
      const turn = sandboxTurn.then(() => runSandboxed(command, cwd, options, settings));
      sandboxTurn = turn.catch(() => undefined);
      return turn;
    },
  };
}

async function runSandboxed(
  command: string,
  cwd: string,
  options: { timeoutMs: number; signal: AbortSignal },
  settings: SandboxSettings,
): Promise<CheckResult> {
  if (options.signal.aborted) {
    return { command, ok: false, exitCode: null, durationMs: 0, outputTail: "Cancelled before it started.\n", sandboxed: true };
  }
  const started = Date.now();
  try {
    await SandboxManager.initialize(runtimeConfig(sandboxSettings(realish(path.resolve(cwd)), settings)));
    const commandId = randomUUID();
    // The runtime sets its proxy's password under a secret-looking name; it stays in the proxy URLs, which is all most tools need.
    const wrapped = await SandboxManager.wrapWithSandbox(`unset CLOUDSDK_PROXY_PASSWORD\n${command}`, undefined, undefined, options.signal, {
      commandId,
      commandText: command,
    });
    const result = await runProcess(command, wrapped, cwd, options, sandboxEnv(process.env, settings.home), (output) =>
      SandboxManager.annotateStderrWithSandboxFailures(commandId, output),
    );
    const hint = result.ok ? undefined : toolchainHint(result.exitCode, result.outputTail);
    const outputTail = hint ? `${result.outputTail}${result.outputTail && !result.outputTail.endsWith("\n") ? "\n" : ""}${hint}\n`.slice(-OUTPUT_TAIL_CHARS) : result.outputTail;
    return { ...result, outputTail, sandboxed: true };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      command,
      ok: false,
      exitCode: null,
      durationMs: Date.now() - started,
      outputTail: `The sandbox could not start, so the command was not run: ${message}\n`.slice(-OUTPUT_TAIL_CHARS),
      sandboxed: true,
    };
  } finally {
    await SandboxManager.reset().catch(() => undefined);
  }
}

/**
 * The hint added to a failed sandboxed command's output when it looks like a toolchain the sandbox
 * cannot read: "command not found" (exit 127), or a permission error naming a path under the real
 * home folder `home`. Undefined otherwise. It only names the setting; nothing is added automatically.
 */
export function toolchainHint(exitCode: number | null, output: string, home: string = os.homedir()): string | undefined {
  const notFound = exitCode === 127 || /command not found/i.test(output);
  const denied = output
    .split("\n")
    .some((line) => /permission denied|operation not permitted|EACCES|EPERM/i.test(line) && line.includes(`${home.replace(/\/+$/, "")}/`));
  if (!notFound && !denied) return undefined;
  return `Hint: sandboxed commands cannot read the home folder. If this tool is installed there, the owner can list its folder in the project's "Extra folders the sandbox may read" (sandbox.readPaths) in Edit project.`;
}

/** Where the runtime keeps the helpers it runs inside the sandbox (`apply-seccomp`, a Java proxy agent). */
const RUNTIME_VENDOR_DIR = realish(path.join(path.dirname(path.dirname(createRequire(import.meta.url).resolve("@anthropic-ai/sandbox-runtime"))), "vendor"));

/** The runtime's form of the sandbox the SDK gets for an agent's shell, so both have the same limits. */
export function runtimeConfig(sandbox: WorkerSandbox): SandboxRuntimeConfig {
  return {
    network: {
      allowedDomains: sandbox.network.allowedDomains,
      deniedDomains: [],
      strictAllowlist: true,
      ...(sandbox.network.allowAllUnixSockets ? { allowAllUnixSockets: true } : {}),
    },
    // The runtime's helpers run inside the sandbox, so they must stay readable when the shipyard is installed under the home folder.
    filesystem: { ...sandbox.filesystem, allowRead: [...sandbox.filesystem.allowRead, RUNTIME_VENDOR_DIR] },
    ...(sandbox.allowNestedUserNamespaces ? { allowNestedUserNamespaces: true } : {}),
  };
}
