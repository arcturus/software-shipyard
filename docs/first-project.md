# Your first project, step by step

This page goes through a first run, from registering a project to its first merged change. It shows where each step is in the web app. [The steps in short](#the-steps-in-short), at the end, lists them without the pictures.

> [!NOTE]
> The pictures show an imaginary project, **Lantern Notes**, from the web app's mock data (`SHIPYARD_MOCK=1`). They do not come from a real yard. The project, its repository `example_invalid_owner/lantern-notes`, its people and its issue are invented. To retake the pictures, run `npm run docs:screenshots`. It builds the web app, serves it in mock mode and writes the pictures to `docs/images/first-project/`. It needs the browser the shipyard uses for screenshots: `chromium`, `chromium-browser` or `google-chrome` on the path, or `SHIPYARD_BROWSER` set to its full path. Each stage can also be opened by hand in mock mode (`npm --prefix web run preview:mock`) by adding `?mockStage=<stage>` to a page's address. The stages are listed in `web/mock/first-project.ts`.

Each job that calls Claude stops at the budget you give it. Every amount below is a default, and you can change it before you press the button.

## 1. Register the project

Open the address the server prints and choose **Add a project**. Give a name, the owner, and the checkout path or the repository's remote. A GitHub remote can be written `owner/name`, `https://github.com/owner/name` or `git@github.com:owner/name.git`. With a GitHub remote, the form offers the repository as a GitHub signal. Without one, add the signal yourself with **Add a signal**, as here. Registering calls no agent and costs nothing.

A signal is read only at certain times. One check runs as soon as the project is added. After that, open issues are read on the schedule (**Check GitHub on a schedule**, on by default, every 5 minutes) or when you press **Check GitHub** on the project page. **Map the project after registering** is not ticked by default. If you tick it, the map pass starts as soon as the project is added, within its budget (default $3).

**Build and checks** takes the project's setup commands, which prepare a fresh working copy (for example `npm ci`), and its check commands, which test a change before it reaches you or merges (for example `npm test`). Both are optional, one per line, at most 10 of each, and you can change them later under **Build and sandbox** in **Edit project**. Lantern Notes adds them later, in step 7. With no check commands, nothing tests a change before it reaches you, and changes in tier 1 areas wait for you instead of merging on their own. When the level you choose builds by itself (**Hands-off for tier 1**) and there are no check commands, the form says so under the level; it does not stop you saving. Edit project shows the same notice under **Build when a spec is accepted**.

**What runs by itself** decides what starts without your click. **By hand**, the default, starts nothing: every step waits for you. **Assisted** shapes new work items and learns after a merge, each job within its budget (default $5 each). **Hands-off for tier 1** also builds accepted specs and accepts specs that stay in tier 1 areas (a build's default budget is $100). You can change the level later under **Automatic steps** in **Edit project**. See [`automation.md`](automation.md).

![The Add a project form, filled in for Lantern Notes: a local checkout path, the "Map the project after registering" box unticked, a GitHub signal for example_invalid_owner/lantern-notes, "Check GitHub on a schedule" ticked with a check every 5 minutes, an empty "Build and checks" section with npm ci and npm test as placeholders, and "What runs by itself" set to By hand.](images/first-project/01-register.png)

## 2. Read the Getting started list

After **Add project**, the project page shows a **Getting started** list. Each step is marked to do, running, waiting for you or done, and the step you can take now has a button or a link. Paid steps start only when you press their button. Here **Read issues** is already done, because the schedule is on. The first check found no open issue.

![The Getting started list of the new project. Map the project is to do, with a Map pass form, a budget of 3 dollars and a highlighted "Start the map pass" button. Review the proposed code areas, Propose tiers, Review the proposed tiers, Let agents work and Add check commands (optional) are to do. Read issues is done.](images/first-project/02-getting-started.png)

## 3. Run the map pass and see what it proposes

Press **Start the map pass**. The map pass is an agent that reads the checkout and proposes code areas, with one system map entry for each area. It calls Claude and stops at its budget (default $3). With **Then propose tiers** ticked, as it is by default, the policy pass starts by itself later (see step 5). The job's page shows what the job spends and its log while it runs.

![The job page of the running map pass: Running, the "Then propose tiers" note with a budget of 5 dollars and a "Cancel the policy pass" button, 0.62 of a 3 dollar budget spent, and two log lines.](images/first-project/03-map-pass-running.png)

When the map pass ends, its proposals wait for you in the review queue. The Getting started list links to them.

![The Getting started list after the map pass: Map the project is done, and Review the proposed code areas is waiting for you, with a highlighted link "Review 3 proposed areas" and the line "An accepted area starts at tier 0."](images/first-project/03-map-pass-review.png)

## 4. Review a proposed area

Open a proposed area to see its paths, the agent's reasoning and its evidence. **Accept** adds the area to the autonomy policy at **tier 0** (observe), and **Reject** drops it. The map pass proposes no tiers. Deciding costs nothing.

![The review queue filtered to code areas, with Area: Editor open: its paths app/editor/**, its reasoning and evidence, and the highlighted "Your decision" box saying that accepting adds this code area to the autonomy policy at tier 0 (observe) and that its tier is proposed separately.](images/first-project/04-area-open.png)

## 5. Areas accepted: still at tier 0

Accepted areas start at tier 0. Agents cannot change their files yet. The project page says so above the Getting started list, until each area has a tier that you accepted or set. A build that touches one of these files is refused, with a pointer to the policy pass. You can also set the tiers yourself under **Code area tiers** in Edit project.

Because **Then propose tiers** was ticked, the policy pass started by itself when you decided the last area. It stops at its budget (default $5). You can cancel it from the map pass's job page before it starts.

![The project page after the three areas were accepted: a highlighted warning that 3 code areas are still at the starting tier 0 and agents cannot change their files, with a "Go to the policy pass" button. In the Getting started list, Propose tiers is running, and a note says the policy pass started by itself after the map pass.](images/first-project/05-areas-at-tier-0.png)

## 6. Review the proposed tiers

Tiers come from the policy pass, not from the map pass. The policy pass proposes one tier for each confirmed area, with its evidence, and each proposal waits in the review queue. A tier change is a tier 3 item: only you, in the web app, can accept it. Here the policy pass proposes tier 2 for the editor, tier 3 for sync and tier 1 for the documentation.

![The review queue filtered to tier changes, with three proposals. "Let agents propose changes to the editor" is open: from tier 0 (Observe) to tier 2 (Agent proposes), with its reasoning and its highlighted evidence.](images/first-project/06-tiers-proposed.png)

## 7. Tiers accepted: the Autonomy policy tab

Once you accept them, the tiers are in effect. The project page's **Autonomy policy** tab lists each code area with its paths and its tier. Tier 1: an agent's change merges by itself once its checks and the agent review pass. Tier 2: an agent proposes and you accept. Tier 3: only you accept, in the web app. In `observe` mode agents still write nothing, whatever the tiers say.

To let agents work, open **Edit project**. On the **Build and sandbox** tab, add the commands that prepare and check a change (here `npm ci`, then `npm run typecheck` and `npm test`), and consider the sandbox. On the **Agents** tab, under **What agents may do**, switch the project from `observe` to `act`. That finishes Let agents work and Add check commands. The last step, **Choose what runs by itself**, is now open: it recommends **Assisted** next, and **Hands-off for tier 1** once a few changes have gone through, with a link to **Automatic steps** in Edit project and to [`automation.md`](automation.md). Lantern Notes stays **By hand** for this walkthrough, so press **Hide this list**; you can bring it back under **Edit project**.

![The Autonomy policy tab of Lantern Notes: a note that the project is observe-only, and the code areas Editor at tier 2 (Agent proposes), Sync at tier 3 (Human-led) and Documentation at tier 1 (Agent alone).](images/first-project/07-policy-tab.png)

## 8. The first issue: shape it into a spec

When someone opens an issue in the repository, the next scheduled check turns it into a work item. It is free and writes nothing to GitHub. With **By hand**, nothing more happens until you open the work item and press **Shape this work item**. Shaping is an agent that reads the code and the memory and drafts a spec with acceptance criteria. It calls Claude, with a default budget of $2.

The spec waits for you in the review queue. Answer or discard its open question, then accept the spec, or reject it to send the work item back. Accepting costs nothing. It makes the work item ready to build.

![The review queue with "Spec: Export a note as a Markdown file" open: what changes and how, three acceptance criteria, the areas it touches (Editor at tier 2, Documentation at tier 1) with governing tier 2, and the highlighted open question "Should the file be named after the note's title or after the date it was written?", with Answer and Discard buttons.](images/first-project/08-spec-open-question.png)

## 9. Build it, then read the change

On the work item, press **Build this work item** (default budget $5). That one budget covers the whole change, from the build to the merge. A build agent writes the change on its own branch, in a separate worktree. Then the shipyard runs your check commands. A second agent reviews the change against the spec. Both agents call Claude.

![The work item "Export a note as a Markdown file" while it builds: the Building step, and a Building box saying that an agent is implementing the accepted spec in its own worktree, with a "Follow the job" button and 0.73 of 5 dollars spent so far.](images/first-project/09-build-running.png)

A tier 2 change comes to you. The review queue shows the files with their areas and tiers, the checks the shipyard ran, the agent review with each acceptance criterion, and the diff. This project has no GitHub remote, so there is no pull request. With a GitHub repository in `act` mode, the shipyard pushes the branch and opens a pull request first.

![The change in the review queue: four files changed in the Editor (tier 2) and Documentation (tier 1) areas, governing tier 2, two passed checks run in the sandbox, and a passed agent review, round 1, with one suggestion and all three criteria met.](images/first-project/09-change-review.png)

The build agent can also hand over screenshots as proof of work, each under the criterion it shows. The shipyard checks only that each one is an image. The captions are the agent's own.

![The proof of work of the change: one screenshot of the invented app's editor with an "Export as Markdown" button in its toolbar, under the first acceptance criterion. The other two criteria have no screenshot.](images/first-project/09-proof-of-work.png)

## 10. Accept: the change merges

**Accept** merges the change. Without a GitHub repository it merges into the default branch of the local checkout, and nothing is pushed. The work item is done. Its page offers **Learn**, an agent that proposes memory entries from how you settled the work item. Learn calls Claude (default budget $1). Each of its proposals waits in the review queue.

![The work item after the merge: every step ticked through Done, a Done box saying the change was merged into the default branch of the local checkout and nothing was pushed, and a Learn box with a budget of 1 dollar.](images/first-project/10-merged.png)

The project page shows no Getting started list, because it was hidden in step 7. A project kept by hand keeps **Choose what runs by itself** open, so its list stays until it is hidden; you can bring it back under **Edit project**.

![The Lantern Notes project page after the merge: 0 pending review, 3 memory entries, 0 open work items, 3 code areas and 4.65 dollars spent so far, with no Getting started list.](images/first-project/10-project-page.png)

## 11. Check the Setup page

**Settings**, **Setup** tab, shows whether this machine has what the shipyard needs: Node, `git`, `gh` and its login, the Claude login, the sandbox tools, a browser for screenshots and the built web app. Under each check that is not ok, it says what to do. **Check again** runs the checks again, and also checks each project's GitHub read and push access. Checking costs nothing.

![The Setup tab of Shipyard settings: a Check again button, the time of the last check, and every check OK except "Browser for screenshots", which is missing but optional, with how to install Chromium.](images/first-project/11-setup.png)

## The steps in short

1. Open the printed address and register a project with its GitHub repository, written as `owner/name`, `https://github.com/owner/name` or `git@github.com:owner/name.git`; `owner/name` is stored as `https://github.com/owner/name`. With a GitHub remote, the form offers the repository as a GitHub signal; keep it to have its open issues read. With a GitHub signal, the form also offers a scheduled check, on by default every 5 minutes, and one check runs as soon as the project is added. With a checkout path or a remote, the form also offers **Map the project after registering**, not ticked by default, with a budget (default $3): ticked, the map pass starts once the project is added. If a step after registering fails, the project is still added and its page says why.

   The form also asks for the project's **Build and checks**, both optional: setup commands that prepare a fresh working copy (such as `npm ci`) and check commands that test a change before it reaches you or merges (such as `npm test`), one per line, at most 10 of each. You can change them later under **Build and sandbox** in **Edit project**. With no check commands, nothing tests a change before it reaches you, and changes in tier 1 areas wait for you instead of merging on their own; the form says so when you choose a level that builds by itself.

   The form also asks **What runs by itself**, with three levels: **By hand** (the default: every step waits for your click and nothing is spent without one), **Assisted** (new work items are shaped and learning runs after a merge, each job within a budget) and **Hands-off for tier 1** (all five automatic steps, including building and accepting specs that stay in tier 1 areas). A level only sets the switches; the project page shows the current level, and you change it later under **Automatic steps** in **Edit project**. Issues already open at the first read of GitHub are never shaped by themselves; the project page offers to shape them. See [`docs/automation.md`](automation.md).

The project page then shows a **Getting started** list with the same steps as below, each marked to do, running, waiting for you, done or not yet, with a button or link for the next one. Paid steps start only when you press their button. The list goes away once every step is done; you can hide it, and bring it back, under **Edit project**.

2. **Map the project**: run the Relearn map pass. A checkout holding only a README, a licence, `.gitignore` or `.gitattributes` has nothing to map yet, and the step says so. Until an area is confirmed, every file is in no area, so every change is treated as tier 3 and waits for you.
3. **Review the proposed code areas** in the queue. An accepted area starts at tier 0: agents cannot change its files. The map pass proposes no tiers.
4. **Propose tiers**: the policy pass starts by itself once the last area the map pass proposed has been decided, with at least one area confirmed, when you started the map pass under **Relearn and jobs** with **Then propose tiers** ticked, as it is by default (its budget is set next to it, default $5). Untick it to run the policy pass yourself. You can cancel it from the map pass's job page before it starts, and run the policy pass by hand at any time. Every tier it proposes still waits for you.
5. **Review the proposed tiers**: accept or change each, or set them by hand under **Code area tiers** in Edit project. To create, edit, split or delete areas yourself, use the **Code areas** tab there. Until then the project page counts the areas still at their starting tier 0, and a build that touches one of their files is refused with a pointer to the policy pass. To keep an area at tier 0 on purpose, tick **Keep it at tier 0 on purpose** there.
6. **Let agents work**: consider the sandbox, and switch the project from `observe` to `act`. The step points to the check commands in the next step.
7. **Add check commands (optional)**: done once the project has at least one check command. Skip it if the project relies on CI only.
8. **Read issues** (with a GitHub signal): open issues become work items at each check, or when you choose **Check GitHub**. Shape one.
9. **Choose what runs by itself**: shown as "Not yet" until the project is in `act` mode and no confirmed area is at its starting tier 0. It recommends **Assisted** next, and **Hands-off for tier 1** once a few changes have gone through, with a link to **Automatic steps** in Edit project and to [`docs/automation.md`](automation.md). Done once any automatic step is on. To stay by hand, hide the list.

Only GitHub signals are read. Jira, Sentry and other signals are recorded only.

A project starts in `observe` mode, where agents read and record but never write to it.
