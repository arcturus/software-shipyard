# Build contract

This is the working contract between the parts of the shipyard. The types are in `src/core/types.ts`; this file covers what types cannot: the yard's file layout, the HTTP API, the MCP tools and the configuration.

## Source layout

```
src/core/     types.ts (contract), and the core implementation: createCore()
src/worker/   Worker implementations: claude (Claude Agent SDK), fake (tests)
src/jobs/     Job handlers: relearn-map
src/server/   HTTP server (Hono): /api, /mcp, and the built web app
src/mcp/      MCP tool definitions over ShipyardCore
web/          The web app (Vite + React), its own package.json; builds to web/dist
test/         Vitest tests
```

Entry point: `src/server/main.ts`. It builds the core, the worker and the job handlers, then starts the server.

`createCore` lives in `src/core/index.ts`:

```ts
export function createCore(options: {
  yardPath: string;
  worker: Worker;
  handlers: JobHandler[];
  now?: () => Date;          // for tests
}): Promise<ShipyardCore>;
```

`src/core/index.ts` also re-exports everything from `types.ts`.

## Configuration (environment variables)

| Variable | Default | Meaning |
|---|---|---|
| `SHIPYARD_YARD` | `~/playground/shipyard-yard` | Path of the private yard |
| `SHIPYARD_PORT` | `4780` | HTTP port; the server binds to 127.0.0.1 only |
| `SHIPYARD_WORKER` | `claude` | `claude` or `fake` |

## The yard (private data)

The yard is a git repository. The core creates it (and runs `git init`) if it does not exist. Every change the core makes to tracked files is one git commit whose message names the action and the actor, for example `item.accepted mike/q-20261205-ab12 by human:owner via web`. Commits use `-c user.name=shipyard -c user.email=shipyard@localhost` so they never depend on global git config. Git failures must not lose data: write the files first, then commit.

```
<yard>/
  .gitignore                     # contains: .state/
  .state/                        # not committed
    tokens.json                  # see "Tokens"
    jobs/<jobId>.json            # Job
  activity.jsonl                 # one Activity per line, append-only
  projects/<projectId>/
    project.yaml                 # Project
    policy.yaml                  # Policy
    queue/<itemId>.md            # QueueItem: YAML front matter + markdown body
    memory/<kind>/<entryId>.md   # MemoryEntry: YAML front matter + markdown body
```

- Markdown files: everything except `body` goes in the front matter (between `---` lines, YAML); `body` is the markdown after it.
- Ids: queue items `q-<yyyymmdd>-<6 random base36>`; memory entries are a slug of the title, with `-2`, `-3` added on a clash; jobs `job-<yyyymmdd>-<6 random base36>`.
- Decided queue items stay in `queue/` with their new status.
- Memory files must be pleasant for a person or an agent to read directly.

## Rules the core enforces

1. **Proposing.** `propose` sets `tier` on the item: 3 for policy kinds (`area`, `tier`), otherwise the knowledge area's `tierInEffect` for that kind (`budget` items: 2). If the tier is 1 the item is accepted at once with `mode: "auto"` and the actor `system`.
2. **Deciding (`canDecide`).**
   - A `system` actor can never decide (except the auto rule above).
   - Tier 3: only a `human` via `web`.
   - Tier 2: a `human` via `web`, or an `agent` via `mcp` (recorded as `agent-on-instruction`).
   - Only `pending` items can be decided; otherwise `conflict`.
3. **Accepting.**
   - Memory kinds: write a `MemoryEntry` (using edited title/body if given).
   - `area`: add the area to `policy.codeAreas` with `tierInEffect: 0`. If an area with that id exists, replace its name, paths and description and keep its tiers.
   - `tier`: apply the change. Loosening is only ever applied through an accepted `tier` item. A knowledge tier can never go below (looser than) its `cap`: reject with `invalid`.
   - `drift`, `budget`: no side effect yet beyond the status.
4. **Tightening is automatic.** The core exposes an internal `tighten(projectId, target, reason, actor)` used by jobs later; it applies at once and logs `policy.tightened`. (Not on the public interface yet; export it from `src/core/index.ts`.)
5. **Every mutation** appends to `activity.jsonl` and commits.
6. **Project creation** writes `project.yaml` and a `policy.yaml` with no code areas and `DEFAULT_KNOWLEDGE_AREAS`. Ids must match `^[a-z0-9][a-z0-9-]{1,40}$`; a duplicate is a `conflict`.
7. **Jobs.** `startJob` validates the project and budget (> 0), stores the job as `queued` and runs it in the background in this process. One running job per project at a time (`conflict` otherwise). A handler that throws `BudgetStop` ends as `stopped-budget` and the core proposes a `budget` item. `relearn-map` needs `project.repo.path` to exist (`invalid` otherwise). On process start, jobs left `running` or `queued` are marked `failed` with error "interrupted by restart".

## Tokens

