/**
 * A small in-memory stand-in for the shipyard HTTP API, for developing the web
 * app without the server. Loaded only when SHIPYARD_MOCK=1 (see
 * vite.config.ts); never part of the production build.
 *
 *   npm run dev:mock        dev server with the mock
 *   npm run preview:mock    the built app with the mock
 *
 * Owner token: "mock-token". Set SHIPYARD_MOCK_EMPTY=1 to start with no data.
 * It follows docs/contract.md closely enough to exercise the UI; the real
 * rules live in src/core.
 */
import type { IncomingMessage, ServerResponse } from "node:http";
import type { Connect, Plugin } from "vite";
import type {
  Activity,
  Actor,
  AreaPayload,
  BudgetPayload,
  CreateProjectInput,
  DecideInput,
  ErrorCode,
  Job,
  MemoryEntry,
  MemoryKind,
  Permission,
  Policy,
  Project,
  QueueItem,
  TierPayload,
} from "../../src/core/types";
import { seed, type MockState } from "./fixtures.ts";

export const MOCK_TOKEN = "mock-token";
const OWNER: Actor = { kind: "human", id: "owner", via: "web" };
const MEMORY_KINDS: MemoryKind[] = ["system-map", "decision", "incident", "hotspot", "open-question"];

class HttpError extends Error {
  constructor(
    public status: number,
    public code: ErrorCode,
    message: string,
  ) {
    super(message);
  }
}

const notFound = (what: string) => new HttpError(404, "not_found", `${what} was not found.`);

function slug(text: string): string {
  return (
    text
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 60) || "entry"
  );
}

function rand(): string {
  return Math.random().toString(36).slice(2, 8).padEnd(6, "0");
}

