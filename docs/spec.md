# Software Shipyard: specification

Status: updated 27 December 2026 (first version 5 December 2026). This spec describes the intended product. Parts marked **Not built** or **Partly built** are not in the software, or are there only as the mark says. The [README](../README.md) and [`docs/contract.md`](contract.md) describe what exists.

## What it is

A Software Shipyard is how a team builds, runs and keeps improving its products over their whole lives, with agents doing much of the work and a shared memory so people still understand what they own.

A software factory produces code, and producing code is no longer the hard part. Software that is in use has to be run, repaired and changed for years. The work around the code (specs, dependencies, on-call, quality work, security updates) is where a team's knowledge is forged, and that knowledge is what keeps the product understandable. The shipyard exists to keep that knowledge and to govern who decides what.

Three commitments follow from that, and the design has to honour each of them:

1. **Knowledge lasts.** Every stage feeds a collective memory and draws on it.
2. **Decisions are split by blast radius.** Some are taken by agents and some by humans, under an explicit autonomy policy.
3. **Accountability is always human.** Every project has one named owner who answers for it.

## The model

Collective memory sits in the centre. Six stages surround it, and each one both reads from the memory and writes to it:

| Stage | What happens |
|---|---|
| Shape | Specs, scope, partners and dependencies for new work |
| Build | Implementation, testing and sign-off. The factory lives here |
| Run | The product in use: signals, bugs, incidents |
| Relearn | Taking on a product that already exists |
| Improve | Fixing the parts that running the product showed to be weak |
| Learn | Turning incidents into knowledge so they don't repeat |

