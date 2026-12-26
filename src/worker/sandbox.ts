import path from "node:path";
import os from "node:os";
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
  network: { allowedDomains: string[]; strictAllowlist: boolean; allowAllUnixSockets?: boolean };
  filesystem: { allowWrite: string[]; denyWrite: string[]; denyRead: string[]; allowRead: string[] };
  /** Set with `allowAllUnixSockets`: bubblewrap needs it to start with sockets allowed on an unprivileged host. */
  allowNestedUserNamespaces?: boolean;
}

/** Host sockets that lead out of the sandbox (session bus, systemd, containers, agents), hidden when local sockets are on. */
export const SOCKET_DENY_READ = ["/run/user", "/run/dbus", "/var/run/dbus", "/run/docker.sock", "/var/run/docker.sock", "/run/podman", "/run/containerd"];

/** Where npm keeps its cache for sandboxed commands: the home folder's cache is neither readable nor writable there. */
export const SANDBOX_NPM_CACHE = "/tmp/shipyard-npm-cache";

/**
 * The sandbox for a task whose working directory is `root` (a real path). Writable: `root` and
 * `/tmp`, except `root`'s git data. Unreadable: the home folder, with `root` and the Node
 * installation added back when they sit under it. Reachable: `allowedDomains` only. With
 * `localSockets` on, commands may also use Unix sockets, and the host's sockets that lead out of the
 * sandbox are hidden: `SOCKET_DENY_READ` and every `ssh-*` entry in `tmp` at call time.
 */
export function sandboxSettings(root: string, settings: SandboxSettings, home: string = os.homedir(), tmp: string = "/tmp"): WorkerSandbox {
  const realHome = realish(path.resolve(home));
  const readable = [root, ...nodeReadPaths(realHome)].filter((entry) => isUnder(realHome, entry));
  const base: WorkerSandbox = {
    enabled: true,
    failIfUnavailable: true,
    allowUnsandboxedCommands: false,
    autoAllowBashIfSandboxed: false,
    // The gate also denies the network prompt; strictAllowlist means no prompt is ever raised.
    network: { allowedDomains: [...settings.allowedDomains], strictAllowlist: true },
    filesystem: {
      allowWrite: [root, "/tmp"],
      // The worktree's `.git` points at the checkout's git data; rewriting it could make the shipyard's own git run hooks.
      denyWrite: [path.join(root, ".git")],
      denyRead: [realHome],
      allowRead: [...new Set(readable)],
    },
  };
  if (settings.localSockets !== true) return base;
  return {
    ...base,
    network: { ...base.network, allowAllUnixSockets: true },
    filesystem: { ...base.filesystem, denyRead: [...base.filesystem.denyRead, ...SOCKET_DENY_READ, ...sshAgentPaths(tmp)] },
    allowNestedUserNamespaces: true,
  };
}

/** The `ssh-*` entries in `tmp`, where ssh-agent puts its sockets. None when it cannot be read. */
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
  // <install>/bin/node, with links followed (nvm, volta and the like link into the home folder).
  const install = path.dirname(path.dirname(realish(path.resolve(execPath))));
  const prefix = env["npm_config_prefix"]?.trim();
  const candidates = [install, ...(prefix ? [realish(path.resolve(prefix))] : [])];
  return [...new Set(candidates.filter((entry) => isUnder(home, entry)))];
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
 * or points at a host socket (`SOCKET_VARS`), and with npm's cache moved to `/tmp`. Claude Code then signs in from its login on disk.
 */
export function sandboxEnv(env: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const result: Record<string, string> = {};
  for (const [name, value] of Object.entries(env)) {
    if (value === undefined || SECRET_NAME.test(name) || PRIVATE_PREFIX.test(name) || SOCKET_VARS.has(name)) continue;
    result[name] = value;
  }
  result["npm_config_cache"] = SANDBOX_NPM_CACHE;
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
