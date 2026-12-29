import { existsSync } from "node:fs";
import { networkInterfaces } from "node:os";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { serve } from "@hono/node-server";
import { createCore, shutdownCore } from "../core/index.js";
import { createGhChangeHost, createGhGuideSource, createGhReader } from "../host/github.js";
import { handlers } from "../jobs/index.js";
import { buildMcpServer } from "../mcp/server.js";
import { createGhIssueReader } from "../jobs/issue-reader.js";
import { createClaudeWorker } from "../worker/claude.js";
import { createFakeWorker } from "../worker/fake.js";
import { createApp } from "./app.js";
import { createSetupService, execSetupCommand, formatSetup } from "./setup.js";
import { loadOrCreateTokens } from "./tokens.js";

const HOST = process.env.SHIPYARD_HOST?.trim() || "127.0.0.1";

/** The address to print in links: a wildcard bind is not something a browser can open. */
function linkHost(): string {
  if (HOST !== "0.0.0.0" && HOST !== "::") return HOST.includes(":") ? `[${HOST}]` : HOST;
  for (const addrs of Object.values(networkInterfaces())) {
    for (const a of addrs ?? []) if (a.family === "IPv4" && !a.internal) return a.address;
  }
  return "127.0.0.1";
}

function expandHome(p: string, home: string): string {
  if (p === "~") return home;
  if (p.startsWith("~/")) return path.join(home, p.slice(2));
  return p;
}

/** Defaults and the folders they replaced: an unset variable must not silently start an empty yard. */
const FOLDERS = [
  { name: "SHIPYARD_YARD", fallback: "~/.shipyard/yard", legacy: "~/playground/shipyard-yard", what: "A yard" },
  { name: "SHIPYARD_CHECKOUTS", fallback: "~/.shipyard/checkouts", legacy: "~/playground/shipyard-checkouts", what: "A checkouts folder" },
] as const;

export function readConfig(env: NodeJS.ProcessEnv = process.env, home: string = os.homedir()) {
  const problems: string[] = [];
  const [yardPath, checkoutsRoot] = FOLDERS.map(({ name, fallback, legacy, what }) => {
    const given = env[name]?.trim();
    if (given) return path.resolve(expandHome(given, home));
    const folder = path.resolve(expandHome(fallback, home));
    if (!existsSync(folder) && existsSync(expandHome(legacy, home))) {
      problems.push(`${what} exists at ${legacy}, which is no longer the default. Set ${name} to keep using it.`);
    }
    return folder;
  }) as [string, string];
  if (problems.length > 0) throw new Error(problems.join("\n"));
  // The yard commits everything in it (`git add -A`): a product's code must never land there.
  if (checkoutsRoot === yardPath || checkoutsRoot.startsWith(yardPath + path.sep)) {
    throw new Error(`SHIPYARD_CHECKOUTS must be outside the yard (${yardPath}), got "${checkoutsRoot}".`);
  }

  const rawPort = env.SHIPYARD_PORT?.trim() || "4780";
  const port = Number(rawPort);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`SHIPYARD_PORT must be a port number, got "${rawPort}".`);
  }

  const workerName = env.SHIPYARD_WORKER?.trim() || "claude";
  if (workerName !== "claude" && workerName !== "fake") {
    throw new Error(`SHIPYARD_WORKER must be "claude" or "fake", got "${workerName}".`);
  }

  // Pull requests: the only thing the shipyard writes outside this machine. On unless switched off.
  const rawGithubWrite = env.SHIPYARD_GITHUB_WRITE?.trim().toLowerCase() || "on";
  if (rawGithubWrite !== "on" && rawGithubWrite !== "off") {
    throw new Error(`SHIPYARD_GITHUB_WRITE must be "on" or "off", got "${rawGithubWrite}".`);
  }

  // The address the printed links use, for when the bind address is not what the owner's browser can open.
  const rawPublicUrl = env.SHIPYARD_PUBLIC_URL?.trim() || undefined;
  if (rawPublicUrl !== undefined) {
    const protocol = URL.canParse(rawPublicUrl) ? new URL(rawPublicUrl).protocol : "";
    // The links append `/?token=` and `/mcp`, so a query or fragment would break them.
    if ((protocol !== "http:" && protocol !== "https:") || /[?#]/.test(rawPublicUrl)) {
      throw new Error(`SHIPYARD_PUBLIC_URL must be an http(s) URL, got "${rawPublicUrl}".`);
    }
  }
  const publicUrl = rawPublicUrl?.replace(/\/+$/, "");

  return { yardPath, checkoutsRoot, port, workerName, githubWrite: rawGithubWrite === "on", publicUrl } as const;
}

