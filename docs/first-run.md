# The first run: building the shipyard

5 December 2026. This is a record of how the first version of the shipyard was built in one session: what was decided, how the work was split, what it produced, what went wrong and what it taught us.

## Summary

- The first version was planned in conversation and then built by one coordinating agent and four parallel agents in about 25 minutes of build time.
- It produced a working core, a read-only worker, the first Relearn pass, a web app and an MCP layer: about 6,900 lines of source and 1,800 lines of tests.
- It registered two projects, ran one real Relearn pass on an existing private product for $1.40, and put 50 proposals in the review queue.
- The owner reviewed all 19 planning decisions the same day: 17 accepted (one edited first) and 2 rejected, both with useful reasons.
- No person has read the code yet. That is the main open risk, and it is the same risk the shipyard exists to manage.

## From idea to plan

The starting point was a blog post arguing that a software factory is not enough, because software has to be run, repaired and changed after it is built. The post made three commitments: knowledge has to last, decisions are split by blast radius, and accountability is always human.

Planning happened as a conversation with no code written. The owner brought ideas and the agent pushed back or built on them. The decisions that shaped the build were:

| Topic | Decision | Whose idea |
|---|---|---|
| First project | The shipyard itself, with an existing product second | Owner |
| Where memory lives | A central private yard, because the second project's team is not ready for files in their repository | Owner, overruling the agent's first recommendation |
| Kit and yard | Publishable software kept apart from private project knowledge | Agent |
| Areas and tiers | The system proposes them during Relearn or Shape; the owner confirms | Owner |
| Tier changes | Tightening is automatic, loosening always needs the owner | Agent |
| Review of knowledge | Governed by the same tier mechanism as code, starting from defaults and changing over time | Owner |
| Caps | Decisions and incidents never looser than tier 2; policy and ownership fixed at tier 3 | Agent |
| Form | Software with its own web interface, not procedures run from an agent's command line | Owner, overruling the agent's "files and procedures first" |
| MCP layer | Agents manage the shipyard and use its memory through the same core | Owner |
| Relearn | In passes, so each review is small enough to read | Agent |

Two of the agent's recommendations were overruled, and both times the result was better: the central yard made the cross-project view free, and building real software gave the review queue a proper home.

## How the build was organised

1. **Contract first.** The coordinating agent wrote the shared types (`src/core/types.ts`) and a contract document (`docs/contract.md`) covering the yard's file layout, the rules the core enforces, the HTTP API and the MCP tools. It also installed the dependencies, so the parallel agents would not collide.
2. **Four agents in parallel,** each owning separate folders and told to touch nothing else:

   | Part | Time | Result |
   |---|---|---|
   | Worker and Relearn map job | 3 min 23 s | 13 tests, plus one real agent call to prove read-only access |
   | Server and MCP layer | 4 min 38 s | 53 tests against a stub core |
   | Core | 5 min 7 s | 22 tests |
   | Web app | 13 min 26 s | Build passes; 44 of 45 browser checks against a mock API |

3. **Integration.** The parts were written without seeing each other and fitted on the first attempt: the type check was clean and all 88 tests passed once they were together.
4. **Real use.** The coordinating agent started the server, registered both projects through the MCP layer, proposed the planning decisions as review items, and ran the first Relearn pass.

Each agent built against a stand-in for the parts it depended on: the server against a stub core, the web app against a mock API, the job against a fake worker. That is why they could run at the same time.

## What was built

| Part | Files | Lines |
|---|---|---|
| Core (yard store, registry, policy, queue, memory, jobs) | 4 | 1,499 |
| Worker (Claude Agent SDK, and a fake for tests) | 2 | 208 |
| Jobs (Relearn map pass) | 2 | 257 |
| Server (HTTP API, tokens) | 3 | 513 |
| MCP layer (15 tools) | 1 | 456 |
| Web app | 15 | 3,922 |
| Tests | 6 | 1,824 |

What it does today: register a project; run the map pass of Relearn with a read-only agent and a spending cap; hold every proposal in a review queue; turn accepted items into memory files or policy changes, one git commit per action with the actor named; and enforce who may decide what.

## The first real results

**The shipyard project.** The 19 planning decisions went into its queue as tier 3 items proposed by an agent. The agent could not accept them, by design.

**The second project.** One map pass over an existing private product (a monorepo of several thousand files):

- 15 proposed code areas, a system map entry for each, and an overview: 31 review items.
- Cost: $1.40 of a $5 cap.
- The project's checkout was unchanged afterwards. The worker had only read and search tools, and the clone had pushing disabled.

**The owner's first review.** All 19 decisions were reviewed in the web app: 17 accepted, one of them edited first, and 2 rejected.

- *"What version one has to prove"* was rejected because the proof should not rest on one product. Building the shipyard will bring its own insights, the second project is a test, and simpler tests of a learned project are acceptable.
- *"The second project is observe-only"* was rejected because that decision is not about the shipyard.

Both rejections were right, and both are evidence that the queue works as a gate: the agent had written a decision into the wrong project's memory and had stated a success criterion more narrowly than the owner intended. Neither reached the memory.

## What went wrong

