import type {
  Activity,
  Actor,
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
export function seed(empty: boolean): MockState {
  if (empty) {
    return { projects: [], policies: {}, queue: [], memory: {}, jobs: [], activity: [], work: [], specs: {}, issues: [] };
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
  };

  const base = { projectId: "paperboat", anchor, status: "pending" as const, proposedBy: JOB_ACTOR, jobId: JOB_ID };

  const queue: QueueItem[] = [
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

  const specs: Record<string, WorkSpec> = {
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

  const jobs: Job[] = [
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

  return { projects, policies, queue, memory, jobs, activity, work, specs, issues };
}
