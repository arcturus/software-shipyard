import { readFile, stat } from "node:fs/promises";
import path from "node:path";
import { Hono, type Context } from "hono";
import { z } from "zod";
import {
  MEMORY_KINDS,
  REVIEW_KINDS,
  ShipyardError,
  type Actor,
  type ErrorCode,
  type MemoryKind,
  type QueueItem,
  type ShipyardCore,
} from "../core/types.js";
import { handleMcpRequest } from "../mcp/server.js";
import {
  createProjectSchema,
  createWorkItemSchema,
  dropWorkItemSchema,
  startJobSchema,
  updateProjectSchema,
  workQuerySchema,
} from "./schemas.js";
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

/** Work items that are still open: everything except done and dropped. */
export async function countOpenWork(core: ShipyardCore, projectId: string): Promise<number> {
  const items = await core.listWorkItems(projectId);
  return items.filter((item) => item.status !== "done" && item.status !== "dropped").length;
}

/**
 * A work item with its accepted spec and the review items holding its latest
 * drafted spec and its latest built change. Used by the web API and the MCP layer.
 */
export async function workItemView(core: ShipyardCore, projectId: string, workItemId: string) {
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
});

const updateMemorySchema = z
  .object({ title: z.string().trim().min(1).optional(), body: z.string().optional() })
  .refine((value) => value.title !== undefined || value.body !== undefined, "give a title or a body to change");

const retireMemorySchema = z.object({ reason: z.string().trim().min(1) });

const queueQuerySchema = z.object({
  status: z.enum(["pending", "accepted", "rejected"]).optional(),
  projectId: z.string().min(1).optional(),
  kind: z.enum(REVIEW_KINDS).optional(),
});

const memoryQuerySchema = z.object({
  kind: z.enum(MEMORY_KINDS).optional(),
  areaId: z.string().min(1).optional(),
  q: z.string().optional(),
});

const activityQuerySchema = z.object({
  projectId: z.string().min(1).optional(),
  limit: z.coerce.number().int().positive().max(1000).optional(),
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
    const [policy, pending, memory, work] = await Promise.all([
      core.getPolicy(id),
      core.listQueue({ projectId: id, status: "pending" }),
      core.listMemory(id),
      countOpenWork(core, id),
    ]);
    return c.json({ project, policy, counts: { pending: pending.length, memory: memory.length, work } });
  });

  api.patch("/projects/:id", async (c) => {
    const input = parse(updateProjectSchema, await jsonBody(c));
    return c.json({ project: await core.updateProject(c.req.param("id"), compactDeep(input), OWNER) });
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
    return c.json(await workItemView(core, id, workItemId));
  });

  api.post("/projects/:id/work/:workItemId/drop", async (c) => {
    const { id, workItemId } = c.req.param();
    const input = parse(dropWorkItemSchema, await jsonBody(c));
    return c.json({ item: await core.dropWorkItem(id, workItemId, input, OWNER) });
  });

  api.get("/queue", async (c) => {
    const filter = parse(queueQuerySchema, query(c, "status", "projectId", "kind"));
    return c.json({ items: await core.listQueue(compact(filter)) });
  });

  api.get("/projects/:id/queue/:itemId", async (c) => {
    const { id, itemId } = c.req.param();
    const item = await core.getQueueItem(id, itemId);
    const permission = await core.canDecide(id, itemId, OWNER);
    return c.json({ item, permission });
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
    return c.json({ jobs: await core.listJobs(projectId !== undefined ? { projectId } : undefined) });
  });

  api.post("/projects/:id/jobs", async (c) => {
    const projectId = c.req.param("id");
    const input = parse(startJobSchema, await jsonBody(c));
    return c.json({ job: await core.startJob({ projectId, ...compact(input) }, OWNER) }, 202);
  });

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

  api.post("/jobs/:jobId/cancel", async (c) => c.json({ job: await core.cancelJob(c.req.param("jobId"), OWNER) }));

  api.get("/activity", async (c) => {
    const filter = parse(activityQuerySchema, query(c, "projectId", "limit"));
    return c.json({ activity: await core.listActivity(compact(filter)) });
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
