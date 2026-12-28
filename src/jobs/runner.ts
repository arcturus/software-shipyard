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

/** How much of a command's output is kept as the short view: the end, where failures are reported. */
export const OUTPUT_TAIL_CHARS = 4000;

/** How much of a command's whole output is kept (`CheckResult.output`); past it, the middle is cut. */
export const OUTPUT_KEEP_CHARS = 5 * 1024 * 1024;

/**
 * Collects a command's whole output up to `limit` characters. Past it, the first and last
 * `limit / 2` are kept, with a line between them saying how much was cut.
 */
export function createOutputBuffer(limit = OUTPUT_KEEP_CHARS): { add(text: string): void; text(): string } {
  const half = Math.floor(limit / 2);
  let head = "";
  let rest: string[] = [];
  let restLength = 0;
  let total = 0;
  return {
    add(text) {
      total += text.length;
      if (head.length < half) {
        const take = half - head.length;
        head += text.slice(0, take);
        text = text.slice(take);
      }
      if (!text) return;
      rest.push(text);
      restLength += text.length;
      // Drop whole chunks that are no longer needed for the last `half` characters.
      while (rest.length > 1 && restLength - rest[0]!.length >= half) restLength -= rest.shift()!.length;
    },
    text() {
      if (total <= limit) return head + rest.join("");
      const tail = rest.join("").slice(-half);
      const cut = total - head.length - tail.length;
      return `${head}${head.endsWith("\n") ? "" : "\n"}[... ${cut.toLocaleString("en-US")} characters cut from the middle of the output ...]\n${tail}`;
    },
  };
}

/** Lines that usually mark where a test or command fails. A simple rule, not a parser per runner. */
const FAILURE_MARK = /\[E\]|\bfail(?:s|ed|ure|ing)?\b|error|exception|\bexpected\b|assert|✗|×|✘/i;
/** How much of the output the failure part may take, and the lines kept around each mark. */
export const EXCERPT_CHARS = 6000;
const EXCERPT_BEFORE = 2;
const EXCERPT_AFTER = 12;
const EXCERPT_MARKS = 10;
const EXCERPT_LINE_CHARS = 500;

/**
 * The part of a command's output where things fail: the lines around the first matches of common
 * failure marks (`[E]`, FAIL, Error, Exception, expected, a failed assertion, ✗, ×), up to
 * `EXCERPT_CHARS` in all, then the last `OUTPUT_TAIL_CHARS` characters. An output no longer than
 * the tail, or with no mark, is returned as its tail alone.
 */
export function failureExcerpt(output: string): string {
  const tail = output.slice(-OUTPUT_TAIL_CHARS);
  if (output.length <= OUTPUT_TAIL_CHARS) return output;
  const lines = output.split("\n");
  const windows: [number, number][] = [];
  for (let index = 0; index < lines.length && windows.length < EXCERPT_MARKS; index++) {
    if (!FAILURE_MARK.test(lines[index]!)) continue;
    const from = Math.max(0, index - EXCERPT_BEFORE);
    const to = Math.min(lines.length, index + EXCERPT_AFTER + 1);
    const last = windows.at(-1);
    if (last && from <= last[1]) last[1] = Math.max(last[1], to);
    else windows.push([from, to]);
    index = to - 1;
  }
  if (windows.length === 0) return tail;
  const parts: string[] = [];
  let used = 0;
  for (const [from, to] of windows) {
    const lineText = lines.slice(from, to).map((line) => (line.length > EXCERPT_LINE_CHARS ? `${line.slice(0, EXCERPT_LINE_CHARS)} [...]` : line));
    const block = (from > 0 ? "[...]\n" : "") + lineText.join("\n");
    if (used + block.length > EXCERPT_CHARS) {
      if (parts.length === 0) parts.push(block.slice(0, EXCERPT_CHARS));
      break;
    }
    parts.push(block);
    used += block.length;
  }
  return ["Where it fails (the lines around the first failure marks):", parts.join("\n"), "", "The end of the output:", tail].join("\n");
}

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
 * when set; `annotate` may add to the output before its tail is cut. The whole output, cut in the
 * middle past `OUTPUT_KEEP_CHARS`, is `output`; its end is `outputTail`.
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
    const buffer = createOutputBuffer();
    let note = "";
    let settled = false;

    const finish = (exitCode: number | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
      const text = buffer.text();
      const output = annotate(text + (note ? `${text && !text.endsWith("\n") ? "\n" : ""}${note}\n` : ""));
      resolve({ command, ok: exitCode === 0 && !note, exitCode, durationMs: Date.now() - started, outputTail: output.slice(-OUTPUT_TAIL_CHARS), output });
    };

    if (signal.aborted) {
      resolve({ command, ok: false, exitCode: null, durationMs: 0, outputTail: "Cancelled before it started.\n", output: "Cancelled before it started.\n" });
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
    const onData = (chunk: Buffer) => buffer.add(chunk.toString("utf8"));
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
    return { command, ok: false, exitCode: null, durationMs: 0, outputTail: "Cancelled before it started.\n", output: "Cancelled before it started.\n", sandboxed: true };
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
    const hint = result.ok
      ? undefined
      : toolchainHint(result.exitCode, result.outputTail, os.homedir(), realish(path.resolve(cwd)), settings.home, process.platform, settings.macosCertificateService === true, settings.localPorts === true);
    const output = result.output ?? result.outputTail;
    const withHint = hint ? `${output}${output && !output.endsWith("\n") ? "\n" : ""}${hint}\n` : output;
    return { ...result, outputTail: withHint.slice(-OUTPUT_TAIL_CHARS), output: withHint, sandboxed: true };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const output = `The sandbox could not start, so the command was not run: ${message}\n`;
    return { command, ok: false, exitCode: null, durationMs: Date.now() - started, outputTail: output.slice(-OUTPUT_TAIL_CHARS), output, sandboxed: true };
  } finally {
    await SandboxManager.reset().catch(() => undefined);
  }
}

