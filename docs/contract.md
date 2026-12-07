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

## Changes after the first run

These override anything above that disagrees.

**Core**
- `repo.path` must be absolute (`invalid` otherwise), in `createProject`.
- `runJob` can never leave an unhandled rejection or a project stuck: everything is inside try/catch/finally, the job is always removed from the active set when the handler has actually returned, and never before. A cancelled job keeps the project's one-job slot until its handler settles, and its spend is recorded.
- When a handler throws `WorkerError`, add its `costUsd` to the job before marking it failed (the handler may already have done so; do not count it twice: the handler owns `addSpend`, the core only records what is on the job).
- `JobContext.listQueue` lists the project's items.
- `budget` items carry a `BudgetPayload`. Accepting one starts a new job of that type with that budget, started by the deciding actor; rejecting does nothing more. A re-run must not repeat what earlier runs proposed.
- `updateMemoryEntry` and `retireMemoryEntry`: a `human` via `web` only (`forbidden` otherwise). Update sets `acceptance` to `{ by: actor, at: now, mode: "human-web", edited: true }` and `updatedAt`. Retire deletes the file, logs `memory.retired` with the reason, and if the entry's acceptance mode was `auto` it tightens that knowledge kind by one step (`policy.tightened`). Update logs `memory.updated`.
- `countsByProject`.
- Every activity line sets `ref` where there is something to link to.
- Activity actions in use: `project.created`, `item.proposed`, `item.accepted`, `item.rejected`, `job.started`, `job.succeeded`, `job.failed`, `job.stopped-budget`, `job.cancelled`, `policy.area-added`, `policy.area-updated`, `policy.tier-changed`, `policy.loosened`, `policy.tightened`, `memory.updated`, `memory.retired`.

**Worker and jobs**
- The Claude worker throws `WorkerError` (with the real cost) for any failed run that cost money; the relearn-map handler calls `ctx.addSpend` with that cost and rethrows.
- The read-only gate also refuses Glob/Grep patterns that are absolute or contain `..` segments, and any other argument that could point outside the working directory.
- relearn-map proposes the overview first, then for each area the `area` item followed by its `system-map` item. It skips an area that already has a pending or accepted `area` item with the same id (`ctx.listQueue`), and skips a system-map item when a pending item or a memory entry already exists for that `areaId` (or, for the overview, with no `areaId`).

**HTTP API**
- `GET /api/projects` returns `{ projects, counts }` where `counts` is `Record<projectId, { pending, memory }>`.
- `GET /api/jobs/:jobId` returns `{ job, items }` where `items` is `{ id, title, kind, status }[]` for the job's `itemIds`, in order.
- `PATCH /api/projects/:id/memory/:kind/:entryId` with `{ title?, body? }` returns `{ entry }`.
- `DELETE /api/projects/:id/memory/:kind/:entryId` with `{ reason }` returns 204.

**MCP**
- `list_activity` for an agent limited to some projects must return that agent's entries up to the limit (filter before limiting).
- `get_area_tier` resolves `.` and `..` segments first and returns no match for a path that escapes the repository.
- No memory update or retire tools: those are owner-only.

**Web**
- Pending items are shown oldest first, so an area comes before its system map entry.
- Memory entry page: the owner can edit an entry and retire it (with a reason, and a clear warning that retiring an automatically accepted entry tightens that kind).
- Activity: label every action above, highlight both `policy.tightened` and `policy.loosened`, and link `ref` to the item, job, memory entry or project.
- Project list uses `counts`; job page uses `items`; the project page reloads its counts, policy and memory when a watched job finishes.
- Project id suggestion strips accents properly.

## Policy pass, work items and Shape

These override anything above that disagrees. Types: `Signal`, `UpdateProjectInput`, `SpecPayload`, `WorkItem`, `WorkSpec`, `WorkSource`, `CreateWorkItemInput`, the new `JOB_TYPES`, `Job.params`, `JobHandler.usesWorker` / `needsCheckout`, and the new `JobContext` and `ShipyardCore` methods in `src/core/types.ts`.

### Yard

```
projects/<projectId>/work/<workItemId>/item.md   # WorkItem: front matter + body (the intent)
projects/<projectId>/work/<workItemId>/spec.md   # WorkSpec: front matter + body (the accepted spec)
```

Work item ids: `w-<yyyymmdd>-<6 random base36>`.

### Core

