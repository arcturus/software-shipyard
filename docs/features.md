# Features

What the shipyard does today, by stage. [`contract.md`](contract.md) is the precise description of each rule, and [`spec.md`](spec.md) describes the intended product, including the parts that are not built.

## Taking on a project

- Register a project from the web app or from an agent through MCP. A project with a remote and no checkout is cloned for you.
- **Relearn** an existing code base in passes: a read-only agent proposes code areas and a system map, then a tier for each area with evidence from the code and its history.
- Files added by a merged change are mapped to an area afterwards. Files in no area are listed for the owner to map.

## From issue to spec

- Open issues become work items, on demand or on a schedule (every 5 minutes at least). Images attached to an issue are read too.
- A shaping agent drafts a spec with acceptance criteria, the areas it touches, open questions and the memory it relied on.
- The owner answers open questions in the web app. Optionally the agent records small assumptions itself, and specs that stay in tier 1 areas are accepted automatically.
- **Status labels on the issue.** In act mode, a work item's GitHub issue carries one label for its status: `shipyard:shaping`, `shipyard:spec-review`, `shipyard:ready`, `shipyard:building`, `shipyard:reviewing` or `shipyard:awaiting-review`. The label is removed when the item is done, dropped or back to new. A label that cannot be set is only a warning in the server log.

## From spec to merge

- A build agent works on its own branch in a separate git worktree.
- When a build fails its checks, open the job's page: the whole output of every failed setup or check command is there to open or download. If the checks still fail after the two repair rounds, the work item page shows the failing part of the output and the agent's commits, kept on a local branch `shipyard/<work item>-failed` that is never pushed.
- A second agent reviews every change without seeing the builder's account. The shipyard, not the reviewer, decides whether a review passed.
- Up to three rounds of revise and review, then a wait for the checks GitHub runs on the pull request. Failed checks go back to be fixed with their logs.
- One to four jobs at a time per project, with merges one at a time.
- A spending cap on every job, and one budget for a whole change.

## The autonomy policy

The tier of a change comes from the code areas it touches. The highest tier wins. The README has the [table of tiers](../README.md#tiers).

Some facts raise a tier 1 change to the owner whatever its paths say: a new or changed dependency, a change that goes beyond its accepted spec, a criterion only a person can verify, or a review that still fails after three rounds. The shipyard says which rule applied and why.

Tightening a tier needs no approval and applies at once. Loosening one always needs the owner. The bug signal and the incident review only propose a higher tier.

The owner manages the areas themselves on the **Code areas** tab of Edit project: create an area at a chosen tier, edit its name, description and paths, split some of its paths into a new area at the same tier, or delete it so that its files fall to tier 3. A preview lists each file that changes area or tier, marked tighter or looser, and any tier change waits for a confirm tick. The same path listed in two areas is refused. An agent with the management tools can only propose these changes over MCP; they wait in the review queue for the owner.

## Sandbox, secrets and proof of work

An optional sandbox gives build and revise agents a shell that writes only in the worktree and `/tmp`, hides the rest of your home folder, and reaches only the hosts you allow. With it on, the project's setup and check commands run in it too. Project secrets are given only to sandboxed commands, and the build agent takes screenshots as proof of work. [`sandbox.md`](sandbox.md) has every setting, the macOS notes and the known limits.

## Memory and oversight

- A review queue where every proposal is accepted, edited or rejected. Accepted items become memory entries, policy changes or specs in the yard.
- After a merge, a learn job proposes memory entries from what the owner said while settling the work.
- **Flow metrics** per project: time to merge, time waiting for a person, the share merged untouched, why changes waited, and cost per merged change.
- A chat with an agent for each project, and browser notifications while the app is open.
- Claude skills installed on the machine can be enabled for shaping, build and review agents, once for the whole shipyard.

## The yard

The yard is where the shipyard keeps everything it knows about your projects. It is a private git repository on your machine, separate from the shipyard's code and from your projects' repositories. The shipyard creates it on first start, in `~/.shipyard/yard` or where `SHIPYARD_YARD` points.

What you get from it:

- **A history of who did what.** Every action is one commit whose message names the action and the actor, for example `item.accepted demo/q-20261205-ab12 by human:owner via web`. `git log` in the yard is the audit trail, for people and agents alike.
- **For each project:** its settings, its autonomy policy (the code areas and their tiers), its memory entries by kind, such as the system map, decisions and incidents, and every work item with its intent, its accepted spec and the record of its change.
- **Every proposal and its decision.** Queue items stay in the yard after they are accepted, edited or rejected, with the note that was given.
- **For the whole shipyard:** the guides with each accepted version, the shipyard's settings, and an activity log with one line per event.
- **Plain files.** Everything is Markdown and YAML, written to be pleasant to read directly, so you can search it with `grep`, open it in an editor or point another agent at it.
- **Yours to back up and move.** It is an ordinary git repository: add a private remote and push it, or copy the folder to another machine.
- **Nothing in your project's repository.** The shipyard writes its files to the yard only; your repository receives branches and pull requests with the change itself.

What is kept on the machine but not committed, in the yard's `.state` folder: the tokens, the values of project secrets, job records with their transcripts and the output of failed checks, chat history, proof of work screenshots, and the working copies builds run in. A backup of the yard's git history does not include these.

[`contract.md`](contract.md#the-yard-private-data) has the exact file layout.

## Learning from bugs and incidents

[`docs/learning.md`](learning.md) explains everything the shipyard learns from, with screenshots.

- **Bugs are counted per code area.** A merged work item whose GitHub issue is labelled `bug` counts 1, and one labelled `incident` counts 2, in each area its change touched. ([Bug signal: Count](contract.md#count))
- An area at tier 1 or 2 is flagged when its count over the last `windowDays` reaches `threshold`. A rejected proposal stays quiet for `quietDays`. The defaults are 30, 3 and 30, set by hand in `shipyard.yaml`. ([Settings](contract.md#settings))
- **The signal proposes raising the area's tier by one, with the bugs as evidence.** Only the owner decides, in the web app. The signal never changes a tier by itself and never lowers one. ([Proposal](contract.md#proposal-core))
- With it, a hotspot proposal names the area, the count and the bugs. ([Proposal](contract.md#proposal-core))
- **Bugs by area** on the Metrics tab shows the count per area for the chosen period, with each area's tier now. ([Flow metrics](contract.md#flow-metrics))
- **Incident review.** After an incident's fix merges, the work item waits in an `incident-review` step. An agent drafts the five whys, with evidence. Only the owner, in the web app, edits, accepts or skips the review. ([Incident review: The stage](contract.md#the-stage), [Deciding: the owner only](contract.md#deciding-the-owner-only))
- Accepting writes an incident memory entry and changes no tier by itself. A `tier` action only proposes a tier change for the owner to decide. ([Deciding: the owner only](contract.md#deciding-the-owner-only))
- Once the review is accepted or skipped, the GitHub issue is closed. ([The stage](contract.md#the-stage))
