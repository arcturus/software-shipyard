import { readFile, stat } from "node:fs/promises";
import path from "node:path";
import { Hono, type Context } from "hono";
import { streamSSE } from "hono/streaming";
import { z } from "zod";
import {
  GUIDE_ROLES,
  MAX_TRANSCRIPT_PAGE,
  MEMORY_KINDS,
  REVIEW_KINDS,
  ShipyardError,
  type Actor,
  type AreaChange,
  type ChatEvent,
  type ErrorCode,
  type GuideRole,
  type MemoryKind,
  type ShipyardCore,
} from "../core/types.js";
import { handleMcpRequest } from "../mcp/server.js";
import {
  addGuideSchema,
  chatMessageSchema,
  createProjectSchema,
  createWorkItemSchema,
  dropWorkItemSchema,
  guideDecisionSchema,
  incidentAcceptSchema,
  incidentEditSchema,
  incidentSkipSchema,
  projectGuidesSchema,
  questionIndexSchema,
  redraftSpecSchema,
  reshapeWorkItemSchema,
  shapeFirstReadSchema,
  settleAssumptionSchema,
  setSecretSchema,
  settleQuestionSchema,
  shipyardSettingsSchema,
  startJobSchema,
  updateProjectSchema,
  workQuerySchema,
} from "./schemas.js";
import { computeMetrics, loadMetricsRecords } from "./metrics.js";
import { countOpenWork, waitingStarts, workItemView } from "./views.js";
import type { SetupService } from "./setup.js";
import { bearerToken, findAgent, isOwnerToken, type Tokens } from "./tokens.js";

/**
 * The HTTP front end: the web API under /api, the MCP endpoint at /mcp and the
 * built web app. It holds no rules: it authenticates, validates the shape of
 * the input and calls ShipyardCore.
 */

export interface AppOptions {
  core: ShipyardCore;
  tokens: Tokens;
  /** Folder of the built web app. Served at / when it exists. */
  webDist?: string;
  /** The setup check. Without it the setup routes answer 404. */
  setup?: SetupService;
}

const OWNER: Actor = { kind: "human", id: "owner", via: "web" };

const STATUS: Record<ErrorCode, 400 | 401 | 403 | 404 | 409> = {
  invalid: 400,
  unauthorized: 401,
  forbidden: 403,
  not_found: 404,
  conflict: 409,
};

function errorResponse(c: Context, code: ErrorCode, message: string) {
  return c.json({ error: { code, message } }, STATUS[code]);
}

// ------------------------------------------------------------- validation

function parse<T>(schema: z.ZodType<T>, value: unknown): T {
  const result = schema.safeParse(value);
  if (result.success) return result.data;
  const message = result.error.issues
    .map((issue) => (issue.path.length ? `${issue.path.join(".")}: ${issue.message}` : issue.message))
    .join("; ");
  throw new ShipyardError("invalid", message);
}

async function jsonBody(c: Context): Promise<unknown> {
  const text = await c.req.text();
  if (text.trim() === "") return {};
  try {
    return JSON.parse(text);
  } catch {
    throw new ShipyardError("invalid", "The request body is not valid JSON.");
  }
}

/** Drops keys whose value is undefined, so optional properties stay absent. */
function compact<T extends Record<string, unknown>>(value: T): { [K in keyof T]: Exclude<T[K], undefined> } {
  const out: Record<string, unknown> = {};
  for (const [key, v] of Object.entries(value)) if (v !== undefined) out[key] = v;
  return out as { [K in keyof T]: Exclude<T[K], undefined> };
}

const decideSchema = z.object({
  decision: z.enum(["accept", "reject"]),
  note: z.string().optional(),
  editedTitle: z.string().min(1).optional(),
  editedBody: z.string().optional(),
  editedPayload: z.record(z.string(), z.unknown()).optional(),
  keepBranch: z.boolean().optional(),
  confirmChecks: z.boolean().optional(),
});

const updateMemorySchema = z
  .object({ title: z.string().trim().min(1).optional(), body: z.string().optional() })
  .refine((value) => value.title !== undefined || value.body !== undefined, "give a title or a body to change");

