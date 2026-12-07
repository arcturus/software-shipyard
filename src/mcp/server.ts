import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { z } from "zod";
import {
  JOB_TYPES,
  MEMORY_KINDS,
  REVIEW_KINDS,
  ShipyardError,
  WORK_STATUSES,
  type Actor,
  type CodeArea,
  type QueueItem,
  type ShipyardCore,
} from "../core/types.js";
import { jobParamsSchema, ownerSchema, personSchema, repoSchema, signalSchema } from "../server/schemas.js";
import { matchArea } from "../core/paths.js";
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

export { matchArea };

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
    const [project, policy, pending, memory, work] = await Promise.all([
      core.getProject(projectId),
      core.getPolicy(projectId),
      core.listQueue({ projectId, status: "pending" }),
      core.listMemory(projectId),
      core.listWorkItems(projectId),
    ]);
    const openWork = work.filter((item) => item.status !== "done" && item.status !== "dropped").length;
    return { project, policy, counts: { pending: pending.length, memory: memory.length, work: openWork } };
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
          owner: ownerSchema.describe("The one accountable human."),
          people: z.array(personSchema).optional(),
          repo: repoSchema.optional().describe("path: absolute path of a local checkout."),
          signals: z
            .array(signalSchema)
            .optional()
            .describe(
              'Where work and problems come from. For kind "github", ref is "owner/repo" and excludeLabels lists labels whose issues are left for people (default: human-needed).',
            ),
          mode: z
            .strictObject({ storage: z.enum(["overlay", "in-repo"]).optional() })
            .optional()
            .describe(
              "Only the storage mode can be chosen here. A project created by an agent always starts with observe access; only the owner, in the web app, can switch it to act.",
            ),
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
          "Start a job on a project. It runs in the background; follow it with get_job. Its results arrive as review items in the queue. Types: relearn-map (propose code areas and a system map), relearn-policy (propose a tier for each confirmed area), intake (turn open GitHub issues into work items; free, no budget), shape (draft a spec for one work item; params: { workItemId }), build (implement a ready work item on its own branch, under the tiers; params: { workItemId }; the project must be in act mode). budgetUsd is a spending cap, required for every type except intake: the job stops when it is reached.",
        inputSchema: {
          projectId: projectIdField,
          type: z.enum(JOB_TYPES),
          budgetUsd: z.number().nonnegative().optional().describe("Spending cap in US dollars."),
          params: jobParamsSchema.optional().describe("Job-specific input, e.g. { workItemId } for shape and build."),
        },
      },
      ({ projectId, type, budgetUsd, params }) =>
        run(async () => {
          assertVisible(projectId);
          return {
            job: await core.startJob(
              {
                projectId,
                type,
                ...(budgetUsd !== undefined ? { budgetUsd } : {}),
                ...(params !== undefined ? { params } : {}),
              },
              actor,
            ),
          };
        }),
    );

    server.registerTool(
      "list_work_items",
      {
        description:
          "List a project's work items (pieces of work from intent to merged change), newest first. Statuses: new, shaping, spec-review, ready, building, change-review, done, dropped.",
        inputSchema: { projectId: projectIdField, status: z.enum(WORK_STATUSES).optional() },
      },
      ({ projectId, status }) =>
        run(async () => {
          assertVisible(projectId);
          return { items: await core.listWorkItems(projectId, status !== undefined ? { status } : undefined) };
        }),
    );

    server.registerTool(
      "get_work_item",
      {
        description:
          "Get one work item: its intent and source, its accepted spec if it has one, and the review items holding its latest drafted spec (specItem) and its latest built change (changeItem).",
        inputSchema: { projectId: projectIdField, workItemId: z.string().min(1) },
      },
      ({ projectId, workItemId }) =>
        run(async () => {
          assertVisible(projectId);
          const { item, spec } = await core.getWorkItem(projectId, workItemId);
          const linked = async (itemId: string | undefined): Promise<QueueItem | undefined> => {
            if (itemId === undefined) return undefined;
            try {
              return await core.getQueueItem(projectId, itemId);
            } catch (error) {
              if (error instanceof ShipyardError && error.code === "not_found") return undefined;
              throw error;
            }
          };
          const [specItem, changeItem] = await Promise.all([linked(item.specItemId), linked(item.changeItemId)]);
          return {
            item,
            ...(spec !== undefined ? { spec } : {}),
            ...(specItem !== undefined ? { specItem } : {}),
            ...(changeItem !== undefined ? { changeItem } : {}),
          };
        }),
    );

    server.registerTool(
      "create_work_item",
      {
        description:
          "Add a piece of work to a project by hand: a title and the intent (what is wanted and why, in markdown). It starts as new; nothing is built until its spec has been drafted and the owner has accepted it in the web app.",
        inputSchema: {
          projectId: projectIdField,
          title: z.string().trim().min(1),
          intent: z.string().trim().min(1).describe("Markdown: what is wanted, in the requester's words."),
        },
      },
      ({ projectId, title, intent }) =>
        run(async () => {
          assertVisible(projectId);
          return { item: await core.createWorkItem(projectId, { title, intent }, actor) };
        }),
    );

    server.registerTool(
      "check_issues",
      {
        description:
          "Check the project's GitHub signals for new open issues and turn each into a work item (an intake job; free). Issues carrying an excluded label, such as human-needed, are left for people. The shipyard only reads GitHub. Returns the job; follow it with get_job, then list_work_items.",
        inputSchema: { projectId: projectIdField },
      },
      ({ projectId }) =>
        run(async () => {
          assertVisible(projectId);
          return { job: await core.startJob({ projectId, type: "intake" }, actor) };
        }),
    );

    server.registerTool(
      "shape_work_item",
      {
        description:
          "Draft a spec for a new work item (a shape job): an agent reads the project's memory and code and proposes a short spec with acceptance criteria, the areas it touches and open questions. The draft goes to the review queue; only the owner can accept it, in the web app, because accepting authorises the work. budgetUsd is a spending cap.",
        inputSchema: {
          projectId: projectIdField,
          workItemId: z.string().min(1),
          budgetUsd: z.number().positive().describe("Spending cap in US dollars."),
        },
      },
      ({ projectId, workItemId, budgetUsd }) =>
        run(async () => {
          assertVisible(projectId);
          return { job: await core.startJob({ projectId, type: "shape", budgetUsd, params: { workItemId } }, actor) };
        }),
    );

    server.registerTool(
      "build_work_item",
      {
        description:
          "Build a ready work item (a build job): an agent implements the accepted spec in a separate git worktree on its own branch. It can only write files there; it cannot run commands, use git or reach the network, and it cannot write to tier 0 areas. The shipyard commits its work, runs the project's checks and proposes the result as a change item in the review queue. The governing tier is the most restrictive among the paths touched: tier 1 merges at once, tier 2 waits for the owner (in the web app or by instructing an agent), tier 3 or a path in no area waits for the owner in the web app. The project must be in act mode, which only the owner can set. budgetUsd is a spending cap.",
        inputSchema: {
          projectId: projectIdField,
          workItemId: z.string().min(1),
          budgetUsd: z.number().positive().describe("Spending cap in US dollars."),
        },
      },
      ({ projectId, workItemId, budgetUsd }) =>
        run(async () => {
          assertVisible(projectId);
          return { job: await core.startJob({ projectId, type: "build", budgetUsd, params: { workItemId } }, actor) };
        }),
    );

    server.registerTool(
      "get_change_diff",
      {
        description:
          "Get the unified diff of a change item (what a build changed, base to head). truncated is true when the diff was cut for size; available is false when the branch and its commits are gone, for example after a rejection. Read it before deciding a change the owner asked you to decide.",
        inputSchema: { projectId: projectIdField, itemId: z.string().min(1) },
      },
      ({ projectId, itemId }) =>
        run(async () => {
          assertVisible(projectId);
          return await core.getChangeDiff(projectId, itemId);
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
          "Accept or reject a review item. Only call this when the owner has told you to decide this specific item; never decide on your own judgement. The decision is recorded as made by this agent on the owner's instruction. Policy items (areas, tier changes) and specs can only be decided by the owner in the web app, and the shipyard will refuse them here. Accepting a change item merges it into the default branch of the project's local checkout (nothing is pushed), so read its diff with get_change_diff first; only tier 2 changes can be decided here, and a change cannot be edited, only accepted or rejected.",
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
