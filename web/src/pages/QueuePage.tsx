import { Button, Group, Modal, Select, Textarea, TextInput } from "@mantine/core";
import { useEffect, useMemo, useState, type FormEvent } from "react";
import { Link, useNavigate, useParams, useSearchParams } from "react-router-dom";
import type {
  AreaPayload,
  BranchState,
  BudgetPayload,
  ChangeConflict,
  ChangePayload,
  DecideInput,
  MemoryChangePayload,
  MemoryEntry,
  Permission,
  QueueItem,
  QueueStatus,
  ReviewKind,
  SpecPayload,
  Tier,
  TierPayload,
} from "../../../src/core/types";
import { PENDING_CHANGED_EVENT } from "../App";
import { api } from "../api";
import {
  ActorText,
  AnchorText,
  BudgetInput,
  Empty,
  ErrorNote,
  isBudget,
  KindBadge,
  Loading,
  Markdown,
  Note,
  PageHeader,
  StatusBadge,
  Tag,
  TierBadge,
} from "../components/ui";
import {
  BRANCH_STATE_LABEL,
  BranchStateNote,
  ChangeAlerts,
  AtAGlance,
  ChangeDetails,
  ProofOfWork,
  ChangeDiffView,
  DecisionCardView,
  FoldedDetails,
  OverLimitMark,
  PullRequestLink,
  blocksAccept,
  branchStateOf,
  cardOf,
  isChangePayload,
  overrunsOf,
  reviewsOf,
} from "../components/change";
import {
  SpecAssumptions,
  SpecDetails,
  SpecQuestions,
  WorkSourceText,
  WorkStatusBadge,
  isSpecPayload,
} from "../components/work";
import {
  ACCEPTANCE_LABEL,
  JOB_TYPE_LABEL,
  KIND_LABEL,
  REVIEW_KINDS,
  TIER_CHANGE_HELP,
  TIER_CODE_HELP,
  TIER_NAME,
  TIER_REVIEW_HELP,
  acceptEffect,
  formatDateTime,
  firstTierReason,
  formatUsd,
  isJobActive,
  isMemoryKind,
  reviewFamilyOf,
  shortCommit,
  skillsUsedLine,
  specAssumptionsOf,
  specQuestionsOf,
  tierReasonsNote,
  unmappedExisting,
} from "../lib/model";
import { splitAttempts } from "../components/pipeline";
import { NoAreaNote, PolicyChainNotes } from "../components/getting-started";
import { useAsync } from "../lib/useAsync";

type StatusFilter = QueueStatus | "all";
const STATUS_FILTERS: { value: StatusFilter; label: string }[] = [
  { value: "pending", label: "Pending" },
  { value: "accepted", label: "Accepted" },
  { value: "rejected", label: "Rejected" },
  { value: "replaced", label: "Replaced" },
  { value: "all", label: "All" },
];

/** The "all kinds" choice of the kind filter; not a review kind. */
const ANY_KIND = "*";

const AREA_ACTION_HEADING: Record<NonNullable<AreaPayload["action"]>, string> = {
  create: "Proposed new code area",
  edit: "Proposed change to a code area",
  split: "Proposed split of a code area",
  delete: "Proposed deletion of a code area",
};

function isAreaPayload(payload: QueueItem["payload"]): payload is AreaPayload {
  const p = payload as Partial<AreaPayload> | undefined;
  return !!p && typeof p.id === "string" && typeof p.name === "string" && Array.isArray(p.paths);
}

function isBudgetPayload(payload: QueueItem["payload"]): payload is BudgetPayload {
  const p = payload as Partial<BudgetPayload> | undefined;
  return !!p && typeof p.jobId === "string" && typeof p.type === "string" && typeof p.budgetUsd === "number";
}

function isTierPayload(payload: QueueItem["payload"]): payload is TierPayload {
  const p = payload as Partial<TierPayload> | undefined;
  return !!p && typeof p.target === "object" && p.target !== null && typeof p.from === "number" && typeof p.to === "number";
}

function isMemoryChangePayload(payload: QueueItem["payload"]): payload is MemoryChangePayload {
  const p = payload as Partial<MemoryChangePayload> | undefined;
  return !!p && (p.action === "update" || p.action === "retire") && typeof p.entryId === "string";
}

/** What accepting a memory item that changes an existing entry does. */
function memoryChangeEffect(item: QueueItem, change: MemoryChangePayload): string {
  if (change.action === "retire") {
    return "Accepting retires (deletes) the current entry. If nobody reviewed it, its kind is tightened by one tier.";
  }
  return item.kind === "decision"
    ? "Accepting records this as a new decision that supersedes the current one. The current decision is kept, marked as superseded."
    : "Accepting replaces the current entry's title, content, anchor and evidence with this proposal.";
}

/** For a spec accepted automatically: how many assumptions of the shaping agent it carried. */
function autoAssumptions(item: QueueItem): string {
  if (item.kind !== "spec" || item.decision?.mode !== "auto" || !isSpecPayload(item.payload)) return "";
  const count = item.payload.assumptions?.length ?? 0;
  return ` · accepted automatically with ${count} assumption${count === 1 ? "" : "s"}`;
}

