<div align="center">

<img src="docs/logo.svg" alt="Software Shipyard logo" width="96" height="96">

# Software Shipyard

**Build, run and keep improving your products with agents, under rules that say who decides what.**

[![CI](https://github.com/arcturus/software-shipyard/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/arcturus/software-shipyard/actions/workflows/ci.yml)

[How it works](#how-it-works) · [Features](#features) · [Getting started](#getting-started) · [Configuration](#configuration) · [Development](#development) · [Documentation](#documentation)

</div>

A software factory produces code, and producing code is no longer the hard part. Software in use has to be run, repaired and changed for years, by people who still understand what they own.

Software Shipyard takes a piece of work from a GitHub issue to a merged pull request with Claude agents. Three things set it apart from a plain pipeline:

- **A collective memory.** Every stage reads from it and writes to it, so knowledge lasts longer than a conversation.
- **An autonomy policy.** Each area of the code has a tier that says whether an agent may merge alone, must propose, or must leave the decision to a person.
- **One accountable owner.** Every project has a named human who answers for it.

This repository is the **kit**: the software and the file formats. Your project data lives in a separate private folder, the **yard**, which is a git repository with one commit per action and the actor named in each.

> [!NOTE]
> This is a proof of concept. It runs on one machine as one Node process, uses Claude only, and takes work from GitHub issues only.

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

Every agent in this path reads the project's memory. A change that touches a tier 0 path is refused: nobody can accept it.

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

The tier of a change comes from the code areas it touches. The highest tier wins.

| Tier | Who decides a change | Typical use |
|---|---|---|
| 0 | Nobody: agents cannot write these paths | Secrets, generated files |
| 1 | The agent, once its checks, the agent review and the checks on GitHub pass | Documentation, well-tested code |
| 2 | The owner, in the web app or through an agent on instruction | Code with a wider blast radius |
| 3 | The owner, in the web app only | Policy, core rules, an existing file in no area |

Some facts raise a tier 1 change to the owner whatever its paths say: a new or changed dependency, a change that goes beyond its accepted spec, a criterion only a person can verify, or a review that still fails after three rounds. The shipyard says which rule applied and why.

Tightening a tier needs no approval and applies at once. Loosening one always needs the owner. The bug signal and the incident review only propose a higher tier.

The owner manages the areas themselves on the **Code areas** tab of Edit project: create an area at a chosen tier, edit its name, description and paths, split some of its paths into a new area at the same tier, or delete it so that its files fall to tier 3. A preview lists each file that changes area or tier, marked tighter or looser, and any tier change waits for a confirm tick. The same path listed in two areas is refused. An agent with the management tools can only propose these changes over MCP; they wait in the review queue for the owner.

## Features

**Taking on a project**

- Register a project from the web app or from an agent through MCP. A project with a remote and no checkout is cloned for you.
- **Relearn** an existing code base in passes: a read-only agent proposes code areas and a system map, then a tier for each area with evidence from the code and its history.
- Files added by a merged change are mapped to an area afterwards. Files in no area are listed for the owner to map.

**From issue to spec**

- Open issues become work items, on demand or on a schedule (every 5 minutes at least). Images attached to an issue are read too.
- A shaping agent drafts a spec with acceptance criteria, the areas it touches, open questions and the memory it relied on.
- The owner answers open questions in the web app. Optionally the agent records small assumptions itself, and specs that stay in tier 1 areas are accepted automatically.

**From spec to merge**

- A build agent works on its own branch in a separate git worktree.
- When a build fails its checks, open the job's page: the whole output of every failed setup or check command is there to open or download. If the checks still fail after the two repair rounds, the work item page shows the failing part of the output and the agent's commits, kept on a local branch `shipyard/<work item>-failed` that is never pushed.
- A second agent reviews every change without seeing the builder's account. The shipyard, not the reviewer, decides whether a review passed.
- Up to three rounds of revise and review, then a wait for the checks GitHub runs on the pull request. Failed checks go back to be fixed with their logs.
- One to four jobs at a time per project, with merges one at a time.
- A spending cap on every job, and one budget for a whole change.

**Sandbox, secrets and proof**

- An optional sandbox gives build and revise agents a shell that writes only in the worktree and `/tmp`, hides the rest of your home folder, and reaches only the hosts you allow.
- With the sandbox on, the project's setup and check commands run in it too, with the same limits and no secrets, in every build, repair round, revision, merge and adopt. Each check result says whether it ran in the sandbox or on the host. If the sandbox cannot start, the job fails; it never falls back to the host.
- Sandboxed commands get an empty scratch folder under `/tmp` as their `HOME`, made for each job, shared by its commands and removed when it ends; git reads no global config. Nothing from your home folder is copied there.
- For a toolchain installed under your home folder (Flutter, Rust, Go and the like), the owner can list its folder under "Extra folders the sandbox may read" in Edit project. Those folders are read-only, but everything in them becomes readable to the commands; the home folder itself and the usual places of credentials are refused (see [SECURITY.md](SECURITY.md)). A command that fails with "command not found" or a permission error under the home folder says so.
- For a toolchain that writes inside its own folder, the owner can list that folder under "Extra folders the sandbox may write" (`sandbox.writePaths`) in Edit project. Those folders are also readable. The risk: the commands of any job of the project can change them, the changes stay, and other programs on the machine see them; a toolchain changed in the sandbox may later run outside it. List the narrowest folder that works. System folders, the yard, the checkouts, the shipyard's own folder, its Node installation and missing folders are refused (see [SECURITY.md](SECURITY.md)). A command refused a write outside the worktree, `/tmp` and the scratch home says so.
- <a id="flutter-sdk-folder"></a>Flutter, for example: the `flutter` command writes its lock, stamps and engine files under `<sdk>/bin/cache` on every run, so `flutter pub get` fails in the sandbox with `Operation not permitted` on `bin/cache/engine.stamp.tmp…`. Listing `<sdk>/bin/cache` alone is not enough, because `flutter pub get` also writes `packages/flutter_tools/.dart_tool/package_config.json` in the SDK: list the SDK folder itself (for example `/opt/homebrew/Caskroom/flutter/3.32.4/flutter`). The trade-off: the commands of any job of the project, and so an agent, can then change the SDK. If the SDK is under your home folder, listing it as writable is enough, as writable folders are also readable. Add the "Flutter and Dart" host set (`pub.dev`, `storage.googleapis.com`) to the project's hosts so packages can be fetched. On macOS those hosts alone are not enough: see the next point.
- <a id="macos-certificate-service"></a>On macOS, tools written in Dart or Go (Flutter, `dart pub`, `gh`, `terraform`…) check TLS certificates by asking a system service the sandbox blocks, so they fail with a TLS or certificate error (`Got TLS error trying to find package … at https://pub.dev`) even on allowed hosts. The owner can turn on "Allow the macOS certificate service" (`sandbox.macosCertificateService`) in Edit project. The trade-off: commands can then talk to one more system service, which is a possible way for data to leave the sandbox, so turn it on only when a check fails with a TLS error on a host you already allowed. It has no effect on Linux. A failed setup or check command on macOS whose output shows a TLS or certificate error names the setting.
- <a id="local-ports"></a>On macOS, test runners and dev servers that listen on a local port (`flutter test`, browser tests, a local web server) fail in the sandbox with errors like `Failed to create server socket` or `bind: Operation not permitted`. The owner can turn on "Allow local ports" (`sandbox.localPorts`) in Edit project. It is about network ports, not the Unix sockets "Let commands create local sockets" covers. What it does: on macOS, commands may listen on any local port and connect to `localhost` on any port; on Windows, connect to loopback ports; on Linux nothing, as the sandbox there has its own loopback that always works. The trade-off: commands can then talk directly to any service listening on the machine (a local database, another dev server), past the allowed hosts, so turn it on only when a check fails for this reason. A failed setup or check command on macOS whose output shows a refused local bind names the setting, and then leaves out the folder hints.
- Tried so far, on Linux: Node and npm, git, and the scratch home and an extra folder with plain commands. On macOS: the shipyard itself (install, `npm start`, the setup checks, registering a project, shaping, build, review and pull request), and one Flutter project with the sandbox on, where `flutter pub get` and `flutter test` passed and a change went to a pull request. [In Docker on macOS (sandbox off)](#docker-tried): one Node project through to a reviewed pull request. Not tried: plain Node projects in the sandbox on macOS, Rust, Go, Python, Android or iOS builds, and Linux ARM64: do not count on them.
- **A Flutter project on macOS.** With the sandbox on, it needed exactly these settings, all in Edit project → "Build and sandbox":
  1. Allowed hosts: the "Flutter and Dart" preset (`pub.dev`, `storage.googleapis.com`).
  2. Extra folders the sandbox may write: the Flutter SDK folder itself, as `flutter pub get` writes both in `bin/cache` and `packages/flutter_tools/.dart_tool/package_config.json` ([errors](#flutter-sdk-folder)).
  3. "Allow the macOS certificate service" on ([errors](#macos-certificate-service)).
  4. "Allow local ports" on ([errors](#local-ports)).
- <a id="macos-chrome"></a>**Known limit: no Chrome in the macOS sandbox.** On macOS, Chrome or Chromium cannot start inside the sandbox with the current sandbox library. This covers browser tests, `flutter test --platform chrome` and screenshots. The symptoms: Chrome reports `Failed to create socket directory` and `Failed to create a ProcessSingleton for your profile directory`, and Flutter then waits until the check's 600 s limit instead of stopping; past that error, Chrome dies with `FATAL:base/mac/mac_util.mm:379] Check failed: . : Operation not permitted (1)`. For Chrome started alone in the sandbox, the last refusals in the macOS sandbox log before it died are `deny(1) sysctl-read hw.product` and `deny(1) sysctl-read kern.hv_vmm_present`, most likely the cause: the library allows a fixed list of `sysctl` names, these two are not on it, and it has no option to add names. No project setting fixes it. What an owner can do today:
  - turn the project's sandbox off to run browser checks, or
  - leave the browser checks to CI on GitHub (the shipyard waits for CI before an automatic merge) and keep only the non-browser checks in the sandboxed project.
- Project secrets are given only to those sandboxed commands, and are hidden in logs and in text sent to GitHub.
- **Proof of work:** the build agent takes screenshots of the running application. They are shown with the change in the web app and posted in a comment on the pull request. The agent starts the browser in its sandboxed shell, and is asked for screenshots only when the sandbox is on, so on macOS it cannot take them: see the [known limit](#macos-chrome).

**Memory and oversight**

- A review queue where every proposal is accepted, edited or rejected. Accepted items become memory entries, policy changes or specs in the yard.
- After a merge, a learn job proposes memory entries from what the owner said while settling the work.
- **Flow metrics** per project: time to merge, time waiting for a person, the share merged untouched, why changes waited, and cost per merged change.
- A chat with an agent for each project, and browser notifications while the app is open.
- Claude skills installed on the machine can be enabled for shaping, build and review agents, once for the whole shipyard.

**Learning from bugs and incidents**

[`docs/learning.md`](docs/learning.md) explains everything the shipyard learns from, with screenshots.

- **Bugs are counted per code area.** A merged work item whose GitHub issue is labelled `bug` counts 1, and one labelled `incident` counts 2, in each area its change touched. ([Bug signal: Count](docs/contract.md#count))
- An area at tier 1 or 2 is flagged when its count over the last `windowDays` reaches `threshold`. A rejected proposal stays quiet for `quietDays`. The defaults are 30, 3 and 30, set by hand in `shipyard.yaml`. ([Settings](docs/contract.md#settings))
- **The signal proposes raising the area's tier by one, with the bugs as evidence.** Only the owner decides, in the web app. The signal never changes a tier by itself and never lowers one. ([Proposal](docs/contract.md#proposal-core))
- With it, a hotspot proposal names the area, the count and the bugs. ([Proposal](docs/contract.md#proposal-core))
- **Bugs by area** on the Metrics tab shows the count per area for the chosen period, with each area's tier now. ([Flow metrics](docs/contract.md#flow-metrics))
- **Incident review.** After an incident's fix merges, the work item waits in an `incident-review` step. An agent drafts the five whys, with evidence. Only the owner, in the web app, edits, accepts or skips the review. ([Incident review: The stage](docs/contract.md#the-stage), [Deciding: the owner only](docs/contract.md#deciding-the-owner-only))
- Accepting writes an incident memory entry and changes no tier by itself. A `tier` action only proposes a tier change for the owner to decide. ([Deciding: the owner only](docs/contract.md#deciding-the-owner-only))
- Once the review is accepted or skipped, the GitHub issue is closed. ([The stage](docs/contract.md#the-stage))

## Getting started

### Prerequisites

- [Node.js](https://nodejs.org) 22 or later
- Linux x64 and macOS (tried). Linux ARM64 is expected to work but has not been tried. Windows is not supported.
- A working [Claude Code](https://claude.com/claude-code) login (the worker uses the Claude Agent SDK)
- The [GitHub CLI](https://cli.github.com) (`gh`), logged in, to read issues and open pull requests
- For the sandbox, on Linux: `sudo apt install bubblewrap socat ripgrep`
- For screenshots: a `chromium`, `chromium-browser` or `google-chrome` on the path, or on macOS Google Chrome, Chromium or Microsoft Edge in `/Applications` (or `~/Applications`), or the path set in `SHIPYARD_BROWSER`. On macOS the shipyard finds the browser, but the browser cannot start inside the macOS sandbox for agents' commands, so there are no screenshots on macOS yet (see the [known limit](#macos-chrome)). A browser under the home folder is found but cannot run in the sandbox, which hides the home folder

### Install and run

```bash
npm install
npm --prefix web install
npm run web:build
npm start
```

On start the server prints:

- the web app's address, which carries your owner token;
- the MCP endpoint, with the command to add it to Claude Code.

Then it runs the setup check in the background and prints one line per check: Node, `git`, `gh` and its login, whether `gh` can upload pictures, the Claude login of the Claude Code the worker runs, the sandbox tools (a real `git --version` and a write to the scratch home inside the sandbox), a browser for screenshots and the built web app. Under each check that is not ok it says what to run, such as `gh auth login`. The **Setup** page of the web app shows the same list, with a **Check again** button and each project's GitHub read and push access, and every page shows a banner while a required check is missing. No check can stop the server from starting, and none prints or keeps an email address, a token or a key.

> [!TIP]
> Set `SHIPYARD_WORKER=fake` to try the whole flow without spending anything on agents.

### Updating

```bash
git pull
npm run update
```

Then restart the shipyard and reload the page. `npm run update` runs `npm ci`, `npm --prefix web ci` and `npm run web:build` for the code that is checked out; it does not pull, restart or touch the yard.

`npm run web:build` records in `web/dist/build-info.json` the commit and a hash of the web app's sources. If you pull and forget `npm run update`, the setup check **Web app built** shows as missing: "The web app was built from an older version of the code", with both commits, and tells you to run `npm run update`. It never stops the server. Without git (as in the Docker image) or without that record, it says ok but that it could not tell how old the copy is.

### Your first project

1. Open the printed address and register a project with its GitHub repository, written as `owner/name`, `https://github.com/owner/name` or `git@github.com:owner/name.git`; `owner/name` is stored as `https://github.com/owner/name`. With a GitHub remote, the form offers the repository as a GitHub signal; keep it to have its open issues read. With a GitHub signal, the form also offers a scheduled check, on by default every 5 minutes, and one check runs as soon as the project is added. With a checkout path or a remote, the form also offers **Map the project after registering**, not ticked by default, with a budget (default $3): ticked, the map pass starts once the project is added. If a step after registering fails, the project is still added and its page says why.

   The form also asks for the project's **Build and checks**, both optional: setup commands that prepare a fresh working copy (such as `npm ci`) and check commands that test a change before it reaches you or merges (such as `npm test`), one per line, at most 10 of each. You can change them later under **Build and sandbox** in **Edit project**. With no check commands, nothing tests a change before it reaches you, and changes in tier 1 areas wait for you instead of merging on their own; the form says so when you choose a level that builds by itself.

   The form also asks **What runs by itself**, with three levels: **By hand** (the default: every step waits for your click and nothing is spent without one), **Assisted** (new work items are shaped and learning runs after a merge, each job within a budget) and **Hands-off for tier 1** (all five automatic steps, including building and accepting specs that stay in tier 1 areas). A level only sets the switches; the project page shows the current level, and you change it later under **Automatic steps** in **Edit project**. Issues already open at the first read of GitHub are never shaped by themselves; the project page offers to shape them. See [`docs/automation.md`](docs/automation.md).

The project page then shows a **Getting started** list with the same steps as below, each marked to do, running, waiting for you, done or not yet, with a button or link for the next one. Paid steps start only when you press their button. The list goes away once every step is done; you can hide it, and bring it back, under **Edit project**.

![The Getting started list of a new project: Map the project to do, with a budget and a "Start the map pass" button, then the review, tier, act and check command steps to do, and Read issues done.](docs/images/first-project/02-getting-started.png)

2. **Map the project**: run the Relearn map pass. A checkout holding only a README, a licence, `.gitignore` or `.gitattributes` has nothing to map yet, and the step says so. Until an area is confirmed, every file is in no area, so every change is treated as tier 3 and waits for you.
3. **Review the proposed code areas** in the queue. An accepted area starts at tier 0: agents cannot change its files. The map pass proposes no tiers.
4. **Propose tiers**: the policy pass starts by itself once the last area the map pass proposed has been decided, with at least one area confirmed, when you started the map pass under **Relearn and jobs** with **Then propose tiers** ticked, as it is by default (its budget is set next to it, default $5). Untick it to run the policy pass yourself. You can cancel it from the map pass's job page before it starts, and run the policy pass by hand at any time. Every tier it proposes still waits for you.
5. **Review the proposed tiers**: accept or change each, or set them by hand under **Code area tiers** in Edit project. To create, edit, split or delete areas yourself, use the **Code areas** tab there. Until then the project page counts the areas still at their starting tier 0, and a build that touches one of their files is refused with a pointer to the policy pass. To keep an area at tier 0 on purpose, tick **Keep it at tier 0 on purpose** there.
6. **Let agents work**: consider the sandbox, and switch the project from `observe` to `act`. The step points to the check commands in the next step.
7. **Add check commands (optional)**: done once the project has at least one check command. Skip it if the project relies on CI only.
8. **Read issues** (with a GitHub signal): open issues become work items at each check, or when you choose **Check GitHub**. Shape one.
9. **Choose what runs by itself**: shown as "Not yet" until the project is in `act` mode and no confirmed area is at its starting tier 0. It recommends **Assisted** next, and **Hands-off for tier 1** once a few changes have gone through, with a link to **Automatic steps** in Edit project and to [`docs/automation.md`](docs/automation.md). Done once any automatic step is on. To stay by hand, hide the list.

Only GitHub signals are read. Jira, Sentry and other signals are recorded only.

A project starts in `observe` mode, where agents read and record but never write to it.

[`docs/first-project.md`](docs/first-project.md) walks through these steps with a picture of each, taken from an imaginary project in mock mode.

## Running with Docker

The Docker image is a quick way to try the shipyard with projects whose setup and check commands need only Node and npm. For any other project, and for regular use, [install on the host](#install-and-run), where the project's tools already are.

On top of the official `node:22` image, which may hold more, the `Dockerfile` adds only git, gh, ripgrep, socat, bubblewrap, curl and ca-certificates; `node:22` itself brings Node 22 with npm. A project that needs another toolchain fails at its setup or check command with "command not found".

To add tools, build the image from this repository with `docker build -t <name> .`, extend it with your own `Dockerfile`, and set your extended image as `image:` in `compose.yaml`:

```dockerfile
FROM <image built from this repository>
USER root
RUN apt-get update && apt-get install -y --no-install-recommends <your tools> && rm -rf /var/lib/apt/lists/*
USER shipyard
```

One image carries the tools of every project on that shipyard.

```bash
docker compose up --build
```

This starts the shipyard with the free `fake` worker and no other setup. Set `SHIPYARD_WORKER=claude` in your shell or in a `.env` file to use real agents. The image is built and tested for linux/amd64 only.

- **The yard lives on a volume.** `compose.yaml` mounts the named volume `shipyard-data` on `/data`, which holds the yard (`/data/yard`), its owner and agent tokens (`/data/yard/.state/tokens.json`) and the project clones (`/data/checkouts`). The yard is never part of the image. `docker compose down` keeps the volume, so the same yard and owner token come back on the next `up`. `docker compose down -v` deletes them. With plain `docker run`, always pass `-v shipyard-data:/data`, or the yard is lost with the container.
- **Bind address.** Inside the container the server listens on `0.0.0.0`, because a server on `127.0.0.1` there cannot be reached from the host at all. Compose publishes the port on `127.0.0.1:4780` only, so it is reachable from your machine and not from your network: the shipyard speaks plain HTTP and the tokens are its only protection.
- **Logging in to Claude and GitHub: use tokens.** Uncomment the lines in `compose.yaml`:
  - `CLAUDE_CODE_OAUTH_TOKEN`, a token made on the host with `claude setup-token`, uses your Claude subscription.
  - `ANTHROPIC_API_KEY` uses an API key, billed per use.
  - `GH_TOKEN` logs in to GitHub, for example with the value of `gh auth token`.

  The mounts of `~/.claude` (read-only, on `/home/shipyard/.claude`) and `~/.config/gh` log the container in only on a Linux host that stores its logins in those folders. On macOS the logins are in the Keychain, so the mounts do not log the container in. These token logins reach Claude Code only for projects whose sandbox is off, which in Docker it must be anyway (see below). Git pushes need credentials too: the yard backup to its `origin` and the project branches the shipyard pushes. With a GitHub login, run `docker compose exec shipyard gh auth setup-git` once so git pushes over HTTPS through `gh`. Otherwise set `SHIPYARD_YARD_PUSH=off` and `SHIPYARD_GITHUB_WRITE=off`.
- **Skills** are read from `~/.claude` in the container (its `skills/` folder and installed plugins). Mounting `~/.claude` is the way to bring them in, on any host. Without the mount the skills list is empty.
- **No screenshots.** The image has no browser, so agents cannot take screenshots ("Browser for screenshots" shows as missing).
- **Local repositories.** A project registered with a local `repo.path` needs that path mounted in the container at the same location, for example `- /home/me/code/app:/home/me/code/app`. Otherwise register it with a remote, so it is cloned into the volume.
- **Leave each project's sandbox off.** The sandbox does not start in a container run with Docker's default settings. The "Sandbox tools" setup check then shows an error like `bwrap: No permissions to create a new namespace, likely because the kernel does not allow non-privileged user namespaces.` With the sandbox off, the container is the only protection:

  | What | Protected? |
  |---|---|
  | The host's files and programs | Yes, by the container |
  | The GitHub and Claude logins given to the container | No: agents' commands run as the same user and can read them |
  | The yard's owner and agent tokens on the volume | No |
  | Which hosts a command may reach | Not limited |

  Use a GitHub token limited to the repositories you try the shipyard with, and use this setup only to try the shipyard, not on code or credentials that matter.
- **The printed link.** Until the owner-link issue is done, the link the server prints shows the container's own address, which your browser cannot open. Open `http://localhost:4780/?token=…` instead, with the token from the printed link (`docker compose logs shipyard`).
- <a id="docker-tried"></a>**Tried** on macOS with Docker Desktop, on 2026-12-29: an image built from this repository's `Dockerfile`, started with plain `docker run` (not `docker compose`), with `-e GH_TOKEN`, `-e CLAUDE_CODE_OAUTH_TOKEN` and `SHIPYARD_WORKER=claude`, and `gh auth setup-git` run in the container. One small public Node project (setup `npm ci`, check `npm test`), sandbox off, act mode, went end to end: registering by its `https://github.com/…` address, the clone, the map pass, shaping, a build, the checks, the push, the pull request and the agent review, and its own CI on GitHub passed. Not tried: the sandbox on, a merge by the shipyard, screenshots, projects that are not Node, a Linux host, and `docker compose` with the same settings.

## Configuration

Environment variables, read when the server starts:

| Variable | Default | Meaning |
|---|---|---|
| `SHIPYARD_YARD` | `~/.shipyard/yard` | Where the private yard lives. When unset, the server refuses to start if this default is missing but the folder earlier versions used exists, and names the variable to set |
| `SHIPYARD_CHECKOUTS` | `~/.shipyard/checkouts` | Where projects are cloned, as `<folder>/<id>`. Must be outside the yard. Same refusal as `SHIPYARD_YARD` |
| `SHIPYARD_PORT` | `4780` | Port |
| `SHIPYARD_HOST` | `127.0.0.1` | Address to listen on |
| `SHIPYARD_PUBLIC_URL` | unset | http(s) base URL, such as `http://localhost:4780`, used for the web app link and MCP endpoint printed at startup. Use it when the listen address is not one your browser can open, for example inside a container. Unset, the links use this machine's address and the port |
| `SHIPYARD_YARD_PUSH` | on | Pushes the yard to its `origin` remote after each commit, as a backup. `off` disables it |
| `SHIPYARD_GITHUB_WRITE` | `on` | `off` stops all writes to GitHub; changes are then merged locally |
| `SHIPYARD_WORKER` | `claude` | `claude`, or `fake` for a free stand-in |
| `SHIPYARD_MODEL` | the Claude Code default | Model the worker uses |
| `SHIPYARD_BROWSER` | unset | Full path of the browser program agents use for screenshots, such as `/Applications/Google Chrome.app/Contents/MacOS/Google Chrome`. When set, it is the only browser tried; if it cannot be run, none is used. Unset, the shipyard looks on the path and, on macOS, in the Applications folders |

Everything else is set in the web app by the owner:

- **Per project:** check commands, the sandbox and its allowed hosts, secrets, automation switches, the number of jobs at a time and scheduled intake.
- **For the whole shipyard** (`shipyard.yaml` in the yard): hosts every sandbox may reach, and the skills agents get. `bugSignal` (`windowDays`, `threshold`, `quietDays`, defaults 30, 3 and 30) has no page in the web app: set it by hand in that file. See [Bug signal: Settings](docs/contract.md#settings).

> [!WARNING]
> `SHIPYARD_HOST=0.0.0.0` makes the shipyard reachable from your network over plain HTTP, with only the tokens as protection. Put it behind a proxy with TLS, or keep it on `127.0.0.1`.

## Project structure

```
src/
  core/      the rules: policy, tiers, queue, memory, the yard store
  jobs/      intake, shape, build, review, revise, learn, relearn
  worker/    the Claude Agent SDK worker, the sandbox, a fake for tests
  host/      GitHub: branches, pull requests, checks
  server/    HTTP API, tokens, flow metrics
  mcp/       MCP tools for agents
web/         the web app (React, Mantine)
docs/        specification and contract
test/        unit tests
```

## Development

```bash
npm test            # unit tests; no agent calls
npm run typecheck
npm run dev         # server with reload
npm run web:dev     # web app with reload, proxying /api to the server
npm run docs:screenshots  # retake the pictures of docs/first-project.md from mock data; needs a browser
```

CI runs `npm run typecheck`, `npm test` and `npm run web:build` on Node 22 and 26 for every pull request.

Two opt-in test runs make real agent calls:

- `SHIPYARD_SMOKE=1 npm test` runs one small call (a few cents).
- `SHIPYARD_SANDBOX_SMOKE=1 npx vitest run test/worker.test.ts` runs real commands in the real sandbox, through an agent and through the runner for setup and check commands. It needs bubblewrap and socat.

## Known limits

> [!CAUTION]
> - In a project with the sandbox off, the setup and check commands run code an agent wrote, on your machine and with your rights, before you have reviewed it. Turn the sandbox on to confine them. Only the owner can set them.
> - An agent running as the same operating-system user can read the owner's token.
> - Secrets are hidden only as exact values. An encoded value or a screenshot is not caught, and a command can send a value to any allowed host. Use test accounts and keys with a spending limit.
> - [`SECURITY.md`](SECURITY.md) lists what is protected, what is not, and how to report a security problem.

Not built yet:

- The Run and Improve stages.
- Depth passes of Relearn and the drift report.
- Live signals: webhooks, error monitors, and sources other than GitHub issues. Bugs and incidents are known only from labelled GitHub issues.
- Automatic tightening after an incident: today an incident changes no tier by itself. The bug signal only proposes a higher tier, which the owner decides.
- Scheduling of any job other than intake.

## Documentation

- [`docs/spec.md`](docs/spec.md): the intended product: what the shipyard is and how it is meant to work. It marks the parts that are not built or only partly built.
- [`docs/contract.md`](docs/contract.md): the yard's file layout, the HTTP API, the MCP tools and every rule the core enforces. This is the most precise description of the current behaviour.
- [`SECURITY.md`](SECURITY.md): what the shipyard protects, what it does not, and how to report a security problem.
- [`docs/first-project.md`](docs/first-project.md): your first project, step by step, with a picture of each step from an imaginary project.
- [`docs/automation.md`](docs/automation.md): what runs by itself: the five automatic steps, the three levels, what they cost and who can change them.
- [`docs/learning.md`](docs/learning.md): how the shipyard learns from merged work, bugs and incidents, with screenshots.
- [`docs/first-run.md`](docs/first-run.md): a record of how the first version was built.
- [`src/core/types.ts`](src/core/types.ts): the shared types every part is written against.
