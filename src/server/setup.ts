import { execFile } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { CheckResult, Project } from "../core/types.js";
import { ATTACH_FLAG } from "../host/github.js";
import { createSandboxedRunner } from "../jobs/runner.js";
import { findBrowser } from "../worker/browser.js";
import { SANDBOX_HOME_ROOT, sandboxUnavailable } from "../worker/sandbox.js";
import { readBuildInfo, webSources } from "./web-stamp.js";

/**
 * The setup check: whether this machine has what the shipyard needs (tools, the gh login, the
 * Claude login). Results are kept in memory only, never in the yard, and no result carries an
 * email address, a token or a key: only "signed in" and the method.
 */

export interface SetupCheck {
  name: string;
  state: "ok" | "missing" | "skipped";
  required: boolean;
  /** One sentence: what was found. */
  found: string;
  /** One sentence when not ok: what to do, with the command to run where there is one. */
  todo?: string;
}

export interface SetupReport {
  /** Absent until the first check has finished. */
  checkedAt?: string;
  checks: SetupCheck[];
  /** Read and push checks of projects with a GitHub repository, for the projects checked so far. */
  projects: { projectId: string; name: string; checks: SetupCheck[] }[];
}

/** Runs one command, no shell. Resolves with its exit code; rejects only when it cannot run or does not finish. */
export type SetupExec = (file: string, args: string[]) => Promise<{ code: number; stdout: string; stderr: string }>;

export const CHECK_TIMEOUT_MS = 10_000;

export const execSetupCommand: SetupExec = (file, args) =>
  new Promise((resolve, reject) => {
    execFile(
      file,
      args,
      {
        timeout: CHECK_TIMEOUT_MS,
        killSignal: "SIGKILL",
        maxBuffer: 1024 * 1024,
        env: { ...process.env, GH_PROMPT_DISABLED: "1", GH_NO_UPDATE_NOTIFIER: "1", NO_COLOR: "1" },
      },
      (error, stdout, stderr) => {
        if (!error) return resolve({ code: 0, stdout, stderr });
        if (typeof error.code === "number") return resolve({ code: error.code, stdout, stderr });
        reject(new Error(error.killed ? `${file} did not finish` : `${file} could not be run (${String(error.code ?? error.message)})`));
      },
    );
  });

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

/**
 * Runs `command` in the sandbox with no hosts, in the working folder `cwd` and with `home` as its
 * scratch home (two different folders, as in a job), within `timeoutMs`. Injected into the setup
 * check so tests use a stand-in.
 */
export type SandboxProbe = (command: string, cwd: string, home: string, timeoutMs: number) => Promise<CheckResult>;

/** The "Sandbox tools" check's own limit: long enough for the sandbox to start, short enough never to hold up the start. */
export const SANDBOX_CHECK_TIMEOUT_MS = 15_000;

/** What "Sandbox tools" runs in the sandbox: git, and a folder made in the scratch home with a file written to and read back from it. */
export const SANDBOX_CHECK_COMMAND = 'git --version && mkdir -p "$HOME/.config" && echo ok > "$HOME/.config/shipyard-check" && cat "$HOME/.config/shipyard-check"';