**Not built:** Run and Improve have no job and no screen. Part of Improve exists: the [bug count per area](contract.md#bug-signal) and the [incident review](contract.md#incident-review).

The autonomy policy applies to every stage.

The stages keep these plain names in the product. The shipyard metaphor (design office, slipway, logbook, drydock, harbour master, fleet) explains the idea to people; it is not used for labels.

## Projects

A project is one product. It has:

- **Identity:** an id, a name and where its code lives.
- **Owner:** one accountable human.
- **People:** the others who work on it, whose work the shipyard must not disrupt.
- **Signals:** where bugs, incidents and errors come from, such as a tracker or an error monitor. This can be empty.

  **Partly built:** the kinds `jira`, `sentry` and `other` can be recorded, but only `github` signals are read.
- **Mode:**
  - *Storage* is `overlay` (shipyard files live only in the yard) or `in-repo` (they also live in the project's repository). A team that isn't ready to carry shipyard files starts as an overlay.

    **Not built:** `in-repo` is accepted and stored, but nothing writes shipyard files into a project's repository.
  - *Access* is `observe` (agents read and record, and never write to the project) or `act` (the tiers apply).
- **Memory** and **policy**, described below.

A project enters in one of two ways. A new one enters through **Shape**. An existing one enters through **Relearn**. Both end with a registered project that has all of the above.

**Not built:** a new project only records the entry value (`shape` or `relearn`), shown as a label. There is no separate Shape flow for a project: it is registered, then relearnt or given work items, which are shaped one at a time.

A product with several deployable parts is still one project. The parts become areas.

## Collective memory

The memory holds five kinds of entry:

| Kind | What it records |
|---|---|
| System map | What exists and how it fits together |
| Decision | What was chosen and why |
| Incident | What broke, the cause and what changed afterwards |
| Hotspot | A part that causes more problems than others |
| Open question | Something nobody has confirmed, including specs inferred from code |

Rules:

- **Plain files.** Entries are markdown files with a small header. A person or any agent can read them without the shipyard running.
- **One folder per project,** shaped so it can be copied into the project's own repository if the team adopts it.
- **Anchored.** Each entry records the commit or date at which it was true, so stale knowledge can be found.
- **Marked with how it was accepted.** An entry no human reviewed says so. Wrong knowledge is worse than wrong code in one respect: it feeds every later briefing and decision, and no test fails.
- **Inferred is not confirmed.** Code shows what software does, not what it was meant to do. Specs inferred from code are open questions until the owner confirms them.

## Autonomy policy

### Tiers

| Tier | Who acts |
|---|---|
| 0. Observe | Agents read and record only |
| 1. Agent alone | The agent acts and the owner is told afterwards |
| 2. Agent proposes | A human decides |
| 3. Human-led | Only the owner decides; agents assist |

### Areas

A policy assigns tiers to areas. There are two sorts:

- **Code areas** are parts of the product a person would name, such as billing or the admin interface, defined by paths in the repository.
- **Knowledge areas** are the kinds of review item: system map entries, decisions, incidents, hotspots, open questions and drift findings.

**Partly built:** drift findings exist as a review kind. No job produces one; agents may propose one through the MCP `propose` tool, and accepting one changes nothing.

For a knowledge area the tiers mean:

| Tier | For a review item |
|---|---|
| 3 | Only the owner, in the web app |
| 2 | The owner decides, in the web app or by instructing an agent |
| 1 | Accepted automatically; the owner is told and can revert |

### The system proposes, the owner confirms

During Relearn or Shape the system proposes the areas and a tier for each, with its evidence: what the area touches (money, authentication, personal data, external parties), how reversible a mistake is, test coverage, how often it changes and how many of those changes are fixes, and its incident history. Each area carries two values, the proposed tier and the tier in effect. A proposal has no effect until the owner accepts it.

### Earned, and asymmetric

- **Loosening always needs the owner.** The system can propose it, for example after many proposals of a kind were accepted unchanged. Only the owner, in the web app, can accept it. One exception, chosen by the owner: after a merge, each new file is added by its exact path to the area it inherited, or to the tier 1 area "no mapped", so it is not left at tier 3.

  **Not built:** the system never proposes loosening. Only the owner loosens, by hand.
- **Tightening is automatic.** After an agent-caused incident, or when an automatically accepted entry turns out to be wrong, the tier is tightened at once and the owner is told.

  **Partly built:** tightening happens only when an automatically accepted memory entry is retired ([Changes after the first run](contract.md#changes-after-the-first-run)). An agent-caused incident tightens nothing: the [bug signal](contract.md#bug-signal) and the [incident review](contract.md#incident-review) can only propose a higher tier, which the owner decides.

The system can therefore never grant itself more freedom.

### Limits that cannot be earned

- Changes to the policy and to ownership are always tier 3, for every project, including the shipyard itself.
- Decisions and incidents record why something happened, which only people can confirm. They can never go looser than tier 2.
- System map entries, hotspots, open questions and drift findings can be checked against the code, so they can reach tier 1.

**Partly built:** no job produces drift findings; see Areas above.

## The software

The shipyard is a product with its own interface. Agents are workers it calls; it is not a set of instructions run from an agent's command line.

| Part | What it does |
|---|---|
| Registry | The projects and their definitions |
| Memory store | The entries, as files in the yard |
| Policy | Proposed and in-effect tiers, with the rules above enforced in code |
| Job runner | Runs Relearn and later jobs, with a spending cap per job |
| Worker adapter | Starts an agent for one step and returns its output |
| Review queue | Where the owner accepts, edits or rejects what jobs propose |
| Web app | The owner's interface |
| MCP layer | The same core, for agents |

Principles:

- **One core, two front ends.** The web app and the MCP layer hold no rules of their own.
- **Nothing an agent produces is accepted directly.** It lands in the review queue as a proposal, unless a tier 1 rule accepts it, in which case it is marked as not reviewed by a human.
- **Every action records who did it:** the owner in the web app, a named agent through MCP, or a job.
- **Limits are enforced by access where possible.** In observe mode the worker has read-only tools, not an instruction to avoid writing.
- **The worker can be swapped.** Claude is the first worker. The queue, the formats, the policy and the gates belong to the shipyard.

  **Partly built:** the worker adapter exists, with Claude and a fake worker for tests. There is no second real worker.
- **A job has a budget.** When it reaches its cap it stops and asks the owner whether to continue.

### Kit and yard

- The **kit** is this repository: the software and the formats. It can be published.
- The **yard** is a separate private repository: the registry and every project's memory, policy and queue. It holds knowledge about real products and stays private.

### The MCP layer

Agents use it for two things:

- **Managing the shipyard:** creating projects, starting jobs, reading the review queue, and deciding ordinary items when the owner tells them to.
- **Using the memory while working** in a project: searching it, reading entries, looking up the tier for a path, and proposing what they learned.

The policy applies to these agents too. Tier 3 items can only be decided in the web app. Access is scoped per connection, so an agent working in one project sees only that project's memory.

First-version limit: on a single-user machine, an agent with shell access as the same operating-system user could read the owner's token. Real separation needs the shipyard to be hosted apart from the agents. This is accepted until the shipyard is used by a team.

## Relearn, in passes

Relearning a large product in one go would fill the queue with hundreds of proposals, and a queue the owner skims is a weak gate. Relearn therefore runs in passes that go deeper only where asked:

1. **Map pass.** The proposed code areas and one system map entry per area.
2. **Policy pass.** A proposed tier for each confirmed area, with evidence.
3. **Depth passes,** one area at a time: decisions, hotspots and drift, starting with the highest-tier areas.

Each pass ends in a review small enough to read properly, and later passes build on what the owner confirmed. A ticket that touches an area not yet learned in depth is the trigger to run a depth pass there.

**Partly built:** only the map pass (`relearn-map`) and the policy pass (`relearn-policy`) exist. There are no depth passes, and no ticket triggers one.

## Version one

Version one is reached when the shipyard can take one piece of work on itself from intent to merged change, under its own policy, reading its memory before and writing to it after. That covers Shape, Build and Learn with the memory in the middle.

It is proven on the shipyard project first. Other projects, existing ones included, are tests of it, and a small test project is as valid as a large one.

### Build order

0. **Housekeeping.** Fix what the first run exposed, and review the code.
1. **Use it on itself.** Agents building the shipyard reach its memory through the MCP layer. The map pass gives the shipyard its own code areas and system map.
2. **Policy pass.** The system proposes a tier for each confirmed area, with evidence, and the owner confirms.
3. **Shape: work items.** The owner states an intent, or one arrives from a signal such as an issue tracker. An agent drafts a short spec with acceptance criteria and a briefing from memory. The owner reviews it.
4. **Build under tiers.** With the project in act mode, an agent implements an approved work item on its own branch. The shipyard checks every changed path against the policy in code. The result is a change for the owner to review; changes that only touch tier 1 areas merge without waiting.
5. **Learn after merge.** A job proposes the memory updates the change implies: a decision entry, and a refreshed system map for the areas touched.

   **Partly built:** the learn job proposes `decision` or `system-map` entries only from what the owner said while settling the work item, not from the change itself ([Learn after merge](contract.md#learn-after-merge-memory-proposals-from-the-owners-answers)).

### After version one

- **Not built:** Relearn in depth on existing products: depth passes, a drift report (where documents and code disagree) and ticket briefings.
- **Not built:** Live signals from an error monitor.
- **Built:** incident entries, through the [incident review](contract.md#incident-review).
- **Built:** the bug count per area, through the [bug signal](contract.md#bug-signal).
- **Not built:** Keeping memory current as a project changes outside the shipyard.
- **Not built:** Product signals, end of life, and the portfolio view across projects.
- **Not built:** Hosting for a team.

Built since this spec was first written:

- **Built:** a [sandboxed shell for build and revise agents](contract.md#sandboxed-shell-for-build-and-revise-agents).
- **Built:** [project secrets](contract.md#project-secrets), given to the sandbox and kept out of what is stored.
- **Built:** [proof of work](contract.md#proof-of-work-the-building-agents-screenshots), the building agent's screenshots.
- **Built:** [flow metrics](contract.md#flow-metrics).
- **Built:** [checks on GitHub before a merge](contract.md#checks-on-github-before-a-merge).
- **Built:** the [setup check](contract.md#setup-check).