function createApi(state: MockState) {
  const now = () => new Date().toISOString();
  const log = (a: Omit<Activity, "at">) => state.activity.unshift({ at: now(), ...a });

  const project = (id: string): Project => {
    const p = state.projects.find((x) => x.id === id);
    if (!p) throw notFound(`Project “${id}”`);
    return p;
  };
  const policy = (id: string): Policy => {
    project(id);
    return state.policies[id]!;
  };
  const item = (projectId: string, itemId: string): QueueItem => {
    project(projectId);
    const i = state.queue.find((x) => x.projectId === projectId && x.id === itemId);
    if (!i) throw notFound(`Item “${itemId}”`);
    return i;
  };
  const job = (id: string): Job => {
    const j = state.jobs.find((x) => x.id === id);
    if (!j) throw notFound(`Job “${id}”`);
    return j;
  };
  const permission = (i: QueueItem): Permission =>
    i.status !== "pending"
      ? { allowed: false, reason: `this item is already ${i.status}.` }
      : { allowed: true, reason: i.tier === 3 ? "Tier 3: the owner decides in the web app." : "Tier 2: the owner may decide." };

  function startJob(projectId: string, budgetUsd: number): Job {
    const p = project(projectId);
    if (!(typeof budgetUsd === "number" && budgetUsd > 0)) throw new HttpError(400, "invalid", "The budget must be above zero.");
    if (!p.repo.path) throw new HttpError(400, "invalid", "This project has no local checkout path.");
    if (state.jobs.some((j) => j.projectId === projectId && (j.status === "queued" || j.status === "running"))) {
      throw new HttpError(409, "conflict", "A job is already running for this project.");
    }
    const created: Job = {
      id: `job-mock-${rand()}`,
      projectId,
      type: "relearn-map",
      status: "queued",
      budgetUsd,
      spentUsd: 0,
      worker: "fake",
      startedBy: OWNER,
      createdAt: now(),
      itemIds: [],
      log: [{ at: now(), message: "Job queued." }],
    };
    state.jobs.unshift(created);
    log({ actor: OWNER, projectId, action: "job.started", subject: created.id, ref: { type: "job", id: created.id } });
    simulateJob(created);
    return created;
  }

  function simulateJob(j: Job) {
    const steps: [number, () => void][] = [
      [600, () => ((j.status = "running"), (j.startedAt = now()), j.log.push({ at: now(), message: "Worker started (mock)." }))],
      [1800, () => ((j.spentUsd = 0.42), j.log.push({ at: now(), message: "Reading the repository layout." }))],
      [3200, () => ((j.spentUsd = 0.97), j.log.push({ at: now(), message: "Grouping folders into areas." }))],
      [
        4600,
        () => {
          const payload: AreaPayload = {
            id: "notifications",
            name: "Notifications",
            paths: ["services/notify/**"],
            description: "Email and push messages sent to customers.",
          };
          const base = {
            projectId: j.projectId,
            anchor: { commit: "9f3c2ab71d0e4c55a1b2c3d4e5f60718293a4b5c", date: now() },
            status: "pending" as const,
            proposedBy: { kind: "system", id: "relearn-map", via: "job", jobId: j.id } as Actor,
            jobId: j.id,
            createdAt: now(),
          };
          const area: QueueItem = {
            ...base,
            id: `q-mock-${rand()}`,
            kind: "area",
            title: "Area: Notifications",
            body: "Messages to customers are sent from one service, separate from ordering.",
            evidence: ["services/notify/src/index.ts", "services/notify/README.md"],
            payload,
            tier: 3,
          };
          const map: QueueItem = {
            ...base,
            id: `q-mock-${rand()}`,
            kind: "system-map",
            title: "Notifications: how messages are sent",
            body: "## What it is\n\nA small service that sends **email** and **push** messages.\n\n- Entry point: `services/notify/src/index.ts`\n- External services: an email provider and a push gateway",
            areaId: "notifications",
            evidence: ["services/notify/src/index.ts"],
            tier: 2,
          };
          state.queue.unshift(map, area);
          j.itemIds.push(area.id, map.id);
          j.spentUsd = 1.31;
          j.status = "succeeded";
          j.finishedAt = now();
          j.summary = "Found 1 new area and proposed 2 items for review.";
          j.log.push({ at: now(), message: "Proposed 2 items. Done." });
          log({ actor: OWNER, projectId: j.projectId, action: "job.succeeded", subject: j.id, ref: { type: "job", id: j.id } });
        },
      ],
    ];
    for (const [delay, step] of steps) {
      setTimeout(() => {
        if (j.status === "queued" || j.status === "running") step();
      }, delay);
    }
  }

  function decide(i: QueueItem, input: DecideInput): QueueItem {
    if (i.status !== "pending") throw new HttpError(409, "conflict", `This item is already ${i.status}.`);
    if (input.decision !== "accept" && input.decision !== "reject") {
      throw new HttpError(400, "invalid", "decision must be accept or reject.");
    }
    const edited =
      input.decision === "accept" &&
      (input.editedTitle !== undefined || input.editedBody !== undefined || input.editedPayload !== undefined);
    if (input.decision === "accept") {
      if (input.editedTitle !== undefined) i.title = input.editedTitle;
      if (input.editedBody !== undefined) i.body = input.editedBody;
      if (input.editedPayload !== undefined) i.payload = input.editedPayload;
      const pol = state.policies[i.projectId]!;
      if ((MEMORY_KINDS as string[]).includes(i.kind)) {
        const list = (state.memory[i.projectId] ??= []);
        let id = slug(i.title);
        for (let n = 2; list.some((e) => e.id === id && e.kind === i.kind); n++) id = `${slug(i.title)}-${n}`;
        const entry: MemoryEntry = {
          id,
          projectId: i.projectId,
          kind: i.kind as MemoryKind,
          title: i.title,
          body: i.body,
          anchor: i.anchor,
          evidence: i.evidence,
          acceptance: { by: OWNER, at: now(), mode: "human-web", edited },
          source: { itemId: i.id, proposedBy: i.proposedBy },
          createdAt: now(),
          updatedAt: now(),
        };
        if (i.areaId) entry.areaId = i.areaId;
        if (i.jobId) entry.source.jobId = i.jobId;
        list.unshift(entry);
      } else if (i.kind === "area") {
        const p = i.payload as AreaPayload;
        const existing = pol.codeAreas.find((a) => a.id === p.id);
        if (existing) Object.assign(existing, { name: p.name, paths: p.paths, description: p.description });
        else pol.codeAreas.push({ ...p, tierInEffect: 0 });
        pol.updatedAt = now();
        log({ actor: OWNER, projectId: i.projectId, action: existing ? "policy.area-updated" : "policy.area-added", subject: p.id, detail: p.name });
      } else if (i.kind === "tier") {
        const p = i.payload as TierPayload;
        if (p.target.type === "code") {
          const targetId = p.target.areaId;
          const a = pol.codeAreas.find((x) => x.id === targetId);
          if (a) a.tierInEffect = p.to;
        } else {
          const targetKind = p.target.kind;
          const k = pol.knowledgeAreas.find((x) => x.kind === targetKind);
          if (k) {
            if (p.to === 0 || p.to < k.cap) throw new HttpError(400, "invalid", `This kind can't go looser than tier ${k.cap}.`);
            k.tierInEffect = p.to;
          }
        }
        pol.updatedAt = now();
        log({ actor: OWNER, projectId: i.projectId, action: p.to !== 0 && (p.from === 0 || p.to < p.from) ? "policy.loosened" : "policy.tier-changed", subject: p.target.type === "code" ? p.target.areaId : p.target.kind, detail: `Tier ${p.from} to tier ${p.to}.` });
      } else if (i.kind === "budget") {
        const p = i.payload as BudgetPayload | undefined;
        // Checked before the status changes, so a refused start leaves the item pending.
        if (p && typeof p.budgetUsd === "number") startJob(i.projectId, p.budgetUsd);
      }
    }
    i.status = input.decision === "accept" ? "accepted" : "rejected";
    i.decision = { by: OWNER, at: now(), edited, mode: "human-web" };
    if (input.note) i.decision.note = input.note;
    log({ actor: OWNER, projectId: i.projectId, action: `item.${i.status}`, subject: i.id, detail: i.title, ref: { type: "item", id: i.id } });
    return i;
  }

  /** Returns [status, body]. */
  return function route(method: string, url: URL, body: unknown): [number, unknown] {
    const parts = url.pathname.replace(/^\/api\/?/, "").split("/").filter(Boolean).map(decodeURIComponent);
    const q = url.searchParams;
    const [a, b, c, d, e] = parts;

    if (method === "GET" && a === "me" && !b) return [200, { actor: OWNER }];

    if (a === "projects" && !b) {
      if (method === "GET") {
        const counts: Record<string, { pending: number; memory: number }> = {};
        for (const p of state.projects) {
          counts[p.id] = {
            pending: state.queue.filter((i) => i.projectId === p.id && i.status === "pending").length,
            memory: (state.memory[p.id] ?? []).length,
          };
        }
        return [200, { projects: state.projects, counts }];
      }
      if (method === "POST") {
        const input = body as CreateProjectInput;
        if (!input?.id || !/^[a-z0-9][a-z0-9-]{1,40}$/.test(input.id)) throw new HttpError(400, "invalid", "The project id is not valid.");
        if (!input.name || !input.owner?.name) throw new HttpError(400, "invalid", "A name and an owner are needed.");
        if (state.projects.some((p) => p.id === input.id)) throw new HttpError(409, "conflict", `Project “${input.id}” already exists.`);
        const created: Project = {
          id: input.id,
          name: input.name,
          owner: input.owner,
          people: input.people ?? [],
          repo: input.repo ?? {},
          signals: input.signals ?? [],
          mode: { storage: input.mode?.storage ?? "overlay", access: input.mode?.access ?? "observe" },
          entry: input.entry,
          createdAt: now(),
          createdBy: OWNER,
        };
        if (input.description) created.description = input.description;
        state.projects.push(created);
        state.policies[created.id] = {
          projectId: created.id,
          codeAreas: [],
          knowledgeAreas: [
            { kind: "system-map", tierInEffect: 2, cap: 1 },
            { kind: "hotspot", tierInEffect: 2, cap: 1 },
            { kind: "open-question", tierInEffect: 2, cap: 1 },
            { kind: "drift", tierInEffect: 2, cap: 1 },
            { kind: "decision", tierInEffect: 3, cap: 2 },
            { kind: "incident", tierInEffect: 3, cap: 2 },
          ],
          updatedAt: now(),
        };
        state.memory[created.id] = [];
        log({ actor: OWNER, projectId: created.id, action: "project.created", subject: created.id, ref: { type: "project", id: created.id } });
        return [201, { project: created }];
      }
    }

    if (a === "projects" && b && !c && method === "GET") {
      return [
        200,
        {
          project: project(b),
          policy: policy(b),
          counts: {
            pending: state.queue.filter((i) => i.projectId === b && i.status === "pending").length,
            memory: (state.memory[b] ?? []).length,
          },
        },
      ];
    }

    if (a === "queue" && !b && method === "GET") {
      const status = q.get("status");
      const projectId = q.get("projectId");
      const kind = q.get("kind");
      const items = state.queue
        .filter((i) => (!status || i.status === status) && (!projectId || i.projectId === projectId) && (!kind || i.kind === kind))
        .sort((x, y) => y.createdAt.localeCompare(x.createdAt));
      return [200, { items }];
    }

    if (a === "projects" && b && c === "queue" && d) {
      const i = item(b, d);
      if (method === "GET" && !e) return [200, { item: i, permission: permission(i) }];
      if (method === "POST" && e === "decision") return [200, { item: decide(i, body as DecideInput) }];
    }

    if (a === "projects" && b && c === "memory" && d && e && (method === "PATCH" || method === "DELETE")) {
      project(b);
      const list = state.memory[b] ?? [];
      const entry = list.find((m) => m.kind === d && m.id === e);
      if (!entry) throw notFound("That memory entry");
      if (method === "PATCH") {
        const input = (body ?? {}) as { title?: string; body?: string };
        if (input.title !== undefined && !input.title.trim()) throw new HttpError(400, "invalid", "The title can't be empty.");
        if (input.title !== undefined) entry.title = input.title.trim();
        if (input.body !== undefined) entry.body = input.body.trimEnd();
        entry.acceptance = { by: OWNER, at: now(), mode: "human-web", edited: true };
        entry.updatedAt = now();
        log({ actor: OWNER, projectId: b, action: "memory.updated", subject: entry.id, detail: entry.title, ref: { type: "memory", id: entry.id, kind: entry.kind } });
        return [200, { entry }];
      }
      const reason = ((body ?? {}) as { reason?: string }).reason?.trim();
      if (!reason) throw new HttpError(400, "invalid", "A reason is needed to retire an entry.");
      state.memory[b] = list.filter((m) => m !== entry);
      log({ actor: OWNER, projectId: b, action: "memory.retired", subject: entry.id, detail: reason, ref: { type: "memory", id: entry.id, kind: entry.kind } });
      if (entry.acceptance.mode === "auto") {
        const k = state.policies[b]!.knowledgeAreas.find((x) => x.kind === entry.kind);
        if (k && k.tierInEffect < 3) {
          k.tierInEffect = (k.tierInEffect + 1) as 2 | 3;
          log({ actor: { kind: "system", id: "policy", via: "job" }, projectId: b, action: "policy.tightened", subject: entry.kind, detail: `An automatically accepted entry was retired: ${reason}` });
        }
      }
      return [204, undefined];
    }

    if (a === "projects" && b && c === "memory" && method === "GET") {
      project(b);
      const all = state.memory[b] ?? [];
      if (!d) {
        const kind = q.get("kind");
        const areaId = q.get("areaId");
        const text = (q.get("q") ?? "").toLowerCase();
        const entries = all.filter(
          (m) =>
            (!kind || m.kind === kind) &&
            (!areaId || m.areaId === areaId) &&
            (!text || m.title.toLowerCase().includes(text) || m.body.toLowerCase().includes(text)),
        );
        return [200, { entries }];
      }
      const entry = all.find((m) => m.kind === d && m.id === e);
      if (!entry) throw notFound("That memory entry");
      return [200, { entry }];
    }

    if (a === "jobs" && !b && method === "GET") {
      const projectId = q.get("projectId");
      return [200, { jobs: state.jobs.filter((j) => !projectId || j.projectId === projectId) }];
    }

    if (a === "projects" && b && c === "jobs" && !d && method === "POST") {
      const input = body as { type?: string; budgetUsd?: number };
      if (input?.type !== "relearn-map") throw new HttpError(400, "invalid", "Unknown job type.");
      return [202, { job: startJob(b, input.budgetUsd as number) }];
    }

    if (a === "jobs" && b) {
      const j = job(b);
      if (method === "GET" && !c) {
        const items = j.itemIds.flatMap((id) => {
          const i = state.queue.find((x) => x.projectId === j.projectId && x.id === id);
          return i ? [{ id: i.id, title: i.title, kind: i.kind, status: i.status }] : [];
        });
        return [200, { job: j, items }];
      }
      if (method === "POST" && c === "cancel") {
        if (j.status !== "queued" && j.status !== "running") throw new HttpError(409, "conflict", "This job is not running.");
        j.status = "cancelled";
        j.finishedAt = now();
        j.log.push({ at: now(), message: "Cancelled by the owner." });
        log({ actor: OWNER, projectId: j.projectId, action: "job.cancelled", subject: j.id, ref: { type: "job", id: j.id } });
        return [200, { job: j }];
      }
    }

    if (a === "activity" && !b && method === "GET") {
      const projectId = q.get("projectId");
      const limit = Number(q.get("limit")) || 50;
      return [200, { activity: state.activity.filter((x) => !projectId || x.projectId === projectId).slice(0, limit) }];
    }

    throw notFound(`${method} ${url.pathname}`);
  };
}

