import { useState, type FormEvent } from "react";
import { Link, useNavigate, useParams } from "react-router-dom";
import type { AutomationSettings, CodeArea, Policy, Project, Signal, Tier, UpdateProjectInput } from "../../../src/core/types";
import { api } from "../api";
import { ProjectGuidesSection } from "../components/guides";
import { ErrorNote, Field, Loading, PageHeader } from "../components/ui";
import {
  DEFAULT_EXCLUDE_LABELS,
  GITHUB_REPO_PATTERN,
  MIN_SCHEDULE_MINUTES,
  formatDateTime,
  githubRepoOf,
  nextScheduledTurn,
} from "../lib/model";
import { useAsync } from "../lib/useAsync";
import { ACCESS_LABEL, STORAGE_LABEL } from "./ProjectsPage";

type Person = { name: string; role: string };
type SignalRow = { kind: Signal["kind"]; ref: string; note: string; excludeLabels: string };

const SIGNAL_KINDS: Signal["kind"][] = ["github", "jira", "sentry", "other"];
const SIGNAL_LABEL: Record<Signal["kind"], string> = {
  jira: "Jira",
  sentry: "Sentry",
  github: "GitHub issues",
  other: "Other",
};

const MAX_COMMANDS = 10;

const TIERS: Tier[] = [0, 1, 2, 3];
const TIER_LABEL: Record<Tier, string> = {
  0: "0 (observe only)",
  1: "1 (merges once the review passes)",
  2: "2 (a human decides)",
  3: "3 (only the owner decides)",
};
/** How restrictive a tier is: 0 (observe only) is the strictest, 1 the loosest. Mirrors the core's. */
const RESTRICTIVENESS: Record<Tier, number> = { 0: 4, 3: 3, 2: 2, 1: 1 };

/** A change that needs the confirmation tick: the tier goes up, or agents get more freedom. */
function needsTierConfirm(from: Tier, to: Tier): boolean {
  return to > from || RESTRICTIVENESS[to] < RESTRICTIVENESS[from];
}

/** One command per line; empty lines are dropped. */
function parseCommands(text: string): string[] {
  return text
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);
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