export function QueuePage() {
  // The queue is always one project's: the project comes from the route.
  const { projectId: selectedProject = "", itemId: selectedItem } = useParams();
  const [search] = useSearchParams();
  const navigate = useNavigate();
  const base = `/projects/${selectedProject}/queue`;

  const statusParam = search.get("status");
  const status: StatusFilter = STATUS_FILTERS.some((s) => s.value === statusParam)
    ? (statusParam as StatusFilter)
    : "pending";
  const kindParam = search.get("kind") ?? "";
  const kindFilter = (REVIEW_KINDS as readonly string[]).includes(kindParam) ? (kindParam as ReviewKind) : "";

  const [flash, setFlash] = useState<string | undefined>(undefined);
  // Set when the owner accepted the last pending code area: the policy pass is the next step.
  const [offerPolicy, setOfferPolicy] = useState(false);

  const projects = useAsync(() => api.listProjects(), []);
  // Incidents waiting for their review are not queue items, but are decided by you all the same.
  const incidents = useAsync(() => api.listWork(selectedProject, { status: "incident-review" }), [selectedProject]);
  // For the line about a policy pass that starts by itself after a map pass's areas.
  const jobs = useAsync(() => api.listJobs(selectedProject), [selectedProject]);
  // A policy pass that starts, or just started, by itself replaces the offer to run it.
  const chainPending = (jobs.data ?? []).some((job) => {
    const chain = job.chain;
    if (chain?.state === "pending" || chain?.state === "due") return true;
    const started = chain?.state === "started" ? jobs.data?.find((one) => one.id === chain.policyJobId) : undefined;
    return started !== undefined && isJobActive(started.status);
  });
  const queue = useAsync(async () => {
    const list = await api.listQueue({
      status: status === "all" ? undefined : status,
      projectId: selectedProject,
      kind: kindFilter || undefined,
    });
    // The API lists newest first. Pending items are reviewed in the order they were
    // proposed, so a code area comes before the system map entry that describes it.
    if (status !== "pending") return list;
    return [...list].reverse().sort((x, y) => x.createdAt.localeCompare(y.createdAt));
  }, [status, selectedProject, kindFilter]);

  // Kept to this project even if the server ignored the filter, so a decision never moves to another project.
  const items = useMemo(
    () => queue.data?.filter((i) => i.projectId === selectedProject),
    [queue.data, selectedProject],
  );
  const searchText = search.toString() ? `?${search.toString()}` : "";

  // With nothing selected, open the first item so the page always shows one item in full.
  useEffect(() => {
    if (selectedItem || !items || items.length === 0) return;
    const first = items[0]!;
    navigate(`${base}/${first.id}${searchText}`, { replace: true });
  }, [selectedItem, items, navigate, searchText, base]);

  function setFilter(key: string, value: string) {
    const next = new URLSearchParams(search);
    if (value && !(key === "status" && value === "pending")) next.set(key, value);
    else next.delete(key);
    setFlash(undefined);
    // Changing a filter drops the selection; the first match is opened.
    const text = next.toString();
    navigate(`${base}${text ? `?${text}` : ""}`);
  }

  const projectName = useMemo(() => {
    const map = new Map<string, string>();
    for (const p of projects.data ?? []) map.set(p.id, p.name);
    return (id: string) => map.get(id) ?? id;
  }, [projects.data]);

  async function afterDecision(decided: QueueItem) {
    window.dispatchEvent(new Event(PENDING_CHANGED_EVENT));
    const verb = decided.status === "accepted" ? "Accepted" : decided.status === "replaced" ? "Replaced" : "Rejected";
    setFlash(`${verb}: ${decided.title}`);
    const lastArea =
      decided.kind === "area" && decided.status === "accepted"
        ? await api.listQueue({ projectId: decided.projectId, kind: "area", status: "pending" }).then((left) => left.length === 0, () => false)
        : false;
    setOfferPolicy(lastArea);
    void jobs.reload();
    // A decision that started a job goes to that job.
    const startedJobId = decided.decision?.startedJobId;
    if (startedJobId) {
      navigate(`/projects/${decided.projectId}/jobs/${startedJobId}`);
      return;
    }
    // Next pending item of this project after the one just decided, in the order shown.
    const list = items ?? [];
    const index = list.findIndex((i) => i.id === decided.id && i.projectId === decided.projectId);
    const pendingOthers = (from: number, to: number) =>
      list.slice(from, to).find((i) => i.status === "pending" && i.id !== decided.id);
    const next = pendingOthers(index + 1, list.length) ?? pendingOthers(0, Math.max(index, 0));
    await queue.reload();
    if (next) navigate(`${base}/${next.id}${searchText}`);
    else if (status === "pending") navigate(`${base}${searchText}`);
  }

  const filtered = kindFilter !== "" || status !== "pending";

  return (
    <div className="page queue-page">
      <PageHeader
        title="Review queue"
        lead="Everything agents and jobs propose waits here until it is decided. Nothing reaches the collective memory or the autonomy policy without passing through this queue."
      />

      <Group className="filters" role="group" aria-label="Filters" align="flex-end">
        <Select
          label="Status"
          value={status}
          onChange={(value) => setFilter("status", value ?? "pending")}
          data={STATUS_FILTERS.map((s) => ({ value: s.value, label: s.label }))}
          allowDeselect={false}
          w={160}
        />
        <Select
          label="Kind"
          value={kindFilter || ANY_KIND}
          onChange={(value) => setFilter("kind", !value || value === ANY_KIND ? "" : value)}
          data={[
            { value: ANY_KIND, label: "All kinds" },
            // Guide items belong to the yard, not to a project: they are on the Guides page.
            ...REVIEW_KINDS.filter((k) => k !== "guide").map((k) => ({ value: k, label: KIND_LABEL[k] })),
          ]}
          allowDeselect={false}
          w={220}
        />
        {items ? (
          <span className="filters-count muted">
            {items.length} {items.length === 1 ? "item" : "items"}
          </span>
        ) : null}
      </Group>

      {(incidents.data ?? []).length > 0 ? (
        <Note tone="info" title="Incidents waiting for their review">
          <ul className="plain-list">
            {(incidents.data ?? []).map((work) => (
              <li key={work.id}>
                <Link to={`/projects/${work.projectId}/work/${work.id}`}>{work.title}</Link>
              </li>
            ))}
          </ul>
        </Note>
      ) : null}

      {queue.error ? <ErrorNote error={queue.error} onRetry={() => void queue.reload()} /> : null}
      {jobs.data ? <PolicyChainNotes projectId={selectedProject} jobs={jobs.data} /> : null}
      {queue.loading && !items ? <Loading what="Loading the queue" /> : null}

      {items && items.length === 0 && !selectedItem ? (
        <>
          {flash ? (
            <Note tone="ok" role="status">
              {flash}
            </Note>
          ) : null}
          {flash && offerPolicy && !chainPending ? <PolicyPassOffer projectId={selectedProject} /> : null}
          {filtered ? (
            <Empty title="Nothing matches these filters">
              <p>
                <Link to={base}>Show everything pending</Link>
              </p>
            </Empty>
          ) : (
            <Empty title="Nothing is waiting for review">
              <p>
                New items appear when a Relearn pass runs or an agent proposes something it learned. You can
                start a pass from the project's overview.
              </p>
              <p>
                <Link to={`/projects/${selectedProject}`}>Go to the overview</Link>
              </p>
            </Empty>
          )}
        </>
      ) : null}

      {items && (items.length > 0 || selectedItem) ? (
        <div className="queue-layout">
          <ol className="queue-list" aria-label="Items">
            {items.map((item) => {
              const current = item.id === selectedItem && item.projectId === selectedProject;
              // A spec or change made since cards existed shows its headline under the title.
              const headline = item.kind === "spec" || item.kind === "change" ? cardOf(item.payload)?.headline : undefined;
              // A pending change whose stored branch state stops Accept stands out before it is opened.
              const branchState = item.kind === "change" && item.status === "pending" ? branchStateOf(item.payload) : undefined;
              const branchMark = branchState && blocksAccept(branchState) ? BRANCH_STATE_LABEL[branchState.kind] : undefined;
              // A tier 2 change whose files are all tier 1 says why it waits.
              const reason = item.kind === "change" && item.tier === 2 ? firstTierReason(item.payload as Partial<ChangePayload>) : undefined;
              const family = reviewFamilyOf(item.kind);
              const linkClass = ["queue-link", family ? `family-${family}` : "", current ? "current" : ""]
                .filter(Boolean)
                .join(" ");
              return (
                <li key={`${item.projectId}/${item.id}`}>
                  <Link
                    to={`${base}/${item.id}${searchText}`}
                    className={linkClass}
                    aria-current={current ? "true" : undefined}
                    onClick={() => setFlash(undefined)}
                  >
                    <KindBadge kind={item.kind} />
                    <span className="queue-link-title">{item.title}</span>
                    {branchMark ? <Tag tone="warn">Branch {branchMark}</Tag> : null}
                    {headline ?<span className="queue-link-headline">{headline}</span> : null}
                    <span className="queue-link-meta">
                      {KIND_LABEL[item.kind]} · {projectName(item.projectId)}
                      {item.status !== "pending" ? ` · ${item.status}` : ""}
                      {autoAssumptions(item)}
                      {reason ? ` · waits because ${reason}` : ""}
                    </span>
                  </Link>
                </li>
              );
            })}
            {items.length === 0 ? <li className="muted queue-list-empty">No other items match.</li> : null}
          </ol>

          <section className="queue-detail" aria-live="polite">
            {flash ? (
              <Note tone="ok" role="status">
                {flash}
              </Note>
            ) : null}
            {flash && offerPolicy && !chainPending ? <PolicyPassOffer projectId={selectedProject} /> : null}
            {selectedProject && selectedItem ? (
              <ItemReview
                key={`${selectedProject}/${selectedItem}`}
                projectId={selectedProject}
                itemId={selectedItem}
                projectName={projectName(selectedProject)}
                remaining={items.filter((i) => i.status === "pending").length}
                onDecided={afterDecision}
              />
            ) : null}
          </section>
        </div>
      ) : null}
    </div>
  );
}

