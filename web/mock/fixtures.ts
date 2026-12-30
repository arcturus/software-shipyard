import type {
  IncidentReview,
  Activity,
  Actor,
  ChangePayload,
  Job,
  MemoryEntry,
  Policy,
  Project,
  QueueItem,
  ReviewFinding,
  ReviewRound,
  SpecPayload,
  StagedSkillRecord,
  WorkChange,
  WorkItem,
  WorkSpec,
} from "../../src/core/types";
import type { SetupCheck } from "../../src/server/setup";

/** An open issue as the mock's pretend GitHub would list it. */
export interface MockIssue {
  repo: string;
  number: number;
  title: string;
  body: string;
  labels: string[];
  author: string;
}

export interface MockState {
  projects: Project[];
  policies: Record<string, Policy>;
  queue: QueueItem[];
  memory: Record<string, MemoryEntry[]>;
  jobs: Job[];
  activity: Activity[];
  work: WorkItem[];
  /** Accepted specs, keyed by work item id. */
  specs: Record<string, WorkSpec>;
  issues: MockIssue[];
  /** Unified diffs of changes, keyed by review item id or by work item id. A missing key means the commits are gone. */
  diffs: Record<string, string>;
  /** The change of a work item from the end of its build to the merge, keyed by work item id. */
  changes: Record<string, WorkChange>;
  /** Change items whose first accept is refused because the pretend checkout has uncommitted changes. */
  dirtyCheckoutFor: string[];
  /** Incident reviews, keyed by work item id. */
  incidentReviews: Record<string, IncidentReview>;
}

const OWNER: Actor = { kind: "human", id: "owner", via: "web" };
const JOB_ID = "job-20261201-a1b2c3";
const STOPPED_JOB_ID = "job-20261203-d4e5f6";
const POLICY_JOB_ID = "job-20261202-b7c8d9";
const SHAPE_JOB_ID = "job-20261204-e1f2a3";
const REPO = "sample/paperboat";
const issueUrl = (n: number) => `https://github.com/${REPO}/issues/${n}`;
const JOB_ACTOR: Actor = { kind: "system", id: "relearn-map", via: "job", jobId: JOB_ID };
const AGENT: Actor = { kind: "agent", id: "local-agent", via: "mcp" };
const COMMIT = "4be7a90c1f2d3e4a5b6c7d8e9f00112233445566";
const anchor = { commit: COMMIT, date: "2026-12-01T09:10:00.000Z" };

/** A made-up product, "Paperboat" (an online bookshop), used only by the mock. */
const FONT_DIFF = `diff --git a/app/reader/ReaderView.tsx b/app/reader/ReaderView.tsx
index 3f1c2aa..9b7d410 100644
--- a/app/reader/ReaderView.tsx
+++ b/app/reader/ReaderView.tsx
@@ -12,9 +12,10 @@ import { useReaderSettings } from "./settings";
 export function ReaderView({ book }: { book: Book }) {
   const settings = useReaderSettings();
+  const fontSize = FONT_SIZE_REM[settings.fontSize];
   return (
-    <article className="reader">
+    <article className="reader" style={{ fontSize: \`\${fontSize}rem\` }}>
       <h1>{book.title}</h1>
       {book.paragraphs.map((p) => (
         <p key={p.id}>{p.text}</p>
diff --git a/app/reader/settings/FontSize.test.tsx b/app/reader/settings/FontSize.test.tsx
new file mode 100644
index 0000000..5c1e2d3
--- /dev/null
+++ b/app/reader/settings/FontSize.test.tsx
@@ -0,0 +1,9 @@
+import { render, screen } from "@testing-library/react";
+import { FontSize } from "./FontSize";
+
+test("offers three sizes", () => {
+  render(<FontSize value="medium" onChange={() => {}} />);
+  expect(screen.getByLabelText("Small")).toBeTruthy();
+  expect(screen.getByLabelText("Medium")).toBeTruthy();
+  expect(screen.getByLabelText("Large")).toBeTruthy();
+});
diff --git a/app/reader/settings/FontSize.tsx b/app/reader/settings/FontSize.tsx
new file mode 100644
index 0000000..77aa1b0
--- /dev/null
+++ b/app/reader/settings/FontSize.tsx
@@ -0,0 +1,16 @@
+export type FontSizeChoice = "small" | "medium" | "large";
+
+const LABEL: Record<FontSizeChoice, string> = { small: "Small", medium: "Medium", large: "Large" };
+
+export function FontSize({ value, onChange }: { value: FontSizeChoice; onChange: (v: FontSizeChoice) => void }) {
+  return (
+    <fieldset>
+      <legend>Font size</legend>
+      {(Object.keys(LABEL) as FontSizeChoice[]).map((size) => (
+        <label key={size}>
+          <input type="radio" checked={value === size} onChange={() => onChange(size)} /> {LABEL[size]}
+        </label>
+      ))}
+    </fieldset>
+  );
+}
diff --git a/app/reader/settings/index.tsx b/app/reader/settings/index.tsx
index 81d0c4e..2e6f9a1 100644
--- a/app/reader/settings/index.tsx
+++ b/app/reader/settings/index.tsx
@@ -1,8 +1,10 @@
 import { createStore } from "../../store";
+import type { FontSizeChoice } from "./FontSize";
 
 export interface ReaderSettings {
   lineHeight: number;
+  fontSize: FontSizeChoice;
 }
 
-const DEFAULTS: ReaderSettings = { lineHeight: 1.6 };
+const DEFAULTS: ReaderSettings = { lineHeight: 1.6, fontSize: "medium" };
 export const useReaderSettings = createStore("reader-settings", DEFAULTS);
diff --git a/docs/reader.md b/docs/reader.md
index 0a1b2c3..4d5e6f7 100644
--- a/docs/reader.md
+++ b/docs/reader.md
@@ -4,3 +4,4 @@ The reader shows one book at a time.
 ## Settings
 
 - Line height
+- Font size: small, medium or large
\\ No newline at end of file
`;

const EXPORT_DIFF = `diff --git a/app/accounts/session.ts b/app/accounts/session.ts
index 1a2b3c4..5d6e7f8 100644
--- a/app/accounts/session.ts
+++ b/app/accounts/session.ts
@@ -20,6 +20,11 @@ export function currentSession(): Session | undefined {
   return read();
 }
 
+/** The signed-in reader's display name, for exports. */
+export function displayName(): string {
+  return read()?.profile.displayName ?? "A reader";
+}
+
 export function signOut(): void {
   clear();
 }
diff --git a/app/accounts/profile/Profile.tsx b/app/accounts/profile/Profile.tsx
index 2b3c4d5..6e7f809 100644
--- a/app/accounts/profile/Profile.tsx
+++ b/app/accounts/profile/Profile.tsx
@@ -8,4 +8,5 @@ export function Profile() {
       <h1>{session.profile.displayName}</h1>
+      <ExportButton />
     </section>
diff --git a/app/reader/export/ExportButton.tsx b/app/reader/export/ExportButton.tsx
new file mode 100644
index 0000000..9a8b7c6
--- /dev/null
+++ b/app/reader/export/ExportButton.tsx
@@ -0,0 +1,6 @@
+import { exportList } from "./exportList";
+
+export function ExportButton() {
+  return <button onClick={() => exportList()}>Export</button>;
+}
+
diff --git a/app/reader/export/exportList.ts b/app/reader/export/exportList.ts
new file mode 100644
index 0000000..1c2d3e4
--- /dev/null
+++ b/app/reader/export/exportList.ts
@@ -0,0 +1,7 @@
+import { displayName } from "../../accounts/session";
+import { format } from "./format";
+
+export function exportList(): void {
+  const text = [displayName(), "", ...currentList().map(format)].join("\\n");
+  download("reading-list.txt", text);
+}
diff --git a/app/reader/legacy/format.ts b/app/reader/export/format.ts
similarity index 100%
rename from app/reader/legacy/format.ts
rename to app/reader/export/format.ts
diff --git a/app/reader/legacy/print.ts b/app/reader/legacy/print.ts
deleted file mode 100644
index 7f6e5d4..0000000
--- a/app/reader/legacy/print.ts
+++ /dev/null
@@ -1,4 +0,0 @@
-// Old print view, replaced by the browser's own print dialog.
-export function printList(): void {
-  window.print();
-}
diff --git a/scripts/check-export.mjs b/scripts/check-export.mjs
new file mode 100644
index 0000000..3e4f5a6
--- /dev/null
+++ b/scripts/check-export.mjs
@@ -0,0 +1,3 @@
+import { readFileSync } from "node:fs";
+const lines = readFileSync(process.argv[2], "utf8").split("\\n");
+console.log(\`\${lines.length - 2} books exported\`);
`;

const TYPO_DIFF = `diff --git a/docs/getting-started.md b/docs/getting-started.md
index 9c8b7a6..5f4e3d2 100644
--- a/docs/getting-started.md
+++ b/docs/getting-started.md
@@ -3,5 +3,5 @@
 Install the app:
 
-    npm install lantern-reader
+    npm install @lantern/reader
 
 Then start it with \`npx lantern\`.
`;

/** The one open point the shaping agent settled itself in the install-command spec. */
const TYPO_ASSUMPTION = {
  question: "Should the other pages that mention the old package name change too?",
  assumption: "Only the getting started guide changes.",
  reason: "It is the page the request names, and the narrowest reading.",
};

/** The machine's setup checks. `signedIn` is gh's login: the mock signs in when the owner presses Check again. */
export function setupChecks(signedIn: boolean): SetupCheck[] {
  return [
    { name: "Node version", state: "ok", required: true, found: "Node 24.11.0 meets >=22." },
    { name: "git installed", state: "ok", required: true, found: "git version 2.47.3 is installed." },
    { name: "gh installed", state: "ok", required: true, found: "gh version 2.106.1 (2026-12-04) is installed." },
    signedIn
      ? { name: "gh signed in", state: "ok", required: true, found: "gh is signed in to github.com." }
      : { name: "gh signed in", state: "missing", required: true, found: "gh is not signed in to github.com.", todo: "Run `gh auth login`, then press Check again on the Setup page." },
    { name: "gh can upload pictures", state: "ok", required: false, found: "gh pr comment has --attach, so screenshots are posted on GitHub." },
    { name: "Claude signed in", state: "ok", required: true, found: "Claude Code is signed in (method: claude.ai)." },
    { name: "Sandbox tools", state: "ok", required: true, found: "The sandbox for agents' commands can start on this machine." },
    {
      name: "Browser for screenshots",
      state: "missing",
      required: false,
      found: "No chromium, chromium-browser or google-chrome is on the path, so agents cannot take screenshots.",
      todo: "Install Chromium (on Debian: sudo apt install chromium).",
    },
    { name: "Web app built", state: "ok", required: false, found: "The web app is built." },
  ];
}

/** A project's read and push checks: lantern is in act mode and its login cannot push. */
export function setupProjectChecks(project: Project, signedIn: boolean): SetupCheck[] {
  const repo = /github\.com[/:]([^/]+\/[^/.]+)/.exec(project.repo.remote ?? "")?.[1];
  if (!repo) return [];
  const act = project.mode.access === "act";
  if (!signedIn) {
    return [
      { name: `Read ${repo}`, state: "missing", required: true, found: `The gh login cannot read ${repo}.`, todo: "Run `gh auth login` with an account that can see the repository, or check the project's remote." },
      { name: `Push to ${repo}`, state: act ? "missing" : "skipped", required: act, found: `The gh login cannot push to ${repo}.` },
    ];
  }
  const canPush = project.id !== "lantern";
  return [
    { name: `Read ${repo}`, state: "ok", required: true, found: `The gh login can read ${repo}.` },
    canPush
      ? { name: `Push to ${repo}`, state: "ok", required: act, found: `The gh login can push to ${repo}.` }
      : act
        ? { name: `Push to ${repo}`, state: "missing", required: true, found: `The gh login cannot push to ${repo}, and the project is in act mode.`, todo: "Give the gh account write access to the repository, or sign in with one that has it (`gh auth login`)." }
        : { name: `Push to ${repo}`, state: "skipped", required: false, found: `The gh login cannot push to ${repo}; the project is in observe mode, so nothing is pushed.` },
  ];
}