function readBody(req: IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    let data = "";
    req.on("data", (chunk) => (data += chunk));
    req.on("end", () => {
      if (!data) return resolve(undefined);
      try {
        resolve(JSON.parse(data));
      } catch {
        reject(new HttpError(400, "invalid", "The request body is not valid JSON."));
      }
    });
    req.on("error", reject);
  });
}

export function mockApi(): Plugin {
  const route = createApi(seed(process.env.SHIPYARD_MOCK_EMPTY === "1"));

  const handler: Connect.NextHandleFunction = (req: IncomingMessage, res: ServerResponse, next) => {
    if (!req.url || !req.url.startsWith("/api")) return next();
    const send = (status: number, body: unknown) => {
      res.statusCode = status;
      if (body === undefined) return void res.end();
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify(body));
    };
    void (async () => {
      try {
        if (req.headers.authorization !== `Bearer ${MOCK_TOKEN}`) {
          throw new HttpError(401, "unauthorized", "The owner token is missing or wrong.");
        }
        const body = req.method === "POST" || req.method === "PATCH" || req.method === "DELETE" ? await readBody(req) : undefined;
        const [status, result] = route(req.method ?? "GET", new URL(req.url!, "http://mock"), body);
        send(status, result);
      } catch (e) {
        if (e instanceof HttpError) send(e.status, { error: { code: e.code, message: e.message } });
        else send(500, { error: { code: "invalid", message: e instanceof Error ? e.message : String(e) } });
      }
    })();
  };

  return {
    name: "shipyard-mock-api",
    configureServer(server) {
      server.middlewares.use(handler);
      server.config.logger.info(`\n  Mock API on. Open with ?token=${MOCK_TOKEN}\n`);
    },
    configurePreviewServer(server) {
      server.middlewares.use(handler);
    },
  };
}
