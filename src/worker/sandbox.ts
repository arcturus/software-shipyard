import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";
import { accessSync, constants, readdirSync, statSync } from "node:fs";
import type { SandboxSettings } from "../core/types.js";
import { realish } from "./paths.js";

/**
 * The SDK's `sandbox` option as the worker sets it for a build or revise agent's shell. Only the
 * agent's commands run inside it; the worker and the Claude Code process stay outside.
 */
export interface WorkerSandbox {
  enabled: boolean;
  /** A sandbox that cannot start fails the run; commands never run without it. */
  failIfUnavailable: boolean;
  /** The model's `dangerouslyDisableSandbox` escape is turned off. */
  allowUnsandboxedCommands: boolean;
  /** Every command still goes to the worker's gate (`writeGate`). */
  autoAllowBashIfSandboxed: boolean;
  /** `strictAllowlist`: unlisted hosts are denied outright, never put to a prompt. */
  /** `allowLocalBinding`, set with the project's `localPorts`: commands may use local ports directly (macOS, Windows; Linux ignores it). */
  network: { allowedDomains: string[]; strictAllowlist: boolean; allowAllUnixSockets?: boolean; allowLocalBinding?: boolean };
  filesystem: { allowWrite: string[]; denyWrite: string[]; denyRead: string[]; allowRead: string[] };
  /** Set with `allowAllUnixSockets`: bubblewrap needs it to start with sockets allowed on an unprivileged host. */
  allowNestedUserNamespaces?: boolean;
  /** macOS only, set with the project's `macosCertificateService`: commands may reach `com.apple.trustd.agent`. */
  enableWeakerNetworkIsolation?: boolean;
}

/** Host sockets that lead out of the sandbox (session bus, systemd, containers, agents), hidden when local sockets are on. */
export const SOCKET_DENY_READ = ["/run/user", "/run/dbus", "/var/run/dbus", "/run/docker.sock", "/var/run/docker.sock", "/run/podman", "/run/containerd"];

/**
 * Where npm keeps its cache for sandboxed commands given no scratch home (the Claude Code process
 * itself): the home folder's cache is neither readable nor writable there. Under `tmp` with links
 * followed, since the macOS sandbox judges writes by the real path (/tmp is a link to /private/tmp).
 */
export function sandboxNpmCache(tmp: string = "/tmp"): string {
  return path.join(realish(tmp), "shipyard-npm-cache");
}

/** Where the core makes each sandboxed job's scratch home, `<root>/<jobId>`: under `tmp`, with links followed. */
export function sandboxHomeRoot(tmp: string = "/tmp"): string {
  return path.join(realish(tmp), "shipyard-home");
}

/** `sandboxNpmCache()`, worked out once when the module loads. */
export const SANDBOX_NPM_CACHE = sandboxNpmCache();

/** `sandboxHomeRoot()`, worked out once when the module loads; each job's home is removed when the job ends. */
export const SANDBOX_HOME_ROOT = sandboxHomeRoot();

/**
 * The variables that point sandboxed commands at `home`, a job's scratch home, instead of the real
 * home folder: the home itself, the XDG folders under it, npm's cache under it, and no global git
 * config. Nothing from the real home is copied there.
 */
export function homeVars(home: string): Record<string, string> {
  return {
    HOME: home,
    XDG_CONFIG_HOME: path.join(home, ".config"),
    XDG_CACHE_HOME: path.join(home, ".cache"),
    XDG_DATA_HOME: path.join(home, ".local", "share"),
    npm_config_cache: path.join(home, ".npm"),
    GIT_CONFIG_GLOBAL: "/dev/null",
  };
}

/** `homeVars` as one shell line of exports, put in front of each command of an agent's shell. */
export function homeExports(home: string): string {
  return `export ${Object.entries(homeVars(home))
    .map(([name, value]) => `${name}='${value.replaceAll("'", "'\\''")}'`)
    .join(" ")}`;
}

/**
 * Places under the home folder that hold credentials, refused in `readPaths`, together with any
 * folder that contains one or sits inside one.
 */
