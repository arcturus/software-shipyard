/**
 * Runs a project's setup and check commands in a rootless Podman container, one per command,
 * when the project's `build.sandbox` is enabled. It never falls back to the host.
 */
import { execFile, spawn as nodeSpawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { promisify } from "node:util";
import {
  DEFAULT_SANDBOX_CPUS,
  DEFAULT_SANDBOX_MEMORY_MB,
  type BuildSandbox,
  type CheckResult,
  type ImageInspector,
} from "../core/types.js";
import { OUTPUT_TAIL_CHARS, createShellRunner, type CommandRunner } from "./runner.js";

/** The writable home inside the container, for tool caches. A tmpfs: nothing in it is kept. */
export const SANDBOX_HOME = "/home/sandbox";

/** What the Podman runner needs of a started process. A Node `ChildProcess` fits; tests pass a fake. */
export interface SpawnedProcess {
  stdout: { on(event: string, listener: (...args: any[]) => void): unknown } | null;
  stderr: { on(event: string, listener: (...args: any[]) => void): unknown } | null;
  on(event: string, listener: (...args: any[]) => void): unknown;
  kill(signal?: NodeJS.Signals): unknown;
}

export type Spawn = (command: string, args: string[]) => SpawnedProcess;

/** Podman itself gets the shipyard's environment (it needs it to find its storage); the container gets none of it. */
const defaultSpawn: Spawn = (command, args) => nodeSpawn(command, args, { stdio: ["ignore", "pipe", "pipe"] });

/** The arguments of `podman` for one command. Only checks lose the network. */
export function podmanArgs(options: {
  name: string;
  sandbox: BuildSandbox;
  worktree: string;
  command: string;
  kind: "setup" | "check";
}): string[] {
  const { name, sandbox, worktree, command, kind } = options;
  return [
    "run",
    "--rm",
    "--name",
    name,
    "--pull=missing",
    "--userns",
    "keep-id",
    "--read-only",
    "--tmpfs",
    "/tmp:rw,exec,mode=1777",
    "--tmpfs",
    `${SANDBOX_HOME}:rw,exec,mode=1777`,
    "-e",
    `HOME=${SANDBOX_HOME}`,
    "-v",
    `${worktree}:${worktree}`,
    "-w",
    worktree,
    "--memory",
    `${sandbox.memoryMb ?? DEFAULT_SANDBOX_MEMORY_MB}m`,
    "--cpus",
    String(sandbox.cpus ?? DEFAULT_SANDBOX_CPUS),
    ...(kind === "check" ? ["--network", "none"] : []),
    // Pinned: a tag may point to other contents later; the digest cannot.
    sandbox.digest ? `${sandbox.image}@${sandbox.digest}` : sandbox.image,
    "sh",
    "-c",
    command,
  ];
}

const failed = (command: string, outputTail: string): CheckResult => ({ command, ok: false, exitCode: null, durationMs: 0, outputTail });

/**
 * Runs each command with `podman run --rm`. On timeout or cancel it kills the Podman client, then
 * removes the container with `podman rm -f`, and waits for that before returning. It never rejects.
 */
export function createPodmanRunner(spawn: Spawn = defaultSpawn): CommandRunner {
  return {
    run(command, cwd, { timeoutMs, signal, kind = "check", sandbox }) {
      return new Promise<CheckResult>((resolve) => {
        if (!sandbox?.enabled || !sandbox.image) {
          resolve(failed(command, "The sandbox is not set up for this project, so the command was not run.\n"));
          return;
        }
        if (signal.aborted) {
          resolve(failed(command, "Cancelled before it started.\n"));
          return;
        }
        const started = Date.now();
        const name = `shipyard-${randomUUID()}`;
        let tail = "";
        let note = "";
        let settled = false;
        let removal: Promise<void> | undefined;
        let child: SpawnedProcess | undefined;

        const removeContainer = () =>
          new Promise<void>((done) => {
            try {
              const rm = spawn("podman", ["rm", "-f", name]);
              rm.on("error", () => done());
              rm.on("close", () => done());
            } catch {
              done();
            }
          });

        const finish = (exitCode: number | null) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          signal.removeEventListener("abort", onAbort);
          const report = () => {
            const outputTail = (tail + (note ? `${tail && !tail.endsWith("\n") ? "\n" : ""}${note}\n` : "")).slice(-OUTPUT_TAIL_CHARS);
            resolve({ command, ok: exitCode === 0 && !note, exitCode, durationMs: Date.now() - started, outputTail });
          };
          if (removal) void removal.then(report);
          else report();
        };

        const stop = (why: string) => {
          if (settled || removal) return;
          note = why;
          try {
            child?.kill("SIGKILL");
          } catch {
            // The client is already gone.
          }
          removal = removeContainer();
        };
        const onAbort = () => stop("Cancelled.");
        const timer = setTimeout(() => stop(`Stopped: it ran longer than ${Math.round(timeoutMs / 1000)} seconds.`), timeoutMs);
        signal.addEventListener("abort", onAbort, { once: true });

        const onError = (error: NodeJS.ErrnoException) => {
          note =
            error.code === "ENOENT"
              ? "The sandbox is on, but Podman is not installed (no `podman` command was found), so the command did not run. The shipyard does not run it on the host instead."
              : `Could not start Podman for the sandbox: ${error.message}. The shipyard does not run the command on the host instead.`;
          finish(null);
        };

        const image = sandbox.image;
        let proc: SpawnedProcess;
        try {
          proc = spawn("podman", podmanArgs({ name, sandbox, worktree: cwd, command, kind }));
        } catch (error) {
          onError(error as NodeJS.ErrnoException);
          return;
        }
        child = proc;
        const onData = (chunk: Buffer) => {
          tail = (tail + chunk.toString("utf8")).slice(-OUTPUT_TAIL_CHARS);
        };
        proc.stdout?.on("data", onData);
        proc.stderr?.on("data", onData);
        proc.on("error", onError);
        proc.on("close", (code: number | null) => {
          // 125 is Podman's own failure: the container did not start, most often because the image could not be pulled.
          if (code === 125 && !note) {
            note = `Podman could not start the sandbox container (exit 125), for example because the image ${image} could not be pulled. The cause is in the output above. The shipyard does not run the command on the host instead.`;
          }
          finish(code);
        });
      });
    },
  };
}

