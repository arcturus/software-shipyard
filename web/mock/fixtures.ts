import type {
  Activity,
  Actor,
  ChangePayload,
  Job,
  MemoryEntry,
  Policy,
  Project,
  QueueItem,
  SpecPayload,
  WorkItem,
  WorkSpec,
} from "../../src/core/types";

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
  /** Unified diffs of change items, keyed by item id. A missing key means the commits are gone. */
  diffs: Record<string, string>;
  /** Change items whose first accept is refused because the pretend checkout has uncommitted changes. */
  dirtyCheckoutFor: string[];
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

export function seed(empty: boolean): MockState {
  if (empty) {
    return { projects: [], policies: {}, queue: [], memory: {}, jobs: [], activity: [], work: [], specs: {}, issues: [], diffs: {}, dirtyCheckoutFor: [] };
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
      description: "A small reading-list app. Agents may act here, so this is where changes get built.",
      owner: { name: "Sample Owner" },
      people: [],
      repo: { path: "/srv/checkouts/lantern", remote: "git@example.com:sample/lantern.git", defaultBranch: "main" },
      signals: [],
      mode: { storage: "overlay", access: "act" },
      build: { setup: ["npm ci"], checks: ["npm run typecheck", "npm test"] },
      entry: "relearn",
      createdAt: "2026-12-02T09:00:00.000Z",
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
  };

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
      { command: "npm run typecheck", ok: true, exitCode: 0, durationMs: 6400, outputTail: "> lantern@1.4.0 typecheck\n> tsc --noEmit\n" },
      {
        command: "npm test",
        ok: true,
        exitCode: 0,
        durationMs: 18200,
        outputTail: " ✓ app/reader/settings/FontSize.test.tsx (4 tests) 38ms\n ✓ app/reader/ReaderView.test.tsx (11 tests) 120ms\n\n Test Files  14 passed (14)\n      Tests  96 passed (96)\n",
      },
    ],
    outsideSpec: ["docs"],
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
      decision: { by: { kind: "system", id: "auto-accept", via: "job" }, at: "2026-12-04T15:20:01.000Z", edited: false, mode: "auto" },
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
  };

  const work: WorkItem[] = [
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
      createdBy: { kind: "system", id: "intake", via: "job" },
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
      createdAt: "2026-12-02T09:00:00.000Z",
      createdBy: { kind: "system", id: "intake", via: "job" },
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
      createdBy: { kind: "system", id: "intake", via: "job" },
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
    "w-20261204-typo01": lanternSpec("w-20261204-typo01", "q-20261204-spec14", "## What changes\n\nThe getting started guide shows the current install command.", ["The guide shows the current package name."], ["docs"], 1),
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

  const buildJob = (id: string, workItemId: string, itemId: string, at: string, log: string[]): Job => ({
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
  });

  const jobs: Job[] = [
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
    ]),
    buildJob("job-20261204-bld004", "w-20261204-dark01", "q-20261204-chg004", "2026-12-04T16:30:00.000Z", ["Proposed the change. Governing tier 2."]),
    buildJob("job-20261204-bld003", "w-20261204-typo01", "q-20261204-chg003", "2026-12-04T15:20:00.000Z", [
      "Checks: npm run typecheck passed, npm test passed.",
      "Proposed the change. Governing tier 1: merged without waiting.",
    ]),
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

  return { projects, policies, queue, memory, jobs, activity, work, specs, issues, diffs, dirtyCheckoutFor: ["q-20261205-chg002"] };
}