/**
 * The hint added to a failed sandboxed command's output when it looks like a toolchain the sandbox
 * cannot read: "command not found" (exit 127), or a permission error naming a path under the real
 * home folder `home`; or one it cannot write: a permission or read-only error naming a path outside `worktree`,
 * `/tmp` and the scratch home `scratch`. Under the real home both settings are named. On macOS
 * (`platform` darwin), with the project's `macosCertificateService` off (`certificateService`), a
 * failure whose output shows a TLS or certificate error names that setting; with `localPorts` off, a
 * failure whose output shows a refused local bind (`refusedBind`) names that one. When either of
 * these matches, only it (or both) is given, without the folder hints. Undefined otherwise. It
 * only names the settings; nothing is added automatically.
 */
export function toolchainHint(
  exitCode: number | null,
  output: string,
  home: string = os.homedir(),
  worktree?: string,
  scratch?: string,
  platform: NodeJS.Platform = process.platform,
  certificateService = false,
  localPorts = false,
): string | undefined {
  const notFound = exitCode === 127 || /command not found/i.test(output);
  const homePrefix = `${home.replace(/\/+$/, "")}/`;
  const writable = ["/tmp", "/private/tmp", ...(worktree ? [worktree] : []), ...(scratch ? [scratch] : [])].map((place) => place.replace(/\/+$/, ""));
  const deniedPaths = output
    .split("\n")
    // Linux's sandbox refuses a write with EROFS, macOS's with EPERM.
    .filter((line) => /permission denied|operation not permitted|read-only file system|EACCES|EPERM|EROFS/i.test(line))
    .flatMap((line) => line.match(/(?<![\w.~-])\/[^\s:'"`,;()]+/g) ?? []);
  const underHome = deniedPaths.some((found) => found.startsWith(homePrefix));
  const outside = deniedPaths.some((found) => !writable.some((place) => found === place || found.startsWith(`${place}/`)));
  const macFailure = platform === "darwin" && exitCode !== 0;
  const specific = [
    ...(macFailure && !certificateService && TLS_ERROR.test(output) ? [CERTIFICATE_HINT] : []),
    ...(macFailure && !localPorts && refusedBind(output) ? [PORT_HINT] : []),
  ];
  // A specific hint explains the failure; the folder hints would only mislead next to it.
  const lines = specific.length
    ? specific
    : [...(notFound || underHome ? [READ_HINT] : []), ...(underHome || outside ? [WRITE_HINT] : [])];
  return lines.length ? lines.join("\n") : undefined;
}

/**
 * Whether `output` shows a refused local bind: Dart's "Failed to create server socket", or `bind`
 * with a permission error and a local address within three lines.
 */
function refusedBind(output: string): boolean {
  if (/Failed to create server socket/i.test(output)) return true;
  const lines = output.split("\n");
  return lines.some((_, index) => {
    const near = lines.slice(index, index + 3).join("\n");
    return /\bbind\b/i.test(near) && /operation not permitted|EPERM|EACCES/i.test(near) && LOCAL_ADDRESS.test(near);
  });
}

const READ_HINT = `Hint: sandboxed commands cannot read the home folder. If this tool is installed there, the owner can list its folder in the project's "Extra folders the sandbox may read" (sandbox.readPaths) in Edit project.`;
/** What Dart, Go and similar tools print when macOS's certificate service (trustd) is out of reach. */
const TLS_ERROR = /TLS error|CERTIFICATE_VERIFY_FAILED|x509|HandshakeException/;
const CERTIFICATE_HINT = `Hint: on macOS, tools written in Dart or Go (Flutter, dart pub, gh, terraform…) verify TLS certificates through a system service the sandbox blocks. If this failed on a host already allowed, the owner can turn on "Allow the macOS certificate service" (sandbox.macosCertificateService) in Edit project.`;
/** A loopback or any-interface address, as bind errors print it. */
const LOCAL_ADDRESS = /127\.0\.0\.1|localhost|::1|0\.0\.0\.0/i;
const PORT_HINT = `Hint: on macOS, the sandbox refuses opening a port on this machine, which test runners and dev servers (flutter test, browser tests, a local web server) need. The owner can turn on "Allow local ports" (sandbox.localPorts) in Edit project. This is about network ports, not the Unix sockets (files) the "local sockets" setting covers.`;
const WRITE_HINT =`Hint: sandboxed commands can write only in the working copy, /tmp and the job's scratch home. If this tool writes in its own folder (as Flutter's SDK does in bin/cache), the owner can list the narrowest folder that works in the project's "Extra folders the sandbox may write" (sandbox.writePaths) in Edit project.`;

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
      ...(sandbox.network.allowLocalBinding ? { allowLocalBinding: true } : {}),
    },
    // The runtime's helpers run inside the sandbox, so they must stay readable when the shipyard is installed under the home folder.
    filesystem: { ...sandbox.filesystem, allowRead: [...sandbox.filesystem.allowRead, RUNTIME_VENDOR_DIR] },
    ...(sandbox.allowNestedUserNamespaces ? { allowNestedUserNamespaces: true } : {}),
    ...(sandbox.enableWeakerNetworkIsolation ? { enableWeakerNetworkIsolation: true } : {}),
  };
}