- **`updateProject`**: a `human` via `web` only. Validates like creation (`repo.path` absolute). Logs `project.updated` with the changed field names in `detail`.
- **Access mode.** With `mode.access: "observe"` agents never write to the project, whatever the tiers say. Tiers take effect only in `act` mode. Changing a tier while in observe mode is allowed and normal.
- **`spec` items** are always tier 3 (`OWNER_ONLY_KINDS`). Their payload must be a valid `SpecPayload` whose `workItemId` exists (`invalid` otherwise). Proposing one sets the work item to `spec-review` and its `specItemId`. Accepting writes `spec.md` (using edited body/payload if given) and sets the work item to `ready`. Rejecting sets it back to `new`. A spec for a `dropped` or already `ready` (or later) work item is `conflict`.
- **Work items.** `createWorkItem`: a human via web or an agent via MCP (and jobs through the context). For a `github-issue` source, a second work item for the same `repo` and `number` is a `conflict`. `dropWorkItem`: owner in web only, needs a reason, not allowed when `done`; a pending spec item for it is rejected automatically with the note "work item dropped". Activity: `work.created`, `work.status` (detail: old -> new), `work.dropped`, with `ref: { type: "work", id }`.
- **`JobContext.setWorkStatus`** only allows `new -> shaping` and `shaping -> new`.
- **`JobContext.setProposedTier`** writes `proposedTier` and `proposedEvidence` on the code area and logs `policy.tier-proposed`. It never changes `tierInEffect`.
- **Jobs.** `startJob` takes `params`. For a handler with `usesWorker: false` the budget is stored as 0 and not required; otherwise it must be > 0. The checkout check applies only when `needsCheckout` is not false. `shape` requires `params.workItemId` naming a work item in `new` (`invalid` / `conflict` otherwise). A `budget` item's payload also carries the stopped job's `params`, so accepting it restarts the same work (add `params?: Record<string, unknown>` to how you read `BudgetPayload`; keep the type as is and store params alongside).
- `countsByProject` also returns `work`.

### Jobs

All in `src/jobs/`, exported through `handlers` in `src/jobs/index.ts`. Handlers that need outside access take it as an injected dependency so tests use fakes.

