<div align="center">

<img src="docs/logo.svg" alt="Software Shipyard logo" width="96" height="96">

# Software Shipyard

**Build, run and keep improving your products with agents, under rules that say who decides what. Give autonomy, limiting the blast radius of the changes.**

[![CI](https://github.com/arcturus/software-shipyard/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/arcturus/software-shipyard/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
![Node 22 or later](https://img.shields.io/badge/node-%E2%89%A522-brightgreen.svg)

[Quick start](#quick-start) · [How it works](#how-it-works) · [Features](#features) · [Your first project](#your-first-project) · [Platforms](#platforms) · [Documentation](#documentation)

</div>

A software factory produces code, and producing code is no longer the hard part. Software in use has to be run, repaired and changed for years, by people who still understand what they own.

Shipyard takes a piece of work from a GitHub issue to a merged pull request with Claude agents. Around that pipeline sits a harness that says what an agent may do alone and what needs a person. Three things set it apart from a plain pipeline:

- **A collective memory.** Every stage reads from it and writes to it, so knowledge lasts longer than a conversation.
- **An autonomy policy.** Each area of the code has a tier that says whether an agent may merge alone, must propose, or must leave the decision to a person.
- **One accountable owner.** Every project has a named human who answers for it.

![A change waiting for the owner in the review queue: the files changed, the code areas and tier that govern it, the checks that passed and the agent review.](docs/images/first-project/09-change-review.png)

> [!NOTE]
> This is a proof of concept, and an extremely opinionated one about how to build a software factory. It runs on one machine as one Node process, uses Claude as its only agent, takes work only from GitHub issues, and notifies you only in the web app. It is not a hosted service and not a team tool yet.

## Quick start

You need [Node.js](https://nodejs.org) 22 or later, a working [Claude Code](https://claude.com/claude-code) login, and the [GitHub CLI](https://cli.github.com) (`gh`), logged in. For the sandbox on Linux, also `sudo apt install bubblewrap socat ripgrep`. [`docs/platforms.md`](docs/platforms.md) has the full list.

```bash
npm install
npm --prefix web install
npm run web:build
npm start
```

On start the server prints the web app's address, which carries your owner token, and the MCP endpoint for agents. Open the address. The server then checks its own setup (the tools, the logins, the sandbox) and says what to run for anything missing; the **Setup** page shows the same list.

> [!TIP]
> Set `SHIPYARD_WORKER=fake` to try the whole flow without spending anything on agents.

To update: `git pull`, then `npm run update`, then restart. [`docs/configuration.md`](docs/configuration.md) covers the setup check, updating and every setting.

> [!NOTE]
> You will see a budget in dollars on every job. With a Claude subscription login nothing is billed per job: the budget is a cap that stops an agent from looping on a task, and the figures show what the same work would cost through Anthropic's API. If you set `ANTHROPIC_API_KEY` instead, the figures are real spending.

## How it works

### From an issue to a merge

```mermaid
flowchart TD
  I[GitHub issue] --> S["Shape<br/>draft a spec, ask open questions"]
  S --> A{"Spec accepted<br/>by the owner, or automatically<br/>when it stays in tier 1 areas"}
  A --> B["Build on a branch<br/>project checks, screenshots"]
  B --> P[Pull request]
  P --> R["Review<br/>by a second agent"]
  R -- findings --> V[Revise]
  V --> R
  R -- passed --> T{"Tier of the change<br/>areas touched, plus the rules that raise it"}
  T -- tier 1 --> C[Checks on GitHub]
  C -- failed --> V
  C -- passed --> G[Merge]
  T -- "tier 2 or 3" --> O[Owner decides]
  R -- "three rounds used up" --> O
  C -- "three rounds used up" --> O
  O -- accept --> G
  O -- "reject, with a note" --> B
```

Every agent in this path reads the project's memory. How much the shipyard does alone depends on the blast radius of the change: the tiers of the code areas it touches. A change that touches a tier 0 path is refused: nobody can accept it.

### Learning from what was merged

```mermaid
flowchart LR
  G[Merged change] --> L["Learn<br/>from what the owner said"]
  G -- "issue labelled bug or incident" --> N[Bug count per area]
  G -- "issue labelled incident" --> W["Incident review<br/>five whys, the owner validates"]
  RL["Relearn<br/>an existing code base"] --> Q
  L --> Q{"Review queue<br/>each item decided at its tier"}
  N -- "threshold reached" --> Q
  W -- "tier action" --> Q
  W -- accepted --> K
  Q --> K[("Memory<br/>system map, decisions,<br/>hotspots, incidents")]
  Q --> Y["Policy<br/>areas and their tiers"]
  K --> S[Read by the next Shape, Build and Review]
  Y --> T[Tier of the next change]
```

Nothing reaches the memory or the policy without a decision. Learn runs when its switch is on and the owner said something while settling the work. [`docs/learning.md`](docs/learning.md) has the details.

<a id="tiers"></a>

### Tiers

Each code area, a set of paths in the code base, has a tier. An agent proposes the areas and their tiers when it maps the project, and the owner accepts or changes them. The tier of a change comes from the code areas it touches. The highest tier wins.

| Tier | Who decides a change | Typical use |
|---|---|---|
| 0 | Nobody: agents cannot write these paths | Secrets, generated files |
| 1 | The agent, once its checks, the agent review and the checks on GitHub pass | Documentation, well-tested code |
| 2 | The owner, in the web app or through an agent on instruction | Code with a wider blast radius |
| 3 | The owner, in the web app only | Policy, core rules, an existing file in no area |

Some facts raise a tier 1 change to the owner whatever its paths say, such as a new dependency or a change that goes beyond its accepted spec. Tightening a tier applies at once; loosening one always needs the owner.

## Features

- **Relearn an existing code base:** a read-only agent proposes code areas, a system map and a **tier** for each area, with evidence.
- **From issue to spec:** open GitHub issues become work items, and a shaping agent drafts a spec with acceptance criteria and open questions.
- **From spec to merge:** a build agent works on its own branch, a second agent reviews, and the shipyard waits for the checks on GitHub before a tier 1 merge.
- **An optional sandbox** for agents' commands and the project's own checks: writes only in the working copy, reaches only the hosts you allow.
- **Proof of work:** screenshots of the running application, shown with the change and posted on the pull request.
- **A review queue** where every proposal is accepted, edited or rejected, and **flow metrics** per project.
- **Learning from merged work, bugs and incidents,** always as proposals the owner decides.
- **Spending caps** on every job, and five automatic steps you switch on when you trust them.
- **The yard:** a private git repository, separate from this code and from your projects, that holds every project's policy, memory, specs and decisions as plain files, with one commit per action naming who did it. [What is in it](docs/features.md#the-yard).

[`docs/features.md`](docs/features.md) has the full list, and [`docs/sandbox.md`](docs/sandbox.md) everything about the sandbox, secrets and proof of work.

## Your first project

Register a project with its GitHub repository, let an agent map it into code areas, give each area a tier, and switch the project from `observe` to `act`. From then on, open issues become specs, and accepted specs become pull requests. The project page shows a **Getting started** list with a button for each step.

[`docs/first-project.md`](docs/first-project.md) walks through every step with a picture, and [`docs/automation.md`](docs/automation.md) explains what can run by itself.

On a public repository, anyone can open an issue. Before you let new issues be shaped by themselves, list the GitHub users you trust under **Trusted authors** on the project's GitHub signal: issues from anyone else still become work items, but wait for you. See [trusted authors](docs/automation.md#trusted-authors-for-public-repositories).

## Platforms

| Platform | The shipyard | The sandbox |
|---|---|---|
| Linux x64 | Tried | Tried |
| macOS | Tried | Tried; Chrome cannot start in it yet |
| Docker | Tried, with the tools for Node projects | Not supported: leave it off |
| Linux ARM64 | Expected to work, not tried | Not tried |
| Windows | Not supported | Not supported |

[`docs/platforms.md`](docs/platforms.md) says exactly what was run on each.

## Running with Docker

The Docker image is a quick way to try the shipyard with projects whose setup and check commands need only Node and npm. For any other project, and for regular use, install on the host as above.

```bash
docker compose up --build
```

This starts the shipyard with the free `fake` worker. [`docs/docker.md`](docs/docker.md) covers logging in to Claude and GitHub with tokens, the data volume, adding tools to the image, and what the container does and does not protect.

## Configuration

The main environment variables, read when the server starts:

| Variable | Default | Meaning |
|---|---|---|
| `SHIPYARD_YARD` | `~/.shipyard/yard` | Where the private yard lives |
| `SHIPYARD_CHECKOUTS` | `~/.shipyard/checkouts` | Where projects are cloned |
| `SHIPYARD_PORT` | `4780` | Port |
| `SHIPYARD_HOST` | `127.0.0.1` | Address to listen on |
| `SHIPYARD_WORKER` | `claude` | `claude`, or `fake` for a free stand-in |

Everything else is set in the web app by the owner. [`docs/configuration.md`](docs/configuration.md) has every variable and setting.

> [!WARNING]
> `SHIPYARD_HOST=0.0.0.0` makes the shipyard reachable from your network over plain HTTP, with only the tokens as protection. Put it behind a proxy with TLS, or keep it on `127.0.0.1`.

## Development

`npm test` runs the unit tests without any agent call, and `npm run typecheck` checks the types; CI runs both and builds the web app on Node 22 and 26 for every pull request.

[`docs/development.md`](docs/development.md) has the project structure, the commands and the opt-in tests that make real agent calls.

## Known limits

> [!CAUTION]
> - In a project with the sandbox off, the setup and check commands run code an agent wrote, on your machine and with your rights, before you have reviewed it. Turn the sandbox on to confine them. Only the owner can set them.
> - An agent running as the same operating-system user can read the owner's token.
> - Secrets are hidden only as exact values. An encoded value or a screenshot is not caught, and a command can send a value to any allowed host. Use test accounts and keys with a spending limit.
> - [`SECURITY.md`](SECURITY.md) lists what is protected, what is not, and how to report a security problem.

- On macOS, Chrome cannot start inside the sandbox, so there are no browser tests or screenshots there: see [the known limit](docs/sandbox.md#macos-chrome).
- In Docker the sandbox does not start: see [`docs/docker.md`](docs/docker.md).

Not built yet:

- Run and Improve as stages of their own. The shipyard does not watch a product in use: it learns of bugs and incidents only from labelled GitHub issues, with no webhooks, error monitors or other sources. Of Improve, two parts exist: when bugs add up in a code area the shipyard proposes a tighter tier for it, and an incident review proposes follow-up actions for the owner to pick. It does not yet propose the work that would make a weak area stronger.
- Depth passes of Relearn and the drift report.
- Automatic tightening: no tier changes by itself. Today the shipyard recommends a tighter tier when the bugs in an area add up, an incident review can propose one, and the owner decides each.
- Scheduling of any job other than intake.

## Documentation

| Document | What it is for |
|---|---|
| [`docs/first-project.md`](docs/first-project.md) | Your first project, step by step, with a picture of each step |
| [`docs/features.md`](docs/features.md) | Everything the shipyard does today, by stage |
| [`docs/sandbox.md`](docs/sandbox.md) | The sandbox and its settings, secrets, proof of work, and the macOS notes |
| [`docs/automation.md`](docs/automation.md) | What runs by itself: the five automatic steps, the three levels and what they cost |
| [`docs/learning.md`](docs/learning.md) | How the shipyard learns from merged work, bugs and incidents |
| [`docs/configuration.md`](docs/configuration.md) | The setup check, updating, and every variable and setting |
| [`docs/docker.md`](docs/docker.md) | Trying the shipyard in Docker |
| [`docs/platforms.md`](docs/platforms.md) | Where the shipyard and the sandbox have been tried |
| [`docs/development.md`](docs/development.md) | Project structure, commands and tests |
| [`SECURITY.md`](SECURITY.md) | What the shipyard protects, what it does not, and how to report a security problem |
| [`docs/contract.md`](docs/contract.md) | The yard's file layout, the HTTP API, the MCP tools and every rule the core enforces: the most precise description of the current behaviour |
| [`docs/spec.md`](docs/spec.md) | The intended product, with the parts that are not built marked |
| [`docs/first-run.md`](docs/first-run.md) | A record of how the first version was built |

The shared types every part is written against are in [`src/core/types.ts`](src/core/types.ts). The code is under the [MIT licence](LICENSE).