/** After the last pending code area is accepted: the areas start at tier 0, and the policy pass proposes their tiers. */
/** The entry an update or retire proposal names, as it is now; a superseded decision links to its replacement. */
function CurrentEntry({
  projectId,
  entryId,
  state,
}: {
  projectId: string;
  entryId: string;
  state: { data?: MemoryEntry; error?: Error };
}) {
  if (state.error) return <Note tone="warn">The entry <code>{entryId}</code> could not be loaded: {state.error.message}</Note>;
  const entry = state.data;
  if (!entry) return <Loading />;
  const link = (id: string) => `/projects/${projectId}/memory/${entry.kind}/${id}`;
  return (
    <>
      <p>
        <Link to={link(entry.id)}>
          <strong>{entry.title}</strong>
        </Link>{" "}
        <span className="muted">
          True as of <AnchorText anchor={entry.anchor} />
        </span>
      </p>
      {entry.supersededBy ? (
        <Note tone="info">
          Already superseded by <Link to={link(entry.supersededBy)}>{entry.supersededBy}</Link>.
        </Note>
      ) : null}
      <div className="body-box">
        <Markdown text={entry.body} />
      </div>
    </>
  );
}

function PolicyPassOffer({ projectId }: { projectId: string }) {
  return (
    <Note tone="info" title="Next: propose tiers">
      <p>{STARTING_TIER_LINE} Until then agents cannot change the files in them.</p>
      <Button component={Link} to={`/projects/${projectId}?tab=relearn`} size="xs">
        Go to the policy pass
      </Button>{" "}
      <Link to={`/projects/${projectId}/edit?tab=agents#area-tiers`}>Or set the tiers by hand</Link>
    </Note>
  );
}

const STARTING_TIER_LINE = "An accepted code area starts at tier 0. Tiers are proposed by the policy pass, or set by you under Code area tiers in Edit project.";

function ItemReview({
  projectId,
  itemId,
  projectName,
  remaining,
  onDecided,
}: {
  projectId: string;
  itemId: string;
  projectName: string;
  remaining: number;
  onDecided: (item: QueueItem) => Promise<void>;
}) {
  const loaded = useAsync(() => api.getQueueItem(projectId, itemId), [projectId, itemId]);

  if (loaded.error) return <ErrorNote error={loaded.error} onRetry={() => void loaded.reload()} />;
  if (!loaded.data) return <Loading what="Loading the item" />;
  return (
    <ItemReviewLoaded
      item={loaded.data.item}
      permission={loaded.data.permission}
      branchState={loaded.data.branchState}
      projectName={projectName}
      remaining={remaining}
      onDecided={onDecided}
      onStale={() => void loaded.reload()}
    />
  );
}