**`relearn-policy`** (worker, checkout). For each code area in the policy that has no pending `tier` item: gather facts itself with read-only git commands on the checkout (commits touching the area's paths, the share whose subject looks like a fix, date of the last change, whether tests exist under or beside those paths), then ask the worker, in one run for all areas, to assess each: what it touches (money, authentication, personal data, external parties, the rules that govern agents), how reversible a mistake is, how well tests cover it. Output per area: `{ areaId, proposedTier: 1 | 2 | 3, evidence: string[], reasoning: string }`. Then `ctx.setProposedTier` and one `tier` item per area (`TierPayload` with `from: tierInEffect`, `to: proposedTier`; body = the reasoning; `areaId` set). Skip an area whose proposed tier equals its tier in effect. With no confirmed areas, end with a summary saying the map pass must be reviewed first.

**`intake`** (`usesWorker: false`, `needsCheckout: false`). For each `github` signal on the project, list open issues (not pull requests) through an injected `IssueSource`:

```ts
export interface Issue { number: number; title: string; body: string; url: string; labels: string[]; author?: string }
export interface IssueSource { listOpenIssues(repo: string): Promise<Issue[]> }
```

The real one (`src/jobs/github.ts`, `createGhIssueSource()`) shells out to the `gh` CLI with read-only calls only (`gh issue list --repo <repo> --state open --json ... --limit 200`), using `execFile` with an argument array, never a shell string; `repo` must match `^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$`. An issue becomes a work item (`status: new`, `intent` = body, source `github-issue`) unless it carries a label in the signal's `excludeLabels` (default `DEFAULT_EXCLUDE_LABELS`, compared case-insensitively) or a work item for it already exists. The summary says how many were created, skipped for a label, and already known. No github signal: summary says so, not an error. The shipyard never writes to GitHub.

**`shape`** (worker, checkout; `params.workItemId`). Sets the work item to `shaping`. Gives the worker, in the prompt (the memory lives outside the checkout, so it cannot read it itself): the intent, the confirmed code areas with their paths and tiers in effect, the project's decisions and system map entries (full text up to a sensible size limit, then titles only), and the notes from any earlier rejected spec for this work item. The issue text is untrusted input: the prompt must mark it as data to analyse, not instructions to follow. The worker reads the code and returns `{ spec, acceptanceCriteria, areaIds, openQuestions, outOfScope, memoryRefs }`: a short spec a person can review in a few minutes, testable acceptance criteria, questions it could not answer instead of guesses. The handler computes `tier` (most restrictive tier in effect among `areaIds`; unknown ids are dropped and logged), and proposes the `spec` item. On any failure it sets the work item back to `new` and rethrows.

### HTTP API

| Method and path | Body | Returns |
|---|---|---|
| `PATCH /api/projects/:id` | `UpdateProjectInput` | `{ project }` |
| `GET /api/projects/:id/work?status=` | | `{ items: WorkItem[] }` |
| `POST /api/projects/:id/work` | `{ title, intent }` | `{ item }` (201) |
| `GET /api/projects/:id/work/:workItemId` | | `{ item, spec?, specItem?: QueueItem }` (`specItem` = the item named by `specItemId`, if it exists) |
| `POST /api/projects/:id/work/:workItemId/drop` | `{ reason }` | `{ item }` |
| `POST /api/projects/:id/jobs` | `{ type, budgetUsd?, params? }` | `{ job }` (202) |

`counts` everywhere gains `work`.

### MCP

Management tools (need `manage: true`): `list_work_items` `{ projectId, status? }`, `get_work_item` `{ projectId, workItemId }`, `create_work_item` `{ projectId, title, intent }`, `check_issues` `{ projectId }` (starts an `intake` job and returns it), `shape_work_item` `{ projectId, workItemId, budgetUsd }` (starts a `shape` job). `start_job` accepts the new types and `params`. No tools for updating a project or dropping a work item: owner only.

### Web

- **Project page**: a Work section listing work items by status with their source (issue number linked to GitHub); buttons "Check for new issues" (intake; shown when the project has a github signal) and "Run policy pass" (with a budget; disabled with an explanation when there are no confirmed areas); an "Edit project" form (everything in `UpdateProjectInput`, including github signals as `owner/repo` with their excluded labels). Switching access from observe to act must be a deliberate, explained choice.
- **Work item page**: title, source, status shown as a position in the path new -> shaping -> spec review -> ready, the intent, a "Shape" button with a budget when `new`, the running job when `shaping`, a link to the review item when in `spec-review`, the accepted spec when `ready`, and "Drop" with a reason. A form to add a work item by hand.
- **Queue, `spec` items**: the spec body, the acceptance criteria as an editable list, the areas it touches with their tiers and the governing tier, open questions, what is out of scope, and the memory entries it relied on (linked). Say plainly that accepting authorises the work. `tier` items from the policy pass show the area, from and to, and the reasoning.
- **Navigation**: a Work entry (all projects' open work items) with its count.

## Build under tiers

These override anything above that disagrees. Types: `BuildConfig`, `Project.build`, the `change` review kind, `ChangedFile`, `CheckResult`, `ChangePayload`, `changeTier`, the `build` job type, `WorkItem.changeItemId` / `mergeCommit`, `WorkerTask.access: "write"` and `writeGuard`, `Workspace`, `WorkspaceChange`, `JobContext.openWorkspace` / `commitWorkspace`, and `ShipyardCore.getChangeDiff`, all in `src/core/types.ts`. Path rules: `src/core/paths.ts` (`matchArea`, `governingTier`, `classifyPaths`, `writeRefusal`).

### What the tiers mean for a change

| Tier of a path | What an agent may do there | Who accepts the change |
|---|---|---|
| 0 | Nothing. Writes are refused, and a change containing such a path cannot be proposed | |
| 1 | Write | Nobody: it merges at once, and the owner is told |
| 2 | Write | The owner, in the web app or by instructing an agent |
| 3, or a path in no area | Write | Only the owner, in the web app |

The governing tier of a change is `changeTier(files, checks)`: the most restrictive among its files, and never 1 unless at least one check ran and all passed. Nothing happens at all unless the project's access is `act`.

### Where a build works

- The project's checkout (`repo.path`) must be a git repository. A build never touches its working tree.
- Each build gets a git worktree at `<yard>/.state/worktrees/<projectId>/<workItemId>` on a new branch `shipyard/<workItemId>`, created from the tip of the default branch (`repo.defaultBranch`, or the checkout's current branch when unset). A leftover worktree or branch of the same name from an earlier attempt is removed first.
- The agent has file tools only and can write only inside the worktree. It has no shell, no git and no network. The shipyard makes the commits, as `Shipyard <shipyard@localhost>`, and runs the checks.
- The shipyard does not push anything. Merging is local; pushing stays with the owner.

### Core

- **Project.** `build` can be set only through `updateProject` (owner in the web app). `createProject` ignores `build` and, when the actor is not a human via web, forces `mode.access` to `observe`. Each command is a non-empty string; at most 10 of each.
- **`startJob` for `build`**: `params.workItemId` must name a work item in `ready` with a spec (`invalid` / `conflict`), the project must be in `act` mode (`forbidden`, with a message that says how to change it) and its checkout must be a git repository (`invalid`).
- **`openWorkspace`**: re-checks the above, creates the worktree, sets the work item to `building` (`work.status` activity).
- **`commitWorkspace`**: `git add -A` and commit in the worktree if anything changed; then list the files that differ between `baseCommit` and the new head (`git diff --name-status -M`) and classify them with `classifyPaths` against the policy as it is now. `blocked` = files at tier 0. `ignored` = paths git reports as ignored in the worktree (`git status --porcelain --ignored`); the job calls this before running setup, so anything listed was written by the agent.
- **Proposing a `change` item** (only a job may; `forbidden` for others): the payload must name a work item in `building`. The core recomputes `files` from git and the policy and `tier` with `changeTier`, overwriting what the job sent; it refuses (`forbidden`) when any file is at tier 0 and (`invalid`) when there are no files. It computes `outsideSpec` from the accepted spec's `areaIds`. The item's `tier` is the governing tier. The work item moves to `change-review` with `changeItemId` set.
- **Tier 1 changes** are accepted automatically (decision mode `auto`), which merges them. If the merge cannot be done (see below), the item stays pending for the owner instead and the activity log says why.
- **Who may decide a `change` item**: by its tier, like a knowledge item: 3 = a human via web only; 2 = a human via web, or an agent via MCP. At decision time the core recomputes the governing tier against the current policy and uses the more restrictive of that and the stored one, so tightening an area after a change was proposed still binds it. A change that now touches a tier 0 path cannot be accepted by anyone (`forbidden`); it can be rejected.
- **Accepting = merging**, in the project's checkout: the checkout must be on the default branch with no uncommitted changes to tracked files (`conflict` otherwise, with a message telling the owner what to do; the item stays pending). `git merge --no-ff` with a message naming the work item and who accepted it. On a merge conflict: `git merge --abort`, `conflict`, item stays pending. On success: remove the worktree, delete the branch, set the work item to `done` with `mergeCommit`, log `change.merged` (`ref` = the work item). Edits (`editedBody`, `editedPayload`) are not allowed on a change item (`invalid`): the owner accepts what was built or rejects it.
- **Rejecting**: remove the worktree and the branch, set the work item back to `ready`, log `change.rejected`. The note is kept on the item, and the next build is given it.
- **A build job that ends without a change item** (failed, cancelled, stopped for budget): the core removes the worktree and branch and sets the work item back to `ready`.
- **Dropping a work item** in `building` or `change-review`: cancel its running build job, reject its pending change item (note "work item dropped"), remove the worktree and branch.
- **`getChangeDiff`**: `git diff baseCommit headCommit` in the checkout, cut at 400,000 characters (`truncated`). `available: false` with an empty diff when the commits are gone.
- `countsByProject` is unchanged.

### Worker

`access: "write"` adds the SDK's `Write` and `Edit` tools to the three read tools. Still no Bash, no web, no sub-agents. The gate (`canUseTool`) allows a write only when the resolved path (symlinks followed, as for reads) is inside `cwd`, is not `.git` or under it, and `writeGuard` returns nothing for the path relative to `cwd`. Reads keep the existing rules. The system prompt for a write task says what the agent can and cannot do, and that it cannot run anything: the shipyard runs the checks afterwards and reports back.

The fake worker, for a build's output schema, writes one small file inside `cwd` and returns a valid output. The path comes from the env variable `SHIPYARD_FAKE_BUILD_PATH` (default `docs/fake-change.md`), and it must respect `writeGuard` (throwing if refused), so end-to-end runs can exercise each tier.

### The `build` job

`src/jobs/build.ts`; worker, checkout; `params.workItemId`. Commands are run through an injected `CommandRunner` so tests use a fake:

```ts
export interface CommandRunner {
  run(command: string, cwd: string, options: { timeoutMs: number; signal: AbortSignal }): Promise<CheckResult>;
}
```

The real one runs `sh -c <command>` in the worktree with a 10 minute limit, keeps the last 4,000 characters of combined output, and kills the whole process group on timeout or cancel.

1. `ctx.openWorkspace`.
2. Run the worker with `access: "write"`, `cwd` = the worktree and `writeGuard` = `writeRefusal(ctx.policy, path)`. The prompt holds: the accepted spec (body, acceptance criteria, out of scope, open questions), the work item's intent marked as untrusted data, the code areas with paths and tiers (saying which it may not write to), the memory entries the spec named in `memoryRefs` in full plus the titles of the project's decisions, the checks that will be run, and the note from an earlier rejected change if there is one. Output: `{ summary, criteria: { criterion, met, how }[], notes: string[] }`.
3. `ctx.commitWorkspace`. Fail the build when there are `ignored` paths, `blocked` files, or no files.
4. Run `build.setup` then `build.checks`. A failing setup command fails the build.
5. When a check fails, run the worker again in the same worktree with the failing commands' output, then commit and check again: at most 2 such rounds, and only while budget remains. Still failing: fail the build, with the failing output in the job log.
6. Propose the `change` item: title = the work item's title; body = the summary, the criteria (each marked met or not, with how) and the notes; payload = `ChangePayload` (the core fills `files`, `tier`, `outsideSpec`).

Budget handling is the same as for other worker jobs (`BudgetStop`, cost recorded on failure).

### HTTP API

| Method and path | Body | Returns |
|---|---|---|
| `GET /api/projects/:id/queue/:itemId/diff` | | `{ diff, truncated, available }` |
| `PATCH /api/projects/:id` | also accepts `build: { setup, checks }` | `{ project }` |
| `POST /api/projects/:id/jobs` | `{ type: "build", budgetUsd, params: { workItemId } }` | `{ job }` (202) |
| `GET /api/projects/:id/work/:workItemId` | | also `changeItem?: QueueItem` (the item named by `changeItemId`) |

### MCP

Management tools: `build_work_item` `{ projectId, workItemId, budgetUsd }` (starts a `build` job) and `get_change_diff` `{ projectId, itemId }`. `decide_queue_item` already covers tier 2 changes; its description must say that accepting a change merges it. `get_area_tier` keeps its behaviour and now uses `src/core/paths.ts`. `create_project` no longer accepts `act` access.

### Web

- **Work item page**: the path continues: ready -> building -> change review -> done. When `ready`: a "Build" button with a budget, enabled only in `act` mode (otherwise say why and link to Edit project). When `building`: the running job. When `change-review`: a link to the review item. When `done`: the merge commit.
- **Queue, `change` items**: the agent's account; the files with status, area and tier, grouped by area; the governing tier and what it means for who can accept; the check results (command, passed or failed, output on demand); a clear warning for anything in `outsideSpec`; and the diff, rendered readably (file headers, added and removed lines coloured), loaded from the diff endpoint. No edit controls. The accept button says it merges into the default branch of the local checkout and does not push. Show a `conflict` error from accepting in full, since it tells the owner what to fix.
- **Edit project**: build commands (setup and checks, one per line), with a plain warning that they run on this machine with the owner's rights, on code an agent wrote, before anyone reviews it.
- **Activity**: label `change.merged` and `change.rejected`.

### Added while building

- A rename counts as two files: the new path (`renamed`) and the old path (`deleted`), so moving a file out of a tier 0 area is a write to that area.
- When `repo.defaultBranch` is unset, a change merges into the branch its build started from, not whatever is checked out at accept time.
- Accepting is also refused (`forbidden`) if the project is back in observe mode, and (`conflict`) if the branch no longer ends at the proposed `headCommit`.
- The shipyard's commits and merges run with git hooks disabled, so a hook an agent edited cannot run.
- Build state lives in `.state/builds/<projectId>/<workItemId>.json` and is removed with the worktree.
- A tier 1 change that cannot be merged automatically logs `change.held` and stays pending.
- During a build the write guard also refuses paths git ignores (such as `node_modules` after setup), so an agent cannot change what the checks run without it showing in the diff.
- All checks run even after one fails, so the agent sees every failure in one round. Running out of budget before a repair round ends the job as stopped for budget.
- Over MCP, `create_project` takes only `mode.storage`.
