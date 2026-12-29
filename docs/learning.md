# How the shipyard learns

The shipyard learns from three things: what the owner said while settling a piece of work, the bugs fixed in each code area, and incidents. None of them changes the memory or a tier behind the owner's back. Each one proposes, and the owner decides.

[`contract.md`](contract.md) is the precise description. Where this page and the contract disagree, the contract is right.

The screenshots come from the web app's mock data (`SHIPYARD_MOCK=1`), not from a real yard.

## At a glance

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

Nothing reaches the memory or the policy without a decision. Learn runs when its switch is on and the owner said something while settling the work.

## Learn after merge

After a work item's change merges, a `learn` job reads what the owner said while settling it: answers to open questions, replaced assumptions, and notes on rejected specs and changes. It proposes `decision` or `system-map` memory entries, so the next shape job does not ask the same thing again.

- Each proposal must quote something the owner said on that work item. A proposal that repeats an existing entry or a pending item is dropped.
- Proposals go to the review queue at the tier the policy gives their kind. Nothing is written to memory any other way.
- It starts by itself only when the project's "Learn from answers after a merge" switch is on, with a budget. It can also be started from the work item page.

See [Learn after merge](contract.md#learn-after-merge-memory-proposals-from-the-owners-answers).

## Bug signal

A bug says the area it was fixed in was less safe than its tier assumed.

### What counts

- A work item is a bug when its GitHub issue is labelled `bug` (weight 1) or `incident` (weight 2). Case does not matter. The labels are fixed, and other sources are never bugs.
- It counts once its change has merged, at the merge time, once in each code area its change touched. Files in no area count nowhere. Dropped items and unmerged changes count nowhere.
- Nothing is stored for the counts. They are worked out from the yard's records each time, so a restart loses nothing.

See [Count](contract.md#count).

### The proposal

After every merge, the shipyard adds up, for each code area at tier 1 or 2, the weights of the bugs merged in the last `windowDays`. Bugs from before the area's last decided bug-signal proposal do not count again. When the sum reaches `threshold`:

- It proposes raising that area's tier by one, with the bugs as evidence (title, issue, merge commit, date and weight). The item waits in the review queue. **Only the owner, in the web app, can accept or reject it.** Agents and MCP are refused.
- Accepting changes the tier. Rejecting changes nothing, and the signal stays quiet for that area for `quietDays`.
- The signal never changes a tier by itself and never proposes a lower one. Tier 3 cannot go higher, and tier 0 is left alone.
- With the tier proposal, it proposes a **hotspot** memory entry naming the area, the count and the bugs. The hotspot stands on its own, whatever the owner decides on the tier.
- A failure of the signal is logged and never undoes the merge.

See [Proposal](contract.md#proposal-core).

### Settings

The settings live in `shipyard.yaml` in the yard. No page in the web app and no MCP tool sets them, so edit the file by hand:

```yaml
bugSignal:
  windowDays: 30   # how far back bugs count
  threshold: 3     # weighted bugs that trigger a proposal
  quietDays: 30    # quiet time after the owner rejects a proposal
```

Each one is optional, and these are the defaults. A value that is not a positive whole number makes the file invalid. See [Settings](contract.md#settings).

### Bugs by area

The project's **Metrics** tab has a **Bugs by area** table. For the chosen period it shows each area with a bug, its weighted count (an incident counts as two) and its tier now. Unlike the signal, this count does not start again after a decided proposal.

![The Bugs by area table on the Metrics tab, from mock data: Reader with 2 bugs at tier 2, Documentation with 1 bug at tier 1.](images/bugs-by-area.png)

See [Flow metrics](contract.md#flow-metrics).

## Incident review

A work item is an incident when its GitHub issue is labelled `incident`. Its fix is shaped, built, reviewed and merged like any other work.

### The step

- When an incident's fix merges, the work item goes to **Incident review** instead of Done. Its pull request does not close the issue.
- The owner can also start the review of an incident that has no change yet.
- The learn job still runs after an incident's merge, and the bug signal and Metrics count the incident as merged.

See [The stage](contract.md#the-stage).

### The five whys

The `incident-review` job asks a read-only agent to draft the review: what happened, up to seven whys, contributing factors and proposed actions. It reads the issue, the spec, the merged change, the history of its files and earlier incident entries. Each answer cites evidence, or is marked as a guess with a question for the owner. Every draft carries a fixed sentence: the agent sees only the code, its history and the issue, not production logs or monitoring.

The owner can confirm, correct, replace or remove each why, answer the agent's questions, and ask for a redraft, which keeps the owner's answers.

![The incident review panel of a work item, from mock data: the limitation, the redraft budget, what happened, and the whys with who answered each.](images/incident-review.png)

See [Drafting](contract.md#drafting).

### Deciding

**Only the owner, in the web app, can edit, accept or skip an incident review.** This holds whatever the incident knowledge tier is. No agent token or MCP tool can decide one, though an agent can start the drafting job.

- **Accept** writes one `incident` memory entry with what happened, the whys and their evidence, the factors, the actions and the limitation. It creates only the actions the owner ticks: a new work item, a guide, a memory proposal, or a `tier` proposal. **A review never changes a tier itself.** A `tier` action only puts a proposal in the queue for the owner to decide.
- **Skip** needs a reason and writes no memory.
- Either way the work item becomes Done, and the shipyard comments on the GitHub issue and closes it. If closing fails, the issue stays open and the decision stands.

See [Deciding: the owner only](contract.md#deciding-the-owner-only).

## Not built yet

- Live signals, such as webhooks or an error monitor. Bugs and incidents are known only from labelled GitHub issues.
- Automatic tightening after an incident. Today an incident changes no tier by itself, and the bug signal only proposes.
