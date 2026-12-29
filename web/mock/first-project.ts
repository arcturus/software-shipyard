/**
 * "Lantern Notes", an invented note-taking app, at each stage of a first run: the data behind the
 * pictures of docs/first-project.md. Used only by the mock (see plugin.ts): open any page with
 * `?mockStage=<stage>` to see that stage.
 *
 * Everything here is invented. The GitHub owner has underscores, which GitHub does not allow in an
 * account name, and links use the reserved `.invalid` domain: no real hostname, address or token.
 * Every time is a fixed constant, so a rerun of `npm run docs:screenshots` gives the same pictures.
 */
import { DEFAULT_KNOWLEDGE_AREAS, type Actor, type ChangePayload, type CodeArea, type Job, type MemoryEntry, type QueueItem, type SpecPayload, type WorkItem, type WorkSpec } from "../../src/core/types";
import type { MockState } from "./fixtures.ts";

export const FIRST_PROJECT_ID = "lantern-notes";
export const FIRST_PROJECT_NAME = "Lantern Notes";
export const FIRST_PROJECT_REPO = "example_invalid_owner/lantern-notes";
export const FIRST_PROJECT_PATH = "/srv/checkouts/lantern-notes";

/** The stages, in the order of a first run. Each one also holds everything before it. */
export const STAGES = ["register", "registered", "map-running", "map-review", "areas-accepted", "tiers-proposed", "policy", "spec", "build", "review", "merged"] as const;
export type Stage = (typeof STAGES)[number];

/** The checkout's tracked files, for the mock's list of files in no area. */
export const FIRST_PROJECT_FILES = [
  "README.md",
  "docs/getting-started.md",
  "docs/sync.md",
  "app/editor/Editor.tsx",
  "app/editor/Toolbar.tsx",
  "app/editor/markdown.ts",
  "app/editor/markdown.test.ts",
  "server/sync/index.ts",
  "server/sync/merge.ts",
  "server/sync/merge.test.ts",
];

const at = (time: string) => `2026-12-14T${time}.000Z`;

/** The frozen clock of each stage: a few minutes after its last event. */
export const STAGE_NOW: Record<Stage, string> = {
  register: at("08:58:00"),
  registered: at("09:02:00"),
  "map-running": at("09:14:00"),
  "map-review": at("09:25:00"),
  "areas-accepted": at("09:42:00"),
  "tiers-proposed": at("09:55:00"),
  policy: at("10:10:00"),
  spec: at("11:40:00"),
  build: at("11:58:00"),
  review: at("12:15:00"),
  merged: at("12:25:00"),
};

export function isStage(value: string | undefined): value is Stage {
  return (STAGES as readonly string[]).includes(value ?? "");
}

const P = FIRST_PROJECT_ID;
const OWNER: Actor = { kind: "human", id: "owner", via: "web" };
const AUTOMATION: Actor = { kind: "system", id: "automation", via: "job" };
const PIPELINE: Actor = { kind: "system", id: "pipeline", via: "job" };
const COMMIT = "0c1d2e3f405162738495a6b7c8d9e0f102132435";
const HEAD = "1d2e3f405162738495a6b7c8d9e0f10213243546";
const MERGE = "2e3f405162738495a6b7c8d9e0f1021324354657";
const anchor = { commit: COMMIT, date: at("09:21:30") };

export const IDS = {
  intake: "job-20261214-int001",
  laterIntake: "job-20261214-int002",
  map: "job-20261214-map001",
  policy: "job-20261214-pol001",
  shape: "job-20261214-shp001",
  build: "job-20261214-bld001",
  review: "job-20261214-rev001",
  merge: "job-20261214-mrg001",
  work: "w-20261214-mdex01",
  spec: "q-20261214-spec01",
  change: "q-20261214-chg001",
  area: { editor: "q-20261214-area01", sync: "q-20261214-area02", docs: "q-20261214-area03" },
  tier: { editor: "q-20261214-tier01", sync: "q-20261214-tier02", docs: "q-20261214-tier03" },
} as const;

type AreaId = keyof typeof IDS.area;