export function seed(empty: boolean): MockState {
  if (empty) {
    return { projects: [], policies: {}, queue: [], memory: {}, jobs: [], activity: [], work: [], specs: {}, issues: [], diffs: {}, changes: {}, dirtyCheckoutFor: [], incidentReviews: {} };
  }

  const projects: Project[] = [
    {
      id: "paperboat",
      name: "Paperboat",
      description: "Online bookshop: storefront, ordering, payments and a staff back office.",
      owner: { name: "Sample Owner", contact: "owner@example.com" },
      people: [
        { name: "Teammate One", role: "Backend" },
        { name: "Teammate Two", role: "Frontend" },
      ],
      repo: { path: "/srv/checkouts/paperboat", remote: "git@example.com:sample/paperboat.git", defaultBranch: "main" },
      signals: [
        { kind: "github", ref: REPO, note: "Issues become work items", excludeLabels: ["human-needed"] },
        { kind: "jira", ref: "PB", note: "Bugs and feature tickets" },
        { kind: "sentry", ref: "paperboat-backend" },
      ],
      mode: { storage: "overlay", access: "observe" },
      entry: "relearn",
      createdAt: "2026-12-01T09:00:00.000Z",
      createdBy: OWNER,
    },
    {
      id: "tidepool",
      name: "Tidepool",
      description: "A new internal tool, still being shaped.",
      owner: { name: "Sample Owner" },
      people: [],
      repo: {},
      signals: [],
      mode: { storage: "overlay", access: "act" },
      entry: "shape",
      createdAt: "2026-12-03T14:00:00.000Z",
      createdBy: AGENT,
    },
    {
      id: "lantern",
      name: "Lantern",
      description: "A small reading-list app on GitHub. Agents may act here, so this is where changes get built, reviewed and merged.",
      owner: { name: "Sample Owner" },
      people: [],
      repo: { path: "/srv/checkouts/lantern", remote: "https://github.com/sample/lantern.git", defaultBranch: "main" },
      signals: [],
      mode: { storage: "overlay", access: "act" },
      build: { setup: ["npm ci"], checks: ["npm run typecheck", "npm test"] },
      automation: { acceptTier1Specs: { enabled: true, budgetUsd: 0 }, assumeInTier1: { enabled: true, budgetUsd: 0 }, watchDefaultBranch: true },
      schedule: { watch: { enabled: true, everyMinutes: 30 }, recheckAreas: { enabled: true, everyDays: 7, budgetUsd: 5 } },
      sandbox: { enabled: true, allowedDomains: ["registry.npmjs.org"], localSockets: true, readPaths: ["~/flutter"], writePaths: ["/opt/flutter/bin/cache"] },
      entry: "relearn",
      createdAt: "2026-12-02T09:00:00.000Z",
      createdBy: OWNER,
    },
    {
      id: "skiff",
      name: "Skiff",
      description: "A small e-book reader. Its one change is stopped half way: the budget ran out before a revision.",
      owner: { name: "Sample Owner" },
      people: [],
      repo: { path: "/srv/checkouts/skiff", remote: "https://github.com/sample/skiff", defaultBranch: "main" },
      signals: [],
      mode: { storage: "overlay", access: "act" },
      build: { setup: ["npm ci"], checks: ["npm run typecheck", "npm test"] },
      entry: "relearn",
      createdAt: "2026-12-04T09:00:00.000Z",
      createdBy: OWNER,
    },
    {
      id: "beacon",
      name: "Beacon",
      description: "A small status page. One change is in the middle of its agent review right now.",
      owner: { name: "Sample Owner" },
      people: [],
      repo: { path: "/srv/checkouts/beacon", remote: "git@github.com:sample/beacon.git", defaultBranch: "main" },
      signals: [{ kind: "github", ref: "sample/beacon" }],
      mode: { storage: "overlay", access: "act" },
      build: { setup: ["npm ci"], checks: ["npm test"] },
      entry: "relearn",
      createdAt: "2026-12-03T09:00:00.000Z",
      createdBy: OWNER,
    },
  ];

  const knowledge = (): Policy["knowledgeAreas"] => [
    { kind: "system-map", tierInEffect: 2, cap: 1 },
    { kind: "hotspot", tierInEffect: 2, cap: 1 },
    { kind: "open-question", tierInEffect: 1, cap: 1 },
    { kind: "drift", tierInEffect: 2, cap: 1 },
    { kind: "decision", tierInEffect: 3, cap: 2 },
    { kind: "incident", tierInEffect: 3, cap: 2 },
  ];

  const policies: Record<string, Policy> = {
    paperboat: {
      projectId: "paperboat",
      codeAreas: [
        {
          id: "storefront",
          name: "Storefront",
          paths: ["web/storefront/**"],
          description: "The customer-facing shop.",
          proposedTier: 2,
          proposedEvidence: ["Covered by end-to-end tests in e2e/storefront", "No money or personal data handled directly"],
          tierInEffect: 0,
        },
        {
          id: "back-office",
          name: "Back office",
          paths: ["web/admin/**"],
          description: "Staff tools for stock and orders.",
          tierInEffect: 0,
        },
      ],
      knowledgeAreas: knowledge(),
      updatedAt: "2026-12-01T10:00:00.000Z",
    },
    tidepool: { projectId: "tidepool", codeAreas: [], knowledgeAreas: knowledge(), updatedAt: "2026-12-03T14:00:00.000Z" },
    lantern: {
      projectId: "lantern",
      codeAreas: [
        { id: "reader", name: "Reader", paths: ["app/reader/**"], description: "The reading view and its settings.", tierInEffect: 2 },
        { id: "accounts", name: "Accounts", paths: ["app/accounts/**"], description: "Sign-in, sessions and profile data.", tierInEffect: 3 },
        { id: "docs", name: "Documentation", paths: ["docs/**", "README.md"], description: "User and developer documentation.", tierInEffect: 1 },
        { id: "billing", name: "Billing", paths: ["app/billing/**"], description: "Subscriptions and payments.", tierInEffect: 0 },
      ],
      knowledgeAreas: knowledge(),
      updatedAt: "2026-12-02T12:00:00.000Z",
    },
    skiff: {
      projectId: "skiff",
      codeAreas: [{ id: "reader", name: "Reader", paths: ["app/reader/**"], description: "The reading view.", tierInEffect: 2 }],
      knowledgeAreas: knowledge(),
      updatedAt: "2026-12-04T12:00:00.000Z",
    },
    beacon: {
      projectId: "beacon",
      codeAreas: [{ id: "site", name: "Status site", paths: ["site/**"], description: "The public status page.", tierInEffect: 2 }],
      knowledgeAreas: knowledge(),
      updatedAt: "2026-12-03T12:00:00.000Z",
    },
  };

  /** A review round as the core records it: the verdict is worked out, never taken from the reviewer. */
  const reviewRound = (
    round: number,
    jobId: string,
    at: string,
    headCommit: string,
    summary: string,
    findings: ReviewFinding[],
    criteria: ReviewRound["criteria"],
  ): ReviewRound => ({
    round,
    jobId,
    at,
    headCommit,
    passed: findings.every((f) => f.severity !== "blocking") && criteria.every((c) => c.met),
    summary,
    findings,
    criteria,
  });
  const LANTERN_REPO = "sample/lantern";
  const lanternPr = (number: number) => ({ repo: LANTERN_REPO, number, url: `https://github.com/${LANTERN_REPO}/pull/${number}` });

  const BUILD_ACTOR = (jobId: string): Actor => ({ kind: "system", id: "build", via: "job", jobId });
  const LANTERN_COMMIT = "7c1d2e3f4a5b6c7d8e9f0a1b2c3d4e5f60718293";
  const lanternAnchor = { commit: LANTERN_COMMIT, date: "2026-12-05T09:00:00.000Z" };

  const fontChange: ChangePayload = {
    workItemId: "w-20261205-font01",
    branch: "shipyard/w-20261205-font01",
    baseCommit: LANTERN_COMMIT,
    headCommit: "a1b2c3d4e5f60718293a4b5c6d7e8f9012345678",
    files: [
      { path: "app/reader/settings/FontSize.tsx", status: "added", areaId: "reader", tier: 2 },
      { path: "app/reader/settings/index.tsx", status: "modified", areaId: "reader", tier: 2 },
      { path: "app/reader/ReaderView.tsx", status: "modified", areaId: "reader", tier: 2 },
      { path: "app/reader/settings/FontSize.test.tsx", status: "added", areaId: "reader", tier: 2 },
      { path: "docs/reader.md", status: "modified", areaId: "docs", tier: 1 },
    ],
    tier: 2,
    checks: [
      { command: "npm run typecheck", ok: true, exitCode: 0, durationMs: 6400, outputTail: "> lantern@1.4.0 typecheck\n> tsc --noEmit\n", sandboxed: true },
      {
        command: "npm test",
        ok: true,
        exitCode: 0,
        durationMs: 18200,
        sandboxed: true,
        outputTail: " ✓ app/reader/settings/FontSize.test.tsx (4 tests) 38ms\n ✓ app/reader/ReaderView.test.tsx (11 tests) 120ms\n\n Test Files  14 passed (14)\n      Tests  96 passed (96)\n",
      },
    ],
    outsideSpec: ["docs"],
    pr: lanternPr(12),
    reviews: [
      reviewRound(
        1,
        "job-20261205-rev011",
        "2026-12-05T10:52:00.000Z",
        "9e8d7c6b5a4f3e2d1c0b9a8f7e6d5c4b3a291807",
        "The control and the three sizes are there and medium is unchanged. The chosen size is not kept in one case the spec covers.",
        [
          {
            severity: "blocking",
            title: "The chosen size is lost when the settings store has no saved value yet",
            detail: "`useReaderSettings` returns its defaults when nothing is stored, and `FontSize` writes the new size only into component state. A first-time reader who picks Large and reloads is back at Medium, so the second criterion is not met.",
            file: "app/reader/settings/FontSize.tsx",
            line: 27,
          },
          {
            severity: "suggestion",
            title: "The size names are repeated in two files",
            detail: "`small`, `medium` and `large` are listed in both `FontSize.tsx` and `ReaderView.tsx`. One exported list would keep them in step.",
            file: "app/reader/ReaderView.tsx",
            line: 14,
          },
        ],
        [
          { criterion: "The reader settings offer small, medium and large.", met: true, evidence: "FontSize.tsx renders the three options." },
          { criterion: "The chosen size is kept after a reload.", met: false, evidence: "Not when nothing was stored before: see the blocking finding." },
          { criterion: "Medium looks exactly as the reader does today.", met: true, evidence: "Medium maps to 1rem, the current value in ReaderView.tsx." },
        ],
      ),
      reviewRound(
        2,
        "job-20261205-rev012",
        "2026-12-05T11:06:00.000Z",
        "a1b2c3d4e5f60718293a4b5c6d7e8f9012345678",
        "The earlier blocking finding is fixed: the size is now written through the settings store, and a new test covers a first-time reader. The suggestion was taken too.",
        [],
        [
          { criterion: "The reader settings offer small, medium and large.", met: true, evidence: "FontSize.tsx renders the three options." },
          { criterion: "The chosen size is kept after a reload.", met: true, evidence: "FontSize.test.tsx, \"keeps the size for a first-time reader\"." },
          { criterion: "Medium looks exactly as the reader does today.", met: true, evidence: "Unchanged since round 1." },
        ],
      ),
    ],
  };

  const exportChange: ChangePayload = {
    workItemId: "w-20261205-expo01",
    branch: "shipyard/w-20261205-expo01",
    baseCommit: LANTERN_COMMIT,
    headCommit: "b2c3d4e5f60718293a4b5c6d7e8f90123456789a",
    files: [
      { path: "app/reader/export/exportList.ts", status: "added", areaId: "reader", tier: 2 },
      { path: "app/reader/export/ExportButton.tsx", status: "added", areaId: "reader", tier: 2 },
      { path: "app/accounts/profile/Profile.tsx", status: "modified", areaId: "accounts", tier: 3 },
      { path: "app/accounts/session.ts", status: "modified", areaId: "accounts", tier: 3 },
      { path: "scripts/check-export.mjs", status: "added", areaId: null, tier: 3 },
      { path: "app/reader/legacy/print.ts", status: "deleted", areaId: "reader", tier: 2 },
      { path: "app/reader/export/format.ts", status: "renamed", areaId: "reader", tier: 2 },
    ],
    tier: 3,
    checks: [
      { command: "npm run typecheck", ok: true, exitCode: 0, durationMs: 6100, outputTail: "" },
      { command: "npm test", ok: true, exitCode: 0, durationMs: 19050, outputTail: " Test Files  15 passed (15)\n      Tests  101 passed (101)\n" },
    ],
    outsideSpec: ["accounts", "(no area)"],
    pr: lanternPr(13),
    escalated: "3 review rounds ran and 1 blocking finding remains.",
    reviews: [
      reviewRound(
        1,
        "job-20261205-rev021",
        "2026-12-05T11:40:00.000Z",
        "1f2e3d4c5b6a79880716253443526170f8e9d0c1",
        "The export works for small lists. Two problems would make it wrong for the lists the spec names, and the change reaches into the accounts area.",
        [
          { severity: "blocking", title: "The whole list is built as one string in memory", detail: "`exportList` joins every line before creating the file. Nothing shows it works for more than 1,000 books, which the third criterion requires.", file: "app/reader/export/exportList.ts", line: 18 },
          { severity: "blocking", title: "A title containing a line break splits into two lines", detail: "Titles are written as they are. A title with a newline produces a line with no author, so \"each line holds the title and the author\" does not hold.", file: "app/reader/export/format.ts", line: 9 },
        ],
        [
          { criterion: "An Export button downloads the current list as a .txt file.", met: true, evidence: "ExportButton.tsx." },
          { criterion: "Each line holds the title and the author.", met: false, evidence: "Not for titles with a line break." },
          { criterion: "The export works for lists of more than 1,000 books.", met: false, evidence: "No test or measurement covers it." },
        ],
      ),
      reviewRound(
        2,
        "job-20261205-rev022",
        "2026-12-05T12:05:00.000Z",
        "2a3b4c5d6e7f8091a2b3c4d5e6f708192a3b4c5d",
        "Line breaks in titles are now replaced with spaces. The large-list question is still open.",
        [
          { severity: "blocking", title: "Still nothing shows the export works for more than 1,000 books", detail: "The revision added a comment saying it should be fine. There is no test with a large list and no measurement.", file: "app/reader/export/exportList.ts", line: 18 },
        ],
        [
          { criterion: "An Export button downloads the current list as a .txt file.", met: true, evidence: "ExportButton.tsx." },
          { criterion: "Each line holds the title and the author.", met: true, evidence: "format.ts replaces line breaks; covered by a new test." },
          { criterion: "The export works for lists of more than 1,000 books.", met: false, evidence: "No test or measurement covers it." },
        ],
      ),
      reviewRound(
        3,
        "job-20261205-rev023",
        "2026-12-05T12:31:00.000Z",
        "b2c3d4e5f60718293a4b5c6d7e8f90123456789a",
        "A script now compares an export with its list, but it is not run by the checks and uses a list of 20 books. The third criterion is still not shown to be met.",
        [
          { severity: "blocking", title: "The large-list criterion is still unproven", detail: "`scripts/check-export.mjs` is not part of `npm test`, sits in no code area, and its fixture has 20 books. The builder says it has no way to make a large fixture; a person should decide whether the criterion stays.", file: "scripts/check-export.mjs", line: 4 },
          { severity: "suggestion", title: "The display name is read from the session for a header line the spec did not ask for", detail: "Dropping the header would remove the need to touch `app/accounts`.", file: "app/accounts/session.ts", line: 41 },
        ],
        [
          { criterion: "An Export button downloads the current list as a .txt file.", met: true, evidence: "ExportButton.tsx." },
          { criterion: "Each line holds the title and the author.", met: true, evidence: "Covered by tests." },
          { criterion: "The export works for lists of more than 1,000 books.", met: false, evidence: "The only check uses 20 books." },
        ],
      ),
    ],
  };

  const typoChange: ChangePayload = {
    workItemId: "w-20261204-typo01",
    branch: "shipyard/w-20261204-typo01",
    baseCommit: "5a6b7c8d9e0f1a2b3c4d5e6f708192a3b4c5d6e7",
    headCommit: "c3d4e5f60718293a4b5c6d7e8f90123456789ab0",
    files: [{ path: "docs/getting-started.md", status: "modified", areaId: "docs", tier: 1 }],
    tier: 1,
    checks: [
      { command: "npm run typecheck", ok: true, exitCode: 0, durationMs: 5900, outputTail: "" },
      { command: "npm test", ok: true, exitCode: 0, durationMs: 17800, outputTail: " Test Files  14 passed (14)\n      Tests  92 passed (92)\n" },
    ],
    outsideSpec: [],
    pr: lanternPr(9),
    reviews: [
      reviewRound(1, "job-20261204-rev031", "2026-12-04T15:20:30.000Z", "c3d4e5f60718293a4b5c6d7e8f90123456789ab0", "One line changed, and it now names the package that exists. Nothing else is touched.", [], [
        { criterion: "The guide shows the current package name.", met: true, evidence: "docs/getting-started.md line 12 reads `npm install @lantern/reader`, the name in package.json." },
      ]),
    ],
  };

  const darkChange: ChangePayload = {
    workItemId: "w-20261204-dark01",
    branch: "shipyard/w-20261204-dark01",
    baseCommit: "5a6b7c8d9e0f1a2b3c4d5e6f708192a3b4c5d6e7",
    headCommit: "d4e5f60718293a4b5c6d7e8f90123456789ab0c1",
    files: [
      { path: "app/reader/theme.ts", status: "modified", areaId: "reader", tier: 2 },
      { path: "app/reader/ReaderView.tsx", status: "modified", areaId: "reader", tier: 2 },
    ],
    tier: 2,
    checks: [
      { command: "npm run typecheck", ok: true, exitCode: 0, durationMs: 6000, outputTail: "" },
      { command: "npm test", ok: true, exitCode: 0, durationMs: 18000, outputTail: " Test Files  14 passed (14)\n      Tests  92 passed (92)\n" },
    ],
    outsideSpec: [],
    pr: lanternPr(10),
    reviews: [
      reviewRound(1, "job-20261204-rev041", "2026-12-04T16:33:00.000Z", "d4e5f60718293a4b5c6d7e8f90123456789ab0c1", "The dark scheme and the toggle work. The toggle starts from the system setting on first load.", [
        { severity: "suggestion", title: "The toggle's label does not say which mode is on", detail: "It reads \"Theme\" in both states.", file: "app/reader/ReaderView.tsx", line: 52 },
      ], [
        { criterion: "The reader has a dark mode.", met: true, evidence: "theme.ts defines it; ReaderView.tsx applies it." },
        { criterion: "It follows the system setting by default.", met: true, evidence: "theme.ts reads prefers-color-scheme." },
      ]),
    ],
  };

  const base = { projectId: "paperboat", anchor, status: "pending" as const, proposedBy: JOB_ACTOR, jobId: JOB_ID };

  const queue: QueueItem[] = [
    {
      id: "q-20261205-chg001",
      projectId: "lantern",
      kind: "change",
      title: "Let readers choose a font size",
      body: [
        "## What I did",
        "",
        "Added a font size setting to the reader with three sizes (small, medium, large). The choice is stored with the other reader settings and applied to the reading view.",
        "",
        "## Acceptance criteria",
        "",
        "- **Met.** *The reader settings offer small, medium and large.* A new `FontSize` control in `app/reader/settings`.",
        "- **Met.** *The chosen size is kept after a reload.* It is saved through the existing `useReaderSettings` store; covered by a new test.",
        "- **Met.** *Medium looks exactly as the reader does today.* Medium maps to the current 1rem; the snapshot test is unchanged.",
        "",
        "## Notes",
        "",
        "- The first check run failed: `npm run typecheck` reported that `FontSize` was missing from the `ReaderSettings` type. I added it to the type and the second run passed.",
        "- I also updated `docs/reader.md`, which the spec did not mention, so the documented settings match the app.",
      ].join("\n"),
      anchor: lanternAnchor,
      evidence: [],
      payload: fontChange,
      status: "pending",
      tier: 2,
      proposedBy: BUILD_ACTOR("job-20261205-bld001"),
      jobId: "job-20261205-bld001",
      createdAt: "2026-12-05T10:40:00.000Z",
    },
    {
      id: "q-20261205-chg002",
      projectId: "lantern",
      kind: "change",
      title: "Export a reading list as a text file",
      body: [
        "## What I did",
        "",
        "Added an Export button to the reading list that downloads the list as plain text. To put the reader's display name at the top of the file I read it from the session, which needed a small change in the accounts area.",
        "",
        "## Acceptance criteria",
        "",
        "- **Met.** *An Export button downloads the current list as a .txt file.* `ExportButton` and `exportList`.",
        "- **Met.** *Each line holds the title and the author.* Covered by `exportList` tests.",
        "- **Not met.** *The export works for lists of more than 1,000 books.* It works, but I could not measure how long it takes; there is no large fixture.",
        "",
        "## Notes",
        "",
        "- I changed `app/accounts/session.ts` to expose the display name. The spec named only the reader area.",
        "- I removed `app/reader/legacy/print.ts`, which nothing imported.",
        "- `scripts/check-export.mjs` is a small script I added to compare an export with its list. It is in no code area.",
      ].join("\n"),
      anchor: lanternAnchor,
      evidence: [],
      payload: exportChange,
      status: "pending",
      tier: 3,
      proposedBy: BUILD_ACTOR("job-20261205-bld002"),
      jobId: "job-20261205-bld002",
      createdAt: "2026-12-05T11:30:00.000Z",
    },
    {
      id: "q-20261204-chg003",
      projectId: "lantern",
      kind: "change",
      title: "Fix the install command in the getting started guide",
      body: "## What I did\n\nCorrected the install command in `docs/getting-started.md`: it named a package that was renamed in version 1.3.\n\n## Acceptance criteria\n\n- **Met.** *The guide shows the current package name.*",
      anchor: { commit: "5a6b7c8d9e0f1a2b3c4d5e6f708192a3b4c5d6e7", date: "2026-12-04T15:00:00.000Z" },
      evidence: [],
      payload: typoChange,
      status: "accepted",
      tier: 1,
      proposedBy: BUILD_ACTOR("job-20261204-bld003"),
      jobId: "job-20261204-bld003",
      createdAt: "2026-12-04T15:20:00.000Z",
      decision: { by: { kind: "system", id: "auto-accept", via: "job" }, at: "2026-12-04T15:20:41.000Z", edited: false, mode: "auto" },
    },
    {
      id: "q-20261204-chg004",
      projectId: "lantern",
      kind: "change",
      title: "Dark mode for the reader",
      body: "## What I did\n\nAdded a dark colour scheme to the reader and a toggle in the reading view.\n\n## Acceptance criteria\n\n- **Met.** *The reader has a dark mode.*\n- **Not met.** *It follows the system setting by default.* The toggle always starts in light mode.",
      anchor: { commit: "5a6b7c8d9e0f1a2b3c4d5e6f708192a3b4c5d6e7", date: "2026-12-04T16:00:00.000Z" },
      evidence: [],
      payload: darkChange,
      status: "rejected",
      tier: 2,
      proposedBy: BUILD_ACTOR("job-20261204-bld004"),
      jobId: "job-20261204-bld004",
      createdAt: "2026-12-04T16:30:00.000Z",
      decision: { by: OWNER, at: "2026-12-04T17:00:00.000Z", edited: false, mode: "human-web", note: "It must follow the system setting by default; that was the main point of the spec." },
    },
    {
      ...base,
      id: "q-20261201-pay001",
      kind: "area",
      title: "Area: Payments",
      body: "Everything that moves money sits in one service. It talks to the payment provider and receives its webhooks, so it should be its own area with its own tier.",
      evidence: ["services/payments/src/checkout.ts", "services/payments/src/webhooks.ts", "docs/payments.md"],
      payload: {
        id: "payments",
        name: "Payments",
        paths: ["services/payments/**", "web/storefront/src/checkout/**"],
        description: "Checkout, refunds and payment provider webhooks.",
      },
      tier: 3,
      createdAt: "2026-12-01T09:20:00.000Z",
    },
    {
      ...base,
      id: "q-20261201-pay002",
      kind: "system-map",
      title: "Payments: how money moves",
      areaId: "payments",
      body: [
        "## What it is",
        "",
        "A service that creates checkout sessions and records payments. It is the only part that talks to the payment provider.",
        "",
        "## How it fits",
        "",
        "1. The storefront asks for a checkout session.",
        "2. The customer pays on the provider's page.",
        "3. A **webhook** tells this service the result, and it marks the order as paid.",
        "",
        "| Entry point | Purpose |",
        "|---|---|",
        "| `src/checkout.ts` | Creates sessions |",
        "| `src/webhooks.ts` | Receives results |",
        "",
        "> Refunds are started from the back office, not from here.",
        "",
        "<script>alert('this must never run')</script>",
        "",
        "[A link that must not run script](javascript:alert(1))",
      ].join("\n"),
      evidence: ["services/payments/src/checkout.ts", "services/payments/src/webhooks.ts"],
      tier: 2,
      createdAt: "2026-12-01T09:21:00.000Z",
    },
    {
      ...base,
      id: "q-20261201-ord001",
      kind: "system-map",
      title: "Ordering: from basket to dispatch",
      areaId: "storefront",
      body: "Orders are created by the storefront and picked up by a nightly dispatch job.\n\n- Entry point: `services/orders/src/api.ts`\n- Dispatch: `services/orders/src/jobs/dispatch.ts`",
      evidence: [],
      tier: 2,
      createdAt: "2026-12-01T09:22:00.000Z",
    },
    {
      id: "q-20261202-tier01",
      projectId: "paperboat",
      kind: "tier",
      title: "Let agents propose changes to the storefront",
      body: "The storefront has end-to-end tests and has had no incidents in three months. Moving it from observe to tier 2 lets agents propose changes that a person approves.",
      anchor: { commit: COMMIT, date: "2026-12-02T08:00:00.000Z" },
      evidence: ["e2e/storefront: 42 tests", "No incident entries for this area"],
      payload: { target: { type: "code", areaId: "storefront" }, from: 0, to: 2 },
      status: "pending",
      tier: 3,
      areaId: "storefront",
      proposedBy: { kind: "system", id: "relearn-policy", via: "job", jobId: POLICY_JOB_ID },
      jobId: POLICY_JOB_ID,
      createdAt: "2026-12-02T08:00:00.000Z",
    },
    {
      id: "q-20261202-tier02",
      projectId: "paperboat",
      kind: "tier",
      title: "Let agents change the back office alone",
      body: "The back office is used only by staff, a mistake is quickly seen and easily undone, and it handles no money. The policy pass suggests tier 1: an agent acts and you are told afterwards.\n\nOne caution: it has few tests, so a regression would be found by staff, not by a test.",
      anchor: { commit: COMMIT, date: "2026-12-02T08:00:00.000Z" },
      evidence: ["web/admin: 4 test files for 61 source files", "38 commits in the last 90 days, 9 of them fixes", "No payment or personal data code under web/admin"],
      payload: { target: { type: "code", areaId: "back-office" }, from: 0, to: 1 },
      status: "pending",
      tier: 3,
      areaId: "back-office",
      proposedBy: { kind: "system", id: "relearn-policy", via: "job", jobId: POLICY_JOB_ID },
      jobId: POLICY_JOB_ID,
      createdAt: "2026-12-02T08:00:30.000Z",
    },
    {
      id: "q-20261204-spec01",
      projectId: "paperboat",
      kind: "spec",
      title: "Spec: Export orders as CSV from the back office",
      body: [
        "## What changes",
        "",
        "Staff can download the orders they are looking at as a CSV file from the back office order list.",
        "",
        "## How",
        "",
        "- Add an **Export CSV** button to the order list in `web/admin/src/orders/OrderList.tsx`.",
        "- The export uses the filters already applied to the list (date range, status).",
        "- The file is built in the browser from the rows the list endpoint already returns; no new endpoint.",
        "",
        "## Why this shape",
        "",
        "Building the file in the browser keeps the change inside the back office area and away from the orders service.",
      ].join("\n"),
      anchor: { commit: COMMIT, date: "2026-12-04T10:20:00.000Z" },
      evidence: ["web/admin/src/orders/OrderList.tsx", "services/orders/src/api.ts"],
      payload: {
        workItemId: "w-20261204-csv001",
        acceptanceCriteria: [
          "The order list has an Export CSV button that downloads a file named orders-<date>.csv.",
          "The file contains exactly the orders matching the filters currently applied.",
          "Each row has the order id, date, customer name, total and status.",
        ],
        areaIds: ["back-office"],
        tier: 0,
        openQuestions: ["Should the export include orders beyond the current page of results?"],
        outOfScope: ["Scheduled or emailed exports", "Exporting customer addresses"],
        memoryRefs: [
          {
            kind: "hotspot",
            id: "back-office-uses-the-old-table-component",
            why: "The order list uses the old table component, so the button should not depend on its layout.",
          },
        ],
      } satisfies SpecPayload,
      status: "pending",
      tier: 3,
      proposedBy: { kind: "system", id: "shape", via: "job", jobId: SHAPE_JOB_ID },
      jobId: SHAPE_JOB_ID,
      createdAt: "2026-12-04T10:20:00.000Z",
    },
    {
      id: "q-20261202-dec001",
      projectId: "paperboat",
      kind: "decision",
      title: "Stock is reserved at checkout, not at basket",
      body: "Reserving at basket time left stock locked by abandoned baskets, so reservation moved to the start of checkout.",
      anchor: { date: "2026-12-02T11:30:00.000Z" },
      evidence: ["Pull request 212 discussion"],
      status: "pending",
      tier: 3,
      proposedBy: AGENT,
      createdAt: "2026-12-02T11:30:00.000Z",
    },
    {
      id: "q-20261203-bud001",
      projectId: "paperboat",
      kind: "budget",
      title: "Relearn map pass stopped at its budget",
      body: "The map pass reached its $2.00 budget before it finished reading the repository. It had not proposed anything new when it stopped.",
      anchor: { commit: COMMIT, date: "2026-12-03T09:40:00.000Z" },
      evidence: [],
      payload: { jobId: STOPPED_JOB_ID, type: "relearn-map", budgetUsd: 2 },
      status: "pending",
      tier: 2,
      proposedBy: { kind: "system", id: "relearn-map", via: "job", jobId: STOPPED_JOB_ID },
      jobId: STOPPED_JOB_ID,
      createdAt: "2026-12-03T09:40:00.000Z",
    },
    {
      ...base,
      id: "q-20261201-sto001",
      kind: "area",
      title: "Area: Storefront",
      body: "The customer-facing shop.",
      evidence: ["web/storefront/package.json"],
      payload: { id: "storefront", name: "Storefront", paths: ["web/storefront/**"], description: "The customer-facing shop." },
      status: "accepted",
      tier: 3,
      createdAt: "2026-12-01T09:15:00.000Z",
      decision: { by: OWNER, at: "2026-12-01T10:00:00.000Z", edited: false, mode: "human-web" },
    },
    {
      ...base,
      id: "q-20261201-rej001",
      kind: "area",
      title: "Area: Utilities",
      body: "Shared helper functions.",
      evidence: ["lib/utils/index.ts"],
      payload: { id: "utilities", name: "Utilities", paths: ["lib/utils/**"], description: "Shared helpers." },
      status: "rejected",
      tier: 3,
      createdAt: "2026-12-01T09:16:00.000Z",
      decision: {
        by: OWNER,
        at: "2026-12-01T10:02:00.000Z",
        edited: false,
        mode: "human-web",
        note: "A folder, not a part of the product anyone would name.",
      },
    },
  ];

  const memory: Record<string, MemoryEntry[]> = {
    paperboat: [
      {
        id: "storefront-overview",
        projectId: "paperboat",
        kind: "system-map",
        title: "Storefront: overview",
        body: "The storefront is a single-page app served from `web/storefront`.\n\nIt calls the orders and payments services and holds no data of its own.",
        areaId: "storefront",
        anchor,
        evidence: ["web/storefront/src/main.tsx"],
        acceptance: { by: OWNER, at: "2026-12-01T10:05:00.000Z", mode: "human-web", edited: true },
        source: { itemId: "q-20261201-sto001", jobId: JOB_ID, proposedBy: JOB_ACTOR },
        createdAt: "2026-12-01T10:05:00.000Z",
        updatedAt: "2026-12-01T10:05:00.000Z",
      },
      {
        id: "who-owns-the-dispatch-job",
        projectId: "paperboat",
        kind: "open-question",
        title: "Who owns the nightly dispatch job?",
        body: "The job has no named maintainer in the repository and its last change was eleven months ago.",
        anchor,
        evidence: ["services/orders/src/jobs/dispatch.ts"],
        acceptance: { by: { kind: "system", id: "auto-accept", via: "job" }, at: "2026-12-01T09:30:00.000Z", mode: "auto", edited: false },
        source: { jobId: JOB_ID, proposedBy: JOB_ACTOR },
        createdAt: "2026-12-01T09:30:00.000Z",
        updatedAt: "2026-12-01T09:30:00.000Z",
      },
      {
        id: "back-office-uses-the-old-table-component",
        projectId: "paperboat",
        kind: "hotspot",
        title: "Back office uses the old table component",
        body: "Most layout bugs reported by staff trace back to the old table component.",
        areaId: "back-office",
        anchor: { date: "2026-12-02T16:00:00.000Z" },
        evidence: ["web/admin/src/components/Table.tsx"],
        acceptance: { by: AGENT, at: "2026-12-02T16:05:00.000Z", mode: "agent-on-instruction", edited: false },
        source: { proposedBy: AGENT },
        createdAt: "2026-12-02T16:05:00.000Z",
        updatedAt: "2026-12-02T16:05:00.000Z",
      },
    ],
    tidepool: [],
    lantern: [],
    beacon: [],
    skiff: [],
  };

  const work: WorkItem[] = [
    {
      id: "w-20261206-inc001",
      projectId: "paperboat",
      title: "Checkout showed a blank page for an hour",
      intent: "From 14:05 to 15:10 the checkout page was blank. Customers could not pay.",
      source: { type: "github-issue", repo: REPO, number: 52, url: issueUrl(52), labels: ["incident"], author: "teammate-one" },
      status: "incident-review",
      mergeCommit: COMMIT,
      createdAt: "2026-12-06T15:20:00.000Z",
      createdBy: { kind: "system", id: "intake", via: "job" },
      updatedAt: "2026-12-06T18:00:00.000Z",
    },
    {
      id: "w-20261204-csv001",
      projectId: "paperboat",
      title: "Export orders as CSV from the back office",
      intent: "Staff keep copying orders into a spreadsheet by hand at month end. Let them download the order list as a CSV file.",
      source: { type: "manual" },
      status: "spec-review",
      specItemId: "q-20261204-spec01",
      createdAt: "2026-12-04T10:00:00.000Z",
      createdBy: OWNER,
      updatedAt: "2026-12-04T10:20:00.000Z",
    },
    {
      id: "w-20261203-gift01",
      projectId: "paperboat",
      title: "Gift wrapping option at checkout",
      intent: "Customers ask for gift wrapping around the holidays.\n\nAdd a checkbox at checkout that adds a fixed fee and tells the warehouse to wrap the order.",
      source: { type: "github-issue", repo: REPO, number: 41, url: issueUrl(41), labels: ["enhancement"], author: "teammate-one" },
      status: "new",
      createdAt: "2026-12-03T15:00:00.000Z",
      createdBy: { kind: "system", id: "intake", via: "job", jobId: "job-20261201-intk01" },
      updatedAt: "2026-12-03T15:00:00.000Z",
    },
    {
      id: "w-20261202-isbn01",
      projectId: "paperboat",
      title: "Search by ISBN",
      intent: "Booksellers search by ISBN far more often than by title. The storefront search should find a book by its ISBN, with or without dashes.",
      source: { type: "github-issue", repo: REPO, number: 37, url: issueUrl(37), labels: ["enhancement", "search"], author: "teammate-two" },
      status: "ready",
      specItemId: "q-20261202-spec00",
      // The last build still failed its checks after both repair rounds: its branch is kept locally.
      failedBuild: {
        branch: "shipyard/w-20261202-isbn01-failed",
        commit: "4f1c2a9e7b3d5f60812a4c6e8b0d2f4a6c8e0b1d",
        command: "npm test",
        excerpt: [
          "Where it fails (the lines around the first failure marks):",
          " FAIL  src/search/isbn.test.ts > finds a book by an ISBN with dashes",
          "AssertionError: expected [] to have a length of 1 but got +0",
          "  ❯ src/search/isbn.test.ts:14:25",
          "",
          "The end of the output:",
          " Test Files  1 failed | 41 passed (42)",
          "      Tests  1 failed | 409 passed (410)",
        ].join("\n"),
        jobId: "job-20261202-bldisbn",
        outputFile: "job-20261202-bldisbn.output-3.txt",
        files: ["src/search/isbn.ts", "src/search/isbn.test.ts"],
        at: "2026-12-02T15:10:00.000Z",
      },
      createdAt: "2026-12-02T09:00:00.000Z",
      createdBy: { kind: "system", id: "intake", via: "job", jobId: "job-20261201-intk01" },
      updatedAt: "2026-12-02T14:00:00.000Z",
    },
    {
      id: "w-20261201-drop01",
      projectId: "paperboat",
      title: "Rewrite the storefront in a new framework",
      intent: "The storefront feels dated. Rewrite it.",
      source: { type: "github-issue", repo: REPO, number: 30, url: issueUrl(30), labels: [], author: "teammate-two" },
      status: "dropped",
      dropReason: "Too large and not tied to a customer problem. Raise specific issues instead.",
      createdAt: "2026-12-01T12:00:00.000Z",
      createdBy: { kind: "system", id: "intake", via: "job", jobId: "job-20261201-intk01" },
      updatedAt: "2026-12-01T13:00:00.000Z",
    },
  ];

  const lanternWork = (
    id: string,
    title: string,
    intent: string,
    status: WorkItem["status"],
    extra: Partial<WorkItem> = {},
  ): WorkItem => ({
    id,
    projectId: "lantern",
    title,
    intent,
    source: { type: "manual" },
    status,
    createdAt: "2026-12-04T09:00:00.000Z",
    createdBy: OWNER,
    updatedAt: "2026-12-05T09:00:00.000Z",
    ...extra,
  });
  work.push(
    lanternWork("w-20261205-note01", "Notes in the margin", "Readers want to write a short note next to a paragraph and find it again later.", "ready", {
      specItemId: "q-20261205-spec10",
      createdAt: "2026-12-05T08:00:00.000Z",
    }),
    lanternWork("w-20261205-sync01", "Remember the reading position", "Open a book where the reader left off, on the same device.", "building", {
      specItemId: "q-20261205-spec11",
      createdAt: "2026-12-05T08:30:00.000Z",
    }),
    lanternWork("w-20261205-font01", "Let readers choose a font size", "Some readers find the text too small. Offer a few sizes in the reader settings.", "change-review", {
      specItemId: "q-20261205-spec12",
      changeItemId: "q-20261205-chg001",
      createdAt: "2026-12-05T07:00:00.000Z",
    }),
    lanternWork("w-20261205-expo01", "Export a reading list as a text file", "Let a reader download their list to share it or keep a copy.", "change-review", {
      specItemId: "q-20261205-spec13",
      changeItemId: "q-20261205-chg002",
      createdAt: "2026-12-05T07:30:00.000Z",
    }),
    lanternWork("w-20261204-typo01", "Fix the install command in the getting started guide", "The guide tells people to install a package name that no longer exists.", "done", {
      // A bug: the Metrics tab counts it for the docs area.
      source: { type: "github-issue", repo: LANTERN_REPO, number: 9, url: `https://github.com/${LANTERN_REPO}/issues/9`, labels: ["bug", "docs"], author: "teammate-one" },
      specItemId: "q-20261204-spec14",
      changeItemId: "q-20261204-chg003",
      mergeCommit: "e5f60718293a4b5c6d7e8f90123456789ab0c1d2",
      updatedAt: "2026-12-04T15:20:01.000Z",
    }),
    lanternWork("w-20261204-dark01", "Dark mode for the reader", "Reading at night is hard on the eyes. Add a dark mode that follows the system setting.", "ready", {
      specItemId: "q-20261204-spec15",
      changeItemId: "q-20261204-chg004",
      updatedAt: "2026-12-04T17:00:00.000Z",
    }),
  );

  const lanternSpec = (workItemId: string, itemId: string, body: string, acceptanceCriteria: string[], areaIds: string[], tier: 1 | 2 | 3): WorkSpec => ({
    workItemId,
    body,
    acceptanceCriteria,
    areaIds,
    tier,
    openQuestions: [],
    outOfScope: [],
    memoryRefs: [],
    anchor: lanternAnchor,
    acceptance: { by: OWNER, at: "2026-12-05T09:00:00.000Z", edited: false },
    source: { itemId },
  });

  const specs: Record<string, WorkSpec> = {
    "w-20261205-note01": lanternSpec("w-20261205-note01", "q-20261205-spec10", "## What changes\n\nA reader can attach a short note to a paragraph and see their notes in a list.", ["A note can be added to a paragraph.", "Notes are listed per book.", "A note survives a reload."], ["reader"], 2),
    "w-20261205-sync01": lanternSpec("w-20261205-sync01", "q-20261205-spec11", "## What changes\n\nA book opens at the paragraph the reader last had on screen.", ["Reopening a book scrolls to the last position."], ["reader"], 2),
    "w-20261205-font01": lanternSpec("w-20261205-font01", "q-20261205-spec12", "## What changes\n\nThe reader settings offer three font sizes.", ["The reader settings offer small, medium and large.", "The chosen size is kept after a reload.", "Medium looks exactly as the reader does today."], ["reader"], 2),
    "w-20261205-expo01": lanternSpec("w-20261205-expo01", "q-20261205-spec13", "## What changes\n\nAn Export button downloads the reading list as plain text.", ["An Export button downloads the current list as a .txt file.", "Each line holds the title and the author.", "The export works for lists of more than 1,000 books."], ["reader"], 2),
    // Accepted by the shipyard itself: it names only a tier 1 area and has no open questions, only an assumption.
    "w-20261204-typo01": {
      ...lanternSpec("w-20261204-typo01", "q-20261204-spec14", "## What changes\n\nThe getting started guide shows the current install command.", ["The guide shows the current package name."], ["docs"], 1),
      assumptions: [TYPO_ASSUMPTION],
      acceptance: { by: { kind: "system", id: "automation", via: "job" }, at: "2026-12-04T10:00:00.000Z", edited: false, mode: "auto", setting: "acceptTier1Specs" },
    },
    "w-20261204-dark01": lanternSpec("w-20261204-dark01", "q-20261204-spec15", "## What changes\n\nThe reader has a dark mode that follows the system setting by default.", ["The reader has a dark mode.", "It follows the system setting by default."], ["reader"], 2),
    "w-20261202-isbn01": {
      workItemId: "w-20261202-isbn01",
      body: "## What changes\n\nThe storefront search box finds a book when the query is an ISBN-10 or ISBN-13, with or without dashes.\n\n## How\n\nNormalise the query in `web/storefront/src/search/query.ts` and match it against the existing `isbn` field.",
      acceptanceCriteria: [
        "Searching for a valid ISBN-13 returns that book as the first result.",
        "Dashes and spaces in the query are ignored.",
        "A query that is not an ISBN behaves exactly as before.",
      ],
      areaIds: ["storefront"],
      tier: 0,
      openQuestions: [],
      outOfScope: ["Barcode scanning"],
      memoryRefs: [{ kind: "system-map", id: "storefront-overview", why: "Search lives in the storefront app and calls no other service." }],
      anchor: { commit: COMMIT, date: "2026-12-02T13:00:00.000Z" },
      acceptance: { by: OWNER, at: "2026-12-02T14:00:00.000Z", edited: true },
      source: { itemId: "q-20261202-spec00" },
    },
  };

  // The review item of the automatically accepted spec above, with the assumption it carried.
  {
    const { body, anchor, acceptance, source, ...payload } = specs["w-20261204-typo01"]!;
    queue.push({
      id: source.itemId,
      projectId: "lantern",
      kind: "spec",
      title: "Spec: Fix the install command in the getting started guide",
      body,
      anchor,
      evidence: ["docs/getting-started.md"],
      payload,
      status: "accepted",
      tier: 3,
      proposedBy: { kind: "system", id: "shape", via: "job" },
      createdAt: "2026-12-04T09:58:00.000Z",
      decision: {
        by: acceptance.by,
        at: acceptance.at,
        edited: false,
        mode: "auto",
        note: 'Accepted automatically by the setting "Accept specs that stay in tier 1 areas" (automation.acceptTier1Specs): every area it names is at tier 1 in effect and it has no open questions. It carries 1 assumption of the shaping agent.',
      },
    });
  }

  const issues: MockIssue[] = [
    { repo: REPO, number: 37, title: "Search by ISBN", body: "Booksellers search by ISBN.", labels: ["enhancement", "search"], author: "teammate-two" },
    { repo: REPO, number: 41, title: "Gift wrapping option at checkout", body: "Customers ask for gift wrapping.", labels: ["enhancement"], author: "teammate-one" },
    {
      repo: REPO,
      number: 44,
      title: "Show an estimated delivery date on the order page",
      body: "Customers email to ask when their order will arrive.\n\nShow an estimated delivery date on the order confirmation and order status pages.",
      labels: ["enhancement"],
      author: "teammate-one",
    },
    {
      repo: REPO,
      number: 45,
      title: "Decide the refund policy for damaged books",
      body: "We need a decision from the shop owner before anything is built.",
      labels: ["human-needed"],
      author: "teammate-two",
    },
  ];

  const diffs: Record<string, string> = {
    "q-20261205-chg001": FONT_DIFF,
    "q-20261205-chg002": EXPORT_DIFF,
    "q-20261204-chg003": TYPO_DIFF,
    // q-20261204-chg004 was rejected: its branch is gone, so it has no diff.
  };

  /** A staged skill as a job records it; `loaded` left out stands for a job recorded before loading was kept. */
  const skill = (name: string, loaded?: boolean): StagedSkillRecord => ({
    name,
    source: "user",
    hash: "3f9a1c2e4b5d6f708192a3b4c5d6e7f8091a2b3c4d5e6f708192a3b4c5d6e7f8",
    ...(loaded === undefined ? {} : { loaded }),
  });
  /** A skill the shipyard put into the prompt: always loaded. */
  const alwaysSkill = (name: string): StagedSkillRecord => ({ ...skill(name, true), loadedBy: "shipyard" });

  const buildJob = (id: string, workItemId: string, itemId: string, at: string, log: string[], skills?: StagedSkillRecord[]): Job => ({
    id,
    projectId: "lantern",
    type: "build",
    status: "succeeded",
    budgetUsd: 5,
    spentUsd: 1.92,
    params: { workItemId },
    worker: "claude",
    startedBy: OWNER,
    createdAt: at,
    startedAt: at,
    finishedAt: at,
    summary: "Built the change and proposed it for review.",
    itemIds: [itemId],
    log: log.map((message) => ({ at, message })),
    ...(skills ? { skills } : {}),
  });

  const jobs: Job[] = [
    {
      id: "job-20261202-bldisbn",
      projectId: "paperboat",
      type: "build",
      status: "failed",
      budgetUsd: 10,
      spentUsd: 2.41,
      params: { workItemId: "w-20261202-isbn01" },
      worker: "claude",
      startedBy: OWNER,
      createdAt: "2026-12-02T14:30:00.000Z",
      startedAt: "2026-12-02T14:30:01.000Z",
      finishedAt: "2026-12-02T15:10:00.000Z",
      error: "1 check still failed after 2 repair rounds: `npm test`. The output is kept with the job.",
      itemIds: [],
      outputs: [
        { command: "npm test", file: "job-20261202-bldisbn.output-1.txt" },
        { command: "npm test", file: "job-20261202-bldisbn.output-2.txt" },
        { command: "npm test", file: "job-20261202-bldisbn.output-3.txt" },
      ],
      log: [
        { at: "2026-12-02T14:30:01.000Z", message: "Building \"Search by ISBN\" on branch shipyard/w-20261202-isbn01" },
        { at: "2026-12-02T14:52:00.000Z", message: "Failed in 41.2s: npm test" },
        { at: "2026-12-02T14:52:01.000Z", message: "Asking the agent to repair the change (round 1 of 2)." },
        { at: "2026-12-02T15:09:58.000Z", message: "Failed in 40.8s: npm test" },
      ],
    },
    {
      id: "job-20261205-bld005",
      projectId: "lantern",
      type: "build",
      status: "running",
      budgetUsd: 5,
      spentUsd: 0.84,
      params: { workItemId: "w-20261205-sync01" },
      worker: "claude",
      startedBy: OWNER,
      createdAt: "2026-12-05T12:00:00.000Z",
      startedAt: "2026-12-05T12:00:01.000Z",
      itemIds: [],
      log: [
        { at: "2026-12-05T12:00:01.000Z", message: "Created a worktree on branch shipyard/w-20261205-sync01." },
        { at: "2026-12-05T12:00:02.000Z", message: "Worker started with write access to the worktree only." },
        { at: "2026-12-05T12:04:10.000Z", message: "The agent is editing app/reader/ReaderView.tsx." },
      ],
    },
    {
      // A turn of the chat from when each turn was a chat job: the history still lists it.
      id: "job-20261204-chat01",
      projectId: "lantern",
      type: "chat",
      status: "succeeded",
      budgetUsd: 0,
      spentUsd: 0.06,
      params: { message: "Where does the reader keep its settings?" },
      worker: "claude",
      startedBy: OWNER,
      createdAt: "2026-12-04T09:00:00.000Z",
      startedAt: "2026-12-04T09:00:01.000Z",
      finishedAt: "2026-12-04T09:00:20.000Z",
      summary: "Replied in the project's chat.",
      itemIds: [],
      log: [],
      chat: { reply: "In `app/reader/settings.ts`, saved to local storage under `reader.settings`.", sessionId: "mock-session" },
    },
    buildJob("job-20261205-bld002", "w-20261205-expo01", "q-20261205-chg002", "2026-12-05T11:30:00.000Z", [
      "Created a worktree on branch shipyard/w-20261205-expo01.",
      "Worker finished. Committed 7 files.",
      "Setup: npm ci passed.",
      "Checks: npm run typecheck passed, npm test passed.",
      "Proposed the change. Governing tier 3.",
    ]),
    buildJob("job-20261205-bld001", "w-20261205-font01", "q-20261205-chg001", "2026-12-05T10:40:00.000Z", [
      "Created a worktree on branch shipyard/w-20261205-font01.",
      "Worker finished. Committed 5 files.",
      "Setup: npm ci passed.",
      "Check failed: npm run typecheck (exit code 2). Property 'fontSize' is missing in type 'ReaderSettings'.",
      "Round 2: gave the failing output back to the agent.",
      "Worker finished. Committed 1 more file.",
      "Checks: npm run typecheck passed, npm test passed.",
      "Proposed the change. Governing tier 2.",
    ], [skill("frontend-ui", true), skill("test-driven", false)]),
    buildJob("job-20261204-bld004", "w-20261204-dark01", "q-20261204-chg004", "2026-12-04T16:30:00.000Z", ["Proposed the change. Governing tier 2."]),
    buildJob("job-20261204-bld003", "w-20261204-typo01", "q-20261204-chg003", "2026-12-04T15:20:00.000Z", [
      "Checks: npm run typecheck passed, npm test passed.",
      "Proposed the change. Governing tier 1: merged without waiting.",
    ], [skill("frontend-ui")]),
    {
      id: SHAPE_JOB_ID,
      projectId: "paperboat",
      type: "shape",
      status: "succeeded",
      budgetUsd: 2,
      spentUsd: 0.62,
      params: { workItemId: "w-20261204-csv001" },
      worker: "claude",
      startedBy: OWNER,
      createdAt: "2026-12-04T10:05:00.000Z",
      startedAt: "2026-12-04T10:05:01.000Z",
      finishedAt: "2026-12-04T10:20:00.000Z",
      summary: "Drafted a spec with 3 acceptance criteria touching 1 area.",
      itemIds: ["q-20261204-spec01"],
      skills: [skill("spec-writing", false)],
      log: [
        { at: "2026-12-04T10:05:01.000Z", message: "Worker started." },
        { at: "2026-12-04T10:20:00.000Z", message: "Proposed the spec. Done." },
      ],
    },
    {
      id: POLICY_JOB_ID,
      projectId: "paperboat",
      type: "relearn-policy",
      status: "succeeded",
      budgetUsd: 2,
      spentUsd: 0.48,
      worker: "claude",
      startedBy: OWNER,
      createdAt: "2026-12-02T07:50:00.000Z",
      startedAt: "2026-12-02T07:50:01.000Z",
      finishedAt: "2026-12-02T08:00:30.000Z",
      summary: "Assessed 2 areas and proposed a tier for each.",
      itemIds: ["q-20261202-tier01", "q-20261202-tier02"],
      log: [
        { at: "2026-12-02T07:50:01.000Z", message: "Gathering change history for 2 areas." },
        { at: "2026-12-02T08:00:30.000Z", message: "Proposed 2 tier changes. Done." },
      ],
    },
    {
      id: STOPPED_JOB_ID,
      projectId: "paperboat",
      type: "relearn-map",
      status: "stopped-budget",
      budgetUsd: 2,
      spentUsd: 2,
      worker: "claude",
      startedBy: AGENT,
      createdAt: "2026-12-03T09:30:00.000Z",
      startedAt: "2026-12-03T09:30:01.000Z",
      finishedAt: "2026-12-03T09:40:00.000Z",
      itemIds: ["q-20261203-bud001"],
      log: [
        { at: "2026-12-03T09:30:01.000Z", message: "Worker started." },
        { at: "2026-12-03T09:40:00.000Z", message: "Reached the budget of $2.00. Stopped." },
      ],
    },
    {
      id: JOB_ID,
      projectId: "paperboat",
      type: "relearn-map",
      status: "succeeded",
      budgetUsd: 3,
      spentUsd: 1.84,
      worker: "claude",
      startedBy: OWNER,
      createdAt: "2026-12-01T09:05:00.000Z",
      startedAt: "2026-12-01T09:05:02.000Z",
      finishedAt: "2026-12-01T09:22:10.000Z",
      summary: "Read the repository and proposed 3 areas and 2 system map entries.",
      chain: { budgetUsd: 5, state: "pending" },
      itemIds: ["q-20261201-sto001", "q-20261201-rej001", "q-20261201-pay001", "q-20261201-pay002", "q-20261201-ord001"],
      log: [
        { at: "2026-12-01T09:05:02.000Z", message: "Worker started." },
        { at: "2026-12-01T09:12:40.000Z", message: "Read 148 files." },
        { at: "2026-12-01T09:22:10.000Z", message: "Proposed 5 items. Done." },
      ],
    },
  ];

  const activity: Activity[] = [
    { at: "2026-12-05T11:30:00.000Z", actor: BUILD_ACTOR("job-20261205-bld002"), projectId: "lantern", action: "item.proposed", subject: "q-20261205-chg002", detail: "Change: Export a reading list as a text file", ref: { type: "item", id: "q-20261205-chg002" } },
    { at: "2026-12-04T17:00:00.000Z", actor: OWNER, projectId: "lantern", action: "change.rejected", subject: "w-20261204-dark01", detail: "Dark mode for the reader", ref: { type: "work", id: "w-20261204-dark01" } },
    { at: "2026-12-04T15:20:01.000Z", actor: { kind: "system", id: "auto-accept", via: "job" }, projectId: "lantern", action: "change.merged", subject: "w-20261204-typo01", detail: "Fix the install command in the getting started guide (tier 1, merged without waiting)", ref: { type: "work", id: "w-20261204-typo01" } },
    { at: "2026-12-04T10:20:00.000Z", actor: { kind: "system", id: "shape", via: "job", jobId: SHAPE_JOB_ID }, projectId: "paperboat", action: "work.status", subject: "w-20261204-csv001", detail: "shaping -> spec-review", ref: { type: "work", id: "w-20261204-csv001" } },
    { at: "2026-12-04T10:00:00.000Z", actor: OWNER, projectId: "paperboat", action: "work.created", subject: "w-20261204-csv001", detail: "Export orders as CSV from the back office", ref: { type: "work", id: "w-20261204-csv001" } },
    { at: "2026-12-03T14:00:00.000Z", actor: AGENT, projectId: "tidepool", action: "project.created", subject: "tidepool", ref: { type: "project", id: "tidepool" } },
    { at: "2026-12-03T09:40:00.000Z", actor: { kind: "system", id: "relearn-map", via: "job", jobId: STOPPED_JOB_ID }, projectId: "paperboat", action: "job.stopped-budget", subject: STOPPED_JOB_ID, ref: { type: "job", id: STOPPED_JOB_ID } },
    { at: "2026-12-03T09:30:00.000Z", actor: AGENT, projectId: "paperboat", action: "job.started", subject: STOPPED_JOB_ID, ref: { type: "job", id: STOPPED_JOB_ID } },
    { at: "2026-12-02T16:05:00.000Z", actor: AGENT, projectId: "paperboat", action: "item.accepted", subject: "q-20261202-hot001", detail: "Back office uses the old table component" },
    { at: "2026-12-02T13:00:00.000Z", actor: OWNER, projectId: "paperboat", action: "policy.loosened", subject: "open-question", detail: "Open question entries: tier 2 to tier 1." },
    { at: "2026-12-02T12:00:00.000Z", actor: { kind: "system", id: "policy", via: "job" }, projectId: "paperboat", action: "policy.tightened", subject: "open-question", detail: "An automatically accepted entry was found to be wrong." },
    { at: "2026-12-01T10:05:00.000Z", actor: OWNER, projectId: "paperboat", action: "policy.area-added", subject: "storefront", detail: "Storefront" },
    { at: "2026-12-01T10:02:00.000Z", actor: OWNER, projectId: "paperboat", action: "item.rejected", subject: "q-20261201-rej001", detail: "Area: Utilities", ref: { type: "item", id: "q-20261201-rej001" } },
    { at: "2026-12-01T10:00:00.000Z", actor: OWNER, projectId: "paperboat", action: "item.accepted", subject: "q-20261201-sto001", detail: "Area: Storefront", ref: { type: "item", id: "q-20261201-sto001" } },
    { at: "2026-12-01T09:05:00.000Z", actor: OWNER, projectId: "paperboat", action: "job.started", subject: JOB_ID, ref: { type: "job", id: JOB_ID } },
    { at: "2026-12-01T09:00:00.000Z", actor: OWNER, projectId: "paperboat", action: "project.created", subject: "paperboat", ref: { type: "project", id: "paperboat" } },
  ];

  // ------------------------------------------------- the review pipeline

  const PIPELINE: Actor = { kind: "system", id: "pipeline", via: "job" };
  /** One task of a change's chain. Started by the pipeline unless said otherwise. */
  const chainJob = (
    id: string,
    projectId: string,
    type: Job["type"],
    workItemId: string,
    at: string,
    opts: { spent?: number; budget?: number; summary?: string; status?: Job["status"]; error?: string; by?: Actor; log?: string[]; finishedAt?: string; skills?: StagedSkillRecord[] } = {},
  ): Job => {
    const status = opts.status ?? "succeeded";
    const free = type === "open-pr" || type === "merge";
    const running = status === "running" || status === "queued";
    return {
      id,
      projectId,
      type,
      status,
      budgetUsd: free ? 0 : (opts.budget ?? 3),
      spentUsd: free ? 0 : (opts.spent ?? 0),
      params: { workItemId },
      worker: free ? "none" : "claude",
      startedBy: opts.by ?? PIPELINE,
      createdAt: at,
      startedAt: at,
      ...(running ? {} : { finishedAt: opts.finishedAt ?? at }),
      ...(opts.summary ? { summary: opts.summary } : {}),
      ...(opts.error ? { error: opts.error } : {}),
      itemIds: [],
      log: (opts.log ?? [opts.summary ?? opts.error ?? "Started."]).map((message) => ({ at, message })),
      ...(opts.skills ? { skills: opts.skills } : {}),
    };
  };
  const miniDiff = (path: string, before: string, after: string) =>
    [`diff --git a/${path} b/${path}`, `--- a/${path}`, `+++ b/${path}`, "@@ -1,3 +1,3 @@", " // top of file", `-${before}`, `+${after}`, " // end of file", ""].join("\n");
  const itemBody = (id: string) => queue.find((i) => i.id === id)?.body ?? "";
  const changes: Record<string, WorkChange> = {};

  // Font size: failed round 1, was revised, passed round 2, and now waits for the owner (tier 2).
  changes["w-20261205-font01"] = {
    ...fontChange,
    account: itemBody("q-20261205-chg001"),
    next: "decision",
    itemId: "q-20261205-chg001",
    budgetUsd: 5,
    spentUsd: 3.31,
    updatedAt: "2026-12-05T11:07:00.000Z",
    builtWithSecrets: true,
    accounts: [
      {
        round: 0,
        account: itemBody("q-20261205-chg001"),
        prText: "Measured on the sample chapter: Large wraps the longest heading onto two lines at 390 px wide. That is expected, but worth a look on a phone.",
        at: "2026-12-05T10:40:00.000Z",
        jobId: "job-20261205-bld001",
      },
      { round: 1, account: "Kept the chosen size after a reload, as the review asked.", at: "2026-12-05T10:53:00.000Z", jobId: "job-20261205-rvs011" },
    ],
    // The build's screenshots stay reachable by its job; the revision's are the ones shown.
    proofs: [
      { jobId: "job-20261205-bld001", commit: LANTERN_COMMIT, at: "2026-12-05T10:40:00.000Z", shots: [], note: "The browser could not start: local sockets are off.", noteBy: "agent" },
      {
        jobId: "job-20261205-rvs011",
        commit: fontChange.headCommit,
        at: "2026-12-05T10:53:00.000Z",
        shots: [
          { file: "01.png", type: "image/png", criterion: 1, caption: "The reader settings show Small, Medium and Large, with Medium chosen.", url: "http://127.0.0.1:4173/reader/settings", viewport: "1280x800" },
          { file: "02.png", type: "image/png", criterion: 1, caption: "The same settings on a narrow phone screen.", url: "http://127.0.0.1:4173/reader/settings", viewport: "390x844" },
          { file: "03.png", type: "image/png", criterion: 3, caption: "A chapter at Medium, matching the reader before the change.", url: "http://127.0.0.1:4173/reader/1", viewport: "1280x800" },
        ],
        skipped: [{ file: "reload.gif", reason: "it is not a PNG, JPEG or WebP image" }],
      },
    ],
  };
  jobs.push(
    chainJob("job-20261205-opr011", "lantern", "open-pr", "w-20261205-font01", "2026-12-05T10:41:00.000Z", { summary: "Pushed shipyard/w-20261205-font01 and opened pull request #12: https://github.com/sample/lantern/pull/12" }),
    chainJob("job-20261205-rev011", "lantern", "review", "w-20261205-font01", "2026-12-05T10:42:00.000Z", { spent: 0.52, summary: "Round 1: changes requested. 1 blocking finding, 1 suggestion, 1 of 3 criteria not met.", skills: [skill("code-review", true)] }),
    chainJob("job-20261205-rvs011", "lantern", "revise", "w-20261205-font01", "2026-12-05T10:53:00.000Z", { spent: 0.48, summary: "Applied 1 blocking finding and 1 suggestion. Checks passed. Pushed to pull request #12.", skills: [skill("frontend-ui", false), skill("test-driven", true)] }),
    chainJob("job-20261205-rev012", "lantern", "review", "w-20261205-font01", "2026-12-05T11:01:00.000Z", { spent: 0.39, summary: "Round 2: passed. No findings, 3 of 3 criteria met.", skills: [alwaysSkill("code-review"), skill("pdf", false)] }),
    chainJob("job-20261205-mrg011", "lantern", "merge", "w-20261205-font01", "2026-12-05T11:07:00.000Z", { summary: "Governing tier 2: a person decides. The change is in the review queue, and the pull request says so." }),
  );

  // Export: three rounds without a pass, so it came to the owner whatever its tier.
  changes["w-20261205-expo01"] = { ...exportChange, account: itemBody("q-20261205-chg002"), next: "decision", itemId: "q-20261205-chg002", budgetUsd: 8, spentUsd: 5.87, updatedAt: "2026-12-05T12:32:00.000Z" };
  jobs.push(
    chainJob("job-20261205-opr021", "lantern", "open-pr", "w-20261205-expo01", "2026-12-05T11:31:00.000Z", { summary: "Pushed shipyard/w-20261205-expo01 and opened pull request #13: https://github.com/sample/lantern/pull/13" }),
    chainJob("job-20261205-rev021", "lantern", "review", "w-20261205-expo01", "2026-12-05T11:32:00.000Z", { spent: 0.71, summary: "Round 1: changes requested. 2 blocking findings, 2 of 3 criteria not met." }),
    chainJob("job-20261205-rvs021", "lantern", "revise", "w-20261205-expo01", "2026-12-05T11:45:00.000Z", { spent: 0.83, summary: "Applied 1 of 2 blocking findings; declined none. Checks passed. Pushed to pull request #13." }),
    chainJob("job-20261205-rev022", "lantern", "review", "w-20261205-expo01", "2026-12-05T11:58:00.000Z", { spent: 0.6, summary: "Round 2: changes requested. 1 blocking finding, 1 of 3 criteria not met." }),
    chainJob("job-20261205-rvs022", "lantern", "revise", "w-20261205-expo01", "2026-12-05T12:08:00.000Z", { spent: 1.18, summary: "Added a script to compare an export with its list. Checks passed. Pushed to pull request #13." }),
    chainJob("job-20261205-rev023", "lantern", "review", "w-20261205-expo01", "2026-12-05T12:24:00.000Z", { spent: 0.63, summary: "Round 3: changes requested. 1 blocking finding, 1 suggestion, 1 of 3 criteria not met." }),
    chainJob("job-20261205-mrg021", "lantern", "merge", "w-20261205-expo01", "2026-12-05T12:32:00.000Z", { summary: "3 review rounds ran and 1 blocking finding remains, so a person decides. Governing tier 3: only the owner, in the web app." }),
  );

  // Typo: tier 1, one passed round, merged without a person.
  changes["w-20261204-typo01"] = { ...typoChange, account: itemBody("q-20261204-chg003"), next: null, itemId: "q-20261204-chg003", budgetUsd: 3, spentUsd: 0.61, updatedAt: "2026-12-04T15:20:01.000Z" };
  jobs.push(
    chainJob("job-20261204-opr031", "lantern", "open-pr", "w-20261204-typo01", "2026-12-04T15:20:05.000Z", { summary: "Pushed shipyard/w-20261204-typo01 and opened pull request #9: https://github.com/sample/lantern/pull/9" }),
    chainJob("job-20261204-rev031", "lantern", "review", "w-20261204-typo01", "2026-12-04T15:20:10.000Z", { spent: 0.19, summary: "Round 1: passed. No findings, 1 of 1 criteria met." }),
    chainJob("job-20261204-mrg031", "lantern", "merge", "w-20261204-typo01", "2026-12-04T15:20:40.000Z", { summary: "Governing tier 1, checks passed and the review passed: merged pull request #9 as e5f6071829. The local checkout was fast-forwarded." }),
  );

  // Dark mode: reviewed, then rejected by the owner. The record stays, with nothing next.
  changes["w-20261204-dark01"] = { ...darkChange, account: itemBody("q-20261204-chg004"), next: null, itemId: "q-20261204-chg004", budgetUsd: 5, spentUsd: 2.4, updatedAt: "2026-12-04T17:00:00.000Z" };
  jobs.push(
    chainJob("job-20261204-opr041", "lantern", "open-pr", "w-20261204-dark01", "2026-12-04T16:30:10.000Z", { summary: "Opened pull request #10: https://github.com/sample/lantern/pull/10" }),
    chainJob("job-20261204-rev041", "lantern", "review", "w-20261204-dark01", "2026-12-04T16:30:20.000Z", { spent: 0.48, summary: "Round 1: passed. 1 suggestion, 2 of 2 criteria met." }),
    chainJob("job-20261204-mrg041", "lantern", "merge", "w-20261204-dark01", "2026-12-04T16:34:00.000Z", { summary: "Governing tier 2: a person decides. The change is in the review queue." }),
  );

  // Search: the chain stopped before the first revision because the budget ran out.
  const SEARCH = "w-20261205-srch01";
  work.push({
    ...lanternWork(SEARCH, "Search within a book", "Readers want to find a phrase in the book they have open.", "in-review", { specItemId: "q-20261205-spec16", createdAt: "2026-12-05T09:30:00.000Z", updatedAt: "2026-12-05T13:20:00.000Z" }),
    projectId: "skiff",
  });
  specs[SEARCH] = lanternSpec(SEARCH, "q-20261205-spec16", "## What changes\n\nA search box in the reader finds a phrase in the open book and jumps to each match.", ["A search box finds every match of a phrase in the open book.", "Next and previous move between matches.", "Searching is not case sensitive."], ["reader"], 2);
  changes[SEARCH] = {
    workItemId: SEARCH,
    branch: `shipyard/${SEARCH}`,
    baseCommit: LANTERN_COMMIT,
    headCommit: "3c4d5e6f708192a3b4c5d6e7f8091a2b3c4d5e6f",
    files: [
      { path: "app/reader/search/SearchBox.tsx", status: "added", areaId: "reader", tier: 2 },
      { path: "app/reader/search/findMatches.ts", status: "added", areaId: "reader", tier: 2 },
      { path: "app/reader/ReaderView.tsx", status: "modified", areaId: "reader", tier: 2 },
    ],
    tier: 2,
    checks: [
      { command: "npm run typecheck", ok: true, exitCode: 0, durationMs: 6200, outputTail: "" },
      { command: "npm test", ok: true, exitCode: 0, durationMs: 18400, outputTail: " Test Files  15 passed (15)\n      Tests  98 passed (98)\n" },
    ],
    outsideSpec: [],
    pr: { repo: "sample/skiff", number: 2, url: "https://github.com/sample/skiff/pull/2" },
    reviews: [
      reviewRound(1, "job-20261205-rev051", "2026-12-05T13:19:00.000Z", "3c4d5e6f708192a3b4c5d6e7f8091a2b3c4d5e6f", "The search box finds matches and moves between them. It is case sensitive, which the spec rules out.", [
        { severity: "blocking", title: "Searching is case sensitive", detail: "`findMatches` compares with `indexOf` on the raw text, so \"Whale\" does not find \"whale\". The third criterion is not met.", file: "app/reader/search/findMatches.ts", line: 11 },
      ], [
        { criterion: "A search box finds every match of a phrase in the open book.", met: true, evidence: "findMatches.ts and its tests." },
        { criterion: "Next and previous move between matches.", met: true, evidence: "SearchBox.tsx, covered by a test." },
        { criterion: "Searching is not case sensitive.", met: false, evidence: "See the blocking finding." },
      ]),
    ],
    account: "## What I did\n\nAdded a search box to the reader that finds a phrase in the open book and moves between matches.\n\n## Acceptance criteria\n\n- **Met.** *A search box finds every match of a phrase in the open book.*\n- **Met.** *Next and previous move between matches.*\n- **Met.** *Searching is not case sensitive.*",
    next: "revise",
    held: "Only $0.04 of this change's $2.00 budget is left, which is less than the $0.10 a task needs. Start the task with more budget to carry on.",
    budgetUsd: 2,
    spentUsd: 1.96,
    updatedAt: "2026-12-05T13:20:00.000Z",
  };
  diffs[SEARCH] = miniDiff("app/reader/search/findMatches.ts", "// (new file)", "export function findMatches(text: string, phrase: string): number[] { return []; }");
  jobs.push(
    chainJob("job-20261205-bld051", "skiff", "build", SEARCH, "2026-12-05T13:00:00.000Z", { by: OWNER, budget: 2, spent: 1.5, summary: "Built \"Search within a book\": 3 files changed, 2 checks passed, governing tier 2." }),
    chainJob("job-20261205-opr051", "skiff", "open-pr", SEARCH, "2026-12-05T13:10:00.000Z", { summary: "Opened pull request #2: https://github.com/sample/skiff/pull/2" }),
    chainJob("job-20261205-rev051", "skiff", "review", SEARCH, "2026-12-05T13:11:00.000Z", { budget: 0.5, spent: 0.46, summary: "Round 1: changes requested. 1 blocking finding, 1 of 3 criteria not met." }),
  );

  // Bookmarks: tier 1, review passed, and the merge waits for the checks GitHub runs on the pull request.
  const MARKS = "w-20261205-mark01";
  const MARKS_HEAD = "4d5e6f708192a3b4c5d6e7f8091a2b3c4d5e6f70";
  work.push({
    ...lanternWork(MARKS, "Bookmark a page", "Readers want to come back to a page later.", "in-review", { specItemId: "q-20261205-spec16", createdAt: "2026-12-05T14:00:00.000Z", updatedAt: "2026-12-05T14:31:00.000Z" }),
    projectId: "skiff",
  });
  specs[MARKS] = lanternSpec(MARKS, "q-20261205-spec16", "## What changes\n\nA bookmark button keeps the current page.", ["The bookmark button keeps the current page."], ["reader"], 1);
  changes[MARKS] = {
    workItemId: MARKS,
    branch: `shipyard/${MARKS}`,
    baseCommit: LANTERN_COMMIT,
    headCommit: MARKS_HEAD,
    files: [{ path: "app/reader/Bookmark.tsx", status: "added", areaId: "reader", tier: 1 }],
    tier: 1,
    checks: [{ command: "npm test", ok: true, exitCode: 0, durationMs: 9100, outputTail: " Tests  99 passed (99)\n" }],
    outsideSpec: [],
    pr: { repo: "sample/skiff", number: 3, url: "https://github.com/sample/skiff/pull/3" },
    reviews: [
      reviewRound(1, "job-20261205-rev061", "2026-12-05T14:25:00.000Z", MARKS_HEAD, "The bookmark button keeps the page, with a test.", [], [
        { criterion: "The bookmark button keeps the current page.", met: true, evidence: "Bookmark.tsx and its test." },
      ]),
    ],
    githubChecks: {
      headCommit: MARKS_HEAD,
      waitingSince: "2026-12-05T14:21:00.000Z",
      checks: [
        { name: "ci / test", state: "running", url: "https://github.com/sample/skiff/actions/runs/812/job/1" },
        { name: "ci / lint", state: "passed", url: "https://github.com/sample/skiff/actions/runs/812/job/2" },
      ],
    },
    account: "## What I did\n\nAdded a bookmark button to the reader.",
    next: "merge",
    budgetUsd: 2,
    spentUsd: 0.71,
    updatedAt: "2026-12-05T14:31:00.000Z",
  };
  jobs.push(
    chainJob("job-20261205-bld061", "skiff", "build", MARKS, "2026-12-05T14:10:00.000Z", { by: OWNER, budget: 2, spent: 0.5, summary: "Built \"Bookmark a page\": 1 file changed, 1 check passed, governing tier 1." }),
    chainJob("job-20261205-opr061", "skiff", "open-pr", MARKS, "2026-12-05T14:21:00.000Z", { summary: "Opened pull request #3: https://github.com/sample/skiff/pull/3" }),
    chainJob("job-20261205-rev061", "skiff", "review", MARKS, "2026-12-05T14:22:00.000Z", { budget: 1.5, spent: 0.21, summary: "Round 1: passed. No findings, 1 of 1 criteria met." }),
    chainJob("job-20261205-mrg061", "skiff", "merge", MARKS, "2026-12-05T14:31:00.000Z", { summary: "\"Bookmark a page\" is waiting for checks on GitHub: ci / test. The merge is tried again on the schedule's next tick; this job ends meanwhile." }),
  );

  // Keyboard shortcut: built before the project had a GitHub address, so no pull request (local flow).
  const KEYS = "w-20261203-keys01";
  work.push(
    lanternWork(KEYS, "Keyboard shortcut for the next chapter", "Let readers press a key to go to the next chapter.", "change-review", { specItemId: "q-20261203-spec17", changeItemId: "q-20261203-chg005", createdAt: "2026-12-03T09:00:00.000Z", updatedAt: "2026-12-03T11:00:00.000Z" }),
  );
  specs[KEYS] = lanternSpec(KEYS, "q-20261203-spec17", "## What changes\n\nPressing `n` in the reader opens the next chapter.", ["Pressing n opens the next chapter.", "Nothing happens on the last chapter."], ["reader"], 2);
  const keysChange: ChangePayload = {
    workItemId: KEYS,
    branch: `shipyard/${KEYS}`,
    baseCommit: "5a6b7c8d9e0f1a2b3c4d5e6f708192a3b4c5d6e7",
    headCommit: "4d5e6f708192a3b4c5d6e7f8091a2b3c4d5e6f70",
    files: [{ path: "app/reader/keys.ts", status: "modified", areaId: "reader", tier: 2 }],
    tier: 2,
    checks: [{ command: "npm test", ok: true, exitCode: 0, durationMs: 17600, outputTail: " Test Files  14 passed (14)\n      Tests  94 passed (94)\n" }],
    outsideSpec: [],
    reviews: [
      reviewRound(1, "job-20261203-rev061", "2026-12-03T10:55:00.000Z", "4d5e6f708192a3b4c5d6e7f8091a2b3c4d5e6f70", "The key is bound and does nothing on the last chapter. Both criteria hold.", [], [
        { criterion: "Pressing n opens the next chapter.", met: true, evidence: "keys.ts, covered by a test." },
        { criterion: "Nothing happens on the last chapter.", met: true, evidence: "keys.ts returns early when there is no next chapter." },
      ]),
    ],
  };
  const keysAccount = "## What I did\n\nBound the `n` key in the reader to the next chapter.\n\n## Acceptance criteria\n\n- **Met.** *Pressing n opens the next chapter.*\n- **Met.** *Nothing happens on the last chapter.*";
  queue.push({
    id: "q-20261203-chg005",
    projectId: "lantern",
    kind: "change",
    title: "Keyboard shortcut for the next chapter",
    body: keysAccount,
    anchor: { commit: keysChange.baseCommit, date: "2026-12-03T10:00:00.000Z" },
    evidence: [],
    payload: keysChange,
    status: "pending",
    tier: 2,
    proposedBy: { kind: "system", id: "merge", via: "job", jobId: "job-20261203-mrg061" },
    jobId: "job-20261203-mrg061",
    createdAt: "2026-12-03T11:00:00.000Z",
  });
  changes[KEYS] = { ...keysChange, account: keysAccount, next: "decision", itemId: "q-20261203-chg005", budgetUsd: 3, spentUsd: 1.12, updatedAt: "2026-12-03T11:00:00.000Z" };
  diffs["q-20261203-chg005"] = miniDiff("app/reader/keys.ts", "// no shortcut for the next chapter", "bind(\"n\", () => openNextChapter());");
  jobs.push(
    chainJob("job-20261203-bld061", "lantern", "build", KEYS, "2026-12-03T10:30:00.000Z", { by: OWNER, spent: 0.81, summary: "Built \"Keyboard shortcut for the next chapter\": 1 file changed, 1 check passed, governing tier 2." }),
    chainJob("job-20261203-rev061", "lantern", "review", KEYS, "2026-12-03T10:50:00.000Z", { spent: 0.31, summary: "Round 1: passed. No findings, 2 of 2 criteria met." }),
    chainJob("job-20261203-mrg061", "lantern", "merge", KEYS, "2026-12-03T11:00:00.000Z", { summary: "Governing tier 2: a person decides. The change is in the review queue. It has no pull request and will merge locally." }),
  );

  // Settings label: waited for the owner, who merged the pull request on GitHub instead of here.
  const LABEL = "w-20261203-labl01";
  work.push(
    lanternWork(LABEL, "Rename the settings button to Reading settings", "People do not find the font options because the button just says Settings.", "done", {
      // An incident: the Metrics tab counts it twice for the reader area.
      source: { type: "github-issue", repo: LANTERN_REPO, number: 10, url: `https://github.com/${LANTERN_REPO}/issues/10`, labels: ["incident"], author: "teammate-two" },
      specItemId: "q-20261203-spec18", changeItemId: "q-20261203-chg006", mergeCommit: "708192a3b4c5d6e7f8091a2b3c4d5e6f708192a3", createdAt: "2026-12-03T12:00:00.000Z", updatedAt: "2026-12-03T16:40:00.000Z" }),
  );
  specs[LABEL] = lanternSpec(LABEL, "q-20261203-spec18", "## What changes\n\nThe reader's settings button reads \"Reading settings\".", ["The button's label is Reading settings."], ["reader"], 2);
  const labelChange: ChangePayload = {
    workItemId: LABEL,
    branch: `shipyard/${LABEL}`,
    baseCommit: "5a6b7c8d9e0f1a2b3c4d5e6f708192a3b4c5d6e7",
    headCommit: "5e6f708192a3b4c5d6e7f8091a2b3c4d5e6f7081",
    files: [{ path: "app/reader/settings/index.tsx", status: "modified", areaId: "reader", tier: 2 }],
    tier: 2,
    checks: [{ command: "npm test", ok: true, exitCode: 0, durationMs: 17900, outputTail: " Test Files  14 passed (14)\n      Tests  94 passed (94)\n" }],
    outsideSpec: [],
    pr: lanternPr(11),
    reviews: [
      reviewRound(1, "job-20261203-rev071", "2026-12-03T13:10:00.000Z", "5e6f708192a3b4c5d6e7f8091a2b3c4d5e6f7081", "The label changed and its test was updated.", [], [
        { criterion: "The button's label is Reading settings.", met: true, evidence: "app/reader/settings/index.tsx line 8." },
      ]),
    ],
  };
  const labelAccount = "## What I did\n\nChanged the settings button's label to \"Reading settings\" and updated its test.\n\n## Acceptance criteria\n\n- **Met.** *The button's label is Reading settings.*";
  const SYNC_ACTOR: Actor = { kind: "system", id: "intake", via: "job", jobId: "job-20261203-int071" };
  queue.push({
    id: "q-20261203-chg006",
    projectId: "lantern",
    kind: "change",
    title: "Rename the settings button to Reading settings",
    body: labelAccount,
    anchor: { commit: labelChange.baseCommit, date: "2026-12-03T13:00:00.000Z" },
    evidence: [],
    payload: labelChange,
    status: "accepted",
    tier: 2,
    proposedBy: { kind: "system", id: "merge", via: "job", jobId: "job-20261203-mrg071" },
    jobId: "job-20261203-mrg071",
    createdAt: "2026-12-03T13:15:00.000Z",
    decision: { by: SYNC_ACTOR, at: "2026-12-03T16:40:00.000Z", edited: false, mode: "outside", note: "Pull request #11 was merged on GitHub." },
  });
  changes[LABEL] = { ...labelChange, account: labelAccount, next: null, itemId: "q-20261203-chg006", budgetUsd: 3, spentUsd: 0.93, updatedAt: "2026-12-03T16:40:00.000Z" };
  diffs["q-20261203-chg006"] = miniDiff("app/reader/settings/index.tsx", "  <button>Settings</button>", "  <button>Reading settings</button>");
  jobs.push(
    chainJob("job-20261203-bld071", "lantern", "build", LABEL, "2026-12-03T12:40:00.000Z", { by: OWNER, spent: 0.66, summary: "Built the change: 1 file changed, 1 check passed, governing tier 2." }),
    chainJob("job-20261203-opr071", "lantern", "open-pr", LABEL, "2026-12-03T13:00:00.000Z", { summary: "Opened pull request #11: https://github.com/sample/lantern/pull/11" }),
    chainJob("job-20261203-rev071", "lantern", "review", LABEL, "2026-12-03T13:01:00.000Z", { spent: 0.27, summary: "Round 1: passed. No findings, 1 of 1 criteria met." }),
    chainJob("job-20261203-mrg071", "lantern", "merge", LABEL, "2026-12-03T13:15:00.000Z", { summary: "Governing tier 2: a person decides. The change is in the review queue." }),
    {
      id: "job-20261203-int071",
      projectId: "lantern",
      type: "intake",
      status: "succeeded",
      budgetUsd: 0,
      spentUsd: 0,
      worker: "none",
      startedBy: OWNER,
      createdAt: "2026-12-03T16:40:00.000Z",
      startedAt: "2026-12-03T16:40:00.000Z",
      finishedAt: "2026-12-03T16:40:02.000Z",
      summary: "No GitHub signal, so no issues were read. 1 pull request was merged on GitHub: #11 (Rename the settings button to Reading settings).",
      itemIds: [],
      log: [{ at: "2026-12-03T16:40:02.000Z", message: "Pull request #11 was merged on GitHub as 708192a3b4. Recorded the work item as done." }],
    },
  );

  // Beacon: a change in the middle of its first review round, with the review job running.
  const FEED = "w-20261206-feed01";
  const BEACON_COMMIT = "0f1e2d3c4b5a69788796a5b4c3d2e1f00f1e2d3c";
  work.push({
    id: FEED,
    projectId: "beacon",
    title: "Add an RSS feed of incidents",
    intent: "People want to follow incidents in their feed reader.",
    source: { type: "github-issue", repo: "sample/beacon", number: 7, url: "https://github.com/sample/beacon/issues/7", labels: ["enhancement"], author: "teammate-one" },
    status: "in-review",
    specItemId: "q-20261206-spec20",
    createdAt: "2026-12-06T08:00:00.000Z",
    createdBy: { kind: "system", id: "intake", via: "job" },
    updatedAt: "2026-12-06T09:12:00.000Z",
  });
  specs[FEED] = {
    workItemId: FEED,
    body: "## What changes\n\nThe status page serves an RSS feed at `/feed.xml` with one entry per incident.",
    acceptanceCriteria: ["/feed.xml is a valid RSS 2.0 document.", "Each incident appears once, newest first.", "The page links to the feed."],
    areaIds: ["site"],
    tier: 2,
    openQuestions: [],
    outOfScope: ["Atom"],
    memoryRefs: [],
    anchor: { commit: BEACON_COMMIT, date: "2026-12-06T08:20:00.000Z" },
    acceptance: { by: OWNER, at: "2026-12-06T08:30:00.000Z", edited: false },
    source: { itemId: "q-20261206-spec20" },
  };
  changes[FEED] = {
    workItemId: FEED,
    branch: `shipyard/${FEED}`,
    baseCommit: BEACON_COMMIT,
    headCommit: "6f708192a3b4c5d6e7f8091a2b3c4d5e6f708192",
    files: [
      { path: "site/feed.ts", status: "added", areaId: "site", tier: 2 },
      { path: "site/feed.test.ts", status: "added", areaId: "site", tier: 2 },
      { path: "site/layout.html", status: "modified", areaId: "site", tier: 2 },
    ],
    tier: 2,
    checks: [{ command: "npm test", ok: true, exitCode: 0, durationMs: 9100, outputTail: " Test Files  6 passed (6)\n      Tests  31 passed (31)\n" }],
    outsideSpec: [],
    pr: { repo: "sample/beacon", number: 3, url: "https://github.com/sample/beacon/pull/3" },
    reviews: [],
    account: "## What I did\n\nAdded `site/feed.ts`, which renders the incidents as RSS 2.0 at `/feed.xml`, and a link to it in the page head.\n\n## Acceptance criteria\n\n- **Met.** */feed.xml is a valid RSS 2.0 document.*\n- **Met.** *Each incident appears once, newest first.*\n- **Met.** *The page links to the feed.*",
    next: "review",
    budgetUsd: 5,
    spentUsd: 1.31,
    updatedAt: "2026-12-06T09:11:00.000Z",
  };
  diffs[FEED] = [
    "diff --git a/site/feed.ts b/site/feed.ts",
    "new file mode 100644",
    "--- /dev/null",
    "+++ b/site/feed.ts",
    "@@ -0,0 +1,6 @@",
    "+import { incidents } from \"./incidents\";",
    "+",
    "+export function feed(): string {",
    "+  const items = incidents().map((i) => `<item><title>${i.title}</title></item>`);",
    "+  return `<rss version=\"2.0\"><channel>${items.join(\"\")}</channel></rss>`;",
    "+}",
    miniDiff("site/layout.html", "<head>", "<head><link rel=\"alternate\" type=\"application/rss+xml\" href=\"/feed.xml\">"),
  ].join("\n");
  jobs.push(
    chainJob("job-20261206-bld081", "beacon", "build", FEED, "2026-12-06T09:00:00.000Z", { by: OWNER, budget: 5, spent: 1.31, summary: "Built \"Add an RSS feed of incidents\": 3 files changed, 1 check passed, governing tier 2." }),
    chainJob("job-20261206-opr081", "beacon", "open-pr", FEED, "2026-12-06T09:11:00.000Z", { summary: "Opened pull request #3: https://github.com/sample/beacon/pull/3" }),
    chainJob("job-20261206-rev081", "beacon", "review", FEED, "2026-12-06T09:12:00.000Z", { status: "running", budget: 3.69, spent: 0.22, log: ["Worker started with read-only access to the worktree.", "The reviewer is reading site/feed.ts."] }),
  );
  // A running job tied to no work item, started by hand, for the Jobs page's Running now.
  jobs.push({
    id: "job-20261206-rcm001",
    projectId: "paperboat",
    type: "recheck-memory",
    status: "running",
    budgetUsd: 5,
    spentUsd: 0.37,
    worker: "claude",
    startedBy: OWNER,
    createdAt: "2026-12-06T10:00:00.000Z",
    startedAt: "2026-12-06T10:00:01.000Z",
    itemIds: [],
    log: [
      { at: "2026-12-06T10:00:01.000Z", message: "2 memory entries have code that changed since they were last known true." },
      { at: "2026-12-06T10:00:05.000Z", message: "Asking an agent whether each is still true." },
    ],
  });
  // A failed job, so the job.failed notification can be seen (web/src/lib/notify.ts).
  jobs.push({
    id: "job-20261206-map009",
    projectId: "beacon",
    type: "relearn-map",
    status: "failed",
    budgetUsd: 2,
    spentUsd: 0.12,
    worker: "claude",
    startedBy: OWNER,
    createdAt: "2026-12-06T08:40:00.000Z",
    startedAt: "2026-12-06T08:40:01.000Z",
    finishedAt: "2026-12-06T08:41:30.000Z",
    error: "The checkout path does not exist: /home/sample/beacon.",
    itemIds: [],
    log: [{ at: "2026-12-06T08:41:30.000Z", message: "The checkout path does not exist: /home/sample/beacon." }],
  });

  // The build jobs above were started by the owner; newest first, as the API lists them.
  jobs.sort((x, y) => y.createdAt.localeCompare(x.createdAt));

  activity.unshift(
    // A scheduled check that found nothing: hidden on the Activity page unless "Show all" is ticked.
    { at: "2026-12-06T09:05:00.000Z", actor: { kind: "system", id: "schedule", via: "job" }, projectId: "lantern", action: "job.started", subject: "job-20261206-int001", detail: "intake, no cost, started by the schedule (schedule.intake, every 5 minutes)", ref: { type: "job", id: "job-20261206-int001" } },
    { at: "2026-12-06T09:05:01.000Z", actor: { kind: "system", id: "intake", via: "job", jobId: "job-20261206-int001" }, projectId: "lantern", action: "job.succeeded", subject: "job-20261206-int001", detail: "Checked acme/lantern: 0 work items created, 0 issues left for people because of a label, 0 already known.", ref: { type: "job", id: "job-20261206-int001" } },
    { at: "2026-12-06T08:40:00.000Z", actor: OWNER, projectId: "beacon", action: "job.started", subject: "job-20261206-map009", detail: "relearn-map, budget $2", ref: { type: "job", id: "job-20261206-map009" } },
    { at: "2026-12-06T08:41:30.000Z", actor: { kind: "system", id: "relearn-map", via: "job", jobId: "job-20261206-map009" }, projectId: "beacon", action: "job.failed", subject: "job-20261206-map009", detail: "The checkout path does not exist: /home/sample/beacon.", ref: { type: "job", id: "job-20261206-map009" } },
    { at: "2026-12-06T09:12:00.000Z", actor: PIPELINE, projectId: "beacon", action: "job.started", subject: "job-20261206-rev081", detail: "review for w-20261206-feed01", ref: { type: "job", id: "job-20261206-rev081" } },
    { at: "2026-12-05T13:20:00.000Z", actor: PIPELINE, projectId: "skiff", action: "change.held", subject: SEARCH, detail: "Out of budget before revise: $0.04 of $2.00 left.", ref: { type: "work", id: SEARCH } },
    { at: "2026-12-05T12:32:00.000Z", actor: { kind: "system", id: "merge", via: "job", jobId: "job-20261205-mrg021" }, projectId: "lantern", action: "item.proposed", subject: "q-20261205-chg002", detail: "Change: Export a reading list as a text file (escalated after 3 review rounds)", ref: { type: "item", id: "q-20261205-chg002" } },
    { at: "2026-12-03T16:40:00.000Z", actor: SYNC_ACTOR, projectId: "lantern", action: "change.merged-outside", subject: LABEL, detail: "Pull request #11 was merged on GitHub as 708192a3b4.", ref: { type: "work", id: LABEL } },
  );
  activity.sort((x, y) => y.at.localeCompare(x.at));

  return { projects, policies, queue, memory, jobs, activity, work, specs, issues, diffs, changes, dirtyCheckoutFor: ["q-20261205-chg002"], incidentReviews: {
    "w-20261206-inc001": {
      projectId: "paperboat",
      workItemId: "w-20261206-inc001",
      state: "draft",
      summary: "After the release at 14:00 the checkout page loaded no script and stayed blank until the fix merged at 15:10. This review was drafted by an agent that sees only the code, its history and the issue. It does not see production logs or monitoring.",
      whys: [
        { id: "y1", question: "Why was the checkout blank?", answer: "Its script bundle failed to load.", evidence: ["Issue: \"the console says 404 for checkout.js\""], answeredBy: "confirmed" },
        { id: "y2", question: "Why did the bundle fail to load?", answer: "The bundle was renamed to checkout.[hash].js and the page still linked the old name.", evidence: ["commit 4be7a90c1f2d", "app/checkout/page.html:12"], answeredBy: "agent" },
        { id: "y3", question: "Why did no check catch it?", answer: "No check loads the built page.", evidence: [], guess: true, ownerQuestion: "Does CI open the checkout page after the build?", answeredBy: "agent" },
      ],
      factors: ["The release went out late on a Friday."],
      actions: [
        { kind: "work", title: "Add a smoke test that loads the checkout page", body: "Open /checkout after the build and fail on a missing script." },
        { kind: "tier", title: "Raise Checkout to tier 3", body: "Two incidents in a month.", areaId: "checkout", to: 3 },
        { kind: "memory", title: "Releases load the checkout page once", body: "A release is not done until the checkout page loads.", memoryKind: "decision" },
      ],
      limitation: "This review was drafted by an agent that sees only the code, its history and the issue. It does not see production logs or monitoring.",
      startedAt: "2026-12-06T16:00:00.000Z",
      startedBy: { kind: "system", id: "github", via: "job" },
      drafted: { jobId: "job-20261206-inc001", at: "2026-12-06T16:10:00.000Z", by: { kind: "system", id: "incident-review", via: "job" }, round: 1 },
      edited: { by: OWNER, at: "2026-12-06T18:00:00.000Z" },
    },
  } };
}
