import nodePath from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { z } from "zod";
import {
  JOB_TYPES,
  MEMORY_KINDS,
  REVIEW_KINDS,
  ShipyardError,
  type Actor,
  type CodeArea,
  type QueueItem,
  type ShipyardCore,
} from "../core/types.js";
import type { AgentToken } from "../server/tokens.js";

/**
 * The MCP layer: tools over ShipyardCore for an agent. It holds no rules of
 * its own. It only decides which tools and projects a connection can see, and
 * passes the agent's identity to the core, which enforces the policy.
 */

type ToolResult = { content: { type: "text"; text: string }[]; isError?: boolean };

function ok(value: unknown): ToolResult {
  return { content: [{ type: "text", text: JSON.stringify(value, null, 2) }] };
}

function fail(code: string, message: string): ToolResult {
  return { content: [{ type: "text", text: JSON.stringify({ error: { code, message } }, null, 2) }], isError: true };
}

/** Runs a tool body and turns a ShipyardError into a tool error the agent can read. */
async function run(body: () => Promise<unknown>): Promise<ToolResult> {
  try {
    return ok(await body());
  } catch (error) {
    if (error instanceof ShipyardError) return fail(error.code, error.message);
    throw error;
  }
}

// ----------------------------------------------------------- path matching

function globToRegExp(glob: string): RegExp {
  let source = "";
  for (let i = 0; i < glob.length; i++) {
    const ch = glob[i]!;
    if (ch === "*") {
      if (glob[i + 1] === "*") {
        i++;
        if (glob[i + 1] === "/") {
          i++;
          source += "(?:.*/)?";
        } else {
          source += ".*";
        }
      } else {
        source += "[^/]*";
      }
    } else if (ch === "?") {
      source += "[^/]";
    } else {
      source += ch.replace(/[.+^${}()|[\]\\]/g, "\\$&");
    }
  }
  // A pattern also covers everything beneath what it matches.
  return new RegExp(`^${source}(?:/.*)?$`);
}