function ItemReviewLoaded({
  item,
  permission,
  branchState: readState,
  projectName,
  remaining,
  onDecided,
  onStale,
}: {
  item: QueueItem;
  permission: Permission;
  /** For a pending change: the state of its branch, read as the item was opened. */
  branchState?: BranchState;
  projectName: string;
  remaining: number;
  onDecided: (item: QueueItem) => Promise<void>;
  onStale: () => void;
}) {
  const area = item.kind === "area" && isAreaPayload(item.payload) ? item.payload : undefined;
  const tierChange = item.kind === "tier" && isTierPayload(item.payload) ? item.payload : undefined;
  const budget = item.kind === "budget" && isBudgetPayload(item.payload) ? item.payload : undefined;
  const spec = item.kind === "spec" && isSpecPayload(item.payload) ? item.payload : undefined;
  const isChange = item.kind === "change";
  const change = isChange && isChangePayload(item.payload) ? item.payload : undefined;
  const memoryChange = isMemoryKind(item.kind) && isMemoryChangePayload(item.payload) ? item.payload : undefined;
  // The entry an update or retire is about, as it is now, shown next to the proposal.
  const currentEntry = useAsync(
    async () =>
      memoryChange && isMemoryKind(item.kind) ? await api.getMemoryEntry(item.projectId, item.kind, memoryChange.entryId) : undefined,
    [item.projectId, item.kind, memoryChange?.entryId],
  );
  // A spec or change made since cards existed is read card first, with the rest under a closed "Details".
  const card = spec ? cardOf(spec) : change ? cardOf(change) : undefined;
  // The fields the shipyard stored over their length limit, each marked where it is shown.
  const overruns = spec || change ? overrunsOf(item.payload) : [];
  // Why a change whose files are all tier 1 still waits, as the core recorded it.
  const tierNote = change ? tierReasonsNote(change) : undefined;

  // A spec, a change and a tier change are read against the project's policy: area names, paths, tiers, caps.
  const needsPolicy = !!spec || isChange || !!tierChange;
  const projectDetail = useAsync(
    async () => (needsPolicy ? await api.getProject(item.projectId) : undefined),
    [item.projectId, needsPolicy],
  );
  const codeAreas = projectDetail.data?.policy.codeAreas;
  const observeOnly = projectDetail.data?.project.mode.access === "observe";
  const tierArea =
    tierChange && tierChange.target.type === "code"
      ? codeAreas?.find((a) => tierChange.target.type === "code" && a.id === tierChange.target.areaId)
      : undefined;
  // A knowledge kind may never go looser than its cap, nor to tier 0. Until the policy has loaded,
  // only the proposed tier and stricter ones are offered (the proposal already passed the cap check).
  const knowledgeCap =
    tierChange && tierChange.target.type === "knowledge"
      ? projectDetail.data?.policy.knowledgeAreas.find(
          (k) => tierChange.target.type === "knowledge" && k.kind === tierChange.target.kind,
        )?.cap
      : undefined;
  const tierOptions: Tier[] = !tierChange
    ? []
    : tierChange.target.type === "code"
      ? [0, 1, 2, 3]
      : ([1, 2, 3] as Tier[]).filter((t) => t >= Math.max(1, knowledgeCap ?? tierChange.to));
  const specWorkId = spec?.workItemId ?? change?.workItemId;
  const checkout = projectDetail.data?.project.repo;
  const workItem = useAsync(
    async () => (specWorkId ? await api.getWorkItem(item.projectId, specWorkId) : undefined),
    [item.projectId, specWorkId],
  );
  const workData = workItem.data?.item;
  // The skills the change's current build (with its revisions) and its review rounds used.
  const attempt = change ? splitAttempts(workItem.data?.jobs ?? []).current : [];
  const skillLines = [
    ["Build", skillsUsedLine(attempt.filter((j) => j.type === "build" || j.type === "revise"))],
    ["Review", skillsUsedLine(attempt.filter((j) => j.type === "review"))],
  ].filter((line): line is [string, string] => line[1] !== undefined);

  const [editing, setEditing] = useState(false);
  const [title, setTitle] = useState(item.title);
  const [body, setBody] = useState(item.body);
  const [areaName, setAreaName] = useState(area?.name ?? "");
  const [areaPaths, setAreaPaths] = useState((area?.paths ?? []).join("\n"));
  const [areaDescription, setAreaDescription] = useState(area?.description ?? "");
  const [criteria, setCriteria] = useState<string[]>(spec?.acceptanceCriteria ?? []);
  const [tierTo, setTierTo] = useState<Tier | undefined>(tierChange?.to);
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState<"accept" | "reject" | undefined>(undefined);
  const [error, setError] = useState<Error | undefined>(undefined);
  const [decideFailed, setDecideFailed] = useState<DecideInput["decision"] | undefined>(undefined);
  const [confirmReject, setConfirmReject] = useState(false);
  const [confirmChecks, setConfirmChecks] = useState(false);

  const pending = item.status === "pending";
  // The state of a pending change's branch: as just read, or else as last stored. Accept follows it.
  const branchState = pending && change ? (readState ?? branchStateOf(change)) : undefined;
  const acceptBlocked = blocksAccept(branchState);
  // Work worth keeping: a change whose last agent review passed, or one blocked only because its target moved.
  const lastReviewPassed = change ? reviewsOf(change).at(-1)?.passed === true : false;
  const rejectNeedsConfirm = !!change && (lastReviewPassed || !!change.conflict);
  // Checks on GitHub for the head commit that failed or still run, as last read: accepting asks to confirm.
  const unfinishedChecks =
    change?.githubChecks && change.githubChecks.headCommit === change.headCommit
      ? change.githubChecks.checks.filter((c) => c.state !== "passed")
      : [];
  const canDecide = pending && permission.allowed;
  // What was built is accepted or rejected as it is; a change cannot be edited here.
  const canEdit = canDecide && !isChange;
  const blockedFiles = change ? change.files.filter((f) => f.tier === 0) : [];
  const specQuestions = spec ? specQuestionsOf(spec.openQuestions, item.questions) : [];
  const openCount = specQuestions.filter((q) => q.state === "open").length;
  const specAssumptions = spec ? specAssumptionsOf(spec.assumptions, item.assumptionRecords) : [];
  const replacedCount = specAssumptions.filter((a) => a.state === "replaced").length;
  // A replaced assumption counts as a settled point for a redraft.
  const settledCount = specQuestions.length - openCount + replacedCount;

  const editedPaths = areaPaths
    .split("\n")
    .map((p) => p.trim())
    .filter(Boolean);
  const titleChanged = title.trim() !== item.title;
  const bodyChanged = body !== item.body;
  const editedCriteria = criteria.map((c) => c.trim()).filter(Boolean);
  const criteriaChanged = !!spec && editedCriteria.join("\n") !== spec.acceptanceCriteria.join("\n");
  const tierToChanged = !!tierChange && tierTo !== undefined && tierTo !== tierChange.to;
  // The tier shown in the panel and its help text: the chosen one while editing, else the proposed one.
  const shownTierTo: Tier | undefined = tierChange ? (editing && tierTo !== undefined ? tierTo : tierChange.to) : undefined;
  const payloadChanged =
    (!!area &&
      (areaName.trim() !== area.name ||
        areaDescription.trim() !== area.description ||
        editedPaths.join("\n") !== area.paths.join("\n"))) ||
    criteriaChanged ||
    tierToChanged;
  const changed = editing && (titleChanged || bodyChanged || payloadChanged);
  const invalid = editing && (!title.trim() || (!!area && (!areaName.trim() || editedPaths.length === 0)));

  function discardEdits() {
    setTitle(item.title);
    setBody(item.body);
    setAreaName(area?.name ?? "");
    setAreaPaths((area?.paths ?? []).join("\n"));
    setAreaDescription(area?.description ?? "");
    setCriteria(spec?.acceptanceCriteria ?? []);
    setTierTo(tierChange?.to);
    setEditing(false);
  }

  async function decide(decision: DecideInput["decision"], options: { keepBranch?: boolean; confirmChecks?: boolean } = {}) {
    setBusy(decision);
    setError(undefined);
    setConfirmReject(false);
    setConfirmChecks(false);
    const input: DecideInput = { decision };
    if (note.trim()) input.note = note.trim();
    if (decision === "reject" && options.keepBranch) input.keepBranch = true;
    if (decision === "accept" && options.confirmChecks) input.confirmChecks = true;
    if (decision === "accept" && editing) {
      if (titleChanged) input.editedTitle = title.trim();
      if (bodyChanged) input.editedBody = body;
      if (payloadChanged && area) {
        input.editedPayload = {
          // An agent's proposal keeps what it does (create, edit, split, delete) and its tier.
          ...area,
          id: area.id,
          name: areaName.trim(),
          paths: editedPaths,
          description: areaDescription.trim(),
        } satisfies AreaPayload;
      }
      if (criteriaChanged && spec) {
        input.editedPayload = { ...spec, acceptanceCriteria: editedCriteria } satisfies SpecPayload;
      }
      if (tierToChanged && tierChange && tierTo !== undefined) {
        // Only the target tier can be edited; the target and the tier it moves from stay as proposed.
        input.editedPayload = { target: tierChange.target, from: tierChange.from, to: tierTo } satisfies TierPayload;
      }
    }
    try {
      const decided = await api.decide(item.projectId, item.id, input);
      await onDecided(decided);
      // Still shown (for example under the "All" filter): show the decided state.
      setBusy(undefined);
      setEditing(false);
      onStale();
    } catch (e) {
      setError(e instanceof Error ? e : new Error(String(e)));
      setDecideFailed(decision);
      setBusy(undefined);
      // Someone else (an agent on instruction) may have decided it meanwhile.
      onStale();
    }
  }

  // The owner must act on these, so with a card they stay outside "Details".
  const questionsAndAssumptions = spec ? (
    <>
      <SpecQuestions item={item} spec={spec} editable={canDecide} onChanged={() => onStale()} />
      <SpecAssumptions item={item} spec={spec} editable={canDecide} onChanged={() => onStale()} />
    </>
  ) : null;

  return (
    <article className="item">
      <div className="item-badges">
        <KindBadge kind={item.kind} />
        <StatusBadge status={item.status} />
        <TierBadge tier={item.tier} context={isChange ? "change" : "review"} />
        {pending && remaining > 0 ? <span className="muted item-remaining">{remaining} pending in this view</span> : null}
      </div>

      {change ? <ChangeAlerts change={change} /> : null}
      {change && branchState ? <BranchStateNote state={branchState} branch={change.branch} /> : null}
      {change?.pr ? (
        <p className="pipeline-pr">
          <Button component="a" variant="default" href={change.pr.url} target="_blank" rel="noreferrer noopener">
            Pull request {change.pr.repo} #{change.pr.number} ↗
          </Button>{" "}
          <span className="muted">The same change on GitHub, with the agent review posted as comments.</span>
        </p>
      ) : null}

      {editing ? (
        <TextInput
 label="Title" value={title} onChange={(e) => setTitle(e.target.value)}
/>
      ) : (
        <h2 className="item-title">{item.title}</h2>
      )}

      {tierNote ? (
        <Note tone="info">
          <Markdown text={tierNote} />
          {unmappedExisting(change) ? (
            <p>
              <Link to={`/projects/${item.projectId}?tab=policy`}>Map them under "Files in no area" on the Policy tab</Link>
            </p>
          ) : null}
        </Note>
      ) : null}
      {(spec || isChange) && codeAreas?.length === 0 ? <NoAreaNote about={spec ? "spec" : "change"} /> : null}
      {card ? <DecisionCardView card={card} overruns={overruns} /> : null}
      {skillLines.map(([phase, line]) => (
        <p key={phase} className="muted">
          {phase}: {line}
        </p>
      ))}
      {card ? questionsAndAssumptions : null}
      {isChange && workItem.data?.change ? (
        <AtAGlance
          projectId={item.projectId}
          workItemId={workItem.data.item.id}
          change={workItem.data.change}
          criteria={workItem.data.spec?.acceptanceCriteria ?? []}
        />
      ) : null}

      <FoldedDetails folded={!!card} open={editing}>
      <dl className="meta">
        <div>
          <dt>Project</dt>
          <dd>
            <Link to={`/projects/${item.projectId}`}>{projectName}</Link>
          </dd>
        </div>
        <div>
          <dt>Proposed by</dt>
          <dd>
            <ActorText actor={item.proposedBy} />
          </dd>
        </div>
        <div>
          <dt>From job</dt>
          <dd>{item.jobId ? <Link to={`/projects/${item.projectId}/jobs/${item.jobId}`}>{item.jobId}</Link> : <span className="muted">None</span>}</dd>
        </div>
        <div>
          <dt>Proposed</dt>
          <dd>{formatDateTime(item.createdAt)}</dd>
        </div>
        <div>
          <dt>True as of</dt>
          <dd>
            <AnchorText anchor={item.anchor} />
          </dd>
        </div>
        {item.areaId ? (
          <div>
            <dt>Code area</dt>
            <dd>
              <code>{item.areaId}</code>
            </dd>
          </div>
        ) : null}
      </dl>

      {item.kind === "spec" && item.autoAcceptSkipped ? (
        <Note tone="info">
          The setting "Accept specs that stay in tier 1 areas" is on, but this spec waits for you.{" "}
          {item.autoAcceptSkipped}
        </Note>
      ) : null}

      {item.kind === "spec" || isChange ? (
        <section className="panel">
          <h3>{isChange ? "Work item this change is for" : "Work item this spec is for"}</h3>
          {specWorkId ? (
            <>
              <p>
                <Link to={`/projects/${item.projectId}/work/${specWorkId}`}>
                  <strong>{workData?.title ?? specWorkId}</strong>
                </Link>{" "}
                {workData ? <WorkStatusBadge status={workData.status} /> : null}
              </p>
              {workData ? (
                <>
                  <p className="muted">
                    Source: <WorkSourceText source={workData.source} />
                  </p>
                  <details className="intent-details">
                    <summary>What was asked for</summary>
                    <div className="body-box">
                      <Markdown text={workData.intent} />
                    </div>
                  </details>
                </>
              ) : workItem.error ? (
                <Note tone="warn">The work item could not be loaded: {workItem.error.message}</Note>
              ) : null}
            </>
          ) : (
            <Note tone="warn">
              {isChange
                ? "This item does not carry the details of a change (branch, commits, files), so there is nothing here to check or merge."
                : "This item does not say which work item it is for, so accepting it cannot mark anything ready."}
            </Note>
          )}
          {isChange && specWorkId ? (
            <p className="muted">
              The accepted spec, its acceptance criteria and every task this change went through are on the{" "}
              <Link to={`/projects/${item.projectId}/work/${specWorkId}`}>work item's page</Link>.
            </p>
          ) : null}
        </section>
      ) : null}

      {area ? (
        <section className="panel">
          <h3>{area.action ? AREA_ACTION_HEADING[area.action] : "Proposed code area"}</h3>
          {area.action === "split" ? (
            <p>
              These paths move out of <code>{area.fromAreaId}</code> into a new area at its tier.
            </p>
          ) : area.action === "delete" ? (
            <p>Accepting removes the area: its files fall to no area, governed as tier 3.</p>
          ) : area.action === "create" && area.tier !== undefined ? (
            <p>It starts at tier {area.tier} when accepted.</p>
          ) : null}
          {editing ? (
            <div className="form-grid">
              <TextInput
 label="Name" value={areaName} onChange={(e) => setAreaName(e.target.value)}
/>
              <Textarea
 label="Paths"
                  rows={Math.max(3, editedPaths.length + 1)}
                  value={areaPaths}
                  onChange={(e) => setAreaPaths(e.target.value)}
                  spellCheck={false} classNames={{ input: "mono" }}
 description="One path or glob per line, relative to the repository root."
/>
              <Textarea
 label="Description" rows={3} value={areaDescription} onChange={(e) => setAreaDescription(e.target.value)}
/>
            </div>
          ) : (
            <dl className="meta meta-stacked">
              <div>
                <dt>Name</dt>
                <dd>
                  {area.name} <code>{area.id}</code>
                </dd>
              </div>
              <div>
                <dt>Paths</dt>
                <dd>
                  <ul className="plain-list mono">
                    {area.paths.map((p) => (
                      <li key={p}>{p}</li>
                    ))}
                  </ul>
                </dd>
              </div>
              <div>
                <dt>Description</dt>
                <dd>{area.description}</dd>
              </div>
            </dl>
          )}
          {area.action ? (
            <p className="muted">
              Accepting checks the change again and applies it at once. The agent was shown which files change tier;
              the <Link to={`/projects/${item.projectId}/edit?tab=areas`}>Code areas</Link> tab previews the same
              change without saving it.
            </p>
          ) : (
            <p className="muted">{STARTING_TIER_LINE} The map pass proposes no tiers.</p>
          )}
        </section>
      ) : null}

      {tierChange ? (
        <section className="panel">
          <h3>Proposed tier change</h3>
          <div className="tier-change">
            {tierChange.target.type === "code" ? (
              <>
                Code area <code>{tierChange.target.areaId}</code>
              </>
            ) : (
              <>Knowledge kind “{KIND_LABEL[tierChange.target.kind]}”</>
            )}
            : from <TierBadge tier={tierChange.from} context={tierChange.target.type === "code" ? "code" : "review"} />{" "}
            to{" "}
            {editing ? (
              <Select
                aria-label="Target tier"
                value={String(tierTo ?? tierChange.to)}
                onChange={(value) => setTierTo(Number(value) as Tier)}
                data={tierOptions.map((t) => ({
                  value: String(t),
                  label: `Tier ${t} (${TIER_NAME[t]})${t === tierChange.to ? " (proposed)" : ""}`,
                }))}
                allowDeselect={false}
                display="inline-block"
                w={280}
              />
            ) : (
              <TierBadge tier={tierChange.to} context={tierChange.target.type === "code" ? "code" : "review"} />
            )}
          </div>
          {editing && tierChange.target.type === "knowledge" ? (
            <p className="field-hint">
              {knowledgeCap !== undefined
                ? `This kind can't go looser than tier ${knowledgeCap}.`
                : "Only the proposed tier and stricter ones are offered until the policy has loaded."}
            </p>
          ) : null}
          {tierArea ? (
            <dl className="meta meta-stacked">
              <div>
                <dt>Area</dt>
                <dd>
                  <strong>{tierArea.name}</strong>
                  <div className="muted">{tierArea.description}</div>
                </dd>
              </div>
              <div>
                <dt>Paths</dt>
                <dd>
                  <ul className="plain-list mono">
                    {tierArea.paths.map((p) => (
                      <li key={p}>{p}</li>
                    ))}
                  </ul>
                </dd>
              </div>
              <div>
                <dt>Tier in effect now</dt>
                <dd>
                  <TierBadge tier={tierArea.tierInEffect} context="code" />
                </dd>
              </div>
            </dl>
          ) : null}
          {tierChange.target.type === "code" ? (
            <p className="muted">
              After the change: {TIER_CODE_HELP[shownTierTo ?? tierChange.to]}
              {observeOnly
                ? " This project is observe-only, so agents still write nothing until you switch it to acting."
                : ""}
            </p>
          ) : null}
        </section>
      ) : null}

      {item.kind === "budget" ? (
        <section className="panel">
          <h3>Continue or not</h3>
          {budget ? (
            <>
              <dl className="meta">
                <div>
                  <dt>Job that stopped</dt>
                  <dd>
                    <Link to={`/projects/${item.projectId}/jobs/${budget.jobId}`}>{JOB_TYPE_LABEL[budget.type] ?? budget.type}</Link>{" "}
                    <code>{budget.jobId}</code>
                  </dd>
                </div>
                <div>
                  <dt>Budget for a new run</dt>
                  <dd>
                    <strong>{formatUsd(budget.budgetUsd)}</strong>
                  </dd>
                </div>
              </dl>
              <p>
                Accepting starts a new run of this job with a budget of {formatUsd(budget.budgetUsd)}. It spends
                real money, up to that amount. The new run does not repeat what earlier runs already proposed.
                Rejecting leaves the job stopped and spends nothing.
              </p>
            </>
          ) : (
            <Note tone="warn">
              This item does not say which job stopped or what budget a new run would get, so accepting it only
              records your decision.
            </Note>
          )}
        </section>
      ) : null}

      <section>
        <div className="section-head">
          <h3>
            {item.kind === "spec"
              ? "Spec"
              : isChange
                ? card
                  ? "The agents' accounts, by round"
                  : "The agent's account"
                : item.kind === "area" || item.kind === "tier" || item.kind === "budget"
                ? "Reasoning"
                : memoryChange?.action === "retire"
                  ? "Proposed retirement"
                  : memoryChange
                    ? "Proposed update"
                    : "Content"}{" "}
            <OverLimitMark overruns={overruns} field={isChange ? "account" : "body"} />
          </h3>
          {canEdit ? (
            editing ? (
              <Button variant="subtle" size="compact-sm" onClick={discardEdits}>
                Discard edits
              </Button>
            ) : (
              <Button variant="subtle" size="compact-sm" onClick={() => setEditing(true)}>
                Edit before accepting
              </Button>
            )
          ) : null}
        </div>
        {editing ? (
          <div className="edit-split">
            <Textarea
 label="Markdown" classNames={{ input: "mono body-editor" }}
                value={body}
                onChange={(e) => setBody(e.target.value)}
                rows={Math.min(30, Math.max(10, body.split("\n").length + 2))}
/>
            <div>
              <span className="field-label">Preview</span>
              <div className="body-box">
                <Markdown text={body} />
              </div>
            </div>
          </div>
        ) : (
          <>
            {isChange ? (
              <p className="muted">
                Written by the agent that built the change. It says what it did and how it believes each acceptance
                criterion is met. The reviewing agent did not see it; the files, tiers, checks, agent review and diff
                below come from the shipyard.
              </p>
            ) : null}
            {memoryChange ? (
              <div className="edit-split">
                <div>
                  <span className="field-label">Current entry</span>
                  <CurrentEntry projectId={item.projectId} entryId={memoryChange.entryId} state={currentEntry} />
                </div>
                <div>
                  <span className="field-label">{memoryChange.action === "retire" ? "Why retire it" : "Proposed"}</span>
                  {memoryChange.action === "retire" ? <p>{memoryChange.reason}</p> : <p><strong>{item.title}</strong></p>}
                  <div className="body-box">
                    <Markdown text={item.body} />
                  </div>
                </div>
              </div>
            ) : (
              <div className="body-box">
                <Markdown text={item.body} />
              </div>
            )}
          </>
        )}
      </section>

      {change ? (
        <>
          {workItem.data?.change ? (
            <ProofOfWork
              projectId={item.projectId}
              workItemId={workItem.data.item.id}
              change={workItem.data.change}
              criteria={workItem.data.spec?.acceptanceCriteria ?? []}
            />
          ) : null}
          <ChangeDetails change={change} areas={codeAreas} />
          <section>
            <h3>Diff</h3>
            <ChangeDiffView projectId={item.projectId} itemId={item.id} />
          </section>
        </>
      ) : null}

      {spec ? (
        <section>
          {editing ? (
            <div className="criteria-editor">
              <h4>Acceptance criteria</h4>
              <p className="field-hint">Each one should be something a person or a test can check. Empty lines are dropped.</p>
              <ol className="criteria">
                {criteria.map((c, i) => (
                  <li key={i}>
                    <Textarea
                      rows={2}
                      aria-label={`Acceptance criterion ${i + 1}`}
                      value={c}
                      onChange={(e) => setCriteria(criteria.map((x, j) => (j === i ? e.target.value : x)))}
                    />
                    <Button variant="subtle" size="compact-sm"
                      onClick={() => setCriteria(criteria.filter((_, j) => j !== i))}
                    >
                      Remove
                    </Button>
                  </li>
                ))}
              </ol>
              <Button variant="default" onClick={() => setCriteria([...criteria, ""])}>
                Add a criterion
              </Button>
            </div>
          ) : null}
          <SpecDetails
            projectId={item.projectId}
            spec={spec}
            areas={codeAreas}
            hideCriteria={editing}
            hideQuestions
            hideAssumptions
          />
        </section>
      ) : null}

      {card ? null : questionsAndAssumptions}

      {isChange && item.evidence.length === 0 ? null : (
      <section>
        <h3>Evidence</h3>
        {item.evidence.length > 0 ? (
          <ul className="evidence">
            {item.evidence.map((e, i) => (
              <li key={i}>{e}</li>
            ))}
          </ul>
        ) : (
          <Note tone="warn">No evidence was given for this item. Check it against the source before accepting.</Note>
        )}
      </section>
      )}
      </FoldedDetails>

      {pending ? (
        <section className="decision">
          <h3>Your decision</h3>
          <p className="muted">
            Tier {item.tier} ({TIER_NAME[item.tier]}): {isChange ? TIER_CHANGE_HELP[item.tier] : TIER_REVIEW_HELP[item.tier]}
          </p>
          {/* Offered first: a change in conflict is resolved before it can be accepted. */}
          {change?.conflict && !change.conflict.byHand ? (
            <ResolveConflicts
              item={item}
              conflict={change.conflict}
              disabled={busy !== undefined}
              onStarted={async (after) => {
                // Past the round limit the item stays pending, now saying to resolve the conflicts by hand.
                if (after.status !== "pending") await onDecided(after);
                onStale();
              }}
            />
          ) : null}
          {canDecide ? (
            <>
              {item.kind === "spec" && spec ? (
                <Note tone="warn" className="authorise">
                  <p>
                    <strong>Accepting this spec authorises the work.</strong>
                  </p>
                  <p>
                    The spec is recorded as accepted by you and the work item becomes ready to build. Rejecting it
                    sends the work item back to new, and your note is given to the next draft.
                  </p>
                  {spec.openQuestions.length > 0 ? (
                    <>
                      <p>
                        {openCount === 0
                          ? "Every open question of this spec is settled."
                          : `${openCount} of ${spec.openQuestions.length} open question${spec.openQuestions.length === 1 ? " is" : "s are"} not settled yet.`}{" "}
                        Once you have answered or discarded at least one, there are two ways forward:
                      </p>
                      <ul>
                        <li>
                          <strong>Accept the spec.</strong> The builder and the reviewer are given every question with
                          its state. An answer is binding direction, with the weight of an acceptance criterion. A
                          discarded question is not the builder's concern and is not reported back. A question still
                          open is read in the narrowest way and reported in the builder's notes.
                        </li>
                        <li>
                          <strong>Redraft with these answers.</strong> This draft is closed as replaced, not rejected,
                          and the work item goes back to new. Shape drafts the spec again with your answers folded into
                          its criteria and does not ask those questions again. The new draft comes back here, or is
                          accepted automatically if "Accept specs that stay in tier 1 areas" is on and it meets every
                          condition of that setting.
                        </li>
                      </ul>
                    </>
                  ) : null}
                  {specAssumptions.length > 0 ? (
                    <p>
                      It carries {specAssumptions.length} assumption{specAssumptions.length === 1 ? "" : "s"} of the
                      shaping agent. Accepting gives each to the builder as the agent's assumption, and each one you
                      replaced as your answer. Replacing one also lets you redraft with your answer.
                    </p>
                  ) : null}
                  {editing && editedCriteria.length === 0 ? (
                    <p>There are no acceptance criteria left, so there would be nothing to check the work against.</p>
                  ) : null}
                </Note>
              ) : change ? (
                <Note tone="info" className="merge-note">
                  {change.pr ? (
                    <>
                      <p>
                        <strong>
                          Accepting merges pull request <PullRequestLink pr={change.pr} /> on GitHub into{" "}
                          {checkout?.defaultBranch ? <code>{checkout.defaultBranch}</code> : "the default branch"}, with
                          a merge commit, and deletes its branch there.
                        </strong>
                      </p>
                      <p>
                        The shipyard then brings the local checkout{checkout?.path ? <> at <code>{checkout.path}</code></> : null}{" "}
                        up to date, if it is on its default branch with no uncommitted changes. If it cannot, it says
                        why and the merge on GitHub stands. If GitHub refuses the merge, for example because of a
                        conflict, nothing is merged and this item stays pending.
                      </p>
                      <p>
                        Rejecting closes the pull request with your note, deletes the branch and sends the work item
                        back to ready. Your note and the last review's findings are given to the next build.
                      </p>
                    </>
                  ) : (
                    <>
                      <p>
                        <strong>
                          Accepting merges this change into {checkout?.defaultBranch ? <code>{checkout.defaultBranch}</code> : "the default branch"}{" "}
                          of the local checkout{checkout?.path ? <> at <code>{checkout.path}</code></> : null}.
                        </strong>
                      </p>
                      <p>
                        This change has no pull request, so nothing is pushed: publishing the merge stays with you. The
                        checkout must be on its default branch with no uncommitted changes, or the merge is refused and
                        this item stays pending.
                      </p>
                      <p>
                        Rejecting discards the branch and sends the work item back to ready. Your note and the last
                        review's findings are given to the next build.
                      </p>
                    </>
                  )}
                  {blockedFiles.length > 0 ? (
                    <p>
                      <strong>
                        This change touches {blockedFiles.length === 1 ? "a path" : "paths"} in a tier 0 area, where
                        agents may not write. It cannot be accepted by anyone; it can only be rejected.
                      </strong>
                    </p>
                  ) : null}
                </Note>
              ) : (
                <p>
                  {(item.kind === "budget" && !budget) || (item.kind === "spec" && !spec) || isChange
                    ? "Accepting records your decision. Nothing else changes."
                    : memoryChange
                      ? memoryChangeEffect(item, memoryChange)
                      : acceptEffect(item.kind)}
                </p>
              )}
              {changed ? <Note tone="info">You have edited this item. It will be recorded as edited by you.</Note> : null}
              <Textarea
 label="Note (optional)"
                  rows={2}
                  value={note}
                  onChange={(e) => setNote(e.target.value)}
                  placeholder="Why you accepted or rejected this. Kept with the item."
/>
              {error ? (
                isChange ? (
                  <Note tone="error" className="preserve" role="alert">
                    <p>
                      <strong>{decideFailed === "accept" ? "The change was not merged." : "The decision was not recorded."}</strong>{" "}
                      This item is still pending.
                    </p>
                    <p>{error.message}</p>
                  </Note>
                ) : (
                  <ErrorNote error={error} />
                )
              ) : null}
              <div className="decision-buttons">
                {/* In conflict or changed outside the shipyard, the branch cannot be accepted as it is. */}
                {acceptBlocked ? null : (
                <Button
                  disabled={busy !== undefined || invalid || blockedFiles.length > 0}
                  onClick={() => (unfinishedChecks.length > 0 ? setConfirmChecks(true) : void decide("accept"))}
                >
                  {busy === "accept"
                    ? change
                      ? "Merging…"
                      : "Accepting…"
                    : change
                      ? "Accept and merge"
                      : item.kind === "spec" && spec
                      ? changed
                        ? "Accept with edits and authorise the work"
                        : "Accept and authorise the work"
                      : changed
                        ? "Accept with edits"
                        : "Accept"}
                </Button>
                )}
                <Button
                  color="danger"
                  variant="outline"
                  disabled={busy !== undefined || confirmReject}
                  onClick={() => (rejectNeedsConfirm ? setConfirmReject(true) : void decide("reject"))}
                >
                  {busy === "reject" ? "Rejecting…" : change ? "Reject and discard the branch" : "Reject"}
                </Button>
                {invalid ? <span className="field-error">A title{area ? ", a name and at least one path are" : " is"} needed.</span> : null}
              </div>
              {change ? (
                <Modal opened={confirmChecks} onClose={() => setConfirmChecks(false)} title="Merge with checks failing on GitHub?" size="lg">
                  <p>
                    <strong>These checks on GitHub have not passed for this change's head commit:</strong>
                  </p>
                  <ul>
                    {unfinishedChecks.map((c, index) => (
                      <li key={`${c.name}-${index}`}>
                        <a href={c.url} target="_blank" rel="noreferrer noopener">
                          {c.name} ↗
                        </a>{" "}
                        {c.state === "failed" ? "failed" : "is still running"}
                      </li>
                    ))}
                  </ul>
                  <p>Merging now puts the change on the target branch as it is.</p>
                  <Group justify="flex-end" mt="md">
                    <Button variant="subtle" disabled={busy !== undefined} onClick={() => setConfirmChecks(false)}>
                      Cancel
                    </Button>
                    <Button color="danger" disabled={busy !== undefined} onClick={() => void decide("accept", { confirmChecks: true })}>
                      Merge anyway
                    </Button>
                  </Group>
                </Modal>
              ) : null}
              {change ? (
                <Modal
                  opened={confirmReject}
                  onClose={() => setConfirmReject(false)}
                  title="Confirm the rejection"
                  size="lg"
                >
                  <p>
                    <strong>
                      {lastReviewPassed
                        ? "This change passed its last agent review."
                        : `This change is blocked only because ${change.conflict?.target ? `"${change.conflict.target}"` : "the default branch"} moved.`}
                    </strong>{" "}
                    Rejecting it{" "}
                    {change.pr ? (
                      <>
                        closes the pull request{" "}
                        <a href={change.pr.url} target="_blank" rel="noreferrer noopener">
                          {change.pr.url}
                        </a>{" "}
                        and deletes
                      </>
                    ) : (
                      "deletes"
                    )}{" "}
                    the branch <code>{change.branch}</code>
                    {change.pr ? ", locally and on GitHub" : ""}, with its worktree.
                  </p>
                  <p>
                    <strong>Reject and keep the branch</strong> records the rejection
                    {change.pr ? " and closes the pull request with your note" : ""}, but keeps the branch
                    {change.pr ? " (locally and on GitHub)" : ""} and its worktree. Building the work item again
                    continues from that branch. The branch is removed when the work item is done or dropped.
                  </p>
                  <Group justify="flex-end" mt="md">
                    <Button variant="subtle" disabled={busy !== undefined} onClick={() => setConfirmReject(false)}>
                      Cancel
                    </Button>
                    <Button
                      variant="default"
                      disabled={busy !== undefined}
                      onClick={() => void decide("reject", { keepBranch: true })}
                    >
                      Reject and keep the branch
                    </Button>
                    <Button color="danger" disabled={busy !== undefined} onClick={() => void decide("reject")}>
                      Reject
                    </Button>
                  </Group>
                </Modal>
              ) : null}
              {spec && (spec.openQuestions.length > 0 || specAssumptions.length > 0) ? (
                <RedraftForm
                  item={item}
                  settled={settledCount}
                  disabled={busy !== undefined}
                  onRedrafted={async (replaced) => {
                    await onDecided(replaced);
                    onStale();
                  }}
                />
              ) : null}
            </>
          ) : (
            <Note tone="warn" role="status">
              You can't decide this item here: {permission.reason}
            </Note>
          )}
          {change && (change.branchMoved || change.handResolution?.state === "failed" || branchState?.kind === "changed-outside") ? (
            <ResolvedByHand
              item={item}
              change={change}
              outside={branchState?.kind === "changed-outside" ? branchState : undefined}
              disabled={busy !== undefined}
              onStarted={async (after) => {
                if (after.status !== "pending") await onDecided(after);
                onStale();
              }}
            />
          ) : null}
        </section>
      ) : (
        <section className="decision">
          <h3>Decision</h3>
          {item.decision ? (
            <dl className="meta">
              <div>
                <dt>Outcome</dt>
                <dd>
                  <StatusBadge status={item.status} />
                  {item.decision.edited ? " after edits" : ""}
                </dd>
              </div>
              <div>
                <dt>By</dt>
                <dd>
                  <ActorText actor={item.decision.by} />
                </dd>
              </div>
              <div>
                <dt>When</dt>
                <dd>{formatDateTime(item.decision.at)}</dd>
              </div>
              <div>
                <dt>How</dt>
                <dd>
                  {item.decision.mode === "auto" ? (
                    <Tag tone="warn">{ACCEPTANCE_LABEL.auto}</Tag>
                  ) : (
                    ACCEPTANCE_LABEL[item.decision.mode]
                  )}
                </dd>
              </div>
              {item.decision.note ? (
                <div>
                  <dt>Note</dt>
                  <dd>{item.decision.note}</dd>
                </div>
              ) : null}
            </dl>
          ) : (
            <p className="muted">This item is {item.status}; no decision details were recorded.</p>
          )}
          {item.status === "replaced" && item.decision?.startedJobId ? (
            isChange ? (
              change?.handResolution ? (
                <p className="muted">
                  The shipyard checks the branch you resolved by hand in{" "}
                  <Link to={`/projects/${item.projectId}/jobs/${item.decision.startedJobId}`}>this job</Link>. The result comes back to the review
                  queue as a new item, after an agent review if the checks pass.
                </p>
              ) : (
                <p className="muted">
                  An agent is resolving the conflicts in <Link to={`/projects/${item.projectId}/jobs/${item.decision.startedJobId}`}>this job</Link>. The
                  result comes back to the review queue as a new item after a new agent review.
                </p>
              )
            ) : (
              <p className="muted">
                The new draft is being shaped by <Link to={`/projects/${item.projectId}/jobs/${item.decision.startedJobId}`}>this job</Link>.
              </p>
            )
          ) : null}
        </section>
      )}
    </article>
  );
}

