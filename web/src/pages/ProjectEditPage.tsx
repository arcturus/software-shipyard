import { Button, Checkbox, Fieldset, Group, Radio, Select, Stack, Tabs, Textarea, TextInput } from "@mantine/core";
import { useEffect, useState, type FormEvent } from "react";
import { Link, useLocation, useNavigate, useParams, useSearchParams } from "react-router-dom";
import { FLAKY_REPEATS_DEFAULT, FLAKY_REPEATS_MAX, RECHECK_AREAS_SCHEDULE_DEFAULT, startingTierAreaIds, type AutomationSettings, type CodeArea, type Policy, type Project, type Signal, type Tier, type UpdateProjectInput } from "../../../src/core/types";
import { api } from "../api";
import { CodeAreasSection } from "../components/areas";
import { ProjectGuidesSection } from "../components/guides";
import { ProjectSecretsSection } from "../components/secrets";
import { ProjectSetupSection, SETUP_CHANGED_EVENT } from "../components/setup";
import { HostHelpers, SANDBOX_DOMAIN, parseDomains } from "../components/hosts";
import { ErrorNote, Loading, Note, PageHeader, Tag } from "../components/ui";
import {
  DEFAULT_EXCLUDE_LABELS,
  GITHUB_REPO_PATTERN,
  MIN_SCHEDULE_MINUTES,
  formatDateTime,
  githubRepoOf,
  nextScheduledTurn,
} from "../lib/model";
import { AUTOMATION_DOCS_URL, DEFAULT_AUTOMATION_BUDGET, LEVELS, levelOf, levelPreset, type Level } from "../lib/automation";
import { NO_CHECKS_WARNING, commandsError, noChecksWarning, parseCommands } from "../lib/build";
import { accessChanged } from "../lib/setup";
import { useAsync } from "../lib/useAsync";
import { RECORDED_ONLY_HINT } from "./ProjectNewPage";
import { ACCESS_LABEL, STORAGE_LABEL } from "./ProjectsPage";

type Person = { name: string; role: string };
type SignalRow = { kind: Signal["kind"]; ref: string; note: string; excludeLabels: string; trustedAuthors: string };

const SIGNAL_KINDS: Signal["kind"][] = ["github", "jira", "sentry", "other"];
const SIGNAL_LABEL: Record<Signal["kind"], string> = {
  jira: "Jira",
  sentry: "Sentry",
  github: "GitHub issues",
  other: "Other",
};

const TIERS: Tier[] = [0, 1, 2, 3];
const TIER_LABEL: Record<Tier, string> = {
  0: "0 (observe only)",
  1: "1 (merges once the review passes)",
  2: "2 (a human decides)",
  3: "3 (only the owner decides)",
};
/** How restrictive a tier is: 0 (observe only) is the strictest, 1 the loosest. Mirrors the core's. */
const RESTRICTIVENESS: Record<Tier, number> = { 0: 4, 3: 3, 2: 2, 1: 1 };
/** The interval the scheduled default-branch watch starts with when turned on; the owner can edit it. */
const WATCH_SCHEDULE_DEFAULT_MINUTES = 30;

/** A change that needs the confirmation tick: the tier goes up, or agents get more freedom. */
function needsTierConfirm(from: Tier, to: Tier): boolean {
  return to > from || RESTRICTIVENESS[to] < RESTRICTIVENESS[from];
}

function budgetText(usd: number | undefined): string {
  return usd !== undefined && usd > 0 ? String(usd) : "";
}

/** A budget in dollars greater than 0, or undefined when the text is not one. */
function parseBudget(text: string): number | undefined {
  const value = Number(text.trim());
  return text.trim() !== "" && Number.isFinite(value) && value > 0 ? value : undefined;
}

/** A schedule interval: a whole number of minutes, at least the minimum, or undefined when the text is not one. */
function parseMinutes(text: string): number | undefined {
  const value = Number(text.trim());
  return text.trim() !== "" && Number.isSafeInteger(value) && value >= MIN_SCHEDULE_MINUTES ? value : undefined;
}

/** The area recheck's interval: a whole number of days, at least 1, or undefined when the text is not one. */
function parseDays(text: string): number | undefined {
  const value = Number(text.trim());
  return text.trim() !== "" && Number.isSafeInteger(value) && value >= 1 ? value : undefined;
}

function parseLabels(text: string): string[] {
  return text
    .split(",")
    .map((l) => l.trim())
    .filter(Boolean);
}

/**
 * Which of these `owner/repo` names GitHub says are public, read without a token from GitHub's
 * public API. A repository that cannot be read (private, missing, offline) counts as not public.
 */
function usePublicRepos(refs: string[]): Set<string> {
  const [found, setFound] = useState<Set<string>>(new Set());
  const key = refs.join(" ");
  useEffect(() => {
    let live = true;
    void Promise.all(
      refs.map((ref) =>
        fetch(`https://api.github.com/repos/${ref}`, { credentials: "omit" })
          .then((response) => (response.ok ? response.json() : undefined))
          .then((repo: { private?: boolean } | undefined) => (repo?.private === false ? ref : undefined))
          .catch(() => undefined),
      ),
    ).then((list) => {
      if (live) setFound(new Set(list.filter((ref): ref is string => ref !== undefined)));
    });
    return () => {
      live = false;
    };
  }, [key]); // `key` stands for the list

  return found;
}

export function ProjectEditPage() {
  const { projectId = "" } = useParams();
  const detail = useAsync(() => api.getProject(projectId), [projectId]);

  if (detail.error) {
    return (
      <div className="page narrow">
        <PageHeader crumbs={[<Link to="/">Projects</Link>]} title="Edit project" />
        <ErrorNote error={detail.error} onRetry={() => void detail.reload()} />
      </div>
    );
  }
  if (!detail.data) {
    return (
      <div className="page narrow">
        <Loading what="Loading the project" />
      </div>
    );
  }
  return <EditForm project={detail.data.project} policy={detail.data.policy} onPolicyChanged={() => void detail.reload()} />;
}

/** The edit page's tabs. The first three are one form with one Save; code areas, guides, secrets and the checkout save on their own. */
const EDIT_TABS = [
  { value: "general", label: "General" },
  { value: "agents", label: "Agents" },
  { value: "build", label: "Build and sandbox" },
  { value: "areas", label: "Code areas" },
  { value: "guides", label: "Guides" },
  { value: "secrets", label: "Secrets" },
  { value: "checkout", label: "Checkout" },
] as const;
type EditTab = (typeof EDIT_TABS)[number]["value"];

