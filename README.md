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

On paper, the Shipyard takes a piece of work from a GitHub issue to a merged pull request with Claude agents. This action is wrapped in a harness that provides information about what an agent can do by themselves. Three things set it apart from a plain pipeline:

- **A collective memory.** Every stage reads from it and writes to it, so knowledge lasts longer than a conversation.
- **An autonomy policy.** Each area of the code has a tier that says whether an agent may merge alone, must propose, or must leave the decision to a person.
- **One accountable owner.** Every project has a named human who answers for it.

![A change waiting for the owner in the review queue: the files changed, the code areas and tier that govern it, the checks that passed and the agent review.](docs/images/first-project/09-change-review.png)

## Note
This is a proof of concept. It runs on one machine as one Node process, and it's extremely opinionated about how to implement a software factory. Uses Claude only as agent, takes work from GitHub issues only as input signals, and notifies you only in the web app. It is not a hosted service and not a team tool yet.

## Quick start

You need [Node.js](https://nodejs.org) 22 or later, a working [Claude Code](https://claude.com/claude-code) login (working subscription), and the [GitHub CLI](https://cli.github.com) (`gh`), logged in. For the sandbox on Linux, also `sudo apt install bubblewrap socat ripgrep`. [`docs/platforms.md`](docs/platforms.md) has the full list.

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
> You will see budgets for jobs across the whole Shipyard. No worries, the Shipyard uses your Claude subscription, the budget is used as a spending cap to avoid keep an agent looping on a task. Also, gives you an idea of how much the Shipyard will cost you using Anthropic's API.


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

Every agent in this path reads the project's memory. It uses the tiers defined in the project and the blast radius of the change to decide the level of autonomy.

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

### Tiers
<a id="tiers"></a>The tier of a change comes from the code areas it touches. The highest tier wins. They are defined in the system and different paths of the code base will get assigned one, automatically or manually by the user.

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
- **The yard**, a place where all the jobs are logged, all the actions and knowledge are generated automatically across all the software projects run by the Shipyard.

[`docs/features.md`](docs/features.md) has the full list, and [`docs/sandbox.md`](docs/sandbox.md) everything about the sandbox, secrets and proof of work.

## Your first project

Register a project with its GitHub repository, let an agent map it into code areas, give each area a tier, and switch the project from `observe` to `act`. From then on, open issues become specs, and accepted specs become pull requests. The project page shows a **Getting started** list with a button for each step.

[`docs/first-project.md`](docs/first-project.md) walks through every step with a picture, and [`docs/automation.md`](docs/automation.md) explains what can run by itself.

## Platforms

| Platform | The shipyard | The sandbox |
|---|---|---|
| Linux x64 | Working | Working |
| macOS | Working | Partially working; Chrome cannot start in it yet |
| Docker | Working; toolchain for Node projects | Not supported: leave it off |
| Linux ARM64 | Expected to work, not tried | Expected to work, not tried |
| Windows | Not supported | Not supported |

[`docs/platforms.md`](docs/platforms.md) says exactly what was run on each.

## Running with Docker

The Docker image is a quick way to try the shipyard with projects whose setup and check commands need only Node and npm. For any other project, and for regular use, install on the host as above.

```bash
docker compose up --build
```

This starts the Shipyard with the free `fake` worker. [`docs/docker.md`](docs/docker.md) covers logging in to Claude and GitHub with tokens, the data volume, adding tools to the image, and what the container does and does not protect.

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

## Development

`npm test` runs the unit tests without any agent call, and `npm run typecheck` checks the types; CI runs both and builds the web app on Node 22 and 26 for every pull request. 

[`docs/development.md`](docs/development.md) has the project structure, the commands and the opt-in tests that make real agent calls.

## Known limits

> [!CAUTION]
> - In a project with the sandbox off, the setup and check commands run code an agent wrote, on your machine and with your rights, before you have reviewed it. Turn the sandbox on to confine them.
> - An agent running as the same operating-system user can read the owner's token.
> - Secrets are hidden only as exact values. An encoded value or a screenshot is not caught, and a command can send a value to any allowed host. Use test accounts and keys with a spending limit.
> - [`SECURITY.md`](SECURITY.md) lists what is protected, what is not, and how to report a security problem.

- On macOS, Chrome cannot start inside the sandbox, so there are no browser tests or screenshots there: see [the known limit](docs/sandbox.md#macos-chrome).
- In Docker the sandbox does not start: see [`docs/docker.md`](docs/docker.md).

Not built yet:

- Depth passes of Relearn and the drift report.
- Live signals: webhooks, error monitors, and sources other than GitHub issues. Bugs and incidents are known only from labelled GitHub issues.
- Automatic tightening: today the shipyard will make a recommendation of tightening a tier after an incident or observing an increase number of bugs in a specific area. The user still needs to approve the recommendation.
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