`<yard>/.state/tokens.json`, created on first start, file mode 0600:

```json
{
  "ownerToken": "<random>",
  "agents": [
    { "id": "local-agent", "token": "<random>", "manage": true, "projects": "*" }
  ]
}
```

- The owner token authenticates the web API and maps to `{ kind: "human", id: "owner", via: "web" }`.
- An agent token authenticates `/mcp` only and maps to `{ kind: "agent", id: <id>, via: "mcp" }`. `manage: false` hides the management tools; `projects` is `"*"` or a list of project ids the agent may see.
- An agent token is never accepted on `/api`, and the owner token is never accepted on `/mcp`.
- On start the server prints the web URL with the owner token (`http://127.0.0.1:4780/?token=...`) and the MCP URL with the command to add it to Claude Code.

This separates agents from the owner by access on a hosted setup. On a single-user machine an agent with shell access as the same OS user could read the token file; that limit is accepted for the first version and recorded in the spec.

## HTTP API

All routes under `/api` need `Authorization: Bearer <ownerToken>`. JSON in and out. Errors: `{ "error": { "code": "<ErrorCode>", "message": "..." } }` with status 400 (`invalid`), 401 (`unauthorized`), 403 (`forbidden`), 404 (`not_found`), 409 (`conflict`).

| Method and path | Body | Returns |
|---|---|---|
| `GET /api/me` | | `{ actor: Actor }` |
| `GET /api/projects` | | `{ projects: Project[] }` |
| `POST /api/projects` | `CreateProjectInput` | `{ project: Project }` (201) |
| `GET /api/projects/:id` | | `{ project: Project, policy: Policy, counts: { pending: number, memory: number } }` |
| `GET /api/queue?status=&projectId=&kind=` | | `{ items: QueueItem[] }` |
| `GET /api/projects/:id/queue/:itemId` | | `{ item: QueueItem, permission: Permission }` |
| `POST /api/projects/:id/queue/:itemId/decision` | `DecideInput` | `{ item: QueueItem }` |
| `GET /api/projects/:id/memory?kind=&areaId=&q=` | | `{ entries: MemoryEntry[] }` |
| `GET /api/projects/:id/memory/:kind/:entryId` | | `{ entry: MemoryEntry }` |
| `GET /api/jobs?projectId=` | | `{ jobs: Job[] }` |
| `POST /api/projects/:id/jobs` | `{ type: JobType, budgetUsd: number }` | `{ job: Job }` (202) |
| `GET /api/jobs/:jobId` | | `{ job: Job }` |
| `POST /api/jobs/:jobId/cancel` | | `{ job: Job }` |
| `GET /api/activity?projectId=&limit=` | | `{ activity: Activity[] }` |

The server also serves `web/dist` at `/` (falling back to `index.html` for unknown non-API paths) when that folder exists.

## MCP

Streamable HTTP at `/mcp`, authenticated with an agent token (`Authorization: Bearer <agentToken>`). Stateless mode is fine. Tools (all return JSON as text):

Management (need `manage: true`):
- `list_projects`
- `get_project` `{ projectId }` — project, policy and counts
- `create_project` — `CreateProjectInput`
- `start_job` `{ projectId, type, budgetUsd }`
- `get_job` `{ jobId }`, `list_jobs` `{ projectId? }`
- `list_queue` `{ projectId?, status?, kind? }` — each item includes whether this agent may decide it
- `get_queue_item` `{ projectId, itemId }`
- `decide_queue_item` `{ projectId, itemId, decision, note? }` — the description must say: only call this when the owner has told you to decide this specific item; policy items can only be decided in the web app.
- `list_activity` `{ projectId?, limit? }`

Memory (any agent token, limited to its projects):
- `list_memory` `{ projectId, kind?, areaId? }`
- `read_memory` `{ projectId, kind, entryId }`
- `search_memory` `{ projectId, query }`
- `get_area_tier` `{ projectId, path }` — the code area a repo path falls in and its tier in effect
- `propose` `{ projectId, kind, title, body, areaId?, evidence? }` — submit something learned; memory kinds and `drift` only

## The relearn-map job

Input: a project with a local checkout. It asks the worker (read-only, in the checkout) to explore the repository and return:

```ts
{
  areas: Array<{
    id: string;            // slug
    name: string;
    paths: string[];       // repo-relative paths or globs
    description: string;   // one or two sentences
    systemMap: string;     // markdown: what this area is, how it fits, key entry points, external services
    evidence: string[];    // files that support it
  }>;
  overview: string;        // markdown: the system as a whole
}
```

It then proposes one `area` item and one `system-map` item per area (with `areaId`), plus one `system-map` item for the overview. Aim for 6 to 15 areas; an area is a part of the product a person would name (billing, auth, admin interface), not a folder for its own sake. The anchor is the checkout's `HEAD` commit and today's date. It skips an area whose id already has a pending or accepted `area` item, so the job can be run again.