const retireMemorySchema = z.object({ reason: z.string().trim().min(1) });

const setAreaTierSchema = z.object({
  to: z.union([z.literal(0), z.literal(1), z.literal(2), z.literal(3)]),
  note: z.string().optional(),
});

const setAreaPathsSchema = z.object({ paths: z.array(z.string().trim().min(1)).min(1) });

const tierSchema = z.union([z.literal(0), z.literal(1), z.literal(2), z.literal(3)]);
const areaPathsSchema = z.array(z.string().trim().min(1)).min(1);
const newAreaFields = {
  id: z.string().min(1),
  name: z.string().trim().min(1),
  description: z.string().optional(),
  paths: areaPathsSchema,
};
const createAreaSchema = z.strictObject({ ...newAreaFields, tier: tierSchema });
// Strict: an area's id never changes, so an `id` here is refused.
const editAreaSchema = z.strictObject({ name: z.string().trim().min(1).optional(), description: z.string().optional(), paths: areaPathsSchema.optional() });
const splitAreaSchema = z.strictObject({ ...newAreaFields, tier: tierSchema.optional() });
const areaChangeSchema = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("create"), ...newAreaFields, tier: tierSchema.optional() }),
  z.strictObject({ action: z.literal("edit"), id: z.string().min(1), ...editAreaSchema.shape }),
  z.strictObject({ action: z.literal("split"), fromAreaId: z.string().min(1), ...newAreaFields, tier: tierSchema.optional() }),
  z.strictObject({ action: z.literal("delete"), id: z.string().min(1) }),
]);

const updateCheckoutSchema = z.object({ discardLocal: z.boolean().optional() });

const queueQuerySchema = z.object({
  status: z.enum(["pending", "accepted", "rejected", "replaced"]).optional(),
  projectId: z.string().min(1).optional(),
  kind: z.enum(REVIEW_KINDS).optional(),
});

const guideItemQuerySchema = z.object({
  status: z.enum(["pending", "accepted", "rejected"]).optional(),
});

const memoryQuerySchema = z.object({
  kind: z.enum(MEMORY_KINDS).optional(),
  areaId: z.string().min(1).optional(),
  q: z.string().optional(),
});

const activityQuerySchema = z.object({
  projectId: z.string().min(1).optional(),
  limit: z.coerce.number().int().positive().max(1000).optional(),
  offset: z.coerce.number().int().min(0).optional(),
});

const setupCheckSchema = z.object({ projectId: z.string().min(1).optional() });

const metricsQuerySchema = z.object({
  days: z
    .enum(["7", "30", "90", "all"])
    .default("30")
    .transform((value) => (value === "all" ? value : (Number(value) as 7 | 30 | 90))),
});

const transcriptQuerySchema = z.object({
  offset: z.coerce.number().int().min(0).optional(),
  limit: z.coerce.number().int().positive().max(MAX_TRANSCRIPT_PAGE).optional(),
});

/** Query values, with empty strings (`?status=`) treated as absent. */
function query(c: Context, ...names: string[]): Record<string, string | undefined> {
  const out: Record<string, string | undefined> = {};
  for (const name of names) {
    const value = c.req.query(name);
    out[name] = value === undefined || value === "" ? undefined : value;
  }
  return out;
}

/** `compact`, applied to nested plain objects and arrays as well. */
function compactDeep<T>(value: T): T {
  if (Array.isArray(value)) return value.map((v) => compactDeep(v)) as T;
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, v] of Object.entries(value)) if (v !== undefined) out[key] = compactDeep(v);
    return out as T;
  }
  return value;
}

// ------------------------------------------------------------ static files

const CONTENT_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".map": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".txt": "text/plain; charset=utf-8",
};

async function readStatic(root: string, urlPath: string): Promise<{ body: Buffer; type: string } | undefined> {
  let decoded: string;
  try {
    decoded = decodeURIComponent(urlPath);
  } catch {
    return undefined;
  }
  const file = path.resolve(root, "." + path.posix.normalize("/" + decoded));
  if (file !== root && !file.startsWith(root + path.sep)) return undefined;
  try {
    const info = await stat(file);
    if (!info.isFile()) return undefined;
    return { body: await readFile(file), type: CONTENT_TYPES[path.extname(file).toLowerCase()] ?? "application/octet-stream" };
  } catch {
    return undefined;
  }
}

