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
| `SHIPYARD_PORT` | `4780` | Port |
| `SHIPYARD_HOST` | `127.0.0.1` | Address to listen on. `0.0.0.0` makes it reachable from the network, over plain HTTP with only the tokens as protection |
| `SHIPYARD_YARD_PUSH` | on | If the yard has an `origin` remote, it is pushed after each commit as a backup. `off` disables this |
| `SHIPYARD_WORKER` | `claude` | `claude`, or `fake` to try it without spending anything |
| `SHIPYARD_MODEL` | the Claude Code default | Model the worker uses |

## What works today

- Registering a project, from the web app or from an agent through MCP, and editing it afterwards (owner only).
- Relearn, map pass: a read-only agent explores a checkout and proposes code areas and a system map entry for each.
- Relearn, policy pass: proposes a tier for each confirmed area, with evidence from the code and the git history.
- Intake: open issues from a project's GitHub signals become work items, unless they carry an excluded label (`human-needed` by default). The shipyard never writes to GitHub. It needs the `gh` CLI, logged in.
- Shape: an agent drafts a spec for a work item, with acceptance criteria, the areas it touches and their tiers, open questions and the memory it relied on. Only the owner can accept a spec.
- The review queue: accept, edit or reject each proposal. Accepted items become memory files, policy changes or specs in the yard, one git commit per action.
- The autonomy rules for knowledge: tier 3 items can only be decided in the web app, tier 2 items also by an agent on instruction, tightening is automatic and loosening needs the owner.
- A spending cap on every job that uses an agent.

Not built yet: agents building a work item under the tiers, learning after a merge, depth passes, the drift report, and live signals.

## Develop

```bash
npm test            # unit tests; no agent calls
npm run typecheck
npm run dev         # server with reload
npm run web:dev     # web app with reload, proxying /api to the server
```

`SHIPYARD_SMOKE=1 npm test` also runs one small real agent call (a few cents).