export const REFUSED_HOME_PLACES: readonly { path: string; reason: string }[] = [
  { path: ".ssh", reason: "it holds SSH keys" },
  { path: ".gnupg", reason: "it holds GnuPG keys" },
  { path: ".aws", reason: "it holds AWS credentials" },
  { path: ".config/gh", reason: "it holds the GitHub CLI's token" },
  { path: ".claude", reason: "it holds Claude Code's login" },
  { path: ".claude.json", reason: "it holds Claude Code's settings and account" },
  { path: ".docker", reason: "it holds Docker registry credentials" },
  { path: ".kube", reason: "it holds Kubernetes credentials" },
  { path: ".netrc", reason: "it holds login passwords" },
  { path: ".git-credentials", reason: "it holds git credentials" },
  { path: ".npmrc", reason: "it may hold npm tokens" },
  { path: ".local/share/keyrings", reason: "it holds the keyring" },
  { path: "Library/Keychains", reason: "it holds the keychains" },
  { path: ".config/google-chrome", reason: "it holds a browser profile" },
  { path: ".config/chromium", reason: "it holds a browser profile" },
  { path: ".config/BraveSoftware", reason: "it holds a browser profile" },
  { path: ".mozilla", reason: "it holds a browser profile" },
  { path: "snap/chromium", reason: "it holds a browser profile" },
  { path: "snap/firefox", reason: "it holds a browser profile" },
  { path: "Library/Application Support/Google/Chrome", reason: "it holds a browser profile" },
  { path: "Library/Application Support/Chromium", reason: "it holds a browser profile" },
  { path: "Library/Application Support/BraveSoftware", reason: "it holds a browser profile" },
  { path: "Library/Application Support/Firefox", reason: "it holds a browser profile" },
  { path: "Library/Safari", reason: "it holds a browser profile" },
];

/**
 * One entry of `sandbox.readPaths` checked: `~` or `~/` at the start means the real home. The
 * result is the absolute path with links followed, or why it is refused: not absolute, the home
 * folder or a folder above it, or a folder that is, contains or sits inside the yard (`yard`, which
 * holds the shipyard's state and token files) or one of `REFUSED_HOME_PLACES`. Compared without
 * regard to case, as macOS does.
 */
export function readPathRefusal(entry: string, home: string = os.homedir(), yard?: string): { path: string } | { reason: string } {
  const given = entry.trim();
  const expanded = given === "~" ? home : given.startsWith("~/") ? path.join(home, given.slice(2)) : given;
  if (!path.isAbsolute(expanded)) return { reason: `"${given}" is not an absolute folder. Give a path starting with / or ~/.` };
  const real = realish(path.resolve(expanded));
  const realHome = realish(path.resolve(home));
  const overlaps = (place: string) => isUnder(place.toLowerCase(), real.toLowerCase()) || isUnder(real.toLowerCase(), place.toLowerCase());
  if (isUnder(real.toLowerCase(), realHome.toLowerCase())) {
    return { reason: `"${given}" is the home folder or a folder above it, which would make the whole home folder readable.` };
  }
  if (yard !== undefined && overlaps(realish(path.resolve(yard)))) {
    return { reason: `"${given}" overlaps the yard, which holds the shipyard's memory, state and tokens.` };
  }
  for (const place of REFUSED_HOME_PLACES) {
    if (overlaps(realish(path.join(realHome, place.path)))) return { reason: `"${given}" overlaps ~/${place.path}: ${place.reason}.` };
  }
  return { path: real };
}

/** System folders refused in `writePaths`, with every folder below them, except below `/usr/local` (and `/opt`, not listed). */
const SYSTEM_FOLDERS = ["/usr", "/bin", "/sbin", "/lib", "/lib64", "/etc", "/var", "/private", "/System", "/Library", "/boot", "/proc", "/sys"];

/** Install prefixes Node shares with other software. */
const SHARED_PREFIXES = ["/", "/usr", "/usr/local", "/opt/homebrew", "/opt/local"];