function EditForm({ project, policy, onPolicyChanged }: { project: Project; policy: Policy; onPolicyChanged: () => void }) {
  const navigate = useNavigate();
  const [search, setSearch] = useSearchParams();
  const hasCheckout = !!(project.repo.path && project.repo.remote);
  const tabParam = search.get("tab");
  const tab: EditTab =
    EDIT_TABS.some((t) => t.value === tabParam) && (tabParam !== "checkout" || hasCheckout)
      ? (tabParam as EditTab)
      : "general";
  const setTab = (value: string) => setSearch(value === "general" ? {} : { tab: value }, { replace: true });
  const formTab = tab === "general" || tab === "agents" || tab === "build";
  // A link such as the project page's "turn the schedule on" names a section by its id.
  const { hash } = useLocation();
  useEffect(() => {
    if (hash) document.getElementById(hash.slice(1))?.scrollIntoView();
  }, [hash]);
  const [name, setName] = useState(project.name);
  const [description, setDescription] = useState(project.description ?? "");
  const [ownerName, setOwnerName] = useState(project.owner.name);
  const [ownerContact, setOwnerContact] = useState(project.owner.contact ?? "");
  const [people, setPeople] = useState<Person[]>(project.people.map((p) => ({ name: p.name, role: p.role ?? "" })));
  const [repoPath, setRepoPath] = useState(project.repo.path ?? "");
  const [repoRemote, setRepoRemote] = useState(project.repo.remote ?? "");
  const [repoBranch, setRepoBranch] = useState(project.repo.defaultBranch ?? "");
  const [signals, setSignals] = useState<SignalRow[]>(
    project.signals.map((s) => ({
      kind: s.kind,
      ref: s.ref,
      note: s.note ?? "",
      excludeLabels: (s.excludeLabels ?? DEFAULT_EXCLUDE_LABELS).join(", "),
      trustedAuthors: (s.trustedAuthors ?? []).join(", "),
    })),
  );
  const [storage, setStorage] = useState(project.mode.storage);
  const [access, setAccess] = useState(project.mode.access);
  const [confirmAct, setConfirmAct] = useState(false);
  const [buildSetup, setBuildSetup] = useState((project.build?.setup ?? []).join("\n"));
  const [buildChecks, setBuildChecks] = useState((project.build?.checks ?? []).join("\n"));
  const [autoBuild, setAutoBuild] = useState(project.automation?.buildOnSpecAccepted?.enabled ?? false);
  const [autoBuildBudget, setAutoBuildBudget] = useState(budgetText(project.automation?.buildOnSpecAccepted?.budgetUsd));
  const [autoShape, setAutoShape] = useState(project.automation?.shapeOnArrival?.enabled ?? false);
  const [autoShapeBudget, setAutoShapeBudget] = useState(budgetText(project.automation?.shapeOnArrival?.budgetUsd));
  const [autoAccept, setAutoAccept] = useState(project.automation?.acceptTier1Specs?.enabled ?? false);
  const [autoAssume, setAutoAssume] = useState(project.automation?.assumeInTier1?.enabled ?? false);
  const [autoLearn, setAutoLearn] = useState(project.automation?.learnAfterMerge?.enabled ?? false);
  const [autoLearnBudget, setAutoLearnBudget] = useState(budgetText(project.automation?.learnAfterMerge?.budgetUsd));
  const [watchBranch, setWatchBranch] = useState(project.automation?.watchDefaultBranch ?? false);
  const [watchIssuesForPeople, setWatchIssuesForPeople] = useState(project.automation?.watchIssuesForPeople ?? false);
  const [flakyRepeatsText, setFlakyRepeatsText] = useState(String(project.automation?.flakyRepeats ?? FLAKY_REPEATS_DEFAULT));
  const [watchScheduleOn, setWatchScheduleOn] = useState(project.schedule?.watch?.enabled ?? false);
  const [watchScheduleMinutes, setWatchScheduleMinutes] = useState(String(project.schedule?.watch?.everyMinutes ?? WATCH_SCHEDULE_DEFAULT_MINUTES));
  const [concurrency, setConcurrency] = useState(project.concurrency ?? 1);
  const [sandboxOn, setSandboxOn] = useState(project.sandbox?.enabled ?? false);
  const [sandboxDomains, setSandboxDomains] = useState((project.sandbox?.allowedDomains ?? []).join("\n"));
  const [localSockets, setLocalSockets] = useState(project.sandbox?.localSockets ?? false);
  const [certificateService, setCertificateService] = useState(project.sandbox?.macosCertificateService ?? false);
  const [localPorts, setLocalPorts] = useState(project.sandbox?.localPorts ?? false);
  const [readPathsText, setReadPathsText] = useState((project.sandbox?.readPaths ?? []).join("\n"));
  const [writePathsText, setWritePathsText] = useState((project.sandbox?.writePaths ?? []).join("\n"));
  const shipyard = useAsync(() => api.getShipyardSettings(), []);
  const [scheduleOn, setScheduleOn] = useState(project.schedule?.intake?.enabled ?? false);
  const [scheduleMinutes, setScheduleMinutes] = useState(
    project.schedule?.intake ? String(project.schedule.intake.everyMinutes) : "",
  );
  const [recheckOn, setRecheckOn] = useState(project.schedule?.recheckAreas?.enabled ?? false);
  const [recheckDays, setRecheckDays] = useState(String(project.schedule?.recheckAreas?.everyDays ?? RECHECK_AREAS_SCHEDULE_DEFAULT.everyDays));
  const [recheckBudget, setRecheckBudget] = useState(String(project.schedule?.recheckAreas?.budgetUsd ?? RECHECK_AREAS_SCHEDULE_DEFAULT.budgetUsd));
  const [tiers, setTiers] = useState<Record<string, Tier>>(() =>
    Object.fromEntries(policy.codeAreas.map((area) => [area.id, area.tierInEffect])),
  );
  const [confirmTiers, setConfirmTiers] = useState(false);
  // Areas still at their starting tier 0; the owner may keep one at 0 on purpose, which records the choice.
  const tierItems = useAsync(() => api.listQueue({ projectId: project.id, kind: "tier" }), [project.id]);
  const starting = tierItems.data ? startingTierAreaIds(policy, tierItems.data) : [];
  const [keepZero, setKeepZero] = useState<Record<string, boolean>>({});
  const [gettingStartedHidden, setGettingStartedHidden] = useState(project.gettingStartedHidden ?? false);
  const [submitted, setSubmitted] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<Error | undefined>(undefined);

  const nameError = name.trim() ? undefined : "A name is needed.";
  const ownerError = ownerName.trim() ? undefined : "Every project needs one accountable owner.";
  const pathError =
    repoPath.trim() && !repoPath.trim().startsWith("/") ? "Use an absolute path, starting with /." : undefined;
  const signalError = (s: SignalRow): string | undefined =>
    s.kind === "github" && s.ref.trim() && !GITHUB_REPO_PATTERN.test(s.ref.trim())
      ? "Write the repository as owner/repo."
      : undefined;
  const signalsValid = signals.every((s) => !signalError(s));
  const setupCommands = parseCommands(buildSetup);
  const checkCommands = parseCommands(buildChecks);
  const buildError = commandsError(setupCommands, checkCommands);
  const buildChanged =
    setupCommands.join("\n") !== (project.build?.setup ?? []).join("\n") ||
    checkCommands.join("\n") !== (project.build?.checks ?? []).join("\n");

  const autoBuildUsd = parseBudget(autoBuildBudget);
  const autoShapeUsd = parseBudget(autoShapeBudget);
  const autoBuildError = autoBuild && autoBuildUsd === undefined ? "Give a budget in dollars, greater than 0." : undefined;
  const autoShapeError = autoShape && autoShapeUsd === undefined ? "Give a budget in dollars, greater than 0." : undefined;
  const untrustedRefs = signals
    .filter((s) => s.kind === "github" && GITHUB_REPO_PATTERN.test(s.ref.trim()) && parseLabels(s.trustedAuthors).length === 0)
    .map((s) => s.ref.trim());
  const publicRepos = usePublicRepos(autoShape ? untrustedRefs : []);
  const untrustedPublic = untrustedRefs.filter((ref) => publicRepos.has(ref));
  const autoLearnUsd = parseBudget(autoLearnBudget);
  const autoLearnError = autoLearn && autoLearnUsd === undefined ? "Give a budget in dollars, greater than 0." : undefined;
  const nextAutomation: AutomationSettings = {
    buildOnSpecAccepted: { enabled: autoBuild, budgetUsd: autoBuildUsd ?? 0 },
    shapeOnArrival: { enabled: autoShape, budgetUsd: autoShapeUsd ?? 0 },
    // It starts no job, so it has no budget.
    acceptTier1Specs: { enabled: autoAccept, budgetUsd: 0 },
    assumeInTier1: { enabled: autoAssume, budgetUsd: 0 },
    learnAfterMerge: { enabled: autoLearn, budgetUsd: autoLearnUsd ?? 0 },
  };
  const flakyRepeats = Number(flakyRepeatsText);
  const flakyRepeatsError =
    Number.isInteger(flakyRepeats) && flakyRepeats >= 1 && flakyRepeats <= FLAKY_REPEATS_MAX ? undefined : `Give a whole number from 1 to ${FLAKY_REPEATS_MAX}.`;
  const watchChanged =
    watchBranch !== (project.automation?.watchDefaultBranch ?? false) ||
    watchIssuesForPeople !== (project.automation?.watchIssuesForPeople ?? false) ||
    (flakyRepeatsError === undefined && flakyRepeats !== (project.automation?.flakyRepeats ?? FLAKY_REPEATS_DEFAULT));
  const level = levelOf(nextAutomation);
  /** Fills the switches from a level, keeping a budget already given; nothing is saved until Save. */
  const applyLevel = (chosen: Level) => {
    const preset = levelPreset(chosen);
    setAutoShape(preset.shapeOnArrival!.enabled);
    setAutoBuild(preset.buildOnSpecAccepted!.enabled);
    setAutoAccept(preset.acceptTier1Specs!.enabled);
    setAutoAssume(preset.assumeInTier1!.enabled);
    setAutoLearn(preset.learnAfterMerge!.enabled);
    if (preset.shapeOnArrival!.enabled && autoShapeUsd === undefined) setAutoShapeBudget(String(DEFAULT_AUTOMATION_BUDGET.shapeOnArrival));
    if (preset.buildOnSpecAccepted!.enabled && autoBuildUsd === undefined) setAutoBuildBudget(String(DEFAULT_AUTOMATION_BUDGET.buildOnSpecAccepted));
    if (preset.learnAfterMerge!.enabled && autoLearnUsd === undefined) setAutoLearnBudget(String(DEFAULT_AUTOMATION_BUDGET.learnAfterMerge));
  };
  const automationChanged = (
    ["buildOnSpecAccepted", "shapeOnArrival", "acceptTier1Specs", "assumeInTier1", "learnAfterMerge"] as const
  ).some((key) => {
    const before = project.automation?.[key] ?? { enabled: false, budgetUsd: 0 };
    const after = nextAutomation[key]!;
    return before.enabled !== after.enabled || (after.enabled && before.budgetUsd !== after.budgetUsd);
  });

  const domainList = parseDomains(sandboxDomains);
  const badDomains = domainList.filter((d) => !SANDBOX_DOMAIN.test(d));
  const sandboxError = badDomains.length
    ? `Not a host name: ${badDomains.join(", ")}. Give names such as registry.npmjs.org or *.npmjs.org, without a scheme, path or port.`
    : undefined;
  const readPathList = readPathsText.split("\n").map((line) => line.trim()).filter(Boolean);
  const badReadPaths = readPathList.filter((line) => !line.startsWith("/") && line !== "~" && !line.startsWith("~/"));
  const readPathsError = badReadPaths.length ? `Not an absolute folder: ${badReadPaths.join(", ")}. Start each with / or ~/.` : undefined;
  const writePathList = writePathsText.split("\n").map((line) => line.trim()).filter(Boolean);
  const badWritePaths = writePathList.filter((line) => !line.startsWith("/") && line !== "~" && !line.startsWith("~/"));
  const writePathsError = badWritePaths.length ? `Not an absolute folder: ${badWritePaths.join(", ")}. Start each with / or ~/.` : undefined;
  const sandboxChanged =
    sandboxOn !== (project.sandbox?.enabled ?? false) ||
    localSockets !== (project.sandbox?.localSockets ?? false) ||
    certificateService !== (project.sandbox?.macosCertificateService ?? false) ||
    localPorts !== (project.sandbox?.localPorts ?? false) ||
    readPathList.join("\n") !== (project.sandbox?.readPaths ?? []).join("\n") ||
    writePathList.join("\n") !== (project.sandbox?.writePaths ?? []).join("\n") ||
    domainList.join("\n") !== (project.sandbox?.allowedDomains ?? []).join("\n");

  const scheduleEvery = parseMinutes(scheduleMinutes);
  const scheduleError =
    scheduleOn && scheduleEvery === undefined ? `Give a whole number of minutes, at least ${MIN_SCHEDULE_MINUTES}.` : undefined;
  const scheduleBefore = project.schedule?.intake;
  // Turning it off keeps the interval that was set, so the setting stays valid.
  const nextIntakeSchedule = { enabled: scheduleOn, everyMinutes: scheduleEvery ?? scheduleBefore?.everyMinutes ?? 0 };
  const scheduleChanged = scheduleBefore
    ? scheduleBefore.enabled !== scheduleOn || (scheduleOn && scheduleBefore.everyMinutes !== nextIntakeSchedule.everyMinutes)
    : scheduleOn;

  const watchScheduleEvery = parseMinutes(watchScheduleMinutes);
  const watchScheduleError =
    watchScheduleOn && watchScheduleEvery === undefined ? `Give a whole number of minutes, at least ${MIN_SCHEDULE_MINUTES}.` : undefined;
  const watchScheduleBefore = project.schedule?.watch;
  const nextWatchSchedule = {
    enabled: watchScheduleOn,
    everyMinutes: watchScheduleEvery ?? watchScheduleBefore?.everyMinutes ?? WATCH_SCHEDULE_DEFAULT_MINUTES,
  };
  const watchScheduleChanged = watchScheduleBefore
    ? watchScheduleBefore.enabled !== watchScheduleOn || (watchScheduleOn && watchScheduleBefore.everyMinutes !== nextWatchSchedule.everyMinutes)
    : watchScheduleOn;

  const recheckEvery = parseDays(recheckDays);
  const recheckUsd = parseBudget(recheckBudget);
  const recheckError = recheckOn
    ? recheckEvery === undefined
      ? "Give a whole number of days, at least 1."
      : recheckUsd === undefined
        ? "Give a budget in US dollars greater than 0."
        : undefined
    : undefined;
  const recheckBefore = project.schedule?.recheckAreas;
  // Turning it off keeps the values that were set, so the setting stays valid.
  const nextRecheckSchedule = {
    enabled: recheckOn,
    everyDays: recheckEvery ?? recheckBefore?.everyDays ?? RECHECK_AREAS_SCHEDULE_DEFAULT.everyDays,
    budgetUsd: recheckUsd ?? recheckBefore?.budgetUsd ?? RECHECK_AREAS_SCHEDULE_DEFAULT.budgetUsd,
  };
  const recheckChanged = recheckBefore
    ? recheckBefore.enabled !== recheckOn ||
      (recheckOn && (recheckBefore.everyDays !== nextRecheckSchedule.everyDays || recheckBefore.budgetUsd !== nextRecheckSchedule.budgetUsd))
    : recheckOn;

  const ownerChanged = ownerName.trim() !== project.owner.name;
  const turningOnAct = project.mode.access === "observe" && access === "act";
  const needsConfirm = turningOnAct && !confirmAct;
  const tierOf = (area: CodeArea): Tier => tiers[area.id] ?? area.tierInEffect;
  const changedAreas = policy.codeAreas.filter(
    (area) => tierOf(area) !== area.tierInEffect || (tierOf(area) === 0 && starting.includes(area.id) && keepZero[area.id]),
  );
  const raisedAreas = changedAreas.filter((area) => needsTierConfirm(area.tierInEffect, tierOf(area)));
  const needsTierConfirmTick = raisedAreas.length > 0 && !confirmTiers;
  // The repository the shipyard would open pull requests in, read from the address as it is typed now.
  const githubRepo = githubRepoOf(repoRemote);
  const valid =
    !nameError &&
    !ownerError &&
    !pathError &&
    signalsValid &&
    !needsConfirm &&
    !needsTierConfirmTick &&
    !buildError &&
    !autoBuildError &&
    !autoShapeError &&
    !autoLearnError &&
    !flakyRepeatsError &&
    !watchScheduleError &&
    !scheduleError &&
    !recheckError &&
    !sandboxError &&
    !readPathsError &&
    !writePathsError;

  function setSignal(i: number, patch: Partial<SignalRow>) {
    setSignals(signals.map((s, j) => (j === i ? { ...s, ...patch } : s)));
  }

  async function submit(event: FormEvent) {
    event.preventDefault();
    setSubmitted(true);
    if (!valid) return;
    const repo: Project["repo"] = {};
    if (repoPath.trim()) repo.path = repoPath.trim();
    if (repoRemote.trim()) repo.remote = repoRemote.trim();
    if (repoBranch.trim()) repo.defaultBranch = repoBranch.trim();
    const input: UpdateProjectInput = {
      name: name.trim(),
      description: description.trim(),
      owner: ownerContact.trim() ? { name: ownerName.trim(), contact: ownerContact.trim() } : { name: ownerName.trim() },
      people: people
        .filter((p) => p.name.trim())
        .map((p) => (p.role.trim() ? { name: p.name.trim(), role: p.role.trim() } : { name: p.name.trim() })),
      repo,
      signals: signals
        .filter((s) => s.ref.trim())
        .map((s) => {
          const signal: Signal = { kind: s.kind, ref: s.ref.trim() };
          if (s.note.trim()) signal.note = s.note.trim();
          if (s.kind === "github") signal.excludeLabels = parseLabels(s.excludeLabels);
          // An empty field means no list: every author is trusted.
          const trusted = parseLabels(s.trustedAuthors);
          if (s.kind === "github" && trusted.length > 0) signal.trustedAuthors = trusted;
          return signal;
        }),
      mode: { storage, access },
    };
    // Sent only when changed, so saving other fields never rewrites the commands.
    if (buildChanged) input.build = { setup: setupCommands, checks: checkCommands };
    if (automationChanged || watchChanged) {
      input.automation = { ...nextAutomation, watchDefaultBranch: watchBranch, watchIssuesForPeople, ...(flakyRepeatsError ? {} : { flakyRepeats }) };
    }
    if (concurrency !== (project.concurrency ?? 1)) input.concurrency = concurrency;
    // Each setting sent replaces the stored one; one not sent is kept.
    if (scheduleChanged || watchScheduleChanged || recheckChanged) {
      input.schedule = {
        ...(scheduleChanged ? { intake: nextIntakeSchedule } : {}),
        ...(watchScheduleChanged ? { watch: nextWatchSchedule } : {}),
        ...(recheckChanged ? { recheckAreas: nextRecheckSchedule } : {}),
      };
    }
    if (sandboxChanged) input.sandbox = { enabled: sandboxOn, allowedDomains: domainList, localSockets, macosCertificateService: certificateService, localPorts, readPaths: readPathList, writePaths: writePathList };
    if (gettingStartedHidden !== (project.gettingStartedHidden ?? false)) input.gettingStartedHidden = gettingStartedHidden;
    setBusy(true);
    setError(undefined);
    try {
      await api.updateProject(project.id, input);
      // Not awaited: the project page opens at once, and the banner reads the new result when it arrives.
      if (accessChanged(project, { repo, mode: { storage, access } })) {
        api.checkSetup(project.id).then(() => window.dispatchEvent(new Event(SETUP_CHANGED_EVENT)), () => undefined);
      }
      // One request per changed area, after the project update. Each is recorded as a tier item you accepted.
      for (const area of changedAreas) {
        await api.setAreaTier(project.id, area.id, { to: tierOf(area) });
      }
      navigate(`/projects/${project.id}`);
    } catch (e) {
      setError(e instanceof Error ? e : new Error(String(e)));
      setBusy(false);
    }
  }

  const show = (message: string | undefined) => (submitted ? message : undefined);
  // Which tab holds a field that stops saving, so its tab can say so.
  const attention: Record<EditTab, boolean> = {
    general: !!(nameError || ownerError || pathError || !signalsValid || scheduleError || recheckError),
    agents: !!(needsConfirm || needsTierConfirmTick || autoBuildError || autoShapeError || autoLearnError || flakyRepeatsError || watchScheduleError),
    build: !!(buildError || sandboxError || readPathsError || writePathsError),
    areas: false,
    guides: false,
    secrets: false,
    checkout: false,
  };
  const githubNote = githubRepo ? (
              <>
                <strong>Acting also means writing to GitHub.</strong> This project's repository is{" "}
                <code>{githubRepo}</code>. In act mode the shipyard pushes a branch for each change it builds, opens a
                pull request, comments on it with each agent review and revision and, for tier 1 changes that pass
                review, merges it. For tier 2 and 3 it merges only when the change is accepted. In observe mode it
                writes nothing there.
              </>
            ) : (
              <>
                This project's remote address is not a GitHub repository, so the shipyard opens no pull requests for
                it: in act mode changes are reviewed here and merge into the local checkout, and nothing is pushed.
                With a GitHub address (<code>https://github.com/owner/repo</code>) it would push branches, open pull
                requests, comment on them and, for tier 1 changes that pass review, merge them.
              </>
  );

  return (
    <div className="page narrow">
      <PageHeader
        crumbs={[<Link to="/">Projects</Link>, <Link to={`/projects/${project.id}`}>{project.name}</Link>]}
        title="Edit project"
        lead="Only the owner can change a project's definition, and only here. Agents cannot. Every change is recorded in the activity log."
      />
      <ProjectSetupSection project={project} />
      <Tabs value={tab} onChange={(value) => setTab(value ?? "general")}>
        <Tabs.List mb="md">
          {EDIT_TABS.filter((t) => t.value !== "checkout" || hasCheckout).map((t) => (
            <Tabs.Tab
              key={t.value}
              value={t.value}
              rightSection={submitted && attention[t.value] ? <Tag tone="danger">Check</Tag> : undefined}
            >
              {t.label}
            </Tabs.Tab>
          ))}
        </Tabs.List>
      <form onSubmit={submit} className="form" noValidate>
        <Tabs.Panel value="general">
        <Fieldset legend="Identity">
          <TextInput label="Name" error={show(nameError)} value={name} onChange={(e) => setName(e.target.value)}
/>
          <TextInput label="Id" description="The id is the folder name in the yard and can't be changed." classNames={{ input: "mono" }} value={project.id} readOnly disabled
/>
          <Textarea label="Description (optional)" rows={2} value={description} onChange={(e) => setDescription(e.target.value)}
/>
        </Fieldset>

        <Fieldset legend="People">
          <div className="form-row">
            <TextInput label="Owner" error={show(ownerError)} value={ownerName} onChange={(e) => setOwnerName(e.target.value)}
/>
            <TextInput label="Owner contact (optional)" value={ownerContact} onChange={(e) => setOwnerContact(e.target.value)}
/>
          </div>
          {ownerChanged && ownerName.trim() ? (
            <Note tone="warn">
              You are changing who answers for this project, from {project.owner.name} to {ownerName.trim()}.
            </Note>
          ) : null}
          <span className="field-label">Other people (optional)</span>
          <p className="field-hint">People whose work the shipyard must not disrupt.</p>
          {people.map((person, i) => (
            <div className="form-row repeat" key={i}>
              <TextInput
                aria-label={`Person ${i + 1} name`}
                placeholder="Name"
                value={person.name}
                onChange={(e) => setPeople(people.map((p, j) => (j === i ? { ...p, name: e.target.value } : p)))}
              />
              <TextInput
                aria-label={`Person ${i + 1} role`}
                placeholder="Role"
                value={person.role}
                onChange={(e) => setPeople(people.map((p, j) => (j === i ? { ...p, role: e.target.value } : p)))}
              />
              <Button variant="subtle" size="compact-sm" onClick={() => setPeople(people.filter((_, j) => j !== i))}>
                Remove
              </Button>
            </div>
          ))}
          <Button variant="default" onClick={() => setPeople([...people, { name: "", role: "" }])}>
            Add a person
          </Button>
        </Fieldset>

        <Fieldset legend="Repository">
          <TextInput
            label="Local checkout path (optional)"
            description="Absolute path of a checkout the worker can read. Relearn and Shape need it. Left empty with a remote, saving clones the remote first, which can take minutes."
            error={pathError} classNames={{ input: "mono" }}
              value={repoPath}
              onChange={(e) => setRepoPath(e.target.value)}
              placeholder="/home/you/code/project"
              spellCheck={false}
/>
          <div className="form-row">
            <TextInput label="Remote (optional)" classNames={{ input: "mono" }} value={repoRemote} onChange={(e) => setRepoRemote(e.target.value)}
                placeholder="owner/name or https://github.com/owner/name" spellCheck={false}
/>
            <TextInput label="Default branch (optional)" classNames={{ input: "mono" }}
                value={repoBranch}
                onChange={(e) => setRepoBranch(e.target.value)}
                placeholder="main"
                spellCheck={false}
/>
          </div>
        </Fieldset>

        <Fieldset legend="Signals">
          <p className="field-hint">
            Where work and problems come from. Open issues in a GitHub repository become work items when you check
            GitHub. Picking up issues only reads from GitHub. Pull requests are a separate matter: see "What agents
            may do" under Agents.
          </p>
          {signals.map((signal, i) => (
            <div className="signal-row" key={i}>
              <div className="form-row repeat">
                <Select
                  aria-label={`Signal ${i + 1} source`}
                  value={signal.kind}
                  onChange={(value) => setSignal(i, { kind: value as Signal["kind"] })}
                  data={SIGNAL_KINDS.map((k) => ({ value: k, label: SIGNAL_LABEL[k] }))}
                  allowDeselect={false}
                />
                <TextInput
                  classNames={{ input: signal.kind === "github" ? "mono" : undefined }}
                  aria-label={`Signal ${i + 1} reference`}
                  placeholder={signal.kind === "github" ? "owner/repo" : "Reference, e.g. a project key or URL"}
                  value={signal.ref}
                  onChange={(e) => setSignal(i, { ref: e.target.value })}
                  spellCheck={false}
                />
                <TextInput
                  aria-label={`Signal ${i + 1} note`}
                  placeholder="Note"
                  value={signal.note}
                  onChange={(e) => setSignal(i, { note: e.target.value })}
                />
                <Button variant="subtle" size="compact-sm" onClick={() => setSignals(signals.filter((_, j) => j !== i))}>
                  Remove
                </Button>
              </div>
              {signal.kind !== "github" ? <span className="field-hint">{RECORDED_ONLY_HINT}</span> : null}
              {signalError(signal) ? (
                <span className="field-error" role="alert">
                  {signalError(signal)}
                </span>
              ) : null}
              {signal.kind === "github" ? (
                <TextInput
                  label="Labels left for people"
                  description={
                    parseLabels(signal.excludeLabels).length === 0
                      ? "No labels listed: every open issue becomes a work item."
                      : "Comma-separated. An open issue carrying any of these labels never becomes a work item. Every other open issue does."
                  }
                    aria-label={`Signal ${i + 1} excluded labels`}
                    value={signal.excludeLabels}
                    onChange={(e) => setSignal(i, { excludeLabels: e.target.value })}
                    placeholder="human-needed"
                    spellCheck={false}
/>
              ) : null}
              {signal.kind === "github" ? (
                <TextInput
                  label="Trusted authors"
                  description={
                    parseLabels(signal.trustedAuthors).length === 0
                      ? "No list: every author's issue can start work by itself. Comma-separated GitHub usernames."
                      : "Comma-separated GitHub usernames. Only their issues are shaped on arrival or have specs accepted automatically; the others still become work items and wait for you."
                  }
                  aria-label={`Signal ${i + 1} trusted authors`}
                  value={signal.trustedAuthors}
                  onChange={(e) => setSignal(i, { trustedAuthors: e.target.value })}
                  placeholder="your-github-login"
                  spellCheck={false}
                />
              ) : null}
            </div>
          ))}
          <Button variant="default"
            onClick={() =>
              setSignals([...signals, { kind: "github", ref: "", note: "", excludeLabels: DEFAULT_EXCLUDE_LABELS.join(", "), trustedAuthors: "" }])
            }
          >
            Add a signal
          </Button>
        </Fieldset>

        <Fieldset id="schedule" className="schedule" legend="Scheduled check">
          <p className="field-hint">
            Without a schedule, GitHub is only checked when you press Check GitHub on the project page. With one, the
            shipyard runs that same check by itself at the interval you set. The check costs nothing and writes nothing
            to GitHub. Each project's check falls at its own fixed minute inside the interval, so projects with the same
            interval do not all check at once. When the time comes while a check is still running, or every job slot of
            the project is taken, that check is skipped (the activity log says so) and the next one runs on time.
          </p>
          <Checkbox
 checked={scheduleOn}
 onChange={(e) => setScheduleOn(e.currentTarget.checked)}
 label={<strong>Check GitHub on a schedule</strong>}
 description={<>Picks up new open issues from the GitHub signals above, and notices pull requests merged or closed on
                GitHub.</>}
 my="sm"
/>
          {scheduleOn ? (
            <>
              <TextInput
                label="Check every, in minutes"
                description={
                  scheduleEvery !== undefined
                    ? `If saved now, the next check is due about ${formatDateTime(nextScheduledTurn(project.id, scheduleEvery, new Date()).toISOString())}.`
                    : `A whole number, at least ${MIN_SCHEDULE_MINUTES}.`
                }
                error={show(scheduleError)}
                  type="number"
                  min={MIN_SCHEDULE_MINUTES}
                  step="1"
                  value={scheduleMinutes}
                  onChange={(e) => setScheduleMinutes(e.target.value)}
                  placeholder="60"
/>
              {autoShape ? (
                <Note tone="warn">
                  <p>
                    <strong>With "Shape new work items as they arrive" on, a scheduled check can spend money.</strong> Each
                    new issue it finds starts a shaping job with that switch's budget, without you clicking anything.
                  </p>
                </Note>
              ) : null}
            </>
          ) : null}
        </Fieldset>

        <Fieldset id="recheck-areas" className="schedule" legend="Recheck code areas">
          <p className="field-hint">
            Code areas drift as the code changes. The recheck first compares the areas with the tracked files at no cost:
            patterns that match no file, areas that hold only tests, files caught by a broad pattern while an area is
            named for them, and files in no area. Only when it finds something does an agent read the code and propose
            area changes, each waiting for you in the review queue. You can also start it by hand under Relearn and jobs.
          </p>
          <Checkbox
            checked={recheckOn}
            onChange={(e) => setRecheckOn(e.currentTarget.checked)}
            label={<strong>Recheck code areas on a schedule</strong>}
            description="A turn is skipped when nothing was committed since the last recheck (noted in the server log only), and while area changes it proposed still wait for you or every job slot is taken (the activity log says so)."
            my="sm"
          />
          {recheckOn ? (
            <Group align="flex-start">
              <TextInput
                label="Recheck every, in days"
                description={
                  recheckEvery !== undefined
                    ? `If saved now, the next recheck is due about ${formatDateTime(nextScheduledTurn(project.id, recheckEvery * 1440, new Date()).toISOString())}.`
                    : "A whole number, at least 1."
                }
                type="number"
                min={1}
                step="1"
                value={recheckDays}
                onChange={(e) => setRecheckDays(e.target.value)}
                maw={260}
              />
              <TextInput
                label="Budget per recheck, US dollars"
                description="Spent only when the free check found something."
                type="number"
                min={0}
                step="any"
                value={recheckBudget}
                onChange={(e) => setRecheckBudget(e.target.value)}
                error={show(recheckError)}
                maw={260}
              />
            </Group>
          ) : null}
        </Fieldset>

        <Fieldset legend="Getting started">
          <Checkbox
            checked={!gettingStartedHidden}
            onChange={(e) => setGettingStartedHidden(!e.currentTarget.checked)}
            label={<strong>Show the Getting started list on the project page</strong>}
            description="The steps from a new project to agents at work: map, review the areas, propose and review tiers, act mode, and reading issues. It shows only while a step is unfinished."
          />
        </Fieldset>

        </Tabs.Panel>

        <Tabs.Panel value="agents">
        <Fieldset legend="Mode">
          <Select
            label="Where shipyard files live"
            value={storage}
            onChange={(value) => setStorage(value as typeof storage)}
            data={(["overlay", "in-repo"] as const).map((v) => ({ value: v, label: STORAGE_LABEL[v] }))}
            allowDeselect={false}
          />
          <Radio.Group
            label="What agents may do"
            value={access}
            onChange={(value) => {
              setAccess(value as typeof access);
              setConfirmAct(false);
            }}
            mt="sm"
          >
            <Stack gap="sm" mt="xs">
              {(["observe", "act"] as const).map((value) => (
                <Radio
                  key={value}
                  value={value}
                  label={<strong>{ACCESS_LABEL[value]}</strong>}
                  description={
                    value === "observe"
                      ? "Agents read and record. Whatever the tiers say, nothing is written to the project."
                      : "Agents may write to the project, as far as each code area's tier allows."
                  }
                />
              ))}
            </Stack>
          </Radio.Group>
          {access === "act" && githubRepo ? (
            <Note tone="info">{githubNote}</Note>
          ) : (
            <p className="field-hint">{githubNote}</p>
          )}
          {turningOnAct ? (
            <Note tone="warn" role="alert">
              <p>
                <strong>You are about to let agents write to this project.</strong>
              </p>
              <p>
                Until now the project was observe-only, so the tiers had no effect. Once it is acting, they do:
              </p>
              <ul>
                <li>
                  Tier 1 areas: an agent's change merges without waiting for you, once the checks pass and a second
                  agent's review passes. You are told afterwards.
                </li>
                <li>Tier 2 areas: an agent builds a change; you accept it, here or by instructing an agent.</li>
                <li>Tier 3 areas, and paths in no area: an agent builds a change; only you can accept it, here.</li>
                <li>Tier 0 areas stay read-only.</li>
              </ul>
              <p>
                An agent always works on its own branch in a separate worktree, never in your checkout's working
                tree, and a change is only built for a work item whose spec you accepted. Every change is reviewed by
                a second agent; one that does not pass after three rounds comes to you whatever its tier.
              </p>
              <p>
                Check the tiers in effect on the <Link to={`/projects/${project.id}`}>project page</Link> first. You
                can switch back to observe at any time.
              </p>
              <Checkbox
 checked={confirmAct}
 onChange={(e) => setConfirmAct(e.currentTarget.checked)}
 label={<>I understand, and I want agents to be able to write to {project.name}.</>}
 my="sm"
/>
              {submitted && needsConfirm ? (
                <span className="field-error" role="alert">
                  Tick the box to confirm, or switch back to observe only.
                </span>
              ) : null}
            </Note>
          ) : null}
        </Fieldset>

        <Fieldset id="area-tiers" className="area-tiers" legend="Code area tiers">
          <p className="field-hint">
            The tier in effect of each code area: who accepts a change there after the agent review. Saving a changed
            tier records it as a tier item you proposed and accepted, and the activity log shows it. Adding or changing
            the areas themselves is on the Code areas tab.
          </p>
          {policy.codeAreas.length === 0 ? (
            <p className="field-hint">This project has no code areas yet. The map pass proposes them.</p>
          ) : (
            policy.codeAreas.map((area) => (
              <div key={area.id}>
              <Select
                label={area.name}
                description={
                  area.proposedTier !== undefined
                    ? `Proposed: tier ${area.proposedTier}. In effect now: tier ${area.tierInEffect}.`
                    : `In effect now: tier ${area.tierInEffect}. No tier proposed.`
                }
                aria-label={`Tier of ${area.name}`}
                value={String(tierOf(area))}
                onChange={(value) => {
                  setTiers({ ...tiers, [area.id]: Number(value) as Tier });
                  setConfirmTiers(false);
                }}
                data={TIERS.map((t) => ({ value: String(t), label: TIER_LABEL[t] }))}
                allowDeselect={false}
                mb="sm"
              />
              {starting.includes(area.id) && tierOf(area) === 0 ? (
                <Checkbox
                  checked={keepZero[area.id] ?? false}
                  onChange={(e) => setKeepZero({ ...keepZero, [area.id]: e.currentTarget.checked })}
                  label="Keep it at tier 0 on purpose"
                  description="It is still at the starting tier 0 of an accepted area, which the project page counts as not yet decided. Ticking this records your choice."
                  mb="sm"
                />
              ) : null}
              </div>
            ))
          )}
          {raisedAreas.length > 0 ? (
            <Note tone="warn" role="alert">
              <p>
                <strong>You are changing the tier of {raisedAreas.map((area) => area.name).join(", ")}.</strong>
              </p>
              <p>
                The new tiers take effect as soon as you save. In act mode, the next builds are governed by them: a
                tier 1 area merges an agent's change without waiting for you once the checks and the agent review
                pass. A tier item the policy pass proposed for the same area stays pending; accepting it later would
                replace the tier you set here.
              </p>
              <Checkbox
 checked={confirmTiers}
 onChange={(e) => setConfirmTiers(e.currentTarget.checked)}
 label={<>I understand, and I want these tiers to take effect for {project.name}.</>}
 my="sm"
/>
              {submitted && needsTierConfirmTick ? (
                <span className="field-error" role="alert">
                  Tick the box to confirm, or put the tiers back.
                </span>
              ) : null}
            </Note>
          ) : null}
        </Fieldset>

        <Fieldset className="automation" legend="Automatic steps">
          <p className="field-hint">
            Without these, every work item waits for you to start shaping it and, once you accept its spec, to start
            building it. Each switch lets the shipyard start that step by itself, with the budget you set here. A
            job started this way is recorded as started by the system, and the activity log names the switch. The
            project runs {concurrency === 1 ? "one job" : `up to ${concurrency} jobs`} at a time (see Jobs at a time
            below): when it is full, an automatic start waits its turn, oldest work item first. A failed or cancelled
            automatic job is not retried; you decide what happens next.{" "}
            <a href={AUTOMATION_DOCS_URL} target="_blank" rel="noreferrer">
              What each step does and costs
            </a>
          </p>
          <p className="automation-level">
            Level: <strong>{level}</strong>
            {level === "Custom" ? " (the switches match none of the three levels)" : null}
          </p>
          <Group gap="xs" mb="sm">
            {LEVELS.map((choice) => (
              <Button key={choice} variant={choice === level ? "light" : "default"} size="compact-sm" onClick={() => applyLevel(choice)}>
                {choice}
              </Button>
            ))}
          </Group>
          <p className="field-hint">A level only fills the switches below. Nothing changes until you save.</p>
          <Checkbox
 checked={autoShape}
 onChange={(e) => {
   setAutoShape(e.currentTarget.checked);
   if (e.currentTarget.checked && !autoShapeBudget.trim()) setAutoShapeBudget(String(DEFAULT_AUTOMATION_BUDGET.shapeOnArrival));
 }}
 label={<strong>Shape new work items as they arrive</strong>}
 description={<>When a work item is created (from a GitHub issue when you check GitHub, by you here, or by an agent),
                an agent drafts its spec for you to review. Shaping only reads the project.</>}
 my="sm"
/>
          {autoShape ? (
            <>
              <TextInput label="Budget for each shaping job, in US dollars" error={show(autoShapeError)}
                  type="number"
                  min="0"
                  step="0.5"
                  value={autoShapeBudget}
                  onChange={(e) => setAutoShapeBudget(e.target.value)}
                  placeholder={String(DEFAULT_AUTOMATION_BUDGET.shapeOnArrival)}
/>
              <Note tone="warn">
                <p>
                  <strong>This spends money on every new issue.</strong> Each work item that arrives starts its own
                  shaping job, up to {autoShapeUsd !== undefined ? `$${autoShapeUsd}` : "the budget above"} each. Checking
                  GitHub when it has twenty open issues can spend twenty times that, without you clicking anything
                  else. Use the labels left for people under Signals to keep issues out.
                </p>
              </Note>
              {untrustedPublic.length > 0 ? (
                <Note tone="warn" role="alert">
                  <p>
                    <strong>Anyone can start a shaping job here.</strong> {untrustedPublic.join(", ")}{" "}
                    {untrustedPublic.length === 1 ? "is a public repository" : "are public repositories"} with no trusted
                    authors, so every stranger's issue is shaped at your cost and put in front of an agent. List the
                    GitHub users you trust under Signals.
                  </p>
                </Note>
              ) : null}
            </>
          ) : null}
          <Checkbox
 checked={autoBuild}
 onChange={(e) => {
   setAutoBuild(e.currentTarget.checked);
   if (e.currentTarget.checked && !autoBuildBudget.trim()) setAutoBuildBudget(String(DEFAULT_AUTOMATION_BUDGET.buildOnSpecAccepted));
 }}
 label={<strong>Build when a spec is accepted</strong>}
 description={<>When you accept a spec, an agent starts building the change at once, on its own branch, and the change
                then goes through review as usual. Accepting a spec is still yours alone, unless the switch below
                accepts it for you; this only saves the second click.</>}
 my="sm"
/>
          {autoBuild ? (
            <>
              <TextInput
                label="Budget for each build, in US dollars"
                description="One budget covers the build and the review and revisions that follow it."
                error={show(autoBuildError)}
                  type="number"
                  min="0"
                  step="0.5"
                  value={autoBuildBudget}
                  onChange={(e) => setAutoBuildBudget(e.target.value)}
                  placeholder={String(DEFAULT_AUTOMATION_BUDGET.buildOnSpecAccepted)}
/>
              {access !== "act" ? (
                <Note tone="info">
                  This project is in observe mode, so agents may not write to it and this switch has no effect. It
                  starts builds only once the project is acting.
                </Note>
              ) : null}
              {noChecksWarning(autoBuild, checkCommands.length) ? (
                <Note tone="warn">
                  {NO_CHECKS_WARNING} Add them under <Link to="?tab=build">Build and sandbox</Link>.
                </Note>
              ) : null}
            </>
          ) : null}
          <Checkbox
 checked={autoAccept}
 onChange={(e) => setAutoAccept(e.currentTarget.checked)}
 label={<strong>Accept specs that stay in tier 1 areas</strong>}
 description={<>Work in autonomous (tier 1) areas can then go from spec to merge without anyone being asked. A spec is
                accepted by the shipyard only if every area it names is at tier 1 now and it has no open questions;
                any other spec waits for you, and a change that goes beyond its spec is held for you.</>}
 my="sm"
/>
          {autoAccept ? (
            <>
              <Note tone="info">
                It applies to specs proposed from now on; specs already waiting stay with you. It starts no job and
                needs no budget. Whether a build then starts depends on Build when a spec is accepted.
              </Note>
              {access !== "act" ? (
                <Note tone="info">
                  This project is in observe mode, so this switch has no effect: no spec is accepted automatically.
                </Note>
              ) : null}
            </>
          ) : null}
          <Checkbox
 checked={autoAssume}
 onChange={(e) => setAutoAssume(e.currentTarget.checked)}
 label={<strong>Let the shaping agent record assumptions</strong>}
 description={<>The shaping agent may settle small open points itself, as assumptions it records in the spec with its
                reasons, instead of asking you. Conflicts with a decision, vague requests and anything hard to undo
                always stay questions for you.</>}
 my="sm"
/>
          {autoAssume ? (
            <Note tone="warn">
              Together with Accept specs that stay in tier 1 areas, a spec whose only open points are assumptions is
              accepted with nobody asked. The agent decides what counts as an assumption and can get it wrong; you can
              still replace an assumption while a spec waits. It starts no job and needs no budget.
            </Note>
          ) : null}
          <Checkbox
 checked={autoLearn}
 onChange={(e) => {
   setAutoLearn(e.currentTarget.checked);
   if (e.currentTarget.checked && !autoLearnBudget.trim()) setAutoLearnBudget(String(DEFAULT_AUTOMATION_BUDGET.learnAfterMerge));
 }}
 label={<strong>Learn from answers after a merge</strong>}
 description={<>When a work item's change is merged, an agent reads how you settled its spec (the questions you
                answered or discarded, the assumptions you replaced, your notes on rejected drafts and changes) and
                proposes decisions and system map entries for what is likely to come up again, so the next shaping
                agent does not ask the same thing. Nothing is written to memory until you accept a proposal in the
                review queue. A work item with nothing you said to learn from starts no job.</>}
 my="sm"
/>
          {autoLearn ? (
            <TextInput label="Budget for each learn job, in US dollars" error={show(autoLearnError)}
                type="number"
                min="0"
                step="0.5"
                value={autoLearnBudget}
                onChange={(e) => setAutoLearnBudget(e.target.value)}
                placeholder={String(DEFAULT_AUTOMATION_BUDGET.learnAfterMerge)}
/>
          ) : null}
          <Checkbox
            checked={watchBranch}
            onChange={(e) => setWatchBranch(e.currentTarget.checked)}
            label={<strong>Watch the default branch after a merge</strong>}
            description={
              <>
                After each merge the shipyard makes, it reads the CI runs of the default branch for the merge commit
                until they finish, and records each red run in the activity with its class (likely flaky, likely broken
                by a change, or unknown), its evidence and its address. A change that broke the branch gets an incident
                work item; a flaky failure that repeats gets a hotspot in the <code>run</code> area and an improvement
                work item. In act mode, each of those work items also gets a GitHub issue labelled <code>ci-watch</code>{" "}
                (and <code>incident</code> for a broken branch), and a repeat adds a comment to it. It starts no job and
                needs no budget. Needs a GitHub remote.
              </>
            }
            my="sm"
          />
          {watchBranch ? (
            <TextInput
              label="Flaky runs of one pattern before a hotspot and an improvement work item"
              error={show(flakyRepeatsError)}
              type="number"
              min="1"
              max={String(FLAKY_REPEATS_MAX)}
              step="1"
              value={flakyRepeatsText}
              onChange={(e) => setFlakyRepeatsText(e.target.value)}
              placeholder={String(FLAKY_REPEATS_DEFAULT)}
              maw={260}
            />
          ) : null}
          {watchBranch ? (
            <Checkbox
              checked={watchIssuesForPeople}
              onChange={(e) => setWatchIssuesForPeople(e.currentTarget.checked)}
              label={<strong>Leave the watch's flaky-pattern issues to people</strong>}
              description={
                <>
                  The GitHub issue the watch opens for a repeating flaky failure also gets the project's excluded
                  labels (default <code>human-needed</code>), so it is not shaped on arrival. Issues for a broken
                  default branch never get them.
                </>
              }
              my="sm"
            />
          ) : null}
          <Checkbox
            checked={watchScheduleOn}
            disabled={!watchBranch}
            onChange={(e) => setWatchScheduleOn(e.currentTarget.checked)}
            label={<strong>Watch the default branch on a schedule</strong>}
            description={
              <>
                Also reads the default branch's CI runs at the interval you set, so a red run between the shipyard's
                merges (a merge made by hand on GitHub, or a run started again) is noticed and recorded the same way. A
                run already recorded is not recorded again. A turn is skipped while a work item or hotspot the watch
                proposed still waits for you (the activity log says so). It starts no job and needs no budget.{watchBranch ? null : <> Needs "Watch the default branch after a merge" on.</>}
              </>
            }
            my="sm"
          />
          {watchBranch && watchScheduleOn ? (
            <TextInput
              label="Read the runs every, in minutes"
              description={
                watchScheduleEvery !== undefined
                  ? `If saved now, the next read is due about ${formatDateTime(nextScheduledTurn(project.id, watchScheduleEvery, new Date()).toISOString())}.`
                  : `A whole number, at least ${MIN_SCHEDULE_MINUTES}.`
              }
              error={show(watchScheduleError)}
              type="number"
              min={MIN_SCHEDULE_MINUTES}
              step="1"
              value={watchScheduleMinutes}
              onChange={(e) => setWatchScheduleMinutes(e.target.value)}
              placeholder={String(WATCH_SCHEDULE_DEFAULT_MINUTES)}
              maw={260}
            />
          ) : null}
        </Fieldset>

        <Fieldset className="concurrency" legend="Jobs at a time">
          <p className="field-hint">
            How many jobs of this project may run at once. With 1, work items are built one after another, each going
            through its whole review before the next starts. With more, several work items build and go through review
            side by side. The steps of one work item never overlap, a map, policy or GitHub check runs at most once at a
            time, and merges still happen one at a time.
          </p>
          <Select
            label="Jobs at a time"
            value={String(concurrency)}
            onChange={(value) => setConcurrency(Number(value))}
            data={[1, 2, 3, 4].map((n) => ({ value: String(n), label: n === 1 ? "1 (one job at a time)" : String(n) }))}
            allowDeselect={false}
            maw={260}
          />
          <Note tone={concurrency > 1 ? "warn" : "info"}>
            <p>
              <strong>What a higher number costs.</strong> Several agents work at once, so the usage allowance is used up
              that many times faster, though each change keeps its own budget. Each build also runs the setup and check
              commands above on this machine, so {concurrency > 1 ? `up to ${concurrency}` : "several"} of them can run
              side by side.
            </p>
            <p>
              When the default branch has moved by the time a change is merged, the shipyard first merges it into the
              change and runs the checks again. A conflict or a failing check sends the change back for a revision and
              a new review, which also costs from its budget.
            </p>
          </Note>
          {concurrency < (project.concurrency ?? 1) ? (
            <Note tone="info">Jobs already running finish. Only new starts wait for the lower number.</Note>
          ) : null}
        </Fieldset>

        </Tabs.Panel>

        <Tabs.Panel value="build">
        <Fieldset className="build-commands" legend="Build commands">
          <p className="field-hint">
            What the shipyard runs after an agent has built a change, in that build's own worktree. Setup runs once
            (for example <code>npm ci</code>); then every check must pass for the change to be proposed (for example{" "}
            <code>npm run typecheck</code> and <code>npm test</code>).
          </p>
          {sandboxOn ? (
            <Note tone="info">
              These commands run in the sandbox below, with its limits and its allowed hosts, and without the project's
              secrets. A command that fails because a host is not allowed names the host in its output. Only you can set
              these, and only here.
            </Note>
          ) : (
            <Note tone="warn">
              <p>
                <strong>These commands run code written by agents with your rights on this machine. Turn the sandbox on to confine them.</strong>
              </p>
              <p>
                A test run executes whatever the agent put in the code and the tests, before anyone has reviewed it. Only
                list commands you would be willing to run on an unread change, and keep secrets out of the environment the
                shipyard runs in. Only you can set these, and only here.
              </p>
            </Note>
          )}
          <Textarea label="Setup commands (optional)" description="One per line. A failing setup command fails the build."
              rows={Math.max(2, setupCommands.length + 1)}
              value={buildSetup}
              onChange={(e) => setBuildSetup(e.target.value)}
              placeholder="npm ci"
              spellCheck={false}
/>
          <Textarea
            label="Check commands (optional)"
            description={
              checkCommands.length === 0
                ? "One per line. With no checks, nothing tests a change before it reaches you, and no change can merge on its own, whatever its tier."
                : "One per line. Each must exit with 0. A change that only touches tier 1 areas merges on its own when all of these pass."
            }
            error={buildError}
              rows={Math.max(2, checkCommands.length + 1)}
              value={buildChecks}
              onChange={(e) => setBuildChecks(e.target.value)}
              placeholder={"npm run typecheck\nnpm test"}
              spellCheck={false}
/>
          {buildChanged ? (
            <Note tone="info">You have changed the build commands. They take effect from the next build.</Note>
          ) : null}
        </Fieldset>

        <Fieldset id="sandbox" className="sandbox" legend="Shell for build agents">
          <p className="field-hint">
            Off by default. When it is on, build and revise agents get a shell whose commands run in a sandbox
            (bubblewrap and socat on Linux), so they can add a dependency and run the type check and tests while they
            work. The setup and check commands above then run in it too, without the project's secrets. Review and shaping agents never
            get a shell.
          </p>
          <Checkbox
 checked={sandboxOn}
 onChange={(e) => setSandboxOn(e.currentTarget.checked)}
 label={<strong>Give build and revise agents a sandboxed shell</strong>}
 description={<>If the sandbox cannot start on this machine, the job fails and says what is missing; commands never run
                outside it.</>}
 my="sm"
/>
          <div>
            <strong>Hosts from the shipyard</strong>
            <p className="field-hint">
              Every project gets these, before its own, and cannot remove them. Change them in the{" "}
              <Link to="/settings">shipyard settings</Link>.
            </p>
            {shipyard.error ? <ErrorNote error={shipyard.error} onRetry={() => void shipyard.reload()} /> : null}
            {shipyard.data ? (
              shipyard.data.allowedDomains.length ? (
                <ul className="list" aria-label="Hosts from the shipyard, read-only">
                  {shipyard.data.allowedDomains.map((host) => (
                    <li key={host}>
                      <code>{host}</code> <Tag>from the shipyard</Tag>
                    </li>
                  ))}
                </ul>
              ) : (
                <p className="muted">None.</p>
              )
            ) : null}
          </div>
          <Textarea
            label="This project's own hosts"
            description="One per line: an exact name such as registry.npmjs.org, or a leading wildcard such as *.npmjs.org. They are added to the shipyard's. With neither, there is no network at all."
            error={show(sandboxError)}
              rows={Math.max(2, domainList.length + 1)}
              value={sandboxDomains}
              onChange={(e) => setSandboxDomains(e.target.value)}
              placeholder="registry.npmjs.org"
              spellCheck={false}
/>
          <HostHelpers text={sandboxDomains} onChange={setSandboxDomains} />
          <Checkbox
            checked={localSockets}
            onChange={(e) => setLocalSockets(e.currentTarget.checked)}
            label="Let commands create local sockets (needed by tsx, some test runners and browsers)"
            description={<>Unix sockets (files), not network ports: for a refused port, see "Allow local ports" below. Off by
              default. Turn it on when the tests fail with <code>EPERM</code> on a <code>.pipe</code> or{" "}
              <code>.sock</code> path. This weakens the sandbox: commands may then use Unix sockets and create user namespaces,
              which can get round the hidden folders. The session bus, systemd, Docker, Podman, containerd and SSH agent
              sockets are hidden from them.</>}
            my="sm"
          />
          <Checkbox
            checked={certificateService}
            onChange={(e) => setCertificateService(e.currentTarget.checked)}
            label="Allow the macOS certificate service"
            description={<>macOS only. Lets sandboxed commands ask the system which TLS certificates to trust. Tools written
              in Dart or Go (Flutter, <code>dart pub</code>, <code>gh</code>, <code>terraform</code>…) need this to reach
              allowed hosts over HTTPS; without it they fail with a TLS or certificate error. The cost: commands can talk to
              one more system service, which is a possible way for data to leave the sandbox. Turn it on only if a check
              fails with a TLS error on a host you already allowed.</>}
            my="sm"
          />
          <Checkbox
            checked={localPorts}
            onChange={(e) => setLocalPorts(e.currentTarget.checked)}
            label="Allow local ports"
            description={<>Network ports, not the Unix socket files of the setting above. Lets sandboxed commands listen on
              ports of this machine and connect to them. Test runners and dev servers need this: <code>flutter test</code>,
              browser tests, a local web server. Without it they fail with errors like "Failed to create server socket" or
              "bind: Operation not permitted". The cost: a sandboxed command can also talk to other services listening on
              this machine (a local database, another dev server), without going through the allowed hosts. Turn it on only
              if a check fails for this reason. macOS only (Windows opens loopback too); Linux needs no change.</>}
            my="sm"
          />
          <Textarea
            label="Extra folders the sandbox may read (optional)"
            description={<>One absolute folder per line, for a toolchain installed under your home folder, such as{" "}
              <code>~/flutter</code> or <code>~/.cargo</code>. <code>~/</code> means your home folder. Read only: commands
              can never write there. Refused: the home folder itself and any folder above it, the yard, and the places
              that hold credentials (<code>~/.ssh</code>, <code>~/.aws</code>, <code>~/.gnupg</code>,{" "}
              <code>~/.config/gh</code>, <code>~/.claude</code>, keychains, browser profiles and the like), and any
              folder that contains one.</>}
            error={show(readPathsError)}
            rows={Math.max(2, readPathList.length + 1)}
            value={readPathsText}
            onChange={(e) => setReadPathsText(e.target.value)}
            placeholder="~/flutter"
            spellCheck={false}
          />
          {readPathList.length ? (
            <Note tone="warn">
              Everything in these folders becomes readable to the agents' commands and to the project's setup and check
              commands, which run code written by agents. List only folders that hold no keys, tokens or private files.
            </Note>
          ) : null}
          <Textarea
            label="Extra folders the sandbox may write (optional)"
            description={<>One absolute folder per line, for a toolchain that writes inside its own folder, such as
              Flutter's <code>&lt;sdk&gt;/bin/cache</code>. <code>~/</code> means your home folder. These folders are also
              readable. Refused: everything refused above, <code>/</code> and the system folders (<code>/usr</code>,{" "}
              <code>/etc</code>, <code>/var</code>, <code>/System</code>, <code>/Library</code> and the like; folders below{" "}
              <code>/usr/local</code> or <code>/opt</code> are allowed), the yard with its worktrees, the projects'
              checkouts, the shipyard's own folder, the Node installation it runs on, and folders that do not exist.</>}
            error={show(writePathsError)}
            rows={Math.max(2, writePathList.length + 1)}
            value={writePathsText}
            onChange={(e) => setWritePathsText(e.target.value)}
            placeholder="/opt/flutter/bin/cache"
            spellCheck={false}
          />
          <Note tone="warn">
            The commands of any job of this project can change everything in these folders, and the changes stay after
            the job ends. Other programs on this machine that use these folders see the changes too, and a toolchain
            changed here may later run outside the sandbox. List the narrowest folder that works.
          </Note>
          <Note tone="info">
            <p>
              <strong>What the commands can reach.</strong> They can write only in the build's worktree, in{" "}
              <code>/tmp</code> and in the extra writable folders above. Their <code>HOME</code> is an empty scratch folder under <code>/tmp</code>, made for the
              job, shared by its commands and removed when it ends; nothing from your home folder is copied there. They
              can read the worktree, the Node installation, the extra folders above and the system folders, but not the
              rest of your home folder: not <code>~/.ssh</code>, <code>~/.claude</code>, the yard or other projects'
              checkouts. Their environment has no GitHub token, Claude credential or owner token. They reach only the
              shipyard's hosts and the hosts listed here.
            </p>
          </Note>
          <Note tone="info">
            <p>
              <strong>The shaping agent reads public pages on these hosts.</strong> Whether or not the shell is on, when
              the shipyard's hosts and this list are not both empty the agent that drafts a spec can read public <code>https</code> pages on these
              hosts, such as a library's README, to answer a question the request raises. The shipyard makes each
              request itself: <code>GET</code> only, no token or cookie, redirects only to listed hosts, no private
              addresses, at most 30 requests per job of 2 MB and 20 seconds each. Each request is in the job's log.
            </p>
          </Note>
          <Note tone="warn">
            <p>
              <strong>A listed host that accepts uploads can be used to send your source code out.</strong> The
              commands can read the whole worktree, so list only hosts you need, such as a package registry, and
              never a host where anyone can publish or paste. A change in which the agent adds a package or changes a
              version in a <code>package.json</code> says so on its card and never merges without a person. The same
              holds for reading: a page or an issue could trick the shaping agent into putting private text in an
              address on a listed host, and a host that logs requests would receive it.
            </p>
          </Note>
        </Fieldset>

        </Tabs.Panel>

        {formTab ? (
          <>
            {error ? <ErrorNote error={error} /> : null}
            {submitted && !valid ? (
              <p className="field-error" role="alert">
                Some fields need attention before the changes can be saved:{" "}
                {EDIT_TABS.filter((t) => attention[t.value])
                  .map((t) => t.label)
                  .join(", ")}
                .
              </p>
            ) : null}
            <div className="form-actions">
              <Button type="submit" disabled={busy}>
                {busy ? "Saving…" : "Save changes"}
              </Button>
              <Link to={`/projects/${project.id}`}>Cancel</Link>
            </div>
          </>
        ) : null}
      </form>
        <Tabs.Panel value="areas">
          <CodeAreasSection project={project} policy={policy} onChanged={onPolicyChanged} />
        </Tabs.Panel>
        <Tabs.Panel value="guides">
          <ProjectGuidesSection project={project} />
        </Tabs.Panel>
        <Tabs.Panel value="secrets">
          <ProjectSecretsSection project={project} />
        </Tabs.Panel>
        {hasCheckout ? (
          <Tabs.Panel value="checkout">
            <CheckoutSection project={project} />
          </Tabs.Panel>
        ) : null}
      </Tabs>
    </div>
  );
}

/** Takes the project's checkout to the remote tip of its default branch. */
function CheckoutSection({ project }: { project: Project }) {
  const [discardLocal, setDiscardLocal] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<Error | undefined>(undefined);
  const [message, setMessage] = useState<string | undefined>(undefined);

  async function update() {
    setBusy(true);
    setError(undefined);
    setMessage(undefined);
    try {
      const result = await api.updateCheckout(project.id, discardLocal ? { discardLocal: true } : {});
      const before = result.before ? result.before.slice(0, 12) : "none";
      setMessage(
        `${result.branch} is now at ${result.after.slice(0, 12)} (was ${before}).${result.reset ? " Local changes were discarded." : ""}`,
      );
      setDiscardLocal(false);
    } catch (e) {
      setError(e instanceof Error ? e : new Error(String(e)));
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="form" aria-label="Checkout">
      <Fieldset legend="Checkout">
        <p className="field-hint">
          Fetches <code>{project.repo.path}</code> and fast-forwards it to the remote tip of its default branch. It is
          refused while a job of this project is queued or running or a build worktree exists, and when the checkout
          has uncommitted changes or commits that are not on the remote.
        </p>
        <Checkbox
 checked={discardLocal}
 onChange={(e) => setDiscardLocal(e.currentTarget.checked)}
 label={<strong>Discard local changes</strong>}
 description={<>Resets the checkout to the remote tip and deletes untracked files (ignored files stay). Uncommitted work and
              local commits on the default branch are lost.</>}
 my="sm"
/>
        {error ? <ErrorNote error={error} /> : null}
        {message ? <Note tone="info">{message}</Note> : null}
        <div className="form-actions">
          <Button variant="default" disabled={busy} onClick={() => void update()}>
            {busy ? "Updating…" : "Take to main branch"}
          </Button>
        </div>
      </Fieldset>
    </section>
  );
}