/**
 * "Resolve conflicts with an agent": shown first on a pending change whose branch state, or a failed
 * Accept, found a conflict with its moved target branch. The item is replaced and the change goes back to revise; past the round
 * limit it stays here, and the alert above says the conflicts must be resolved by hand.
 */
function ResolveConflicts({
  item,
  conflict,
  disabled,
  onStarted,
}: {
  item: QueueItem;
  conflict: ChangeConflict;
  disabled: boolean;
  onStarted: (item: QueueItem) => Promise<void>;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<Error | undefined>(undefined);

  async function start() {
    setBusy(true);
    setError(undefined);
    try {
      const { item: after } = await api.resolveChangeConflicts(item.projectId, item.id);
      await onStarted(after);
      setBusy(false);
    } catch (e) {
      setError(e instanceof Error ? e : new Error(String(e)));
      setBusy(false);
    }
  }

  return (
    <Note tone="warn" className="resolve-conflicts">
      <h4>Conflicts with {conflict.target}</h4>
      <p>
        <code>{conflict.target}</code> moved since this change was reviewed, and merging it into the change conflicts in{" "}
        {conflict.files.length === 1 ? "this file" : `these ${conflict.files.length} files`}:
      </p>
      <ul className="plain-list mono">
        {conflict.files.map((file) => (
          <li key={file}>{file}</li>
        ))}
      </ul>
      <p>
        An agent can resolve them. This item is then replaced, the change goes through a revision and a new agent
        review, and comes back here as a new item. If the agent cannot resolve them, the change comes back to you to
        resolve by hand.
      </p>
      <Button variant="default" disabled={disabled || busy} onClick={() => void start()}>
        {busy ? "Starting…" : "Resolve conflicts with an agent"}
      </Button>
      {error ? <ErrorNote error={error} /> : null}
    </Note>
  );
}

/**
 * "I resolved it by hand": shown on a pending change when accepting it failed because its branch
 * moved, in place of "reject it and build again", on a change whose branch state reads as changed
 * outside the shipyard, and on a change whose last attempt was not adopted.
 * The item is replaced and the shipyard runs the checks on the branch's tip; the change comes back
 * as a new item.
 */
function ResolvedByHand({
  item,
  change,
  outside,
  disabled,
  onStarted,
}: {
  item: QueueItem;
  change: ChangePayload;
  /** The branch state, when reading it found the branch changed outside the shipyard. */
  outside?: BranchState;
  disabled: boolean;
  onStarted: (item: QueueItem) => Promise<void>;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<Error | undefined>(undefined);
  const moved = change.branchMoved;

  async function start() {
    setBusy(true);
    setError(undefined);
    try {
      const { item: after } = await api.resolvedByHand(item.projectId, item.id);
      await onStarted(after);
      setBusy(false);
    } catch (e) {
      setError(e instanceof Error ? e : new Error(String(e)));
      setBusy(false);
    }
  }

  return (
    <Note tone="warn" className="resolved-by-hand">
      <h4>{moved ? "The branch moved since the review" : outside ? "The branch changed outside the shipyard" : "Try the branch again"}</h4>
      {moved ? (
        <p>
          The branch <code>{change.branch}</code> is at <code title={moved.tip}>{shortCommit(moved.tip)}</code>{" "}
          {moved.where === "github" ? "on GitHub" : "in the checkout"}, but the shipyard reviewed{" "}
          <code title={moved.reviewedCommit}>{shortCommit(moved.reviewedCommit)}</code>, so it cannot be accepted as it
          is.
        </p>
      ) : outside ? (
        <p>
          {outside.reason ?? <>The head of <code>{change.branch}</code> is not the commit the shipyard recorded.</>} It
          cannot be accepted as it is: adopt the branch here, or merge the change on GitHub.
        </p>
      ) : null}
      <p>
        If you resolved it by hand, say so. The shipyard brings the worktree up to the branch (a fast-forward only),
        runs the checks on its tip and has an agent review it, then the change comes back here as a new item. The
        commits it did not make are listed as not written by a shipyard agent. Nothing changes if conflict markers
        remain, if the branch does not contain the reviewed commit, if it touches a tier 0 path, or if the worktree and
        GitHub have diverged.
      </p>
      <p className="muted">
        It counts as a review round. When the change has used them all it is still allowed once, because a person did
        the work; the item then says so.
      </p>
      <Button variant="default" disabled={disabled || busy} onClick={() => void start()}>
        {busy ? "Starting…" : "I resolved it by hand"}
      </Button>
      {error ? <ErrorNote error={error} /> : null}
    </Note>
  );
}

/** "Redraft with these answers": closes the spec as replaced and starts Shape with the owner's answers. */
function RedraftForm({
  item,
  settled,
  disabled,
  onRedrafted,
}: {
  item: QueueItem;
  /** How many questions are answered or discarded, and assumptions replaced. A redraft needs at least one. */
  settled: number;
  disabled: boolean;
  onRedrafted: (item: QueueItem) => Promise<void>;
}) {
  const [budget, setBudget] = useState("2");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<Error | undefined>(undefined);
  const amount = Number(budget);
  const valid = isBudget(budget);

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (!valid || settled === 0) return;
    setBusy(true);
    setError(undefined);
    try {
      const { item: replaced } = await api.redraftSpec(item.projectId, item.id, { budgetUsd: amount });
      await onRedrafted(replaced);
      setBusy(false);
    } catch (e) {
      setError(e instanceof Error ? e : new Error(String(e)));
      setBusy(false);
    }
  }

  return (
    <form className="start-job plain redraft" onSubmit={submit}>
      <h4>Redraft with these answers</h4>
      <BudgetInput
        label="Shape budget (US dollars)"
        value={budget}
        onChange={setBudget}
        hint="The Shape job that writes the new draft stops when it reaches this amount."
      />
      <Button variant="default" type="submit" disabled={disabled || busy || !valid || settled === 0}>
        {busy ? "Starting…" : "Redraft with these answers"}
      </Button>
      {settled === 0 ? (
        <span className="field-hint"> Answer or discard at least one question, or replace an assumption, first.</span>
      ) : null}
      {error ? <ErrorNote error={error} /> : null}
    </form>
  );
}