const AREAS: Record<AreaId, { area: Omit<CodeArea, "tierInEffect">; why: string; map: { title: string; body: string }; evidence: string[] }> = {
  editor: {
    area: { id: "editor", name: "Editor", paths: ["app/editor/**"], description: "Writing and formatting a note in Markdown." },
    why: "Everything the writer sees while editing a note lives under app/editor, with its own tests. It changes often and on its own, so it should be its own area.",
    map: {
      title: "Editor: how a note is written",
      body: "The editor is one React component, `Editor.tsx`, with a toolbar above it. `markdown.ts` turns the note's text into the preview and is covered by `markdown.test.ts`.",
    },
    evidence: ["app/editor/Editor.tsx", "app/editor/markdown.ts", "app/editor/markdown.test.ts"],
  },
  sync: {
    area: { id: "sync", name: "Sync", paths: ["server/sync/**"], description: "Keeps every note the same on all of a writer's devices." },
    why: "The sync service merges edits made on different devices. A mistake here can lose a writer's text, so it should be its own area with a careful tier.",
    map: {
      title: "Sync: how notes stay the same everywhere",
      body: "Each device sends its edits to `server/sync`. `merge.ts` combines edits made to the same note on two devices; when they touch the same line, both versions are kept.",
    },
    evidence: ["server/sync/index.ts", "server/sync/merge.ts", "docs/sync.md"],
  },
  docs: {
    area: { id: "docs", name: "Documentation", paths: ["docs/**", "README.md"], description: "The README and the user guides." },
    why: "The README and the guides under docs explain the app to its users. They hold no code, so a mistake there is easy to see and to undo.",
    map: {
      title: "Documentation: what users read",
      body: "The README says what Lantern Notes is and how to install it. `docs/getting-started.md` walks through the first note, and `docs/sync.md` explains how sync keeps both versions of a conflict.",
    },
    evidence: ["README.md", "docs/getting-started.md", "docs/sync.md"],
  },
};

const TIERS: Record<AreaId, { to: 1 | 2 | 3; title: string; body: string; evidence: string[] }> = {
  editor: {
    to: 2,
    title: "Let agents propose changes to the editor",
    body: "The editor is well covered by tests and a mistake shows at once on screen. Tier 2 lets agents build changes here that a person accepts before they merge.",
    evidence: ["app/editor: 1 test file for 3 source files, run by npm test", "No sync or account code under app/editor", "12 commits in the last 90 days, 1 of them a fix"],
  },
  sync: {
    to: 3,
    title: "Keep sync for the owner to decide",
    body: "A mistake in the merge of two devices' edits can lose a writer's text, and it would not show until someone opens the note on the other device. Tier 3: only the owner accepts a change here.",
    evidence: ["server/sync/merge.ts decides which edits are kept", "3 of the last 8 commits under server/sync are fixes", "docs/sync.md: a conflict keeps both versions"],
  },
  docs: {
    to: 1,
    title: "Let agents change the documentation alone",
    body: "The documentation holds no code and a mistake is easy to see and undo. Tier 1: an agent's change merges once its checks and the agent review pass, and you are told afterwards.",
    evidence: ["Only Markdown files under docs and the README", "No check depends on the documentation"],
  },
};

const PROPOSED_SPEC: SpecPayload = {
  workItemId: IDS.work,
  acceptanceCriteria: [
    "The editor's toolbar has an Export as Markdown button.",
    "Pressing it downloads the open note as a .md file holding exactly the note's text.",
    "A note with no title is saved as untitled.md.",
  ],
  areaIds: ["editor", "docs"],
  tier: 2,
  openQuestions: ["Should the file be named after the note's title or after the date it was written?"],
  outOfScope: ["Exporting several notes at once", "Export to PDF"],
  memoryRefs: [{ kind: "system-map", id: "editor-how-a-note-is-written", why: "The toolbar and the note's text both live in the editor, so the change stays in one area." }],
};
const SPEC_BODY = [
  "## What changes",
  "",
  "A writer can download the note they have open as a Markdown file, to share it with someone who does not use Lantern Notes.",
  "",
  "## How",
  "",
  "- Add an **Export as Markdown** button to `app/editor/Toolbar.tsx`.",
  "- A new `app/editor/exportNote.ts` builds the file from the note's text, in the browser; no new server code.",
  "- Add a short section to `docs/getting-started.md`.",
].join("\n");