/** The shipyard kit this module runs from (`src/worker/` or `dist/worker/` sit two levels below it). */
const KIT_ROOT = realish(path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", ".."));

/**
 * One entry of `sandbox.writePaths` checked: first as `readPathRefusal` does (which refuses `/` as a
 * folder above home), then refused when it is a system folder or below one (below `/usr/local` is
 * allowed), `/dev` itself, not an existing directory, or overlapping the kit the shipyard runs from,
 * the Node installation it runs on (`execPath`'s; in a shared prefix such as `/usr/local`, its `bin`,
 * `lib/node_modules` and `include/node`), or a folder of `refused` (the yard with its worktrees, the
 * checkouts). Compared without regard to case. The result is the path with links followed, or why.
 */
export function writePathRefusal(
  entry: string,
  home: string = os.homedir(),
  refused: readonly string[] = [],
  execPath: string = process.execPath,
): { path: string } | { reason: string } {
  const checked = readPathRefusal(entry, home);
  if ("reason" in checked) return checked;
  const given = entry.trim();
  const real = checked.path.toLowerCase();
  const overlaps = (place: string) => {
    const other = realish(path.resolve(place)).toLowerCase();
    return isUnder(other, real) || isUnder(real, other);
  };
  if (real === "/dev" || (SYSTEM_FOLDERS.some((folder) => isUnder(folder.toLowerCase(), real)) && !(isUnder("/usr/local", real) && real !== "/usr/local"))) {
    return { reason: `"${given}" is a system folder, or inside one; only folders below /usr/local or /opt, or elsewhere, may be writable.` };
  }
  let directory = false;
  try {
    directory = statSync(checked.path).isDirectory();
  } catch {
    // Missing: refused below.
  }
  if (!directory) return { reason: `"${given}" is not an existing folder.` };
  if (overlaps(KIT_ROOT)) return { reason: `"${given}" overlaps the shipyard's own folder (${KIT_ROOT}), the code that runs and limits the agents.` };
  const node = nodeInstallFolder(execPath);
  // In a prefix other software shares (/usr/local and the like) only Node's own folders count.
  const nodePlaces = SHARED_PREFIXES.includes(node) ? [path.join(node, "bin"), path.join(node, "lib", "node_modules"), path.join(node, "include", "node")] : [node];
  const nodePlace = nodePlaces.find(overlaps);
  if (nodePlace) return { reason: `"${given}" overlaps the Node installation the shipyard runs on (${nodePlace}).` };
  for (const place of refused) {
    if (overlaps(place)) return { reason: `"${given}" overlaps ${place}, which holds the yard with the job worktrees, or the projects' checkouts.` };
  }
  return checked;
}

/**
 * The sandbox for a task whose working directory is `root` (a real path). Writable: `root` and
 * `tmp` (with links followed, as the macOS sandbox judges writes by the real path), except `root`'s git data. Unreadable: the home folder, with `root`, the Node
 * installation and the owner's `readPaths` (read only, checked again by `readPathRefusal`) added
 * back when they sit under it. The owner's `writePaths`, checked again by `writePathRefusal` against
 * `writeRefused`, are writable and readable; refused ones are dropped. Reachable: `allowedDomains` only. With
 * `localSockets` on, commands may also use Unix sockets, and the host's sockets that lead out of the
 * sandbox are hidden: `SOCKET_DENY_READ` and every `ssh-*` entry in `tmp` at call time. With
 * `macosCertificateService` on, `enableWeakerNetworkIsolation` lets commands ask macOS's certificate
 * service which certificates to trust (Linux ignores it). With `localPorts` on, `allowLocalBinding`
 * lets commands listen on and connect to local ports (Linux ignores it).
 */
export function sandboxSettings(root: string, settings: SandboxSettings, home: string = os.homedir(), tmp: string = "/tmp"): WorkerSandbox {
  const realHome = realish(path.resolve(home));
  const realTmp = realish(path.resolve(tmp));
  const extra = (settings.readPaths ?? []).flatMap((entry) => {
    const checked = readPathRefusal(entry, realHome);
    return "path" in checked ? [checked.path] : [];
  });
  const writable = (settings.writePaths ?? []).flatMap((entry) => {
    const checked = writePathRefusal(entry, realHome, settings.writeRefused ?? []);
    return "path" in checked ? [checked.path] : [];
  });
  const readable = [root, ...nodeReadPaths(realHome), ...extra].filter((entry) => isUnder(realHome, entry));
  const base: WorkerSandbox = {
    enabled: true,
    failIfUnavailable: true,
    allowUnsandboxedCommands: false,
    autoAllowBashIfSandboxed: false,
    // The gate also denies the network prompt; strictAllowlist means no prompt is ever raised.
    network: { allowedDomains: [...settings.allowedDomains], strictAllowlist: true, ...(settings.localPorts === true ? { allowLocalBinding: true } : {}) },
    filesystem: {
      allowWrite: [...new Set([root, realTmp, ...writable])],
      // The worktree's `.git` points at the checkout's git data; rewriting it could make the shipyard's own git run hooks.
      denyWrite: [path.join(root, ".git")],
      denyRead: [realHome],
      allowRead: [...new Set([...readable, ...writable])],
    },
    ...(settings.macosCertificateService === true ? { enableWeakerNetworkIsolation: true } : {}),
  };
  if (settings.localSockets !== true) return base;
  return {
    ...base,
    network: { ...base.network, allowAllUnixSockets: true },
    filesystem: { ...base.filesystem, denyRead: [...base.filesystem.denyRead, ...SOCKET_DENY_READ, ...sshAgentPaths(realTmp)] },
    allowNestedUserNamespaces: true,
  };
}

/** The `ssh-*` entries in `tmp` (a real path), where ssh-agent puts its sockets. None when it cannot be read. */
function sshAgentPaths(tmp: string): string[] {
  try {
    return readdirSync(tmp)
      .filter((name) => name.startsWith("ssh-"))
      .map((name) => path.join(tmp, name));
  } catch {
    return [];
  }
}

/**
 * Folders under the home folder that sandboxed commands need to read so that `node` and `npm` run:
 * the Node installation (found from `execPath`), and npm's global prefix when it is set elsewhere.
 * Folders outside the home folder are readable anyway, so they are not listed.
 */
export function nodeReadPaths(home: string, execPath: string = process.execPath, env: NodeJS.ProcessEnv = process.env): string[] {
  const install = nodeInstallFolder(execPath);
  const prefix = env["npm_config_prefix"]?.trim();
  const candidates = [install, ...(prefix ? [realish(path.resolve(prefix))] : [])];
  return [...new Set(candidates.filter((entry) => isUnder(home, entry)))];
}

/** The Node installation, `<install>/bin/node`, with links followed (nvm, volta and the like link into the home folder). */
export function nodeInstallFolder(execPath: string = process.execPath): string {
  return path.dirname(path.dirname(realish(path.resolve(execPath))));
}

function isUnder(parent: string, child: string): boolean {
  const rel = path.relative(parent, child);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

/** Names of variables that carry secrets: tokens, keys, passwords, credentials, agent sockets. */
const SECRET_NAME = /TOKEN|SECRET|PASSW|CREDENTIAL|API_?KEY|PRIVATE_?KEY|ACCESS_?KEY|AUTH|COOKIE/i;
/** Variables that point at host sockets leading out of the sandbox (`SSH_AUTH_SOCK` already matches `AUTH`). */
const SOCKET_VARS = new Set(["DBUS_SESSION_BUS_ADDRESS", "XDG_RUNTIME_DIR", "SSH_AUTH_SOCK", "GPG_AGENT_INFO", "DOCKER_HOST"]);
/** The shipyard's own settings and GitHub's, whatever their names. */
const PRIVATE_PREFIX = /^(SHIPYARD_|GH_|GITHUB_)/i;

/**
 * The environment of the Claude Code process, and so of every sandboxed command: the worker's own,
 * without anything that looks like a secret (no GitHub token, no Claude credential, no owner token)
 * or points at a host socket (`SOCKET_VARS`). With `home`, a job's scratch home, the variables of
 * `homeVars` point under it (the setup and check commands); without it (the Claude Code process,
 * which signs in from its login on disk and so keeps the real `HOME`) npm's cache moves to `/tmp`.
 */
export function sandboxEnv(env: NodeJS.ProcessEnv = process.env, home?: string): Record<string, string> {
  const result: Record<string, string> = {};
  for (const [name, value] of Object.entries(env)) {
    if (value === undefined || SECRET_NAME.test(name) || PRIVATE_PREFIX.test(name) || SOCKET_VARS.has(name)) continue;
    result[name] = value;
  }
  if (home === undefined) result["npm_config_cache"] = SANDBOX_NPM_CACHE;
  else Object.assign(result, homeVars(home));
  return result;
}

/**
 * Why the sandbox cannot start on this machine, naming what is missing, or undefined when it can.
 * Linux needs bubblewrap (`bwrap`) and `socat` on the PATH; macOS has its sandbox built in; any
 * other platform is not supported.
 */
export function sandboxUnavailable(platform: NodeJS.Platform = process.platform, pathEnv: string = process.env["PATH"] ?? ""): string | undefined {
  if (platform === "darwin") return undefined;
  if (platform !== "linux") return `The sandbox for agents' commands is not supported on ${platform}, so the job cannot give the agent a shell.`;
  const missing = [
    { command: "bwrap", name: "bubblewrap (bwrap)", apt: "bubblewrap" },
    { command: "socat", name: "socat", apt: "socat" },
  ].filter(({ command }) => !onPath(command, pathEnv));
  if (missing.length === 0) return undefined;
  return `The sandbox for agents' commands cannot start: ${missing.map((entry) => entry.name).join(" and ")} ${
    missing.length === 1 ? "is" : "are"
  } not installed. Install ${missing.length === 1 ? "it" : "them"} (on Debian: sudo apt install ${missing
    .map((entry) => entry.apt)
    .join(" ")}), or turn the project's sandbox off. No command was run.`;
}

export function onPath(command: string, pathEnv: string): boolean {
  return pathEnv
    .split(path.delimiter)
    .filter(Boolean)
    .some((dir) => {
      const candidate = path.join(dir, command);
      try {
        accessSync(candidate, constants.X_OK);
        return statSync(candidate).isFile();
      } catch {
        return false;
      }
    });
}