// --------------------------------------------------------------------- app

export function createApp(options: AppOptions): Hono {
  const { core, tokens } = options;
  const app = new Hono();

  app.onError((error, c) => {
    if (error instanceof ShipyardError) return errorResponse(c, error.code, error.message);
    console.error(error);
    return c.json({ error: { code: "internal", message: "Something went wrong inside the shipyard." } }, 500);
  });

  // ------------------------------------------------------------------ /mcp
  // Agent tokens only. The owner token is never accepted here.

  app.all("/mcp", async (c) => {
    const agent = findAgent(tokens, bearerToken(c.req.header("authorization")));
    if (!agent) {
      return c.json(
        { jsonrpc: "2.0", error: { code: -32001, message: "Unauthorized: a valid agent token is required." }, id: null },
        401,
        { "www-authenticate": "Bearer" },
      );
    }
    return handleMcpRequest(core, agent, c.req.raw);
  });

  // ------------------------------------------------------------------ /api
  // Owner token only. An agent token is never accepted here.

  const api = new Hono();

  api.use("*", async (c, next) => {
    if (!isOwnerToken(tokens, bearerToken(c.req.header("authorization")))) {
      return errorResponse(c, "unauthorized", "A valid owner token is required.");
    }
    await next();
  });

  api.get("/me", (c) => c.json({ actor: OWNER }));

  api.get("/projects", async (c) => {
    const [projects, counts] = await Promise.all([core.listProjects(), core.countsByProject()]);
    return c.json({ projects, counts });
  });

  api.post("/projects", async (c) => {
    const input = parse(createProjectSchema, await jsonBody(c));
    return c.json({ project: await core.createProject(input, OWNER) }, 201);
  });

  api.get("/projects/:id", async (c) => {
    const id = c.req.param("id");
    const project = await core.getProject(id);
    const [policy, pending, memory, work, waiting] = await Promise.all([
      core.getPolicy(id),
      core.listQueue({ projectId: id, status: "pending" }),
      core.listMemory(id),
      countOpenWork(core, id),
      // Automatic starts waiting for a free slot, in the order they will start.
      waitingStarts(core, id),
    ]);
    return c.json({ project, policy, counts: { pending: pending.length, memory: memory.length, work }, waiting });
  });

  api.patch("/projects/:id", async (c) => {
    const input = parse(updateProjectSchema, await jsonBody(c));
    return c.json({ project: await core.updateProject(c.req.param("id"), compactDeep(input), OWNER) });
  });

  api.post("/projects/:id/checkout", async (c) => {
    const { discardLocal } = parse(updateCheckoutSchema, await jsonBody(c));
    return c.json({ checkout: await core.updateCheckout(c.req.param("id"), { discardLocal }, OWNER) });
  });

  api.post("/projects/:id/areas/:areaId/tier", async (c) => {
    const { id, areaId } = c.req.param();
    const { to, note } = parse(setAreaTierSchema, await jsonBody(c));
    return c.json({ policy: await core.setAreaTier(id, areaId, to, note, OWNER) });
  });

  api.post("/projects/:id/areas/:areaId/paths", async (c) => {
    const { id, areaId } = c.req.param();
    const { paths } = parse(setAreaPathsSchema, await jsonBody(c));
    return c.json({ policy: await core.setAreaPaths(id, areaId, paths, OWNER) });
  });

  api.post("/projects/:id/areas", async (c) => {
    const { tier, ...input } = parse(createAreaSchema, await jsonBody(c));
    return c.json({ policy: await core.createArea(c.req.param("id"), compact(input), tier, OWNER) });
  });

  api.post("/projects/:id/areas/preview", async (c) => {
    const change = parse(areaChangeSchema, await jsonBody(c));
    return c.json(await core.previewAreaChange(c.req.param("id"), compact(change) as AreaChange));
  });

  api.patch("/projects/:id/areas/:areaId", async (c) => {
    const { id, areaId } = c.req.param();
    const input = parse(editAreaSchema, await jsonBody(c));
    return c.json({ policy: await core.editArea(id, areaId, compact(input), OWNER) });
  });

  api.post("/projects/:id/areas/:areaId/split", async (c) => {
    const { id, areaId } = c.req.param();
    const input = parse(splitAreaSchema, await jsonBody(c));
    return c.json({ policy: await core.splitArea(id, areaId, compact(input), OWNER) });
  });

  api.delete("/projects/:id/areas/:areaId", async (c) => {
    const { id, areaId } = c.req.param();
    return c.json({ policy: await core.deleteArea(id, areaId, OWNER) });
  });

  api.get("/projects/:id/unmapped-files", async (c) => c.json(await core.unmappedFiles(c.req.param("id"))));

  api.get("/projects/:id/metrics", async (c) => {
    const { days } = parse(metricsQuerySchema, query(c, "days"));
    const id = c.req.param("id");
    await core.getProject(id);
    return c.json(computeMetrics(await loadMetricsRecords(core, id), days, new Date()));
  });

  api.get("/projects/:id/work", async (c) => {
    const filter = parse(workQuerySchema, query(c, "status"));
    return c.json({ items: await core.listWorkItems(c.req.param("id"), compact(filter)) });
  });

  api.post("/projects/:id/work", async (c) => {
    const input = parse(createWorkItemSchema, await jsonBody(c));
    return c.json({ item: await core.createWorkItem(c.req.param("id"), input, OWNER) }, 201);
  });

  api.get("/projects/:id/work/:workItemId", async (c) => {
    const { id, workItemId } = c.req.param();
    const view = await workItemView(core, id, workItemId);
    // An automatic start of this item that is waiting for the project to be free, if any.
    const { autoStart } = await core.getWorkItem(id, workItemId);
    return c.json({ ...view, ...(autoStart !== undefined ? { autoStart } : {}) });
  });

  api.get("/projects/:id/work/:workItemId/diff", async (c) => {
    const { id, workItemId } = c.req.param();
    return c.json(await core.getWorkChangeDiff(id, workItemId));
  });

  // The local branch of the last failed build. Owner only; never pushed, and no MCP tool removes it.
  api.delete("/projects/:id/work/:workItemId/failed-build", async (c) => {
    const { id, workItemId } = c.req.param();
    return c.json({ item: await core.removeFailedBuild(id, workItemId, OWNER) });
  });

  api.post("/projects/:id/work/:workItemId/drop", async (c) => {
    const { id, workItemId } = c.req.param();
    const input = parse(dropWorkItemSchema, await jsonBody(c));
    return c.json({ item: await core.dropWorkItem(id, workItemId, input, OWNER) });
  });

  // Owner only, like the rest of /api, whatever the incident knowledge tier. No MCP tool does any of these.
  api.post("/projects/:id/work/:workItemId/incident/start", async (c) => {
    const { id, workItemId } = c.req.param();
    return c.json({ review: await core.startIncidentReview(id, workItemId, OWNER) });
  });

  api.post("/projects/:id/work/:workItemId/incident/edit", async (c) => {
    const { id, workItemId } = c.req.param();
    const input = parse(incidentEditSchema, await jsonBody(c));
    return c.json({ review: await core.editIncidentReview(id, workItemId, input, OWNER) });
  });

  api.post("/projects/:id/work/:workItemId/incident/accept", async (c) => {
    const { id, workItemId } = c.req.param();
    const input = parse(incidentAcceptSchema, await jsonBody(c));
    return c.json({ review: await core.acceptIncidentReview(id, workItemId, input, OWNER) });
  });

  api.post("/projects/:id/work/:workItemId/incident/skip", async (c) => {
    const { id, workItemId } = c.req.param();
    const input = parse(incidentSkipSchema, await jsonBody(c));
    return c.json({ review: await core.skipIncidentReview(id, workItemId, input, OWNER) });
  });

  api.get("/projects/:id/work/:workItemId/restore", async (c) => {
    const { id, workItemId } = c.req.param();
    return c.json(await core.restorePreview(id, workItemId, OWNER));
  });

  api.post("/projects/:id/work/:workItemId/restore", async (c) => {
    const { id, workItemId } = c.req.param();
    return c.json({ item: await core.restoreWorkItem(id, workItemId, OWNER) });
  });

  api.post("/projects/:id/work/shape-first-read", async (c) => {
    const input = parse(shapeFirstReadSchema, await jsonBody(c));
    return c.json(await core.shapeFirstRead(c.req.param("id"), input, OWNER), 202);
  });

  api.post("/projects/:id/work/:workItemId/reshape", async (c) => {
    const { id, workItemId } = c.req.param();
    const input = parse(reshapeWorkItemSchema, await jsonBody(c));
    return c.json(await core.reshapeWorkItem(id, workItemId, input, OWNER), 202);
  });

  api.get("/projects/:id/work/:workItemId/images/:file", async (c) => {
    const { id, workItemId, file } = c.req.param();
    const { data, type } = await core.getWorkImage(id, workItemId, file);
    // The type was checked from the bytes when the image was stored; the browser must not guess another.
    return c.body(new Uint8Array(data), 200, { "Content-Type": type, "X-Content-Type-Options": "nosniff", "Cache-Control": "private, max-age=3600" });
  });

  api.get("/projects/:id/work/:workItemId/proof/:jobId/:file", async (c) => {
    const { id, workItemId, jobId, file } = c.req.param();
    const { data, type } = await core.getProofImage(id, workItemId, jobId, file);
    // As an issue's images: the type was checked from the bytes when the screenshot was kept.
    return c.body(new Uint8Array(data), 200, { "Content-Type": type, "X-Content-Type-Options": "nosniff", "Cache-Control": "private, max-age=3600" });
  });

  api.post("/projects/:id/work/:workItemId/reread", async (c) => {
    const { id, workItemId } = c.req.param();
    return c.json(await core.rereadIssue(id, workItemId, OWNER));
  });

  api.get("/queue", async (c) => {
    const filter = parse(queueQuerySchema, query(c, "status", "projectId", "kind"));
    return c.json({ items: await core.listQueue(compact(filter)) });
  });

  api.get("/projects/:id/queue/:itemId", async (c) => {
    const { id, itemId } = c.req.param();
    // For a pending change, the state of its branch is read first: it is stored on the item returned below.
    const branchState = await core.readBranchState(id, itemId);
    const item = await core.getQueueItem(id, itemId);
    const permission = await core.canDecide(id, itemId, OWNER);
    return c.json({ item, permission, ...(branchState ? { branchState } : {}) });
  });

  api.get("/projects/:id/queue/:itemId/diff", async (c) => {
    const { id, itemId } = c.req.param();
    return c.json(await core.getChangeDiff(id, itemId));
  });

  api.post("/projects/:id/queue/:itemId/decision", async (c) => {
    const { id, itemId } = c.req.param();
    const input = parse(decideSchema, await jsonBody(c));
    return c.json({ item: await core.decideQueueItem(id, itemId, compact(input), OWNER) });
  });

  // Owner only, like the rest of /api. No MCP tool does either: an agent cannot settle a question.
  api.post("/projects/:id/queue/:itemId/questions/:index", async (c) => {
    const { id, itemId, index } = c.req.param();
    const position = parse(questionIndexSchema, index);
    const input = parse(settleQuestionSchema, await jsonBody(c));
    return c.json({ item: await core.settleSpecQuestion(id, itemId, position, compact(input), OWNER) });
  });

  // Owner only, like the rest of /api. No MCP tool does it: an agent cannot replace an assumption.
  api.post("/projects/:id/queue/:itemId/assumptions/:index", async (c) => {
    const { id, itemId, index } = c.req.param();
    const position = parse(questionIndexSchema, index);
    const input = parse(settleAssumptionSchema, await jsonBody(c));
    return c.json({ item: await core.settleSpecAssumption(id, itemId, position, compact(input), OWNER) });
  });

  api.post("/projects/:id/queue/:itemId/redraft", async (c) => {
    const { id, itemId } = c.req.param();
    const input = parse(redraftSpecSchema, await jsonBody(c));
    return c.json(await core.redraftSpec(id, itemId, input, OWNER), 202);
  });

  // Owner only, like the rest of /api. No MCP tool does it: only the owner starts conflict resolution.
  // No body. 202 when the revise task started, 200 when it did not (held, or past the round limit).
  api.post("/projects/:id/queue/:itemId/resolve-conflicts", async (c) => {
    const { id, itemId } = c.req.param();
    const result = await core.resolveChangeConflicts(id, itemId, OWNER);
    return c.json(result, result.job ? 202 : 200);
  });

  // Owner only, like the rest of /api. No MCP tool does it: only the owner adopts commits no agent wrote.
  // No body. 202 when the adopt task started, 200 when it could not start and the change is held.
  api.post("/projects/:id/queue/:itemId/resolved-by-hand", async (c) => {
    const { id, itemId } = c.req.param();
    const result = await core.resolvedByHand(id, itemId, OWNER);
    return c.json(result, result.job ? 202 : 200);
  });

  api.get("/projects/:id/memory", async (c) => {
    const id = c.req.param("id");
    const { kind, areaId, q } = parse(memoryQuerySchema, query(c, "kind", "areaId", "q"));
    if (q !== undefined && q.trim() !== "") {
      const found = await core.searchMemory(id, q);
      const entries = found.filter(
        (entry) => (kind === undefined || entry.kind === kind) && (areaId === undefined || entry.areaId === areaId),
      );
      return c.json({ entries });
    }
    return c.json({ entries: await core.listMemory(id, compact({ kind, areaId })) });
  });

  const memoryKind = (kind: string): MemoryKind => {
    if (!(MEMORY_KINDS as readonly string[]).includes(kind)) {
      throw new ShipyardError("invalid", `"${kind}" is not a kind of memory. Use one of: ${MEMORY_KINDS.join(", ")}.`);
    }
    return kind as MemoryKind;
  };

  api.get("/projects/:id/memory/:kind/:entryId", async (c) => {
    const { id, kind, entryId } = c.req.param();
    return c.json({ entry: await core.getMemoryEntry(id, memoryKind(kind), entryId) });
  });

  api.patch("/projects/:id/memory/:kind/:entryId", async (c) => {
    const { id, kind, entryId } = c.req.param();
    const input = parse(updateMemorySchema, await jsonBody(c));
    return c.json({ entry: await core.updateMemoryEntry(id, memoryKind(kind), entryId, compact(input), OWNER) });
  });

  api.delete("/projects/:id/memory/:kind/:entryId", async (c) => {
    const { id, kind, entryId } = c.req.param();
    const input = parse(retireMemorySchema, await jsonBody(c));
    await core.retireMemoryEntry(id, memoryKind(kind), entryId, input, OWNER);
    return c.body(null, 204);
  });

  api.get("/jobs", async (c) => {
    const { projectId } = query(c, "projectId");
    const jobs = await core.listJobs(projectId !== undefined ? { projectId } : undefined);
    // The list leaves out each job's log; GET /api/jobs/:id has it.
    return c.json({ jobs: jobs.map(({ log, ...job }) => job) });
  });

  api.post("/projects/:id/jobs", async (c) => {
    const projectId = c.req.param("id");
    const input = parse(startJobSchema, await jsonBody(c));
    return c.json({ job: await core.startJob({ projectId, ...compact(input) }, OWNER) }, 202);
  });

  // The project's chat: turns, not jobs, each with its conversation. The history lists the chat jobs from before turns too, oldest first.
  api.get("/projects/:id/intake-state", async (c) => c.json({ intakeState: (await core.getIntakeState(c.req.param("id"))) ?? null }));
  api.get("/projects/:id/chat", async (c) => c.json({ turns: await core.listChat(c.req.param("id")) }));

  // Starts a turn and streams it as server-sent events: progress, text, then done with the turn.
  // A refusal (a turn already running) is a JSON error before any stream. Closing the stream never stops the turn.
  api.post("/projects/:id/chat", async (c) => {
    const { message, conversationId } = parse(chatMessageSchema, await jsonBody(c));
    const events: ChatEvent[] = [];
    let wake = () => {};
    await core.sendChat(
      c.req.param("id"),
      message,
      OWNER,
      (event) => {
        events.push(event);
        wake();
      },
      conversationId,
    );
    return streamSSE(c, async (stream) => {
      for (;;) {
        for (let event = events.shift(); event; event = events.shift()) {
          await stream.writeSSE({ event: event.type, data: JSON.stringify(event) });
          if (event.type === "done") return;
        }
        if (stream.aborted) return;
        await new Promise<void>((resolve) => (wake = resolve));
      }
    });
  });

  api.post("/projects/:id/chat/cancel", async (c) => c.json({ turn: await core.cancelChat(c.req.param("id"), OWNER) }));

  api.get("/jobs/:jobId", async (c) => {
    const job = await core.getJob(c.req.param("jobId"));
    const queue = job.itemIds.length > 0 ? await core.listQueue({ projectId: job.projectId }) : [];
    const byId = new Map(queue.map((item) => [item.id, item]));
    const items = job.itemIds.flatMap((id) => {
      const item = byId.get(id);
      return item ? [{ id: item.id, title: item.title, kind: item.kind, status: item.status }] : [];
    });
    return c.json({ job, items });
  });

  // Owner only, like the rest of /api: a transcript holds file contents of the project's repository.
  // Owner only, like a transcript: the whole output of a failed command, as a file to open or download.
  api.get("/jobs/:jobId/outputs/:index", async (c) => {
    const { jobId, index } = c.req.param();
    const output = await core.getJobOutput(jobId, /^\d+$/.test(index) ? Number(index) : -1);
    if (!output.available) throw new ShipyardError("not_found", `The output of \`${output.command}\` was removed by the retention limit.`);
    return c.body(output.text, 200, {
      "Content-Type": "text/plain; charset=utf-8",
      "Content-Disposition": `attachment; filename="${output.file}"`,
      "X-Content-Type-Options": "nosniff",
      "Cache-Control": "private, no-store",
    });
  });

  api.get("/jobs/:jobId/transcript", async (c) => {
    const page = parse(transcriptQuerySchema, query(c, "offset", "limit"));
    return c.json({ transcript: await core.getJobTranscript(c.req.param("jobId"), compact(page)) });
  });

  api.post("/jobs/:jobId/cancel", async (c) => c.json({ job: await core.cancelJob(c.req.param("jobId"), OWNER) }));
  api.post("/jobs/:jobId/cancel-chain", async (c) => c.json({ job: await core.cancelChain(c.req.param("jobId"), OWNER) }));

  api.get("/activity", async (c) => {
    const filter = parse(activityQuerySchema, query(c, "projectId", "limit", "offset"));
    return c.json({ activity: await core.listActivity(compact(filter)) });
  });

  // ---------------------------------------------------------------- guides
  // Owner only, like the rest of /api. No MCP tool reads or changes guides.

  /** Which projects use each guide, and for which role. */
  const guideUsage = async (): Promise<Record<string, { projectId: string; name: string; role: GuideRole }[]>> => {
    const usage: Record<string, { projectId: string; name: string; role: GuideRole }[]> = {};
    for (const project of await core.listProjects()) {
      for (const role of GUIDE_ROLES) {
        for (const id of project.guides?.[role] ?? []) (usage[id] ??= []).push({ projectId: project.id, name: project.name, role });
      }
    }
    return usage;
  };

  api.get("/guides", async (c) => {
    const [guides, pending, usage] = await Promise.all([core.listGuides(), core.listGuideItems({ status: "pending" }), guideUsage()]);
    return c.json({ guides, pending, usage });
  });

  api.post("/guides", async (c) => {
    const input = parse(addGuideSchema, await jsonBody(c));
    return c.json({ item: await core.addGuide(compact(input), OWNER) }, 201);
  });

  api.get("/guides/items", async (c) => {
    const filter = parse(guideItemQuerySchema, query(c, "status"));
    return c.json({ items: await core.listGuideItems(compact(filter)) });
  });

  api.get("/guides/items/:itemId", async (c) => c.json({ item: await core.getGuideItem(c.req.param("itemId")) }));

  api.post("/guides/items/:itemId/decision", async (c) => {
    const input = parse(guideDecisionSchema, await jsonBody(c));
    return c.json({ item: await core.decideGuideItem(c.req.param("itemId"), compact(input), OWNER) });
  });

  api.get("/guides/:guideId", async (c) => {
    const guide = await core.getGuide(c.req.param("guideId"));
    return c.json({ guide, usedBy: (await guideUsage())[guide.id] ?? [] });
  });

  api.post("/guides/:guideId/check", async (c) => c.json(await core.checkGuideUpdate(c.req.param("guideId"), OWNER)));

  api.delete("/guides/:guideId", async (c) => {
    await core.removeGuide(c.req.param("guideId"), OWNER);
    return c.body(null, 204);
  });

  api.put("/projects/:id/guides", async (c) => {
    const input = parse(projectGuidesSchema, await jsonBody(c));
    return c.json({ project: await core.setProjectGuides(c.req.param("id"), compact(input), OWNER) });
  });

  // ---------------------------------------------------------------- secrets
  // Owner only, like the rest of /api. No MCP tool reads or changes them. Responses carry names and dates, never values.

  api.get("/projects/:id/secrets", async (c) => c.json({ secrets: await core.listSecrets(c.req.param("id"), OWNER) }));

  api.put("/projects/:id/secrets/:name", async (c) => {
    const input = parse(setSecretSchema, await jsonBody(c));
    const secret = await core.setSecret(c.req.param("id"), { name: c.req.param("name"), value: input.value, replace: input.replace === true }, OWNER);
    return c.json({ secret });
  });

  api.delete("/projects/:id/secrets/:name", async (c) => {
    await core.removeSecret(c.req.param("id"), c.req.param("name"), OWNER);
    return c.body(null, 204);
  });

  // ---------------------------------------------------------------- shipyard settings
  // Owner only, like the rest of /api. No MCP tool reads or changes them.

  api.get("/shipyard/settings", async (c) => c.json({ settings: await core.getShipyardSettings() }));

  api.put("/shipyard/settings", async (c) => {
    const input = parse(shipyardSettingsSchema, await jsonBody(c));
    // Skills first: a list the core refuses leaves the whole file as it was.
    if (input.skills) await core.setShipyardSkills(input.skills, OWNER);
    return c.json({ settings: await core.setShipyardHosts(input.allowedDomains, OWNER) });
  });

  /** The Claude skills installed on the shipyard's machine, which the owner can enable. */
  api.get("/shipyard/skills", async (c) => c.json({ skills: await core.listInstalledSkills(OWNER) }));

  // ---------------------------------------------------------------- setup
  // Owner only, like the rest of /api. The results live in the server's memory, never in the yard.

  const setup = (): SetupService => {
    if (!options.setup) throw new ShipyardError("not_found", "The setup check is not available in this server.");
    return options.setup;
  };

  api.get("/setup", (c) => c.json({ setup: setup().latest() }));

  // With a projectId, only that project's read and push checks run; without, every check does.
  api.post("/setup/check", async (c) => {
    const { projectId } = parse(setupCheckSchema, await jsonBody(c));
    const service = setup();
    return c.json({ setup: projectId ? await service.checkProject(await core.getProject(projectId)) : await service.check(true) });
  });

  api.all("*", (c) => errorResponse(c, "not_found", `No such API route: ${c.req.method} ${c.req.path}`));

  // Thrown errors inside the sub-app must map the same way.
  api.onError((error, c) => {
    if (error instanceof ShipyardError) return errorResponse(c, error.code, error.message);
    console.error(error);
    return c.json({ error: { code: "internal", message: "Something went wrong inside the shipyard." } }, 500);
  });

  app.route("/api", api);

  // ------------------------------------------------------------- web app

  const webDist = options.webDist ? path.resolve(options.webDist) : undefined;

  app.get("*", async (c) => {
    if (webDist) {
      const requested = c.req.path === "/" ? "/index.html" : c.req.path;
      const file = (await readStatic(webDist, requested)) ?? (await readStatic(webDist, "/index.html"));
      if (file) return c.body(new Uint8Array(file.body), 200, { "content-type": file.type });
    }
    return c.text(
      "The shipyard server is running, but the web app has not been built. Run `npm run web:build`.",
      404,
    );
  });

  return app;
}

export { countOpenWork, workItemView };
