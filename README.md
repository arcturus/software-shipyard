# Software Shipyard

A Software Shipyard is how a team builds, runs and keeps improving its products over their whole lives, with agents doing much of the work and a shared memory so people still understand what they own.

This repository is the kit: the software and the formats. Project data lives in a separate private folder, the yard.

- [`docs/spec.md`](docs/spec.md): what the shipyard is and how it is meant to work.
- [`docs/contract.md`](docs/contract.md): the yard's file layout, the HTTP API, the MCP tools and the configuration.
- [`src/core/types.ts`](src/core/types.ts): the shared types every part is written against.

## Run it

Requires Node 22 or later and a working Claude Code login (the worker uses the Claude Agent SDK).

```bash
npm install
npm --prefix web install
npm run web:build
npm start
```

On start it prints:

- the web app's address, which carries your owner token;
- the MCP endpoint, with the command to add it to Claude Code.

| Variable | Default | Meaning |
|---|---|---|
| `SHIPYARD_YARD` | `~/playground/shipyard-yard` | Where the private yard lives |
| `SHIPYARD_CHECKOUTS` | `~/playground/shipyard-checkouts` | Where the shipyard clones a project that has a remote and no checkout path, as `<folder>/<id>`. Must be outside the yard |
| `SHIPYARD_PORT` | `4780` | Port |
| `SHIPYARD_HOST` | `127.0.0.1` | Address to listen on. `0.0.0.0` makes it reachable from the network, over plain HTTP with only the tokens as protection |
| `SHIPYARD_YARD_PUSH` | on | If the yard has an `origin` remote, it is pushed after each commit as a backup. `off` disables this |
| `SHIPYARD_GITHUB_WRITE` | `on` | `off` stops the shipyard from writing anything to GitHub; changes are then merged locally |
| `SHIPYARD_WORKER` | `claude` | `claude`, or `fake` to try it without spending anything |
| `SHIPYARD_MODEL` | the Claude Code default | Model the worker uses |

## What works today

- Registering a project, from the web app or from an agent through MCP, and editing it afterwards (owner only). A project given a remote and no checkout path is cloned first (full clone; a GitHub remote over SSH, then HTTPS, with your existing keys or `gh` credentials); registering waits for the clone, and a failed clone registers nothing.
- Updating a checkout: "Take to main branch" on the project's edit page, or the MCP tool `update_checkout`, fetches and fast-forwards the checkout to the remote tip of its default branch. It is refused while a job of the project runs or a build worktree exists. Only the owner, in the web app, can discard local changes (reset to the remote tip and delete untracked files).
- Relearn, map pass: a read-only agent explores a checkout and proposes code areas and a system map entry for each.
- Relearn, policy pass: proposes a tier for each confirmed area, with evidence from the code and the git history.
- Intake: open issues from a project's GitHub signals become work items, unless they carry an excluded label (`human-needed` by default). Intake itself only reads issues. The pull request for a work item that came from an issue in the same repository says `Closes #<number>`, so a merged pull request closes its source issue. It needs the `gh` CLI, logged in.
- Shape: an agent drafts a spec for a work item, with acceptance criteria, the areas it touches and their tiers, open questions and the memory it relied on. Only the owner can accept a spec.
- The review queue: accept, edit or reject each proposal. Accepted items become memory files, policy changes or specs in the yard, one git commit per action.
- The autonomy rules for knowledge: tier 3 items can only be decided in the web app, tier 2 items also by an agent on instruction, tightening is automatic and loosening needs the owner.
- Build: with the project in act mode, an agent implements a ready work item on its own branch, in a separate git worktree. It can only read and write files there: no shell, no git, no network. If the owner turns on the project's sandbox, build and revise agents also get a shell whose commands run in a sandbox (bubblewrap and socat on Linux, installed by the owner: `sudo apt install bubblewrap socat ripgrep`): writes only in the worktree and `/tmp`, the rest of the home folder hidden, no secrets in the environment, and only the hosts the owner lists. The owner can also set secrets for a project (Edit project, Secrets; at most 20, values of 8 to 8192 characters): only these sandboxed commands of build and revise jobs get them, never shaping, review or chat agents, nor the setup and check commands. Values are kept in `.state/secrets.json` (mode 0600, never committed) and never shown again; the shipyard hides a value in job logs, transcripts and the change's text as `[secret NAME]`, and stops a build whose commits contain one. Only exact values are caught, not encoded ones or pictures, and a command can send a value to any allowed host, so use test accounts and keys with a spending limit. The shipyard commits its work, runs the project's check commands, and checks every changed path against the policy.
- The review pipeline: every built change goes through granular tasks that chain automatically: build, open a pull request, review by a second agent, revise and review again (at most three rounds), then merge. The reviewer does not see the builder's account, and the shipyard, not the reviewer, decides whether a review passed. One budget covers the whole change.
- The tiers for code: tier 0 paths cannot be written; a tier 1 change merges once its checks, the agent review and the checks GitHub runs on its pull request pass; tier 2 needs the owner, in the web app or through an agent on instruction; tier 3, and any path in no area, needs the owner in the web app. A change that still fails review after three rounds goes to the owner whatever its tier.
- GitHub: for a project with a GitHub repository the shipyard pushes `shipyard/...` branches, opens pull requests, comments on them with each review, and merges them when the policy or the owner allows. Pull requests merged or closed on GitHub are noticed by "Check GitHub". Without a GitHub repository the same chain runs and merges locally.
- A spending cap on every job that uses an agent.
- Flow metrics: the project page's Metrics tab (`GET /api/projects/:id/metrics?days=7|30|90|all`) shows, for work merged or dropped in the period, time to merge, time waiting for a person, the untouched share, decisions and rounds per change, cost per merged change and spend on dropped work, why changes waited, send-backs and a weekly table. Each number is defined in [`docs/contract.md`](docs/contract.md#flow-metrics).
- Scheduled intake: the owner can have the shipyard run "Check GitHub" by itself every N minutes (at least 5), per project. Each project's check falls at its own fixed minute inside the interval, and a check that finds the project busy is skipped.
- A backup of the yard: if it has an `origin` remote, it is pushed after each commit.

Not built yet: learning after a merge, depth passes, the drift report, live signals (webhooks, and sources other than GitHub) and scheduling of any job other than intake.

Known limits:

- The check commands run code an agent wrote, on this machine and with your rights, before you have reviewed it. Only the owner can set them.
- An agent running as the same operating-system user can read the owner's token.

## Develop

```bash
npm test            # unit tests; no agent calls
npm run typecheck
npm run dev         # server with reload
npm run web:dev     # web app with reload, proxying /api to the server
```

`SHIPYARD_SMOKE=1 npm test` also runs one small real agent call (a few cents).

`SHIPYARD_SANDBOX_SMOKE=1 npx vitest run test/worker.test.ts` runs real commands in the real sandbox through the agent, including this repository's type check and tests (a few real agent calls; needs bubblewrap and socat).