const CHANGE: ChangePayload = {
  workItemId: IDS.work,
  branch: `shipyard/${IDS.work}`,
  baseCommit: COMMIT,
  headCommit: HEAD,
  files: [
    { path: "app/editor/exportNote.ts", status: "added", areaId: "editor", tier: 2 },
    { path: "app/editor/exportNote.test.ts", status: "added", areaId: "editor", tier: 2 },
    { path: "app/editor/Toolbar.tsx", status: "modified", areaId: "editor", tier: 2 },
    { path: "docs/getting-started.md", status: "modified", areaId: "docs", tier: 1 },
  ],
  tier: 2,
  checks: [
    { command: "npm run typecheck", ok: true, exitCode: 0, durationMs: 5200, outputTail: "", sandboxed: true },
    { command: "npm test", ok: true, exitCode: 0, durationMs: 9800, outputTail: " ✓ app/editor/exportNote.test.ts (3 tests) 12ms\n\n Test Files  6 passed (6)\n      Tests  41 passed (41)\n", sandboxed: true },
  ],
  outsideSpec: [],
  reviews: [
    {
      round: 1,
      jobId: IDS.review,
      at: at("12:09:00"),
      headCommit: HEAD,
      passed: true,
      summary: "The button is there, the file holds the note's text exactly, and a note with no title becomes untitled.md. The answer to the open question is followed.",
      findings: [
        {
          severity: "suggestion",
          title: "The characters a file name cannot hold are listed twice",
          detail: "`exportNote.ts` and its test both spell out the list. Exporting it from one place would keep them in step.",
          file: "app/editor/exportNote.ts",
          line: 8,
        },
      ],
      criteria: [
        { criterion: PROPOSED_SPEC.acceptanceCriteria[0]!, met: true, evidence: "Toolbar.tsx renders the button." },
        { criterion: PROPOSED_SPEC.acceptanceCriteria[1]!, met: true, evidence: "exportNote.test.ts compares the file with the note's text." },
        { criterion: PROPOSED_SPEC.acceptanceCriteria[2]!, met: true, evidence: "exportNote.test.ts, \"names a note with no title untitled.md\"." },
      ],
    },
  ],
};
const ACCOUNT = [
  "## What I did",
  "",
  "Added an Export as Markdown button to the editor's toolbar. It downloads the open note as a `.md` file named after its title, as the owner answered.",
  "",
  "## Acceptance criteria",
  "",
  "- **Met.** *The editor's toolbar has an Export as Markdown button.*",
  "- **Met.** *Pressing it downloads the open note as a .md file holding exactly the note's text.*",
  "- **Met.** *A note with no title is saved as untitled.md.*",
  "",
  "## Notes",
  "",
  "- I added a short Export section to `docs/getting-started.md`.",
].join("\n");
const DIFF = [
  "diff --git a/app/editor/exportNote.ts b/app/editor/exportNote.ts",
  "new file mode 100644",
  "--- /dev/null",
  "+++ b/app/editor/exportNote.ts",
  "@@ -0,0 +1,12 @@",
  "+/** The open note as a Markdown file, named after its title. */",
  "+export function exportNote(note: { title: string; text: string }): File {",
  "+  const name = fileName(note.title);",
  "+  return new File([note.text], name, { type: \"text/markdown\" });",
  "+}",
  "+",
  "+export function fileName(title: string): string {",
  "+  const safe = title.trim().replace(/[\\\\/:*?\"<>|]+/g, \"-\");",
  "+  return `${safe || \"untitled\"}.md`;",
  "+}",
  "diff --git a/app/editor/Toolbar.tsx b/app/editor/Toolbar.tsx",
  "--- a/app/editor/Toolbar.tsx",
  "+++ b/app/editor/Toolbar.tsx",
  "@@ -14,6 +14,9 @@ export function Toolbar({ note }: ToolbarProps) {",
  "       <BoldButton />",
  "       <ItalicButton />",
  "       <LinkButton />",
  "+      <button type=\"button\" onClick={() => download(exportNote(note))}>",
  "+        Export as Markdown",
  "+      </button>",
  "     </div>",
  "   );",
  " }",
  "",
].join("\n");