const execFileAsync = promisify(execFile);

/**
 * Pulls an image with Podman and reads its digest, for `build-settings` items. Never rejects.
 * The image name was checked by the core: it cannot look like an option.
 */
export function createPodmanImageInspector(pullTimeoutMs = 10 * 60_000): ImageInspector {
  return {
    async inspect(image) {
      try {
        await execFileAsync("podman", ["pull", "--quiet", image], { timeout: pullTimeoutMs });
        const { stdout } = await execFileAsync("podman", ["image", "inspect", "--format", "{{.Digest}}", image], { timeout: 60_000 });
        const digest = stdout.trim();
        return /^sha256:[0-9a-f]{64}$/.test(digest) ? { ok: true, digest } : { ok: false, reason: `Podman reported no digest for ${image}.` };
      } catch (error) {
        const failure = error as NodeJS.ErrnoException & { stderr?: string; killed?: boolean };
        if (failure.code === "ENOENT") return { ok: false, reason: "Podman is not installed (no `podman` command was found), so the image could not be pulled." };
        if (failure.killed) return { ok: false, reason: `Pulling ${image} took longer than ${Math.round(pullTimeoutMs / 1000)} seconds.` };
        const detail = String(failure.stderr ?? "").trim().split("\n").filter(Boolean).at(-1) ?? failure.message;
        return { ok: false, reason: `Podman could not pull ${image}: ${detail}` };
      }
    },
  };
}

/** The default runner of the build, revise, merge and adopt jobs: Podman when the project's sandbox is enabled, the host shell otherwise. */
export function createProjectRunner(shell: CommandRunner = createShellRunner(), podman: CommandRunner = createPodmanRunner()): CommandRunner {
  return {
    run: (command, cwd, options) => (options.sandbox?.enabled ? podman : shell).run(command, cwd, options),
  };
}