/** A host the sandbox may reach: an exact name or a leading wildcard. Mirrors the core's check. */
const SANDBOX_DOMAIN = /^(\*\.)?([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)*$/;

/** One host per line or separated by commas; empty entries are dropped. */
function parseDomains(text: string): string[] {
  return text
    .split(/[\n,]/)
    .map((d) => d.trim().toLowerCase())
    .filter(Boolean);
}

function parseLabels(text: string): string[] {
  return text
    .split(",")
    .map((l) => l.trim())
    .filter(Boolean);
}

export function ProjectEditPage() {
  const { projectId = "" } = useParams();
  const detail = useAsync(() => api.getProject(projectId), [projectId]);

  if (detail.error) {
    return (
      <div className="page narrow">
        <PageHeader crumbs={<Link to="/">Projects</Link>} title="Edit project" />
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
  return <EditForm project={detail.data.project} policy={detail.data.policy} />;
}

function EditForm({ project, policy }: { project: Project; policy: Policy }) {
  const navigate = useNavigate();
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
  const [concurrency, setConcurrency] = useState(project.concurrency ?? 1);
  const [sandboxOn, setSandboxOn] = useState(project.sandbox?.enabled ?? false);
  const [sandboxDomains, setSandboxDomains] = useState((project.sandbox?.allowedDomains ?? []).join("\n"));
  const [scheduleOn, setScheduleOn] = useState(project.schedule?.intake?.enabled ?? false);
  const [scheduleMinutes, setScheduleMinutes] = useState(
    project.schedule?.intake ? String(project.schedule.intake.everyMinutes) : "",
  );
  const [tiers, setTiers] = useState<Record<string, Tier>>(() =>
    Object.fromEntries(policy.codeAreas.map((area) => [area.id, area.tierInEffect])),
  );
  const [confirmTiers, setConfirmTiers] = useState(false);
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
  const buildError =
    setupCommands.length > MAX_COMMANDS || checkCommands.length > MAX_COMMANDS
      ? `At most ${MAX_COMMANDS} setup commands and ${MAX_COMMANDS} check commands.`
      : undefined;
  const buildChanged =
    setupCommands.join("\n") !== (project.build?.setup ?? []).join("\n") ||
    checkCommands.join("\n") !== (project.build?.checks ?? []).join("\n");

  const autoBuildUsd = parseBudget(autoBuildBudget);
  const autoShapeUsd = parseBudget(autoShapeBudget);
  const autoBuildError = autoBuild && autoBuildUsd === undefined ? "Give a budget in dollars, greater than 0." : undefined;
  const autoShapeError = autoShape && autoShapeUsd === undefined ? "Give a budget in dollars, greater than 0." : undefined;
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
  const sandboxChanged =
    sandboxOn !== (project.sandbox?.enabled ?? false) ||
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

  const ownerChanged = ownerName.trim() !== project.owner.name;
  const turningOnAct = project.mode.access === "observe" && access === "act";
  const needsConfirm = turningOnAct && !confirmAct;
  const tierOf = (area: CodeArea): Tier => tiers[area.id] ?? area.tierInEffect;
  const changedAreas = policy.codeAreas.filter((area) => tierOf(area) !== area.tierInEffect);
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
    !scheduleError &&
    !sandboxError;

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
          return signal;
        }),
      mode: { storage, access },
    };
    // Sent only when changed, so saving other fields never rewrites the commands.
    if (buildChanged) input.build = { setup: setupCommands, checks: checkCommands };
    if (automationChanged) input.automation = nextAutomation;
    if (concurrency !== (project.concurrency ?? 1)) input.concurrency = concurrency;
    if (scheduleChanged) input.schedule = { intake: nextIntakeSchedule };
    if (sandboxChanged) input.sandbox = { enabled: sandboxOn, allowedDomains: domainList };
    setBusy(true);
    setError(undefined);
    try {
      await api.updateProject(project.id, input);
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

  return (
    <div className="page narrow">
      <PageHeader
        crumbs={
          <>
            <Link to="/">Projects</Link> / <Link to={`/projects/${project.id}`}>{project.name}</Link>
          </>
        }
        title="Edit project"
        lead="Only the owner can change a project's definition, and only here. Agents cannot. Every change is recorded in the activity log."
      />
      <form onSubmit={submit} className="form" noValidate>
        <fieldset>
          <legend>Identity</legend>
          <Field label="Name" error={show(nameError)}>
            <input type="text" value={name} onChange={(e) => setName(e.target.value)} />
          </Field>
          <Field label="Id" hint="The id is the folder name in the yard and can't be changed.">
            <input type="text" className="mono" value={project.id} readOnly disabled />
          </Field>
          <Field label="Description (optional)">
            <textarea rows={2} value={description} onChange={(e) => setDescription(e.target.value)} />
          </Field>
        </fieldset>

        <fieldset>
          <legend>People</legend>
          <div className="form-row">
            <Field label="Owner" error={show(ownerError)}>
              <input type="text" value={ownerName} onChange={(e) => setOwnerName(e.target.value)} />
            </Field>
            <Field label="Owner contact (optional)">
              <input type="text" value={ownerContact} onChange={(e) => setOwnerContact(e.target.value)} />
            </Field>
          </div>
          {ownerChanged && ownerName.trim() ? (
            <p className="note note-warn">
              You are changing who answers for this project, from {project.owner.name} to {ownerName.trim()}.
            </p>
          ) : null}
          <span className="field-label">Other people (optional)</span>
          <p className="field-hint">People whose work the shipyard must not disrupt.</p>
          {people.map((person, i) => (
            <div className="form-row repeat" key={i}>
              <input
                type="text"
                aria-label={`Person ${i + 1} name`}
                placeholder="Name"
                value={person.name}
                onChange={(e) => setPeople(people.map((p, j) => (j === i ? { ...p, name: e.target.value } : p)))}
              />
              <input
                type="text"
                aria-label={`Person ${i + 1} role`}
                placeholder="Role"
                value={person.role}
                onChange={(e) => setPeople(people.map((p, j) => (j === i ? { ...p, role: e.target.value } : p)))}
              />
              <button type="button" className="link-button" onClick={() => setPeople(people.filter((_, j) => j !== i))}>
                Remove
              </button>
            </div>
          ))}
          <button type="button" className="button" onClick={() => setPeople([...people, { name: "", role: "" }])}>
            Add a person
          </button>
        </fieldset>

        <fieldset>
          <legend>Repository</legend>
          <Field
            label="Local checkout path (optional)"
            hint="Absolute path of a checkout the worker can read. Relearn and Shape need it. Left empty with a remote, saving clones the remote first, which can take minutes."
            error={pathError}
          >
            <input
              type="text"
              className="mono"
              value={repoPath}
              onChange={(e) => setRepoPath(e.target.value)}
              placeholder="/home/you/code/project"
              spellCheck={false}
            />
          </Field>
          <div className="form-row">
            <Field label="Remote (optional)">
              <input type="text" className="mono" value={repoRemote} onChange={(e) => setRepoRemote(e.target.value)} spellCheck={false} />
            </Field>
            <Field label="Default branch (optional)">
              <input
                type="text"
                className="mono"
                value={repoBranch}
                onChange={(e) => setRepoBranch(e.target.value)}
                placeholder="main"
                spellCheck={false}
              />
            </Field>
          </div>
        </fieldset>

        <fieldset>
          <legend>Signals</legend>
          <p className="field-hint">
            Where work and problems come from. Open issues in a GitHub repository become work items when you check
            GitHub. Picking up issues only reads from GitHub. Pull requests are a separate matter: see "What agents
            may do" below.
          </p>
          {signals.map((signal, i) => (
            <div className="signal-row" key={i}>
              <div className="form-row repeat">
                <select
                  aria-label={`Signal ${i + 1} source`}
                  value={signal.kind}
                  onChange={(e) => setSignal(i, { kind: e.target.value as Signal["kind"] })}
                >
                  {SIGNAL_KINDS.map((k) => (
                    <option key={k} value={k}>
                      {SIGNAL_LABEL[k]}
                    </option>
                  ))}
                </select>
                <input
                  type="text"
                  className={signal.kind === "github" ? "mono" : undefined}
                  aria-label={`Signal ${i + 1} reference`}
                  placeholder={signal.kind === "github" ? "owner/repo" : "Reference, e.g. a project key or URL"}
                  value={signal.ref}
                  onChange={(e) => setSignal(i, { ref: e.target.value })}
                  spellCheck={false}
                />
                <input
                  type="text"
                  aria-label={`Signal ${i + 1} note`}
                  placeholder="Note"
                  value={signal.note}
                  onChange={(e) => setSignal(i, { note: e.target.value })}
                />
                <button type="button" className="link-button" onClick={() => setSignals(signals.filter((_, j) => j !== i))}>
                  Remove
                </button>
              </div>
              {signalError(signal) ? (
                <span className="field-error" role="alert">
                  {signalError(signal)}
                </span>
              ) : null}
              {signal.kind === "github" ? (
                <Field
                  label="Labels left for people"
                  hint={
                    parseLabels(signal.excludeLabels).length === 0
                      ? "No labels listed: every open issue becomes a work item."
                      : "Comma-separated. An open issue carrying any of these labels never becomes a work item. Every other open issue does."
                  }
                >
                  <input
                    type="text"
                    aria-label={`Signal ${i + 1} excluded labels`}
                    value={signal.excludeLabels}
                    onChange={(e) => setSignal(i, { excludeLabels: e.target.value })}
                    placeholder="human-needed"
                    spellCheck={false}
                  />
                </Field>
              ) : null}
            </div>
          ))}
          <button
            type="button"
            className="button"
            onClick={() =>
              setSignals([...signals, { kind: "github", ref: "", note: "", excludeLabels: DEFAULT_EXCLUDE_LABELS.join(", ") }])
            }
          >
            Add a signal
          </button>
        </fieldset>

        <fieldset className="schedule">
          <legend>Scheduled check</legend>
          <p className="field-hint">
            Without a schedule, GitHub is only checked when you press Check GitHub on the project page. With one, the
            shipyard runs that same check by itself at the interval you set. The check costs nothing and writes nothing
            to GitHub. Each project's check falls at its own fixed minute inside the interval, so projects with the same
            interval do not all check at once. When the time comes while a check is still running, or every job slot of
            the project is taken, that check is skipped (the activity log says so) and the next one runs on time.
          </p>
          <label className="radio">
            <input type="checkbox" checked={scheduleOn} onChange={(e) => setScheduleOn(e.target.checked)} />
            <span>
              <strong>Check GitHub on a schedule</strong>
              <span className="field-hint">
                Picks up new open issues from the GitHub signals above, and notices pull requests merged or closed on
                GitHub.
              </span>
            </span>
          </label>
          {scheduleOn ? (
            <>
              <Field
                label="Check every, in minutes"
                hint={
                  scheduleEvery !== undefined
                    ? `If saved now, the next check is due about ${formatDateTime(nextScheduledTurn(project.id, scheduleEvery, new Date()).toISOString())}.`
                    : `A whole number, at least ${MIN_SCHEDULE_MINUTES}.`
                }
                error={show(scheduleError)}
              >
                <input
                  type="number"
                  min={MIN_SCHEDULE_MINUTES}
                  step="1"
                  value={scheduleMinutes}
                  onChange={(e) => setScheduleMinutes(e.target.value)}
                  placeholder="60"
                />
              </Field>
              {autoShape ? (
                <div className="note note-warn">
                  <p>
                    <strong>With "Shape new work items as they arrive" on, a scheduled check can spend money.</strong> Each
                    new issue it finds starts a shaping job with that switch's budget, without you clicking anything.
                  </p>
                </div>
              ) : null}
            </>
          ) : null}
        </fieldset>

        <fieldset>
          <legend>Mode</legend>
          <Field label="Where shipyard files live">
            <select value={storage} onChange={(e) => setStorage(e.target.value as typeof storage)}>
              {(["overlay", "in-repo"] as const).map((v) => (
                <option key={v} value={v}>
                  {STORAGE_LABEL[v]}
                </option>
              ))}
            </select>
          </Field>
          <span className="field-label">What agents may do</span>
          <div className="radio-group">
            {(["observe", "act"] as const).map((value) => (
              <label key={value} className="radio">
                <input
                  type="radio"
                  name="access"
                  checked={access === value}
                  onChange={() => {
                    setAccess(value);
                    setConfirmAct(false);
                  }}
                />
                <span>
                  <strong>{ACCESS_LABEL[value]}</strong>
                  <span className="field-hint">
                    {value === "observe"
                      ? "Agents read and record. Whatever the tiers say, nothing is written to the project."
                      : "Agents may write to the project, as far as each code area's tier allows."}
                  </span>
                </span>
              </label>
            ))}
          </div>
          <p className={access === "act" && githubRepo ? "note note-info" : "field-hint"}>
            {githubRepo ? (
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
            )}
          </p>
          {turningOnAct ? (
            <div className="note note-warn" role="alert">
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
              <label className="radio">
                <input type="checkbox" checked={confirmAct} onChange={(e) => setConfirmAct(e.target.checked)} />
                <span>I understand, and I want agents to be able to write to {project.name}.</span>
              </label>
              {submitted && needsConfirm ? (
                <span className="field-error" role="alert">
                  Tick the box to confirm, or switch back to observe only.
                </span>
              ) : null}
            </div>
          ) : null}
        </fieldset>

        <fieldset className="area-tiers">
          <legend>Code area tiers</legend>
          <p className="field-hint">
            The tier in effect of each code area: who accepts a change there after the agent review. Saving a changed
            tier records it as a tier item you proposed and accepted, and the activity log shows it. Adding or changing
            the areas themselves still goes through the review queue.
          </p>
          {policy.codeAreas.length === 0 ? (
            <p className="field-hint">This project has no code areas yet. The policy pass proposes them.</p>
          ) : (
            policy.codeAreas.map((area) => (
              <Field
                key={area.id}
                label={area.name}
                hint={
                  area.proposedTier !== undefined
                    ? `Proposed: tier ${area.proposedTier}. In effect now: tier ${area.tierInEffect}.`
                    : `In effect now: tier ${area.tierInEffect}. No tier proposed.`
                }
              >
                <select
                  aria-label={`Tier of ${area.name}`}
                  value={tierOf(area)}
                  onChange={(e) => {
                    setTiers({ ...tiers, [area.id]: Number(e.target.value) as Tier });
                    setConfirmTiers(false);
                  }}
                >
                  {TIERS.map((t) => (
                    <option key={t} value={t}>
                      {TIER_LABEL[t]}
                    </option>
                  ))}
                </select>
              </Field>
            ))
          )}
          {raisedAreas.length > 0 ? (
            <div className="note note-warn" role="alert">
              <p>
                <strong>You are changing the tier of {raisedAreas.map((area) => area.name).join(", ")}.</strong>
              </p>
              <p>
                The new tiers take effect as soon as you save. In act mode, the next builds are governed by them: a
                tier 1 area merges an agent's change without waiting for you once the checks and the agent review
                pass. A tier item the policy pass proposed for the same area stays pending; accepting it later would
                replace the tier you set here.
              </p>
              <label className="radio">
                <input type="checkbox" checked={confirmTiers} onChange={(e) => setConfirmTiers(e.target.checked)} />
                <span>I understand, and I want these tiers to take effect for {project.name}.</span>
              </label>
              {submitted && needsTierConfirmTick ? (
                <span className="field-error" role="alert">
                  Tick the box to confirm, or put the tiers back.
                </span>
              ) : null}
            </div>
          ) : null}
        </fieldset>

        <fieldset className="build-commands">
          <legend>Build commands</legend>
          <p className="field-hint">
            What the shipyard runs after an agent has built a change, in that build's own worktree. Setup runs once
            (for example <code>npm ci</code>); then every check must pass for the change to be proposed (for example{" "}
            <code>npm run typecheck</code> and <code>npm test</code>).
          </p>
          <div className="note note-warn">
            <p>
              <strong>These commands run on this machine with your rights, on code an agent wrote, before anyone has reviewed it.</strong>
            </p>
            <p>
              A test run executes whatever the agent put in the code and the tests. The agent itself has no shell
              outside the sandbox below, but these commands run its code outside any sandbox. Only list commands you would be willing to run on an unread change,
              and keep secrets out of the environment the shipyard runs in. Only you can set these, and only here.
            </p>
          </div>
          <Field label="Setup commands (optional)" hint="One per line. A failing setup command fails the build.">
            <textarea
              rows={Math.max(2, setupCommands.length + 1)}
              value={buildSetup}
              onChange={(e) => setBuildSetup(e.target.value)}
              placeholder="npm ci"
              spellCheck={false}
            />
          </Field>
          <Field
            label="Check commands (optional)"
            hint={
              checkCommands.length === 0
                ? "One per line. With no checks, nothing tests a change before it reaches you, and no change can merge on its own, whatever its tier."
                : "One per line. Each must exit with 0. A change that only touches tier 1 areas merges on its own when all of these pass."
            }
            error={buildError}
          >
            <textarea
              rows={Math.max(2, checkCommands.length + 1)}
              value={buildChecks}
              onChange={(e) => setBuildChecks(e.target.value)}
              placeholder={"npm run typecheck\nnpm test"}
              spellCheck={false}
            />
          </Field>
          {buildChanged ? (
            <p className="note note-info">You have changed the build commands. They take effect from the next build.</p>
          ) : null}
        </fieldset>

        <fieldset className="sandbox">
          <legend>Shell for build agents</legend>
          <p className="field-hint">
            Off by default. When it is on, build and revise agents get a shell whose commands run in a sandbox
            (bubblewrap and socat on Linux), so they can add a dependency and run the type check and tests while they
            work. The setup and check commands above still run outside it, as before. Review and shaping agents never
            get a shell.
          </p>
          <label className="radio">
            <input type="checkbox" checked={sandboxOn} onChange={(e) => setSandboxOn(e.target.checked)} />
            <span>
              <strong>Give build and revise agents a sandboxed shell</strong>
              <span className="field-hint">
                If the sandbox cannot start on this machine, the job fails and says what is missing; commands never run
                outside it.
              </span>
            </span>
          </label>
          <Field
            label="Hosts the commands may reach"
            hint="One per line: an exact name such as registry.npmjs.org, or a leading wildcard such as *.npmjs.org. Empty means no network at all."
            error={show(sandboxError)}
          >
            <textarea
              rows={Math.max(2, domainList.length + 1)}
              value={sandboxDomains}
              onChange={(e) => setSandboxDomains(e.target.value)}
              placeholder="registry.npmjs.org"
              spellCheck={false}
            />
          </Field>
          <div className="note note-info">
            <p>
              <strong>What the commands can reach.</strong> They can write only in the build's worktree and in{" "}
              <code>/tmp</code>. They can read the worktree, the Node installation and the system folders, but not the
              rest of your home folder: not <code>~/.ssh</code>, <code>~/.claude</code>, the yard or other projects'
              checkouts. Their environment has no GitHub token, Claude credential or owner token. They reach only the
              hosts listed here.
            </p>
          </div>
          <div className="note note-warn">
            <p>
              <strong>A listed host that accepts uploads can be used to send your source code out.</strong> The
              commands can read the whole worktree, so list only hosts you need, such as a package registry, and
              never a host where anyone can publish or paste. A change in which the agent adds a package or changes a
              version in a <code>package.json</code> says so on its card and never merges without a person.
            </p>
          </div>
        </fieldset>

        <fieldset className="automation">
          <legend>Automatic steps</legend>
          <p className="field-hint">
            Without these, every work item waits for you to start shaping it and, once you accept its spec, to start
            building it. Each switch lets the shipyard start that step by itself, with the budget you set here. A
            job started this way is recorded as started by the system, and the activity log names the switch. The
            project runs {concurrency === 1 ? "one job" : `up to ${concurrency} jobs`} at a time (see Jobs at a time
            below): when it is full, an automatic start waits its turn, oldest work item first. A failed or cancelled
            automatic job is not retried; you decide what happens next.
          </p>
          <label className="radio">
            <input type="checkbox" checked={autoShape} onChange={(e) => setAutoShape(e.target.checked)} />
            <span>
              <strong>Shape new work items as they arrive</strong>
              <span className="field-hint">
                When a work item is created (from a GitHub issue when you check GitHub, by you here, or by an agent),
                an agent drafts its spec for you to review. Shaping only reads the project.
              </span>
            </span>
          </label>
          {autoShape ? (
            <>
              <Field label="Budget for each shaping job, in US dollars" error={show(autoShapeError)}>
                <input
                  type="number"
                  min="0"
                  step="0.5"
                  value={autoShapeBudget}
                  onChange={(e) => setAutoShapeBudget(e.target.value)}
                  placeholder="2"
                />
              </Field>
              <div className="note note-warn">
                <p>
                  <strong>This spends money on every new issue.</strong> Each work item that arrives starts its own
                  shaping job, up to {autoShapeUsd !== undefined ? `$${autoShapeUsd}` : "the budget above"} each. Checking
                  GitHub when it has twenty open issues can spend twenty times that, without you clicking anything
                  else. Use the labels left for people under Signals to keep issues out.
                </p>
              </div>
            </>
          ) : null}
          <label className="radio">
            <input type="checkbox" checked={autoBuild} onChange={(e) => setAutoBuild(e.target.checked)} />
            <span>
              <strong>Build when a spec is accepted</strong>
              <span className="field-hint">
                When you accept a spec, an agent starts building the change at once, on its own branch, and the change
                then goes through review as usual. Accepting a spec is still yours alone, unless the switch below
                accepts it for you; this only saves the second click.
              </span>
            </span>
          </label>
          {autoBuild ? (
            <>
              <Field
                label="Budget for each build, in US dollars"
                hint="One budget covers the build and the review and revisions that follow it."
                error={show(autoBuildError)}
              >
                <input
                  type="number"
                  min="0"
                  step="0.5"
                  value={autoBuildBudget}
                  onChange={(e) => setAutoBuildBudget(e.target.value)}
                  placeholder="5"
                />
              </Field>
              {access !== "act" ? (
                <p className="note note-info">
                  This project is in observe mode, so agents may not write to it and this switch has no effect. It
                  starts builds only once the project is acting.
                </p>
              ) : null}
            </>
          ) : null}
          <label className="radio">
            <input type="checkbox" checked={autoAccept} onChange={(e) => setAutoAccept(e.target.checked)} />
            <span>
              <strong>Accept specs that stay in tier 1 areas</strong>
              <span className="field-hint">
                Work in autonomous (tier 1) areas can then go from spec to merge without anyone being asked. A spec is
                accepted by the shipyard only if every area it names is at tier 1 now and it has no open questions;
                any other spec waits for you, and a change that goes beyond its spec is held for you.
              </span>
            </span>
          </label>
          {autoAccept ? (
            <>
              <p className="note note-info">
                It applies to specs proposed from now on; specs already waiting stay with you. It starts no job and
                needs no budget. Whether a build then starts depends on Build when a spec is accepted.
              </p>
              {access !== "act" ? (
                <p className="note note-info">
                  This project is in observe mode, so this switch has no effect: no spec is accepted automatically.
                </p>
              ) : null}
            </>
          ) : null}
          <label className="radio">
            <input type="checkbox" checked={autoAssume} onChange={(e) => setAutoAssume(e.target.checked)} />
            <span>
              <strong>Let the agent decide open points itself in tier 1 work</strong>
              <span className="field-hint">
                The shaping agent may settle small open points itself, as assumptions it records in the spec with its
                reasons, instead of asking you. The shipyard keeps them only in specs whose areas are all at tier 1;
                in any other spec they come back to you as open questions. Conflicts with a decision, vague requests,
                anything hard to undo and anything that widens the work always stay questions for you.
              </span>
            </span>
          </label>
          {autoAssume ? (
            <p className="note note-warn">
              Together with Accept specs that stay in tier 1 areas, a spec whose only open points are assumptions is
              accepted with nobody asked. The agent decides what counts as an assumption and can get it wrong; you can
              still replace an assumption while a spec waits. It starts no job and needs no budget.
            </p>
          ) : null}
          <label className="radio">
            <input type="checkbox" checked={autoLearn} onChange={(e) => setAutoLearn(e.target.checked)} />
            <span>
              <strong>Learn from answers after a merge</strong>
              <span className="field-hint">
                When a work item's change is merged, an agent reads how you settled its spec (the questions you
                answered or discarded, the assumptions you replaced, your notes on rejected drafts and changes) and
                proposes decisions and system map entries for what is likely to come up again, so the next shaping
                agent does not ask the same thing. Nothing is written to memory until you accept a proposal in the
                review queue. A work item with nothing you said to learn from starts no job.
              </span>
            </span>
          </label>
          {autoLearn ? (
            <Field label="Budget for each learn job, in US dollars" error={show(autoLearnError)}>
              <input
                type="number"
                min="0"
                step="0.5"
                value={autoLearnBudget}
                onChange={(e) => setAutoLearnBudget(e.target.value)}
                placeholder="1"
              />
            </Field>
          ) : null}
        </fieldset>

        <fieldset className="concurrency">
          <legend>Jobs at a time</legend>
          <p className="field-hint">
            How many jobs of this project may run at once. With 1, work items are built one after another, each going
            through its whole review before the next starts. With more, several work items build and go through review
            side by side. The steps of one work item never overlap, a map, policy or GitHub check runs at most once at a
            time, and merges still happen one at a time.
          </p>
          <Field label="Jobs at a time">
            <select value={concurrency} onChange={(e) => setConcurrency(Number(e.target.value))}>
              {[1, 2, 3, 4].map((n) => (
                <option key={n} value={n}>
                  {n === 1 ? "1 (one job at a time)" : String(n)}
                </option>
              ))}
            </select>
          </Field>
          <div className={concurrency > 1 ? "note note-warn" : "note note-info"}>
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
          </div>
          {concurrency < (project.concurrency ?? 1) ? (
            <p className="note note-info">Jobs already running finish. Only new starts wait for the lower number.</p>
          ) : null}
        </fieldset>

        {error ? <ErrorNote error={error} /> : null}
        {submitted && !valid ? (
          <p className="field-error" role="alert">
            Some fields need attention before the changes can be saved.
          </p>
        ) : null}
        <div className="form-actions">
          <button type="submit" className="button primary" disabled={busy}>
            {busy ? "Saving…" : "Save changes"}
          </button>
          <Link to={`/projects/${project.id}`}>Cancel</Link>
        </div>
      </form>
      {project.repo.path && project.repo.remote ? <CheckoutSection project={project} /> : null}
      <ProjectGuidesSection project={project} />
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
    <section className="form" aria-labelledby="project-checkout">
      <fieldset>
        <legend id="project-checkout">Checkout</legend>
        <p className="field-hint">
          Fetches <code>{project.repo.path}</code> and fast-forwards it to the remote tip of its default branch. It is
          refused while a job of this project is queued or running or a build worktree exists, and when the checkout
          has uncommitted changes or commits that are not on the remote.
        </p>
        <label className="radio">
          <input type="checkbox" checked={discardLocal} onChange={(e) => setDiscardLocal(e.target.checked)} />
          <span>
            <strong>Discard local changes</strong>
            <span className="field-hint">
              Resets the checkout to the remote tip and deletes untracked files (ignored files stay). Uncommitted work and
              local commits on the default branch are lost.
            </span>
          </span>
        </label>
        {error ? <ErrorNote error={error} /> : null}
        {message ? <p className="note note-info">{message}</p> : null}
        <div className="form-actions">
          <button type="button" className="button" disabled={busy} onClick={() => void update()}>
            {busy ? "Updating…" : "Take to main branch"}
          </button>
        </div>
      </fieldset>
    </section>
  );
}