/** The building agent's screenshot of the invented app, served for the stage's proof of work. */
export const PROOF_SVG = `<svg xmlns="http://www.w3.org/2000/svg" width="640" height="400" viewBox="0 0 640 400" font-family="sans-serif">
<rect width="640" height="400" fill="#fbfaf7"/>
<rect width="160" height="400" fill="#efede7"/>
<text x="20" y="36" font-size="16" font-weight="bold" fill="#333">Lantern Notes</text>
<rect x="12" y="56" width="136" height="30" rx="4" fill="#dfe8f5"/>
<text x="20" y="76" font-size="13" fill="#1a56a6">Reading list</text>
<text x="20" y="108" font-size="13" fill="#555">Shopping</text>
<text x="20" y="136" font-size="13" fill="#555">Ideas for the garden</text>
<rect x="176" y="16" width="448" height="40" rx="4" fill="#fff" stroke="#ddd"/>
<text x="192" y="41" font-size="13" font-weight="bold" fill="#333">B</text>
<text x="216" y="41" font-size="13" font-style="italic" fill="#333">I</text>
<text x="236" y="41" font-size="13" fill="#333">Link</text>
<rect x="470" y="22" width="144" height="28" rx="4" fill="#fff" stroke="#c2410c" stroke-width="2"/>
<text x="482" y="41" font-size="13" fill="#333">Export as Markdown</text>
<text x="192" y="96" font-size="20" font-weight="bold" fill="#222">Reading list</text>
<text x="192" y="128" font-size="14" fill="#444">- The Old Lighthouse, chapter 3</text>
<text x="192" y="152" font-size="14" fill="#444">- A Field Guide to Moths</text>
<text x="192" y="176" font-size="14" fill="#444">- Letters from the Coast</text>
</svg>`;