/** The real probe: the sandboxed runner the jobs use, cancelled when the time is up. */
export const probeSandbox: SandboxProbe = async (command, cwd, home, timeoutMs) => {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await createSandboxedRunner({ enabled: true, allowedDomains: [], home }).run(command, cwd, { timeoutMs, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
};

/** Runs one check with the time limit; a check that throws or times out is `missing` with the reason. */
async function timed(name: string, required: boolean, run: () => Promise<Omit<SetupCheck, "name" | "required">>, limitMs: number = CHECK_TIMEOUT_MS): Promise<SetupCheck> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<Omit<SetupCheck, "name" | "required">>((resolve) => {
    timer = setTimeout(
      () => resolve({ state: "missing", found: `The check timed out: it did not finish in ${limitMs / 1000} seconds.`, todo: "Run the check again; if it keeps timing out, run the command by hand to see why." }),
      limitMs,
    );
  });
  try {
    const result = await Promise.race([run(), timeout]);
    return { name, required, ...result };
  } catch (error) {
    return { name, required, state: "missing", found: `The check failed: ${message(error)}.` };
  } finally {
    clearTimeout(timer);
  }
}

/** `owner/repo` for a GitHub remote, or undefined for anything else. The same pattern as the core's. */
export function githubRepo(remote: string | undefined): string | undefined {
  if (typeof remote !== "string") return undefined;
  const match = /^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?\/?$/.exec(remote.trim());
  if (!match || [match[1], match[2]].some((part) => part === "." || part === "..")) return undefined;
  return `${match[1]}/${match[2]}`;
}

/**
 * The Claude Code the worker runs: the agent SDK's own binary, found the way the SDK finds it
 * (the glibc build first, the musl build first on a musl system). Undefined when it is not installed.
 */
export function sdkClaudePath(): string | undefined {
  const require = createRequire(import.meta.url);
  const base = `@anthropic-ai/claude-agent-sdk-${process.platform}-${process.arch}`;
  const exe = process.platform === "win32" ? "claude.exe" : "claude";
  const report = process.platform === "linux" ? (process.report?.getReport() as { header?: { glibcVersionRuntime?: string } } | undefined) : undefined;
  const musl = report !== undefined && report.header?.glibcVersionRuntime === undefined;
  const candidates = process.platform === "linux" ? (musl ? [`${base}-musl`, base] : [base, `${base}-musl`]) : [base];
  for (const name of candidates) {
    try {
      return require.resolve(`${name}/${exe}`);
    } catch {
      // Not this build; try the next.
    }
  }
  return undefined;
}

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

function nodeRange(): string {
  const pkg = JSON.parse(readFileSync(path.join(ROOT, "package.json"), "utf8")) as { engines?: { node?: string } };
  return pkg.engines?.node ?? ">=0";
}

export interface SetupInput {
  env: NodeJS.ProcessEnv;
  workerName: string;
  githubWrite: boolean;
  projects: Project[];
  exec: SetupExec;
  /** The Claude Code to ask; defaults to the SDK's own (`sdkClaudePath`). */
  claudePath?: string;
  /** The platform whose sandbox, browser places and advice apply; defaults to `process.platform`. */
  platform?: NodeJS.Platform;
  /** Runs the "Sandbox tools" command in the sandbox; defaults to `probeSandbox`. */
  sandboxProbe?: SandboxProbe;
  /** Whether a file is a program that can be run, for the browser check; defaults to a real file test. */
  isExecutable?: (file: string) => boolean;
  /** The home folder, for the browser check; defaults to the real one. */
  home?: string;
  /** The shipyard's folder, for the web app check; defaults to the real one. */
  root?: string;
}

export async function runSetupChecks(input: SetupInput): Promise<SetupCheck[]> {
  const { env, workerName, githubWrite, projects, exec } = input;
  const pathEnv = env["PATH"] ?? "";
  const ghRequired = githubWrite || projects.some((p) => githubRepo(p.repo.remote) !== undefined || p.signals.some((s) => s.kind === "github"));
  const ghWhy = ghRequired ? "" : " It is not required: GitHub writing is off and no project uses GitHub.";

  return Promise.all([
    timed("Node version", true, async () => {
      const range = nodeRange();
      const wanted = Number(/(\d+)/.exec(range)?.[1] ?? 0);
      const major = Number(process.versions.node.split(".")[0]);
      return major >= wanted
        ? { state: "ok", found: `Node ${process.versions.node} meets ${range}.` }
        : { state: "missing", found: `Node ${process.versions.node} is older than ${range}.`, todo: `Install Node ${wanted} or later.` };
    }),

    timed("git installed", true, async () => {
      try {
        const { code, stdout } = await exec("git", ["--version"]);
        if (code === 0) return { state: "ok", found: `${stdout.trim() || "git"} is installed.` };
        return { state: "missing", found: `git --version failed with exit code ${code}.`, todo: "Install git (on Debian: sudo apt install git)." };
      } catch (error) {
        return { state: "missing", found: `git is not installed: ${message(error)}.`, todo: "Install git (on Debian: sudo apt install git)." };
      }
    }),

    timed("gh installed", ghRequired, async () => {
      const todo = "Install the GitHub CLI (https://cli.github.com), then run `gh auth login`.";
      try {
        const { code, stdout } = await exec("gh", ["--version"]);
        if (code === 0) return { state: "ok", found: `${stdout.split("\n")[0]?.trim() || "gh"} is installed.${ghWhy}` };
        return { state: "missing", found: `gh --version failed with exit code ${code}.${ghWhy}`, todo };
      } catch (error) {
        return { state: "missing", found: `gh is not installed: ${message(error)}.${ghWhy}`, todo };
      }
    }),

    timed("gh signed in", ghRequired, async () => {
      // gh's own output names the account and part of the token: it is never kept.
      try {
        const { code } = await exec("gh", ["auth", "status", "--hostname", "github.com"]);
        if (code === 0) return { state: "ok", found: `gh is signed in to github.com.${ghWhy}` };
        return { state: "missing", found: `gh is not signed in to github.com.${ghWhy}`, todo: "Run `gh auth login`, then press Check again on the Setup page." };
      } catch (error) {
        return { state: "missing", found: `gh could not be asked about its login: ${message(error)}.${ghWhy}`, todo: "Install the GitHub CLI (https://cli.github.com), then run `gh auth login`." };
      }
    }),

    timed("gh can upload pictures", false, async () => {
      const todo = `Update gh to a version whose \`gh pr comment\` has ${ATTACH_FLAG}. Until then, screenshots stay in the shipyard.`;
      try {
        const { code, stdout } = await exec("gh", ["pr", "comment", "--help"]);
        if (code === 0 && stdout.includes(ATTACH_FLAG)) return { state: "ok", found: `gh pr comment has ${ATTACH_FLAG}, so screenshots are posted on GitHub.` };
        return { state: "missing", found: `gh pr comment has no ${ATTACH_FLAG} option.`, todo };
      } catch (error) {
        return { state: "missing", found: `gh could not be asked: ${message(error)}.`, todo };
      }
    }),

    timed("Claude signed in", workerName !== "fake", async () => {
      if (workerName === "fake") {
        return { state: "skipped", found: "The fake worker (SHIPYARD_WORKER=fake) needs no login and spends nothing." };
      }
      const claude = input.claudePath ?? sdkClaudePath();
      const login = "Run `claude auth login` on this machine (or set ANTHROPIC_API_KEY for the shipyard), then press Check again on the Setup page.";
      if (!claude) return { state: "missing", found: "The agent SDK's Claude Code is not installed.", todo: "Run `npm install` in the shipyard's folder." };
      // `auth status` reads the login the worker's Claude Code would use; it starts no agent and costs nothing.
      let status: { loggedIn?: unknown; authMethod?: unknown; apiProvider?: unknown };
      try {
        status = JSON.parse((await exec(claude, ["auth", "status", "--json"])).stdout) as typeof status;
      } catch (error) {
        return { state: "missing", found: `Claude Code could not be asked about its login: ${message(error)}.`, todo: login };
      }
      // Only the method and provider, both short fixed words: never the email or organisation the status also holds.
      const word = (value: unknown) => (typeof value === "string" && /^[a-z0-9_.-]{1,40}$/i.test(value) ? value : "unknown");
      if (status.loggedIn === true) {
        const provider = word(status.apiProvider);
        return { state: "ok", found: `Claude Code is signed in (method: ${word(status.authMethod)}${provider !== "firstParty" && provider !== "unknown" ? `, provider: ${provider}` : ""}).` };
      }
      return { state: "missing", found: "Claude Code is not signed in.", todo: login };
    }),

    timed(
      "Sandbox tools",
      projects.some((p) => p.sandbox?.enabled === true),
      async () => {
        const unavailable = sandboxUnavailable(input.platform ?? process.platform, pathEnv);
        if (unavailable) return { state: "missing", found: "The sandbox for agents' commands cannot start on this machine.", todo: unavailable };
        // As in a job: a working folder (a real path, like a worktree) and a separate scratch home
        // under the sandbox's /tmp, so the write to the home is tested on its own. Both removed afterwards.
        const cwd = realpathSync(mkdtempSync(path.join(os.tmpdir(), "shipyard-setup-check-")));
        let home: string | undefined;
        try {
          mkdirSync(SANDBOX_HOME_ROOT, { recursive: true });
          home = mkdtempSync(path.join(SANDBOX_HOME_ROOT, "setup-check-"));
          const result = await (input.sandboxProbe ?? probeSandbox)(SANDBOX_CHECK_COMMAND, cwd, home, SANDBOX_CHECK_TIMEOUT_MS - 1000);
          if (result.ok) return { state: "ok", found: "The sandbox for agents' commands started on this machine, ran git and wrote to its scratch home." };
          const output = result.outputTail.trim().split("\n").slice(-5).join(" ").slice(-600);
          return {
            state: "missing",
            found: `The sandbox could not run git and write to its scratch home${result.exitCode !== null ? ` (exit code ${result.exitCode})` : ""}: ${output || "no output"}`,
            todo: /namespace/i.test(output)
              ? "The kernel or the container does not allow the namespaces the sandbox needs. In Docker, leave each project's sandbox off: see https://github.com/arcturus/software-shipyard#running-with-docker."
              : `Run the check again; if it still fails, fix what the error names (git must be installed outside the home folder). If the error names the scratch home (${SANDBOX_HOME_ROOT}), it is a bug in the shipyard: report it with the error shown here.`,
          };
        } finally {
          rmSync(cwd, { recursive: true, force: true });
          if (home !== undefined) rmSync(home, { recursive: true, force: true });
        }
      },
      SANDBOX_CHECK_TIMEOUT_MS,
    ),

    timed("Browser for screenshots", false, async () => {
      const platform = input.platform ?? process.platform;
      const browser = findBrowser({
        env,
        platform,
        ...(input.home !== undefined ? { home: input.home } : {}),
        ...(input.isExecutable ? { isExecutable: input.isExecutable } : {}),
      });
      if (browser.path) {
        const found = `${browser.name} is at ${browser.path}.`;
        return browser.warning
          ? { state: "missing", found: `${found} ${browser.warning}`, todo: "Install the browser outside the home folder (for example in /Applications), or set SHIPYARD_BROWSER to one there." }
          : { state: "ok", found };
      }
      const todo = platform === "darwin" ? "Install Google Chrome or set `SHIPYARD_BROWSER` to the full path of a browser's program." : "Install Chromium (on Debian: sudo apt install chromium), or set `SHIPYARD_BROWSER` to the full path of a browser's program.";
      return {
        state: "missing",
        found: browser.problem ?? `No browser was found${platform === "darwin" ? " on the path or in Applications" : " on the path (chromium, chromium-browser or google-chrome)"}, so agents cannot take screenshots.`,
        todo,
      };
    }),

    timed("Web app built", false, async () => {
      const root = input.root ?? ROOT;
      if (!existsSync(path.join(root, "web/dist/index.html"))) {
        return { state: "missing", found: "The web app is not built.", todo: "Run `npm run web:build`, then restart the shipyard." };
      }
      const built = readBuildInfo(root);
      const current = built && (await webSources(root, exec));
      if (!built) return { state: "ok", found: "The web app is built but carries no build stamp, because it was built without git (as in the Docker image); the shipyard could not tell how old it is." };
      if (!current) return { state: "ok", found: "The web app is built, but there is no git checkout to compare it with; the shipyard could not tell how old it is." };
      if (built.hash === current.hash) return { state: "ok", found: "The web app is built from the current sources." };
      return {
        state: "missing",
        found: `The web app was built from an older version of the code (commit ${built.commit.slice(0, 7)}; the checkout is at ${current.commit.slice(0, 7)}).`,
        todo: "Run `npm run update` (or `npm run web:build`), then reload the page.",
      };
    }),
  ]);
}

const PUSH_PERMISSIONS = new Set(["WRITE", "MAINTAIN", "ADMIN"]);

/** Whether the gh login can read and push to the project's GitHub repository. None for a project without one. */
export async function runProjectChecks(project: Project, exec: SetupExec): Promise<SetupCheck[]> {
  const repo = githubRepo(project.repo.remote);
  if (!repo) return [];
  const act = project.mode.access === "act";
  let permission: string | undefined;
  const read = await timed(`Read ${repo}`, true, async () => {
    const { code, stdout } = await exec("gh", ["repo", "view", repo, "--json", "viewerPermission"]);
    if (code !== 0) return { state: "missing", found: `The gh login cannot read ${repo}.`, todo: "Run `gh auth login` with an account that can see the repository, or check the project's remote." };
    const parsed = JSON.parse(stdout) as { viewerPermission?: unknown };
    permission = typeof parsed.viewerPermission === "string" ? parsed.viewerPermission.toUpperCase() : undefined;
    return { state: "ok", found: `The gh login can read ${repo}.` };
  });
  const canPush = permission !== undefined && PUSH_PERMISSIONS.has(permission);
  const push: SetupCheck = canPush
    ? { name: `Push to ${repo}`, state: "ok", required: act, found: `The gh login can push to ${repo}.` }
    : act
      ? {
          name: `Push to ${repo}`,
          state: "missing",
          required: true,
          found: `The gh login cannot push to ${repo}, and the project is in act mode.`,
          todo: "Give the gh account write access to the repository, or sign in with one that has it (`gh auth login`).",
        }
      : { name: `Push to ${repo}`, state: "skipped", required: false, found: `The gh login cannot push to ${repo}; the project is in observe mode, so nothing is pushed.` };
  return [read, push];
}

/** Lines for the start output: one per check, with what to do under each that is not ok. */
export function formatSetup(checks: SetupCheck[]): string {
  const lines = ["Setup:"];
  for (const check of checks) {
    const mark = check.state === "ok" ? "ok     " : check.state === "skipped" ? "skipped" : check.required ? "MISSING" : "missing";
    lines.push(`  ${mark}  ${check.name}: ${check.found}`);
    if (check.state !== "ok" && check.todo) lines.push(`           ${check.todo}`);
  }
  return lines.join("\n");
}

export interface SetupService {
  latest(): SetupReport;
  /** The machine's checks, and every project's too when `withProjects`. */
  check(withProjects: boolean): Promise<SetupReport>;
  /** One project's read and push checks, kept with the latest report. */
  checkProject(project: Project): Promise<SetupReport>;
}

export function createSetupService(options: Omit<SetupInput, "projects"> & { listProjects: () => Promise<Project[]> }): SetupService {
  let report: SetupReport = { checks: [], projects: [] };
  const keepProject = (project: Project, checks: SetupCheck[]) => {
    const others = report.projects.filter((p) => p.projectId !== project.id);
    return checks.length > 0 ? [...others, { projectId: project.id, name: project.name, checks }] : others;
  };
  return {
    latest: () => report,
    async check(withProjects) {
      const projects = await options.listProjects();
      const [checks, perProject] = await Promise.all([
        runSetupChecks({ ...options, projects }),
        withProjects ? Promise.all(projects.map(async (p) => ({ project: p, checks: await runProjectChecks(p, options.exec) }))) : undefined,
      ]);
      report = { ...report, checkedAt: new Date().toISOString(), checks };
      if (perProject) report = { ...report, projects: perProject.flatMap(({ project, checks: c }) => (c.length > 0 ? [{ projectId: project.id, name: project.name, checks: c }] : [])) };
      return report;
    },
    async checkProject(project) {
      const checks = await runProjectChecks(project, options.exec);
      report = { ...report, projects: keepProject(project, checks) };
      return report;
    },
  };
}