- **The test runner would not start.** A native package was missing after the first install (a known npm problem with optional dependencies). One agent found a workaround without touching shared files and reported it; the fix was one install at the root.
- **The first clone of the second project failed.** It tried SSH, which was not available. Cloning over HTTPS with the existing GitHub login worked.
- **Two agents' reports disagreed** about type errors in the core. It was a timing difference: one checked while the other was still writing. The final check was clean.

None of these needed the owner.

## Gaps the build exposed

Found by the agents while building, and not yet fixed:

1. Running the map pass twice can propose the same area twice while the first proposal is still pending, because the job cannot see the queue.
2. A job that stops at its budget asks "continue or not", but accepting that item does not yet restart anything.
3. The project list returns no counts, so the web app makes one extra request per project.
4. A job lists only the ids of what it proposed, so the job page loads the whole queue to show titles.
5. Activity entries are free text and cannot link to what they refer to.
6. The spec says the owner can revert an automatically accepted entry. That is not built, and nothing can edit a memory entry after it is accepted.
7. In the queue, a system map entry appears before the area it describes. The area should come first.
8. The owner's token is readable by any agent with shell access as the same user. The coordinating agent used it once, to load the web app in a headless browser for a read-only check. The limit is recorded in the spec.

## What was verified, and what was not

Verified:

- 88 unit tests and a clean type check.
- A full run on a throwaway yard with the free fake worker: create a project, run a job, accept an area and a system map entry, and see the memory file, the policy change and the commits appear.
- The real web app loading the real queue in a headless browser with no errors.
- A real worker run showing it could not write a file or read outside the project folder.
- An agent's token being refused on the owner's API.

Not verified:

- **No person has read the code.** Roughly 8,700 lines exist that nobody but agents has seen.
- Only one of the 31 proposals for the second project was read by the coordinating agent. Whether the map is right is for the owner to judge.
- The "you may not decide this" message was never seen in a browser, only in tests.
- Nothing has been run for longer than a few minutes, or restarted in the middle of a job outside tests.

## Cost

About $1.50 of agent spend through the shipyard itself: $1.40 for the map pass and about $0.08 for two small worker checks. The cost of the session that planned and built it is separate and was not measured.

## What this run says about the idea

- **The build was a factory run.** Agents wrote everything, quickly, and the tests are green. That is the easy part the blog post describes, and this run confirms it is easy.
- **The value showed up at the gate.** The two rejections are the most useful output of the day. They happened because proposals had to pass a person, and because the person read them one at a time.
- **Comprehension debt started on day one.** The shipyard now has more code than its owner has read. The 17 accepted decisions are the start of the answer, since they record why it is built this way, but there is no system map of the shipyard yet and no record of what the code does.
- **A contract made parallel work safe.** Writing the types and rules first, and giving each agent its own folders, is the reason four agents' work fitted together. This is a small version of Shape feeding Build.
- **Enforcing by access held up.** The worker's read-only limit and the agent's inability to accept tier 3 items were both tested for real and both held. The owner's token is the known exception.

## State at the end of the run

- Kit: `~/playground/factory`, git initialised, nothing committed.
- Yard: `~/playground/shipyard-yard`, 73 commits.
- Shipyard project: 17 decisions in memory, no code areas yet.
- Second project: 31 proposals pending review.

## Follow-up the same day

- The kit got its first commit.
- A code review of the source found 10 issues, 7 of them worth fixing before going further: a failed run losing its cost, a damaged policy file able to crash the server or block a project, a cancelled job freeing its slot too early, search patterns escaping the worker's read-only check, a tier lookup fooled by `..` in a path, relative repository paths, and an empty activity list for restricted agents. None was a hole in the approval rules.
- All 10 were fixed, together with gaps 1 to 7 above. Fixing the read-only check exposed one more hole the review had missed, a symlink case, which was closed too.
- The test count went from 88 to 119.
- The spec's "Version one" section was rewritten after the owner's rejection: version one is proven on the shipyard itself, taking one piece of work from intent to merged change, and other projects are tests.

## Later: the Code areas tab

28 December 2026. When `src/core/core.ts` was split into smaller files, the new files landed in the existing area at tier 3, and giving them their own areas meant proposing and accepting each area and then setting each tier. The **Code areas** tab of **Edit project** now lets the owner do it directly. It lists every area with its tier and paths, and a last row for files in no area, which are governed as tier 3. From there the owner can:

- **Create** an area and choose the tier it starts at.
- **Edit** an area's name, description and paths. Its id never changes, because specs and memory refer to it.
- **Split** some of an area's paths into a new area, which keeps the tier of the area they came from.
- **Delete** an area. Its files fall to no area, so they are governed as tier 3.

**Preview** lists each file that would change area or tier, marked tighter or looser. When any file's tier changes, in either direction, **Save** stays disabled until the confirm tick is checked. A path listed exactly the same in another area is refused with that area's name. A more specific pattern is allowed and shows in the preview. Every change is recorded in the activity log and the yard's history, with who made it and which files changed tier.

![The Code areas tab, from mock data: a new area "Schemas" at tier 1, with a preview showing two files moving from no area (tier 3) to tier 1, marked looser, and Save disabled until the confirm tick is checked.](images/code-areas-tab.png)

An agent whose token has the management tools can only propose the same four changes, with `propose_area_create`, `propose_area_edit`, `propose_area_split` and `propose_area_delete`. Each puts an area item in the review queue for the owner and returns the same preview. Loosening still needs the owner.