function normalizePath(p: string): string {
  return p.trim().replace(/\\/g, "/").replace(/^\.\//, "").replace(/^\/+/, "").replace(/\/+$/, "");
}

/**
 * A repo path with `.` and `..` segments resolved. Undefined when the path
 * escapes the repository, or names nothing inside it.
 */
function resolveRepoPath(p: string): string | undefined {
  const cleaned = normalizePath(p);
  if (cleaned === "") return undefined;
  const resolved = nodePath.posix.normalize(cleaned).replace(/\/+$/, "");
  if (resolved === "" || resolved === "." || resolved === ".." || resolved.startsWith("../")) return undefined;
  return resolved;
}

/** How specific a pattern is: the number of literal characters in it. */
function specificity(pattern: string): number {
  return pattern.replace(/[*?]/g, "").length;
}

/**
 * The code area a repo path falls in. When several areas match, the one with
 * the most specific matching pattern wins.
 */
export function matchArea(areas: CodeArea[], repoPath: string): { area: CodeArea; pattern: string } | undefined {
  const target = resolveRepoPath(repoPath);
  if (target === undefined) return undefined;
  let best: { area: CodeArea; pattern: string; score: number } | undefined;
  for (const area of areas) {
    for (const raw of area.paths) {
      const pattern = normalizePath(raw);
      if (pattern === "") continue;
      if (!globToRegExp(pattern).test(target)) continue;
      const score = specificity(pattern);
      if (!best || score > best.score) best = { area, pattern: raw, score };
    }
  }
  return best && { area: best.area, pattern: best.pattern };
}

// ------------------------------------------------------------------ server

/** The core's own default for listActivity. */
const DEFAULT_ACTIVITY_LIMIT = 200;

const PROPOSABLE_KINDS = [...MEMORY_KINDS, "drift"] as const;

const projectIdField = z.string().min(1).describe("The project's id (slug).");

export function buildMcpServer(core: ShipyardCore, agent: AgentToken): McpServer {
  const actor: Actor = { kind: "agent", id: agent.id, via: "mcp" };
  const server = new McpServer({ name: "shipyard", version: "0.1.0" });

  const canSee = (projectId: string): boolean => agent.projects === "*" || agent.projects.includes(projectId);

  /** Hidden projects look exactly like missing ones. */
  const assertVisible = (projectId: string): void => {
    if (!canSee(projectId)) throw new ShipyardError("not_found", `Project "${projectId}" not found.`);
  };

  const projectView = async (projectId: string) => {
    const [project, policy, pending, memory] = await Promise.all([
      core.getProject(projectId),
      core.getPolicy(projectId),
      core.listQueue({ projectId, status: "pending" }),
      core.listMemory(projectId),
    ]);
    return { project, policy, counts: { pending: pending.length, memory: memory.length } };
  };

  const withPermission = async (item: QueueItem) => {
    const permission = await core.canDecide(item.projectId, item.id, actor);
    return { ...item, canDecide: permission.allowed, canDecideReason: permission.reason };
  };

  // ------------------------------------------------------------ management

  if (agent.manage) {
    server.registerTool(
      "list_projects",
      { description: "List the projects in the shipyard that this agent may see.", inputSchema: {} },
      () =>
        run(async () => {
          const projects = await core.listProjects();
          return { projects: projects.filter((p) => canSee(p.id)) };
        }),
    );

    server.registerTool(
      "get_project",
      {
        description: "Get one project: its definition, its policy (code and knowledge areas with tiers) and counts.",
        inputSchema: { projectId: projectIdField },
      },
      ({ projectId }) =>
        run(async () => {
          assertVisible(projectId);
          return projectView(projectId);
        }),
    );

    server.registerTool(
      "create_project",
      {
        description:
          "Register a new project in the shipyard. It starts in overlay storage and observe-only access unless stated otherwise. Use entry \"relearn\" for an existing codebase and \"shape\" for a new one.",
        inputSchema: {
          id: z.string().min(1).describe("Slug: lowercase letters, digits and dashes."),
          name: z.string().min(1),
          description: z.string().optional(),
          owner: z
            .object({ name: z.string().min(1), contact: z.string().optional() })
            .describe("The one accountable human."),
          people: z.array(z.object({ name: z.string().min(1), role: z.string().optional() })).optional(),
          repo: z
            .object({
              path: z
                .string()
                .refine((value) => nodePath.isAbsolute(value), "must be an absolute path")
                .optional()
                .describe("Absolute path of a local checkout."),
              remote: z.string().optional(),
              defaultBranch: z.string().optional(),
            })
            .optional(),
          signals: z
            .array(
              z.object({
                kind: z.enum(["jira", "sentry", "github", "other"]),
                ref: z.string().min(1),
                note: z.string().optional(),
              }),
            )
            .optional(),
          mode: z
            .object({ storage: z.enum(["overlay", "in-repo"]).optional(), access: z.enum(["observe", "act"]).optional() })
            .optional(),
          entry: z.enum(["shape", "relearn"]),
        },
      },
      (input) =>
        run(async () => {
          if (!canSee(input.id)) {
            throw new ShipyardError("forbidden", "This agent is limited to a fixed list of projects and cannot create new ones.");
          }
          return { project: await core.createProject(input, actor) };
        }),
    );

    server.registerTool(
      "start_job",
      {
        description:
          "Start a job on a project. It runs in the background; follow it with get_job. Its results arrive as review items in the queue. budgetUsd is a spending cap: the job stops when it is reached.",
        inputSchema: {
          projectId: projectIdField,
          type: z.enum(JOB_TYPES),
          budgetUsd: z.number().positive().describe("Spending cap in US dollars."),
        },
      },
      ({ projectId, type, budgetUsd }) =>
        run(async () => {
          assertVisible(projectId);
          return { job: await core.startJob({ projectId, type, budgetUsd }, actor) };
        }),
    );

    server.registerTool(
      "get_job",
      { description: "Get a job's status, spend, log and the review items it proposed.", inputSchema: { jobId: z.string().min(1) } },
      ({ jobId }) =>
        run(async () => {
          const job = await core.getJob(jobId);
          if (!canSee(job.projectId)) throw new ShipyardError("not_found", `Job "${jobId}" not found.`);
          return { job };
        }),
    );

    server.registerTool(
      "list_jobs",
      { description: "List jobs, optionally for one project.", inputSchema: { projectId: projectIdField.optional() } },
      ({ projectId }) =>
        run(async () => {
          if (projectId !== undefined) assertVisible(projectId);
          const jobs = await core.listJobs(projectId !== undefined ? { projectId } : undefined);
          return { jobs: jobs.filter((job) => canSee(job.projectId)) };
        }),
    );

    server.registerTool(
      "list_queue",
      {
        description:
          "List review items (proposals waiting for or past a decision), newest first. Each item says whether this agent may decide it (canDecide) and why.",
        inputSchema: {
          projectId: projectIdField.optional(),
          status: z.enum(["pending", "accepted", "rejected"]).optional(),
          kind: z.enum(REVIEW_KINDS).optional(),
        },
      },
      ({ projectId, status, kind }) =>
        run(async () => {
          if (projectId !== undefined) assertVisible(projectId);
          const items = await core.listQueue({
            ...(projectId !== undefined ? { projectId } : {}),
            ...(status !== undefined ? { status } : {}),
            ...(kind !== undefined ? { kind } : {}),
          });
          const visible = items.filter((item) => canSee(item.projectId));
          return { items: await Promise.all(visible.map(withPermission)) };
        }),
    );

    server.registerTool(
      "get_queue_item",
      {
        description: "Get one review item in full, with whether this agent may decide it.",
        inputSchema: { projectId: projectIdField, itemId: z.string().min(1) },
      },
      ({ projectId, itemId }) =>
        run(async () => {
          assertVisible(projectId);
          const [item, permission] = await Promise.all([
            core.getQueueItem(projectId, itemId),
            core.canDecide(projectId, itemId, actor),
          ]);
          return { item, permission };
        }),
    );

    server.registerTool(
      "decide_queue_item",
      {
        description:
          "Accept or reject a review item. Only call this when the owner has told you to decide this specific item; never decide on your own judgement. The decision is recorded as made by this agent on the owner's instruction. Policy items (areas, tier changes) can only be decided by the owner in the web app, and the shipyard will refuse them here.",
        inputSchema: {
          projectId: projectIdField,
          itemId: z.string().min(1),
          decision: z.enum(["accept", "reject"]),
          note: z.string().optional().describe("Why, in the owner's words if they gave a reason."),
        },
      },
      ({ projectId, itemId, decision, note }) =>
        run(async () => {
          assertVisible(projectId);
          const item = await core.decideQueueItem(
            projectId,
            itemId,
            { decision, ...(note !== undefined ? { note } : {}) },
            actor,
          );
          return { item };
        }),
    );

    server.registerTool(
      "list_activity",
      {
        description: "List recent activity (who did what), newest first.",
        inputSchema: { projectId: projectIdField.optional(), limit: z.number().int().positive().max(500).optional() },
      },
      ({ projectId, limit }) =>
        run(async () => {
          const limited = limit !== undefined ? { limit } : {};
          if (projectId !== undefined) {
            assertVisible(projectId);
            return { activity: await core.listActivity({ projectId, ...limited }) };
          }
          if (agent.projects === "*") return { activity: await core.listActivity(limited) };
          // A limited agent: ask for each of its projects, so that other
          // projects' activity cannot crowd its own out of the limit.
          const visible = (await core.listProjects()).filter((p) => canSee(p.id));
          const perProject = await Promise.all(visible.map((p) => core.listActivity({ projectId: p.id, ...limited })));
          const merged = perProject.flat().sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : 0));
          return { activity: merged.slice(0, limit ?? DEFAULT_ACTIVITY_LIMIT) };
        }),
    );
  }

  // ---------------------------------------------------------------- memory

  server.registerTool(
    "list_memory",
    {
      description:
        "List a project's memory entries (what the team knows about it), optionally by kind or code area. Entries whose acceptance mode is \"auto\" were not reviewed by a human.",
      inputSchema: { projectId: projectIdField, kind: z.enum(MEMORY_KINDS).optional(), areaId: z.string().optional() },
    },
    ({ projectId, kind, areaId }) =>
      run(async () => {
        assertVisible(projectId);
        const entries = await core.listMemory(projectId, {
          ...(kind !== undefined ? { kind } : {}),
          ...(areaId !== undefined ? { areaId } : {}),
        });
        return { entries };
      }),
  );

  server.registerTool(
    "read_memory",
    {
      description: "Read one memory entry in full.",
      inputSchema: { projectId: projectIdField, kind: z.enum(MEMORY_KINDS), entryId: z.string().min(1) },
    },
    ({ projectId, kind, entryId }) =>
      run(async () => {
        assertVisible(projectId);
        return { entry: await core.getMemoryEntry(projectId, kind, entryId) };
      }),
  );

  server.registerTool(
    "search_memory",
    {
      description: "Search a project's memory by text (case-insensitive, over titles and bodies).",
      inputSchema: { projectId: projectIdField, query: z.string().min(1) },
    },
    ({ projectId, query }) =>
      run(async () => {
        assertVisible(projectId);
        return { entries: await core.searchMemory(projectId, query) };
      }),
  );

  server.registerTool(
    "get_area_tier",
    {
      description:
        "Find the code area a repo path falls in and the tier in effect there. Tiers: 0 observe (read and record only), 1 agent alone, 2 agent proposes and a human approves, 3 human-led. If the project's access is \"observe\", write nothing to it whatever the tier. A path in no area has no tier: treat it as human-led.",
      inputSchema: { projectId: projectIdField, path: z.string().min(1).describe("Path relative to the repo root.") },
    },
    ({ projectId, path }) =>
      run(async () => {
        assertVisible(projectId);
        const [project, policy] = await Promise.all([core.getProject(projectId), core.getPolicy(projectId)]);
        const match = matchArea(policy.codeAreas, path);
        return {
          path,
          access: project.mode.access,
          area: match
            ? { id: match.area.id, name: match.area.name, description: match.area.description, matchedPattern: match.pattern }
            : null,
          tierInEffect: match ? match.area.tierInEffect : null,
        };
      }),
  );

  server.registerTool(
    "propose",
    {
      description:
        "Submit something you learned about a project as a proposal for its memory, or a drift finding (documents and code disagree). It goes to the review queue; it is not memory until accepted. Give evidence: file paths and what you observed.",
      inputSchema: {
        projectId: projectIdField,
        kind: z.enum(PROPOSABLE_KINDS),
        title: z.string().min(1),
        body: z.string().min(1).describe("Markdown."),
        areaId: z.string().optional().describe("The code area this is about, if any."),
        evidence: z.array(z.string()).optional(),
      },
    },
    ({ projectId, kind, title, body, areaId, evidence }) =>
      run(async () => {
        assertVisible(projectId);
        const item = await core.propose(
          projectId,
          {
            kind,
            title,
            body,
            ...(areaId !== undefined ? { areaId } : {}),
            ...(evidence !== undefined ? { evidence } : {}),
          },
          actor,
        );
        return { item };
      }),
  );

  return server;
}

function jsonRpcError(status: number, message: string, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify({ jsonrpc: "2.0", error: { code: -32000, message }, id: null }), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

/**
 * Handles one MCP request for an authenticated agent. Stateless: every request
 * gets its own server and transport, and a plain JSON response.
 */
export async function handleMcpRequest(core: ShipyardCore, agent: AgentToken, request: Request): Promise<Response> {
  if (request.method !== "POST") {
    // No sessions and no server-initiated messages, so there is nothing to GET or DELETE.
    return jsonRpcError(405, "Method not allowed. This endpoint is stateless: use POST.", { allow: "POST" });
  }
  const server = buildMcpServer(core, agent);
  const transport = new WebStandardStreamableHTTPServerTransport({ enableJsonResponse: true });
  await server.connect(transport);
  try {
    return await transport.handleRequest(request);
  } finally {
    void server.close().catch(() => undefined);
  }
}