/** The state of the mock at one stage of Lantern Notes' first run, with nothing else in the yard. */
export function firstProjectState(stage: Stage): MockState {
  const n = STAGES.indexOf(stage);
  const reached = (s: Stage) => n >= STAGES.indexOf(s);
  const state: MockState = { projects: [], policies: {}, queue: [], memory: {}, jobs: [], activity: [], work: [], specs: {}, issues: [], diffs: {}, changes: {}, dirtyCheckoutFor: [], incidentReviews: {} };
  if (!reached("registered")) return state;

  state.projects.push({
    id: P,
    name: FIRST_PROJECT_NAME,
    description: "A small note-taking app: notes written in Markdown, kept in sync between a writer's devices.",
    owner: { name: "Sample Owner" },
    people: [],
    repo: { path: FIRST_PROJECT_PATH, defaultBranch: "main" },
    signals: [{ kind: "github", ref: FIRST_PROJECT_REPO }],
    schedule: { intake: { enabled: true, everyMinutes: 5 } },
    mode: { storage: "overlay", access: reached("spec") ? "act" : "observe" },
    // Lantern Notes stays by hand, so the owner hides the list at step 7 of docs/first-project.md.
    ...(reached("spec") ? { build: { setup: ["npm ci"], checks: ["npm run typecheck", "npm test"] }, gettingStartedHidden: true } : {}),
    entry: "relearn",
    createdAt: at("09:00:00"),
    createdBy: OWNER,
  });

  const job = (id: string, type: Job["type"], startedBy: Actor, start: string, end: string | undefined, extra: Partial<Job>): Job => ({
    id,
    projectId: P,
    type,
    status: end ? "succeeded" : "running",
    budgetUsd: 0,
    spentUsd: 0,
    worker: "claude",
    startedBy,
    createdAt: start,
    startedAt: start,
    ...(end ? { finishedAt: end } : {}),
    itemIds: [],
    log: [],
    ...extra,
  });
  state.jobs.push(
    job(IDS.intake, "intake", OWNER, at("09:00:05"), at("09:00:07"), {
      worker: "none",
      summary: `Checked ${FIRST_PROJECT_REPO}: 0 work items created, 0 issues left for people because of a label, 0 already known.`,
    }),
  );

  // The map pass: started from the Getting started list with "Then propose tiers" ticked.
  if (reached("map-running")) {
    const done = reached("map-review");
    const chain: Job["chain"] = reached("areas-accepted") ? { budgetUsd: 5, state: "started", policyJobId: IDS.policy } : { budgetUsd: 5, state: "pending" };
    state.jobs.push(
      job(IDS.map, "relearn-map", OWNER, at("09:10:02"), done ? at("09:21:30") : undefined, {
        budgetUsd: 3,
        spentUsd: done ? 1.74 : 0.62,
        chain,
        ...(done ? { summary: "Read the repository and proposed 3 areas and 3 system map entries." } : {}),
        itemIds: done ? [...Object.values(IDS.area), ...Object.keys(IDS.area).map((id) => `q-20261214-map-${id}`)] : [],
        log: [
          { at: at("09:10:02"), message: "Worker started with read-only access to the checkout." },
          { at: at("09:13:40"), message: "Read 10 tracked files." },
          ...(done ? [{ at: at("09:21:30"), message: "Proposed 6 items. Done." }] : []),
        ],
      }),
    );
  }

  // The areas and their system map entries.
  if (reached("map-review")) {
    const decided = reached("areas-accepted");
    const mapActor: Actor = { kind: "system", id: "relearn-map", via: "job", jobId: IDS.map };
    const decision = (time: string) => ({ by: OWNER, at: at(time), edited: false, mode: "human-web" as const });
    (Object.keys(AREAS) as AreaId[]).forEach((id, i) => {
      const a = AREAS[id];
      state.queue.push(
        {
          id: IDS.area[id],
          projectId: P,
          kind: "area",
          title: `Area: ${a.area.name}`,
          body: a.why,
          anchor,
          evidence: a.evidence,
          payload: a.area,
          status: decided ? "accepted" : "pending",
          tier: 3,
          proposedBy: mapActor,
          jobId: IDS.map,
          createdAt: at(`09:1${7 + i}:00`),
          ...(decided ? { decision: decision(`09:3${i * 2 + 4}:00`) } : {}),
        },
        {
          id: `q-20261214-map-${id}`,
          projectId: P,
          kind: "system-map",
          title: a.map.title,
          areaId: id,
          body: a.map.body,
          anchor,
          evidence: a.evidence,
          status: decided ? "accepted" : "pending",
          tier: 2,
          proposedBy: mapActor,
          jobId: IDS.map,
          createdAt: at(`09:1${7 + i}:10`),
          ...(decided ? { decision: decision(`09:3${i * 2 + 5}:00`) } : {}),
        },
      );
    });
    if (decided) {
      state.memory[P] = (Object.keys(AREAS) as AreaId[]).map((id, i): MemoryEntry => ({
        id: `${id}-${AREAS[id].map.title.split(": ")[1]!.toLowerCase().replace(/[^a-z]+/g, "-")}`,
        projectId: P,
        kind: "system-map",
        title: AREAS[id].map.title,
        body: AREAS[id].map.body,
        areaId: id,
        anchor,
        evidence: AREAS[id].evidence,
        acceptance: { by: OWNER, at: at(`09:3${i * 2 + 5}:00`), mode: "human-web", edited: false },
        source: { itemId: `q-20261214-map-${id}`, jobId: IDS.map, proposedBy: mapActor },
        createdAt: at(`09:3${i * 2 + 5}:00`),
        updatedAt: at(`09:3${i * 2 + 5}:00`),
      }));
    }
  }

  // The policy pass: started by itself once the last area was decided.
  if (reached("areas-accepted")) {
    const done = reached("tiers-proposed");
    state.jobs.push(
      job(IDS.policy, "relearn-policy", AUTOMATION, at("09:40:05"), done ? at("09:51:40") : undefined, {
        budgetUsd: 5,
        spentUsd: done ? 0.58 : 0.21,
        params: { followsJobId: IDS.map },
        ...(done ? { summary: "Assessed 3 areas and proposed a tier for each." } : {}),
        itemIds: done ? Object.values(IDS.tier) : [],
        log: [
          { at: at("09:40:05"), message: "Gathering change history for 3 areas." },
          ...(done ? [{ at: at("09:51:40"), message: "Proposed 3 tier changes. Done." }] : []),
        ],
      }),
    );
  }
  if (reached("tiers-proposed")) {
    const decided = reached("policy");
    (Object.keys(TIERS) as AreaId[]).forEach((id, i) => {
      const t = TIERS[id];
      state.queue.push({
        id: IDS.tier[id],
        projectId: P,
        kind: "tier",
        title: t.title,
        body: t.body,
        anchor: { commit: COMMIT, date: at("09:51:00") },
        evidence: t.evidence,
        payload: { target: { type: "code", areaId: id }, from: 0, to: t.to },
        status: decided ? "accepted" : "pending",
        tier: 3,
        areaId: id,
        proposedBy: { kind: "system", id: "relearn-policy", via: "job", jobId: IDS.policy },
        jobId: IDS.policy,
        createdAt: at(`09:51:0${i}`),
        ...(decided ? { decision: { by: OWNER, at: at(`10:0${i * 2 + 2}:00`), edited: false, mode: "human-web" as const } } : {}),
      });
    });
  }
  if (reached("areas-accepted")) {
    const proposed = reached("tiers-proposed") && !reached("policy");
    state.policies[P] = {
      projectId: P,
      codeAreas: (Object.keys(AREAS) as AreaId[]).map((id) => ({
        ...AREAS[id].area,
        ...(proposed ? { proposedTier: TIERS[id].to, proposedEvidence: TIERS[id].evidence } : {}),
        tierInEffect: reached("policy") ? TIERS[id].to : 0,
      })),
      knowledgeAreas: DEFAULT_KNOWLEDGE_AREAS.map((k) => ({ ...k })),
      updatedAt: reached("policy") ? at("10:06:00") : at("09:39:00"),
    };
  } else {
    state.policies[P] = { projectId: P, codeAreas: [], knowledgeAreas: DEFAULT_KNOWLEDGE_AREAS.map((k) => ({ ...k })), updatedAt: at("09:00:00") };
  }

  // The first issue, read by the schedule and shaped when the owner pressed Shape.
  if (reached("spec")) {
    const accepted = reached("build");
    state.jobs.push(
      job(IDS.laterIntake, "intake", { kind: "system", id: "scheduler", via: "job" }, at("11:30:00"), at("11:30:02"), {
        worker: "none",
        summary: `Checked ${FIRST_PROJECT_REPO}: 1 work item created, 0 issues left for people because of a label, 0 already known.`,
        itemIds: [],
      }),
      job(IDS.shape, "shape", OWNER, at("11:32:00"), at("11:36:20"), {
        budgetUsd: 2,
        spentUsd: 0.41,
        params: { workItemId: IDS.work },
        summary: "Drafted a spec with 3 acceptance criteria touching 2 areas, and 1 open question.",
        itemIds: [IDS.spec],
        log: [
          { at: at("11:32:00"), message: "Worker started." },
          { at: at("11:36:20"), message: "Proposed the spec. Done." },
        ],
      }),
    );
    const status: WorkItem["status"] = reached("merged") ? "done" : reached("review") ? "change-review" : accepted ? "building" : "spec-review";
    state.work.push({
      id: IDS.work,
      projectId: P,
      title: "Export a note as a Markdown file",
      intent: "I keep my notes in Lantern Notes, but I want to send one to a friend who does not use the app. Please add a way to download a note as a .md file.",
      source: { type: "github-issue", repo: FIRST_PROJECT_REPO, number: 1, url: `https://example.invalid/${FIRST_PROJECT_REPO}/issues/1`, labels: ["enhancement"], author: "sample_reader" },
      status,
      specItemId: IDS.spec,
      ...(reached("review") ? { changeItemId: IDS.change } : {}),
      ...(reached("merged") ? { mergeCommit: MERGE } : {}),
      createdAt: at("11:30:01"),
      createdBy: { kind: "system", id: "intake", via: "job", jobId: IDS.laterIntake },
      updatedAt: reached("merged") ? at("12:20:00") : reached("review") ? at("12:10:00") : accepted ? at("11:51:00") : at("11:36:20"),
    });
    const answer = "Use the note's title, with any character a file name cannot hold replaced by a dash.";
    state.queue.push({
      id: IDS.spec,
      projectId: P,
      kind: "spec",
      title: "Spec: Export a note as a Markdown file",
      body: SPEC_BODY,
      anchor: { commit: COMMIT, date: at("11:36:20") },
      evidence: ["app/editor/Toolbar.tsx", "app/editor/Editor.tsx"],
      payload: PROPOSED_SPEC,
      status: accepted ? "accepted" : "pending",
      tier: 3,
      proposedBy: { kind: "system", id: "shape", via: "job", jobId: IDS.shape },
      jobId: IDS.shape,
      createdAt: at("11:36:20"),
      ...(accepted ? { decision: { by: OWNER, at: at("11:50:00"), edited: false, mode: "human-web" as const } } : {}),
    });
    if (accepted) {
      const spec: WorkSpec = {
        ...PROPOSED_SPEC,
        body: SPEC_BODY,
        anchor: { commit: COMMIT, date: at("11:36:20") },
        acceptance: { by: OWNER, at: at("11:50:00"), edited: false, mode: "human-web" },
        source: { itemId: IDS.spec, jobId: IDS.shape },
        questions: [{ text: PROPOSED_SPEC.openQuestions[0]!, state: "answered", answer, settledBy: OWNER, settledAt: at("11:48:00") }],
      };
      state.specs[IDS.work] = spec;
    }
  }

  // The build, then the change with its checks, review and proof of work.
  if (reached("build")) {
    const built = reached("review");
    state.jobs.push(
      job(IDS.build, "build", OWNER, at("11:51:00"), built ? at("12:05:00") : undefined, {
        budgetUsd: 5,
        spentUsd: built ? 1.58 : 0.73,
        params: { workItemId: IDS.work },
        ...(built ? { summary: "Built \"Export a note as a Markdown file\": 4 files changed, 2 checks passed, governing tier 2." } : {}),
        log: [
          { at: at("11:51:01"), message: `Created a worktree on branch shipyard/${IDS.work}.` },
          { at: at("11:51:02"), message: "Worker started with write access to the worktree only." },
          { at: at("11:55:30"), message: "The agent is editing app/editor/Toolbar.tsx." },
          ...(built
            ? [
                { at: at("12:04:10"), message: "Setup: npm ci passed." },
                { at: at("12:04:50"), message: "Checks: npm run typecheck passed, npm test passed." },
                { at: at("12:05:00"), message: "Proposed the change. Governing tier 2." },
              ]
            : []),
        ],
      }),
    );
  }
  if (reached("review")) {
    const merged = reached("merged");
    state.jobs.push(
      job(IDS.review, "review", PIPELINE, at("12:06:00"), at("12:09:00"), {
        budgetUsd: 3,
        spentUsd: 0.34,
        params: { workItemId: IDS.work },
        summary: "Round 1: passed. 1 suggestion, 3 of 3 criteria met.",
      }),
      job(IDS.merge, "merge", PIPELINE, at("12:10:00"), at("12:10:01"), {
        worker: "none",
        params: { workItemId: IDS.work },
        summary: "Governing tier 2: a person decides. The change is in the review queue. It has no pull request and will merge locally.",
      }),
    );
    state.queue.push({
      id: IDS.change,
      projectId: P,
      kind: "change",
      title: "Export a note as a Markdown file",
      body: ACCOUNT,
      anchor: { commit: COMMIT, date: at("12:05:00") },
      evidence: [],
      payload: CHANGE,
      status: merged ? "accepted" : "pending",
      tier: 2,
      proposedBy: { kind: "system", id: "merge", via: "job", jobId: IDS.merge },
      jobId: IDS.merge,
      createdAt: at("12:10:01"),
      ...(merged ? { decision: { by: OWNER, at: at("12:20:00"), edited: false, mode: "human-web" as const } } : {}),
    });
    state.changes[IDS.work] = {
      ...CHANGE,
      account: ACCOUNT,
      next: merged ? null : "decision",
      itemId: IDS.change,
      // The build's budget, which the whole change draws on.
      budgetUsd: 5,
      spentUsd: 1.92,
      updatedAt: merged ? at("12:20:00") : at("12:10:01"),
      proofs: [
        {
          jobId: IDS.build,
          commit: HEAD,
          at: at("12:05:00"),
          shots: [
            { file: "01.png", type: "image/png", criterion: 1, caption: "The editor's toolbar with the new Export as Markdown button.", url: "http://127.0.0.1:5173/notes/reading-list", viewport: "1280x800" },
          ],
        },
      ],
    };
    state.diffs[IDS.change] = DIFF;
  }
  if (reached("merged")) {
    state.jobs.push(
      job("job-20261214-int003", "intake", { kind: "system", id: "scheduler", via: "job" }, at("12:21:00"), at("12:21:02"), {
        worker: "none",
        summary: `Checked ${FIRST_PROJECT_REPO}: 0 work items created, 0 issues left for people because of a label, 1 already known.`,
      }),
    );
  }
  return state;
}
