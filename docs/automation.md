# What runs by itself

The shipyard turns a piece of work into a change in steps: shape a spec, accept it, build, review, merge, learn. On a new project, every step waits for you to click. Five switches let some steps start by themselves. Three of them start agent jobs, which cost money. Two of them take decisions away from you.

This page is for someone who has never used the shipyard. [`contract.md`](contract.md#automation-steps-that-start-by-themselves) is the precise description. Where this page and the contract disagree, the contract is right.

## The five switches

You find them under **Edit project**, in **Automatic steps**. Each one is off until you turn it on.

**Shape new work items as they arrive** (`shapeOnArrival`). When a work item is created (from a GitHub issue, by you, or by an agent), an agent drafts its spec for you to review. Shaping only reads the project, so it works in observe mode too.
- Off: a new issue shows up as a work item with status `new`, and its page has a **Shape this work item** button.
- On: a new issue shows up already being shaped, and its spec soon waits for you in the review queue.

**Build when a spec is accepted** (`buildOnSpecAccepted`). When a spec is accepted, an agent starts building the change on its own branch. The change then goes through review as usual. It only works when the project is in `act` mode.
- Off: after you accept a spec, the work item is `ready` and waits for you to press **Build this work item**.
- On: accepting the spec starts the build. One budget covers the build and the review and revisions that follow it.

**Accept specs that stay in tier 1 areas** (`acceptTier1Specs`). The shipyard accepts a spec itself if every area it names is at tier 1 now and it has no open questions. Any other spec waits for you. It only works in `act` mode. It starts no job, so it has no budget.
- Off: every spec waits for you in the review queue.
- On: a spec that only touches tier 1 areas shows as "Spec accepted automatically". If its change then touches anything that is not tier 1, the change is held for you.

**Let the shaping agent record assumptions** (`assumeInTier1`). The shaping agent may settle small open points itself, as assumptions written in the spec with its reasons. It starts no job, so it has no budget.
- Off: each assumption is turned into an open question for you before the spec is stored.
- On: the spec lists the agent's assumptions. Together with the switch above, a spec whose only open points are assumptions is accepted with nobody asked. You can still replace an assumption while a spec waits.

**Learn from answers after a merge** (`learnAfterMerge`). When a work item's change is merged, an agent reads what you said while settling it and proposes decisions and system map entries for the memory. A work item with nothing you said to learn from starts no job. See [How the shipyard learns](learning.md#learn-after-merge).
- Off: you can start the learn job from the work item page.
- On: the proposals appear in the review queue after the merge. Nothing is written to memory until you accept one.

## Three levels

A level is a quick way to set the five switches. It is not stored: the project only keeps the switches. Edit project shows which level the switches match, or **Custom** when they match none.

| Level | Switches on | Default budgets |
|---|---|---|
| By hand | none | none |
| Assisted | Shape new work items as they arrive, Learn from answers after a merge | $5 per shaping job, $5 per learn job |
| Hands-off for tier 1 | all five | $5 per shaping job, $100 per build, $5 per learn job |

**By hand** is the default when you register a project.

## What it costs, and how budgets stop a job

Each switch that starts a job has a budget in US dollars, and every job it starts gets that budget. The budget is per job, not per day or per project. When a job reaches its budget, it stops and puts an item in your review queue asking whether to continue. A switch that starts jobs cannot be turned on without a budget greater than 0.

- **By hand** spends nothing unless you click.
- **Assisted** spends agent money on every new issue, up to the shaping budget each. A check of GitHub that finds twenty new issues can start twenty shaping jobs. Labels that are left for people (`human-needed` by default) keep an issue out.
- **Hands-off for tier 1** also spends up to the build budget on every accepted spec, and fewer decisions reach you.

A project runs one job at a time unless you raise **Jobs at a time**. When it is busy, an automatic start waits its turn, oldest work item first. A failed or cancelled automatic job is not retried.

## Watching the default branch on a schedule

**Watch the default branch after a merge** (`automation.watchDefaultBranch`) reads the CI runs of each merge the shipyard makes, records each red run with its class (likely flaky, likely broken by a change, or unknown) and acts on it. On its own it never sees a merge made by hand on GitHub, or a run started again after the merge's runs finished.

**Watch the default branch on a schedule** (`schedule.watch`) closes that gap. It sits under the switch above in **Edit project** and can only be turned on while that switch is on. It is off by default and starts at every 30 minutes; the shortest interval is 5 minutes.
- At each turn it reads the default branch's recent runs and records each finished run it has not recorded yet, red or green, the same way as after a merge. A run the after-merge watch already recorded, or a run of a merge the after-merge watch is still reading, is left to that watch, so no run is recorded twice.
- A red run here is never called "likely broken by a change", because there is no shipyard merge to blame, so it opens no incident. A flaky failure that repeats still counts towards the hotspot and the improvement work item.
- A turn is skipped while a work item the watch created is still `new` or a hotspot it wrote is still pending, so proposals do not pile up. The activity log says so (`schedule.skipped`). A turn that finds no new finished run is noted only in the server log.
- It only reads GitHub: it starts no job, takes no job slot and costs nothing. Turning off the switch above stops it but keeps the setting.

## Rechecking code areas on a schedule

Code areas drift as the code changes: a new file lands under a broad pattern while an area named for it exists, or an area keeps only its tests. **Recheck code areas** (`schedule.recheckAreas`, in **Edit project** on the General tab) starts the `recheck-areas` job every few days. It is off by default and starts at every 7 days with a budget of $5. You can also start it by hand under **Relearn and jobs** on the project page.
- It first compares the areas with the tracked files at no cost: patterns that match no file, areas whose only files are tests, files caught by a broad pattern while an area is named for them, and files in no area. When it finds nothing it ends there, costs nothing and calls no agent.
- When it finds something, a read-only agent proposes area changes (edit, split, delete, or create for files in no area) with evidence. Each waits for you in the review queue as an area change only you can accept, in the web app. The job page lists the findings and the proposals together.
- Areas that already have an area change waiting for you are left out, so a second run does not propose them again.
- A turn is skipped while area changes from an earlier recheck still wait for you, or when the project is busy; the activity log says so (`schedule.skipped`). A turn with no new commit since the last recheck, or one that finds nothing, is noted only in the server log.

## Who can change them

Only the owner, in the web app: on the registration form, or later under **Edit project**. An agent cannot change them. The MCP tool that registers a project offers no switches, so a project registered by an agent has every switch off, and the core refuses switches at registration from anyone but the owner in the web app.

## Two things that surprise people

1. **Nothing runs by itself on a new project until you choose a level.** A project registered with **By hand** waits for a click at every step. It is not stuck.
2. **Tier 1 automation does nothing until tiers are accepted.** On a project with no confirmed code areas, every file is in no area, so every change counts as tier 3. An accepted area starts at tier 0. Until you map the project and accept a tier 1 for some areas, **Accept specs that stay in tier 1 areas** accepts nothing.

## Trusted authors, for public repositories

On a public repository anyone can open an issue. With **Shape new work items as they arrive** on, each of those issues would start a shaping job at your cost and put a stranger's text in front of an agent. With **Accept specs that stay in tier 1 areas** and **Build when a spec is accepted** also on, a stranger's issue could go all the way to a merged change.

Under **Edit project**, in **Signals**, each GitHub signal has a **Trusted authors** field: GitHub usernames, separated by commas. Case does not matter and a leading `@` is dropped. Only you, in the web app, can change it; each change is logged and committed in the yard. When the list is set:

- Every open issue still becomes a work item, so you see everything.
- An issue whose author is on the list is shaped on arrival as before.
- An issue from anyone else, or with no known author (a deleted account shows as `ghost`), stays `new`. The activity log says "not shaped automatically: @someone is not a trusted author". You can shape it by hand.
- A spec for such an issue is never accepted automatically, even when you shaped it by hand and every area it names is at tier 1. The review item says why. Accepting it is your decision.
- Work items you or an agent create by hand are not affected.

With the field empty, every author is trusted, as before. When shaping on arrival is on, no list is set and GitHub reports the repository as public, Edit project shows a warning.

## Issues that were already open

The first time the shipyard reads a project's GitHub issues, every open issue becomes a work item. These are not shaped by themselves, whatever the level, so turning on Assisted on a project with a long backlog does not start one job per old issue. **Shape new work items as they arrive** applies to work items created after that first read. If the first read found no issues, the next read that finds some counts as the first.

The project page says how many of those issues are still waiting and offers to shape them, one by one with **Shape**, or all at once with **Shape all**, which shows the total budget before starting.
