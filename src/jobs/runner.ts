import { spawn } from "node:child_process";
import type { BuildSandbox, CheckResult } from "../core/types.js";

export interface RunOptions {
  timeoutMs: number;
  signal: AbortSignal;
  /** Setup commands may reach the network in the sandbox; checks may not. Absent is treated as a check. */
  kind?: "setup" | "check";
  /** The project's `build.sandbox`. The shell runner ignores it and `kind`. */
  sandbox?: BuildSandbox;
}

/** Runs a project's setup and check commands. Injected into the build job so tests use a fake. */
export interface CommandRunner {
  run(command: string, cwd: string, options: RunOptions): Promise<CheckResult>;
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
  return {
    run(command, cwd, { timeoutMs, signal }) {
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
          const outputTail = (tail + (note ? `${tail && !tail.endsWith("\n") ? "\n" : ""}${note}\n` : "")).slice(-OUTPUT_TAIL_CHARS);
          resolve({ command, ok: exitCode === 0 && !note, exitCode, durationMs: Date.now() - started, outputTail });
        };

        if (signal.aborted) {
          resolve({ command, ok: false, exitCode: null, durationMs: 0, outputTail: "Cancelled before it started.\n" });
          return;
        }

        const child = spawn("sh", ["-c", command], { cwd, detached: true, stdio: ["ignore", "pipe", "pipe"] });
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
    },
  };
}