async function main(): Promise<void> {
  const config = readConfig();

  const worker = config.workerName === "fake" ? createFakeWorker() : createClaudeWorker();
  // The core creates the yard if it does not exist, so build it before the tokens.
  const core = await createCore({
    yardPath: config.yardPath,
    checkoutsRoot: config.checkoutsRoot,
    worker,
    handlers,
    ...(config.githubWrite ? { changeHost: createGhChangeHost() } : {}),
    // Guides are only read from GitHub, so the source is there whatever SHIPYARD_GITHUB_WRITE says.
    guideSource: createGhGuideSource(),
    // Issues are read again only when the owner asks, and only read.
    issueSource: createGhIssueReader(),
    // The chat's GitHub tools only read, so the reader is there whatever SHIPYARD_GITHUB_WRITE says.
    githubReader: createGhReader(),
    // The project's chat acts as agent "chat" through MCP tools, limited to its own project.
    chatTools: (shipyard, projectId) => buildMcpServer(shipyard, { id: "chat", manage: true, projects: [projectId] }, { githubIssues: true }),
  });
  const tokens = await loadOrCreateTokens(config.yardPath);

  const webDist = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../web/dist");
  const hasWeb = existsSync(path.join(webDist, "index.html"));

  const setup = createSetupService({
    env: process.env,
    workerName: config.workerName,
    githubWrite: config.githubWrite,
    exec: execSetupCommand,
    listProjects: () => core.listProjects(),
  });
  const app = createApp({ core, tokens, setup, ...(hasWeb ? { webDist } : {}) });

  const server = serve({ fetch: app.fetch, port: config.port, hostname: HOST }, (info) => {
    const base = config.publicUrl ?? `http://${linkHost()}:${info.port}`;
    const lines = [
      "",
      "Shipyard is running.",
      `  Listen:  ${HOST}:${info.port}${HOST === "127.0.0.1" ? "" : " (reachable from the network, over plain HTTP)"}`,
      `  Yard:    ${config.yardPath}`,
      `  Clones:  ${config.checkoutsRoot}`,
      `  Worker:  ${worker.name}`,
      config.githubWrite
        ? "  GitHub:  writing is on. For a project in act mode with a GitHub repository, the shipyard pushes branches, opens and comments on pull requests, and merges tier 1 changes that pass review. Set SHIPYARD_GITHUB_WRITE=off to keep everything local."
        : "  GitHub:  writing is off (SHIPYARD_GITHUB_WRITE=off). Changes are reviewed and merged in the local checkout only.",
      "",
      "Web app (this link carries your owner token; do not share it):",
      `  ${base}/?token=${tokens.ownerToken}`,
    ];
    if (!hasWeb) lines.push("  The web app is not built yet. Run `npm run web:build`, then restart.");
    lines.push("", `MCP endpoint: ${base}/mcp`);
    if (tokens.agents.length === 0) {
      lines.push("  No agent tokens are configured in .state/tokens.json.");
    }
    for (const agent of tokens.agents) {
      const scope = `${agent.manage ? "management and memory tools" : "memory tools only"}, ${
        agent.projects === "*" ? "all projects" : `projects: ${agent.projects.join(", ") || "none"}`
      }`;
      lines.push(
        `  Agent "${agent.id}" (${scope}). To add it to Claude Code:`,
        `    claude mcp add --transport http shipyard ${base}/mcp --header "Authorization: Bearer ${agent.token}"`,
      );
    }
    lines.push("");
    console.log(lines.join("\n"));
    // In the background, after the start output: no check can keep the server from starting.
    setup.check(false).then(
      (report) => console.log(`${formatSetup(report.checks)}\n  The Setup page of the web app shows these too.\n`),
      (error: unknown) => console.error(`The setup check failed: ${error instanceof Error ? error.message : String(error)}`),
    );
  });

  const shutdown = () => {
    void shutdownCore(core);
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 2000).unref();
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

// Only when run as the entry point, so tests can import readConfig without starting a server.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  });
}
