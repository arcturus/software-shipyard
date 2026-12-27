import os from "node:os";
import path from "node:path";
import { accessSync, constants, statSync } from "node:fs";

/** The browser agents may use headless for screenshots, as the setup check and the build instructions name it. */
export interface FoundBrowser {
  /** Set together with `path` when a browser was found. */
  name?: string;
  /** The full path of the browser's program. */
  path?: string;
  /** Set with a found browser the sandbox for agents' commands cannot read (it is under the home folder). */
  warning?: string;
  /** Why nothing was found, when `SHIPYARD_BROWSER` is set but cannot be run. */
  problem?: string;
}

const COMMANDS = ["chromium", "chromium-browser", "google-chrome"];
const MAC_APPS = ["Google Chrome", "Chromium", "Microsoft Edge"];

/** The same test as `onPath` in `sandbox.ts`: a regular file this process may run. */
export function isExecutableFile(file: string): boolean {
  try {
    accessSync(file, constants.X_OK);
    return statSync(file).isFile();
  } catch {
    return false;
  }
}

/**
 * Finds the browser: `SHIPYARD_BROWSER` alone when set; else `chromium`, `chromium-browser` or
 * `google-chrome` on the PATH; else, on macOS only, Google Chrome, Chromium or Microsoft Edge in
 * `/Applications`, then in the home folder's `Applications`.
 */
export function findBrowser({
  env = process.env,
  platform = process.platform,
  home = os.homedir(),
  isExecutable = isExecutableFile,
}: {
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  home?: string;
  isExecutable?: (file: string) => boolean;
} = {}): FoundBrowser {
  const found = (name: string, file: string): FoundBrowser => {
    const underHome = home !== "" && (file === home || file.startsWith(home.endsWith("/") ? home : `${home}/`));
    return underHome
      ? { name, path: file, warning: `${file} is under the home folder, which the sandbox for agents' commands cannot read, so agents cannot start it there.` }
      : { name, path: file };
  };

  const set = env["SHIPYARD_BROWSER"];
  if (set) {
    if (path.isAbsolute(set) && isExecutable(set)) return found(path.basename(set), set);
    return { problem: `SHIPYARD_BROWSER is set to ${set}, which is not a program that can be run (it must be the full path of one).` };
  }

  const dirs = (env["PATH"] ?? "").split(path.delimiter).filter(Boolean);
  for (const command of COMMANDS) {
    for (const dir of dirs) {
      const file = path.join(dir, command);
      if (isExecutable(file)) return found(command, file);
    }
  }

  if (platform === "darwin") {
    for (const app of MAC_APPS) {
      for (const dir of ["/Applications", path.join(home, "Applications")]) {
        const file = path.join(dir, `${app}.app`, "Contents", "MacOS", app);
        if (isExecutable(file)) return found(app, file);
      }
    }
  }
  return {};
}
