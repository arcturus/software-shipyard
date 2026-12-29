import { Button, Checkbox, Fieldset, Radio, Select, Stack, Textarea, TextInput } from "@mantine/core";
import { useState, type FormEvent } from "react";
import { Link, useNavigate } from "react-router-dom";
import type { CreateProjectInput, Project } from "../../../src/core/types";
import { ApiError, api } from "../api";
import { MAP_PASS_DEFAULT_BUDGET, MAP_PASS_HELP } from "../components/getting-started";
import { BudgetInput, ErrorNote, isBudget, Note, PageHeader } from "../components/ui";
import { AUTOMATION_DOCS_URL, DEFAULT_AUTOMATION_BUDGET, LEVELS, LEVEL_HELP, levelPreset, type BudgetedSetting, type Level } from "../lib/automation";
import { NO_CHECKS_WARNING, commandsError, noChecksWarning, parseCommands } from "../lib/build";
import { afterRegistration } from "../lib/registration";
import { MIN_SCHEDULE_MINUTES, PROJECT_ID_PATTERN, githubRepoOf, slugify } from "../lib/model";
import { ACCESS_LABEL, ENTRY_LABEL, STORAGE_LABEL } from "./ProjectsPage";

type Person = { name: string; role: string };
type Signal = { kind: Project["signals"][number]["kind"]; ref: string; note: string };

const SIGNAL_KINDS: Signal["kind"][] = ["github", "jira", "sentry", "other"];
const SIGNAL_LABEL: Record<Signal["kind"], string> = {
  jira: "Jira",
  sentry: "Sentry",
  github: "GitHub",
  other: "Other",
};

/** Shown under a row whose kind the shipyard does not read. */
export const RECORDED_ONLY_HINT = "Recorded only: the shipyard does not read it.";

/** A schedule interval: a whole number of minutes, at least the minimum, or undefined when the text is not one. */
function parseMinutes(text: string): number | undefined {
  const value = Number(text.trim());
  return text.trim() !== "" && Number.isSafeInteger(value) && value >= MIN_SCHEDULE_MINUTES ? value : undefined;
}

const BUDGET_LABEL: Record<BudgetedSetting, string> = {
  shapeOnArrival: "Budget for each shaping job (US dollars)",
  buildOnSpecAccepted: "Budget for each build (US dollars)",
  learnAfterMerge: "Budget for each learn job (US dollars)",
};
/** The switches that start jobs, and so have a budget, in each level. */
const LEVEL_BUDGETS: Record<Level, BudgetedSetting[]> = {
  "By hand": [],
  Assisted: ["shapeOnArrival", "learnAfterMerge"],
  "Hands-off for tier 1": ["shapeOnArrival", "buildOnSpecAccepted", "learnAfterMerge"],
};

/** What the project page shows when a step after registration failed. */
export type RegistrationState = { afterRegistration?: string[] };

export function ProjectNewPage() {
  const navigate = useNavigate();
  const [name, setName] = useState("");
  const [id, setId] = useState("");
  const [idTouched, setIdTouched] = useState(false);
  const [description, setDescription] = useState("");
  const [ownerName, setOwnerName] = useState("");
  const [ownerContact, setOwnerContact] = useState("");
  const [people, setPeople] = useState<Person[]>([]);
  const [entry, setEntry] = useState<Project["entry"]>("relearn");
  const [repoPath, setRepoPath] = useState("");
  const [repoRemote, setRepoRemote] = useState("");
  const [repoBranch, setRepoBranch] = useState("");
  const [storedSignals, setSignals] = useState<Signal[]>([]);
  const [suggestionRemoved, setSuggestionRemoved] = useState(false);
  const [scheduleOn, setScheduleOn] = useState(true);
  const [scheduleMinutes, setScheduleMinutes] = useState(String(MIN_SCHEDULE_MINUTES));
  const [storage, setStorage] = useState<Project["mode"]["storage"]>("overlay");
  const [access, setAccess] = useState<Project["mode"]["access"]>("observe");
  // Off by default: registering never spends money unless the owner ticks it.
  const [mapAfter, setMapAfter] = useState(false);
  const [mapBudget, setMapBudget] = useState(MAP_PASS_DEFAULT_BUDGET);
  const [buildSetup, setBuildSetup] = useState("");
  const [buildChecks, setBuildChecks] = useState("");
  // "By hand" by default: nothing runs by itself unless the owner chooses a level.
  const [level, setLevel] = useState<Level>("By hand");
  const [levelBudgets, setLevelBudgets] = useState<Record<BudgetedSetting, string>>(() => ({
    shapeOnArrival: String(DEFAULT_AUTOMATION_BUDGET.shapeOnArrival),
    buildOnSpecAccepted: String(DEFAULT_AUTOMATION_BUDGET.buildOnSpecAccepted),
    learnAfterMerge: String(DEFAULT_AUTOMATION_BUDGET.learnAfterMerge),
  }));
  const [submitted, setSubmitted] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<Error | undefined>(undefined);

  const effectiveId = idTouched ? id : slugify(name);
  const idError = !effectiveId
    ? "An id is needed."
    : !PROJECT_ID_PATTERN.test(effectiveId)
      ? "Use 2 to 41 lowercase letters, digits and dashes, starting with a letter or digit."
      : undefined;
  const nameError = name.trim() ? undefined : "A name is needed.";
  const ownerError = ownerName.trim() ? undefined : "Every project needs one accountable person.";
  const pathError =
    repoPath.trim() && !repoPath.trim().startsWith("/") ? "Use an absolute path, starting with /." : undefined;
  // A GitHub remote is offered as a signal until the owner adds one or removes the offer. Editing the
  // offered row stores it.
  const suggestedRepo = githubRepoOf(repoRemote);
  const signals: Signal[] =
    storedSignals.length === 0 && !suggestionRemoved && suggestedRepo
      ? [{ kind: "github", ref: suggestedRepo, note: "" }]
      : storedSignals;
  const hasGithub = signals.some((s) => s.kind === "github" && s.ref.trim());
  const scheduleEvery = parseMinutes(scheduleMinutes);
  const scheduleError =
    hasGithub && scheduleOn && scheduleEvery === undefined
      ? `Give a whole number of minutes, at least ${MIN_SCHEDULE_MINUTES}.`
      : undefined;
  // A remote cannot be read before it is cloned, so the box is offered whenever there is something to map.
  const canMap = !!(repoPath.trim() || repoRemote.trim());
  const mapping = canMap && mapAfter;
  const setupCommands = parseCommands(buildSetup);
  const checkCommands = parseCommands(buildChecks);
  const buildError = commandsError(setupCommands, checkCommands);
  const levelBudgetsValid = LEVEL_BUDGETS[level].every((key) => isBudget(levelBudgets[key]));
  const valid =
    !idError && !nameError && !ownerError && !pathError && !scheduleError && !(mapping && !isBudget(mapBudget)) && levelBudgetsValid && !buildError;

  async function submit(event: FormEvent) {
    event.preventDefault();
    setSubmitted(true);
    if (!valid) return;
    const repo: NonNullable<CreateProjectInput["repo"]> = {};
    if (repoPath.trim()) repo.path = repoPath.trim();
    if (repoRemote.trim()) repo.remote = repoRemote.trim();
    if (repoBranch.trim()) repo.defaultBranch = repoBranch.trim();
    const input: CreateProjectInput = {
      id: effectiveId,
      name: name.trim(),
      owner: ownerContact.trim()
        ? { name: ownerName.trim(), contact: ownerContact.trim() }
        : { name: ownerName.trim() },
      people: people
        .filter((p) => p.name.trim())
        .map((p) => (p.role.trim() ? { name: p.name.trim(), role: p.role.trim() } : { name: p.name.trim() })),
      repo,
      signals: signals
        .filter((s) => s.ref.trim())
        .map((s) =>
          s.note.trim() ? { kind: s.kind, ref: s.ref.trim(), note: s.note.trim() } : { kind: s.kind, ref: s.ref.trim() },
        ),
      mode: { storage, access },
      entry,
    };
    if (description.trim()) input.description = description.trim();
    if (setupCommands.length || checkCommands.length) input.build = { setup: setupCommands, checks: checkCommands };
    if (level !== "By hand") {
      input.automation = levelPreset(level, Object.fromEntries(LEVEL_BUDGETS[level].map((key) => [key, Number(levelBudgets[key])])));
    }
    setBusy(true);
    setError(undefined);
    try {
      const project = await api.createProject(input);
      // The project exists now. What follows may fail without undoing it; the project page says why.
      const failed = await afterRegistration(api, project.id, {
        mapBudgetUsd: mapping ? Number(mapBudget) : undefined,
        github: hasGithub,
        scheduleEveryMinutes: scheduleOn ? scheduleEvery : undefined,
      });
      const state: RegistrationState | undefined = failed.length ? { afterRegistration: failed } : undefined;
      navigate(`/projects/${project.id}`, { state });
    } catch (e) {
      setError(
        e instanceof ApiError && e.code === "conflict"
          ? new Error(`A project with the id “${effectiveId}” already exists. Choose another id.`)
          : e instanceof Error
            ? e
            : new Error(String(e)),
      );
      setBusy(false);
    }
  }

  const show = (message: string | undefined) => (submitted ? message : undefined);

  return (
    <div className="page narrow">
      <PageHeader
        crumbs={[<Link to="/">Projects</Link>]}
        title="Add a project"
        lead="A project starts with no code areas and a cautious knowledge policy. Areas and tiers are proposed later and wait for your review."
      />
      <form onSubmit={submit} className="form" noValidate>
        <Fieldset legend="Identity">
          <TextInput label="Name" error={show(nameError)} value={name} onChange={(e) => setName(e.target.value)} autoFocus
/>
          <TextInput
            label="Id"
            description="Used as the folder name in the yard. It can't be changed later."
            error={show(idError)} classNames={{ input: "mono" }}
              value={effectiveId}
              onChange={(e) => {
                setIdTouched(true);
                setId(e.target.value);
              }}
              spellCheck={false}
/>
          <Textarea label="Description (optional)" rows={2} value={description} onChange={(e) => setDescription(e.target.value)}
/>
        </Fieldset>

        <Fieldset legend="How it enters">
          <Radio.Group value={entry} onChange={(value) => setEntry(value as Project["entry"])} aria-label="How it enters">
            <Stack gap="sm">
              {(["relearn", "shape"] as const).map((value) => (
                <Radio
                  key={value}
                  value={value}
                  label={<strong>{ENTRY_LABEL[value]}</strong>}
                  description={
                    value === "relearn"
                      ? "The code already exists. A Relearn pass reads it and proposes its areas and system map."
                      : "The project is new. It starts from a spec, and areas are refined once there is code."
                  }
                />
              ))}
            </Stack>
          </Radio.Group>
        </Fieldset>

        <Fieldset legend="People">
          <p className="field-hint">Accountability is always human: one named person answers for the project.</p>
          <div className="form-row">
            <TextInput label="Owner" error={show(ownerError)} value={ownerName} onChange={(e) => setOwnerName(e.target.value)}
/>
            <TextInput label="Owner contact (optional)" value={ownerContact} onChange={(e) => setOwnerContact(e.target.value)}
/>
          </div>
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
            description="Absolute path of a checkout the worker can read. A Relearn pass needs it. Leave it empty with a remote and the shipyard clones the remote into its checkouts folder."
            error={pathError} classNames={{ input: "mono" }}
              value={repoPath}
              onChange={(e) => setRepoPath(e.target.value)}
              placeholder="/home/you/code/project"
              spellCheck={false}
/>
          <div className="form-row">
            <TextInput label="Remote (optional)" classNames={{ input: "mono" }}
                value={repoRemote}
                onChange={(e) => setRepoRemote(e.target.value)}
                placeholder="owner/name or https://github.com/owner/name"
                spellCheck={false}
/>
            <TextInput label="Default branch (optional)" classNames={{ input: "mono" }}
                value={repoBranch}
                onChange={(e) => setRepoBranch(e.target.value)}
                placeholder="main"
                spellCheck={false}
/>
          </div>
          {repoRemote.trim() && !repoPath.trim() ? (
            <Note tone="info">
              The project is added only once the remote has been cloned. For a large repository that can take minutes.
              If the clone fails, nothing is added.
            </Note>
          ) : null}
          {canMap ? (
            <>
              <Checkbox
                checked={mapAfter}
                onChange={(e) => setMapAfter(e.currentTarget.checked)}
                label={<strong>Map the project after registering</strong>}
                description={`Starts the Relearn map pass once the project is added. ${MAP_PASS_HELP} If it cannot start, the project is still added and its page says why.`}
                mt="md"
              />
              {mapAfter ? (
                <BudgetInput
                  label="Budget for the map pass (US dollars)"
                  value={mapBudget}
                  onChange={setMapBudget}
                  title="The job stops when it reaches this amount and asks you whether to continue."
                />
              ) : null}
            </>
          ) : null}
        </Fieldset>

        <Fieldset legend="Signals">
          <p className="field-hint">
            Where work and problems come from. Open issues in a GitHub repository become work items. This can stay
            empty for now.
          </p>
          {signals.map((signal, i) => (
            <div className="signal-row" key={i}>
              <div className="form-row repeat">
                <Select
                  aria-label={`Signal ${i + 1} source`}
                  value={signal.kind}
                  onChange={(value) =>
                    setSignals(signals.map((s, j) => (j === i ? { ...s, kind: value as Signal["kind"] } : s)))
                  }
                  data={SIGNAL_KINDS.map((k) => ({ value: k, label: SIGNAL_LABEL[k] }))}
                  allowDeselect={false}
                />
                <TextInput
                  aria-label={`Signal ${i + 1} reference`}
                  classNames={{ input: signal.kind === "github" ? "mono" : undefined }}
                  placeholder={signal.kind === "github" ? "owner/repo" : "Reference, e.g. a project key or URL"}
                  spellCheck={false}
                  value={signal.ref}
                  onChange={(e) => setSignals(signals.map((s, j) => (j === i ? { ...s, ref: e.target.value } : s)))}
                />
                <TextInput
                  aria-label={`Signal ${i + 1} note`}
                  placeholder="Note"
                  value={signal.note}
                  onChange={(e) => setSignals(signals.map((s, j) => (j === i ? { ...s, note: e.target.value } : s)))}
                />
                <Button
                  variant="subtle"
                  size="compact-sm"
                  onClick={() => {
                    setSuggestionRemoved(true);
                    setSignals(signals.filter((_, j) => j !== i));
                  }}
                >
                  Remove
                </Button>
              </div>
              {signal.kind !== "github" ? <span className="field-hint">{RECORDED_ONLY_HINT}</span> : null}
            </div>
          ))}
          <Button variant="default"
            onClick={() => setSignals([...signals, { kind: "github", ref: "", note: "" }])}
          >
            Add a signal
          </Button>
          {hasGithub ? (
            <>
              <Checkbox
                checked={scheduleOn}
                onChange={(e) => setScheduleOn(e.currentTarget.checked)}
                label={<strong>Check GitHub on a schedule</strong>}
                description="New open issues become work items by themselves. Reading costs nothing and writes nothing to GitHub. Either way, one check runs as soon as the project is added."
                mt="md"
              />
              {scheduleOn ? (
                <TextInput
                  label="Check every, in minutes"
                  description={`A whole number, at least ${MIN_SCHEDULE_MINUTES}.`}
                  error={show(scheduleError)}
                  type="number"
                  min={MIN_SCHEDULE_MINUTES}
                  step="1"
                  value={scheduleMinutes}
                  onChange={(e) => setScheduleMinutes(e.target.value)}
                  mt="sm"
                />
              ) : null}
            </>
          ) : null}
        </Fieldset>

        <Fieldset legend="Build and checks">
          <p className="field-hint">
            Setup commands prepare a fresh working copy, for example by installing dependencies. Check commands are what
            test a change before it reaches you or merges. Both are optional, and you can change them later in Edit project.
          </p>
          <Textarea label="Setup commands (optional)" description="One per line. A failing setup command fails the build."
              rows={Math.max(2, setupCommands.length + 1)}
              value={buildSetup}
              onChange={(e) => setBuildSetup(e.target.value)}
              placeholder="npm ci"
              spellCheck={false}
/>
          <Textarea
            label="Check commands (optional)"
            description="One per line. Each must exit with 0. With no checks, nothing tests a change before it reaches you, and no change can merge on its own, whatever its tier."
            error={buildError}
              rows={Math.max(2, checkCommands.length + 1)}
              value={buildChecks}
              onChange={(e) => setBuildChecks(e.target.value)}
              placeholder="npm test"
              spellCheck={false}
/>
          <Note tone="warn">
            These commands run code written by agents with your rights on this machine, before anyone has reviewed it. Only
            list commands you would be willing to run on an unread change. You can confine them with the sandbox in Edit
            project.
          </Note>
        </Fieldset>

        <Fieldset legend="What runs by itself">
          <Radio.Group value={level} onChange={(value) => setLevel(value as Level)} aria-label="What runs by itself">
            <Stack gap="sm">
              {LEVELS.map((value) => (
                <Radio
                  key={value}
                  value={value}
                  label={<strong>{value}</strong>}
                  description={
                    <>
                      {LEVEL_HELP[value].runs}
                      <br />
                      {LEVEL_HELP[value].costs}
                    </>
                  }
                />
              ))}
            </Stack>
          </Radio.Group>
          {noChecksWarning(levelPreset(level).buildOnSpecAccepted?.enabled ?? false, checkCommands.length) ? (
            <Note tone="warn">{NO_CHECKS_WARNING} Add them under Build and checks above.</Note>
          ) : null}
          {LEVEL_BUDGETS[level].map((key) => (
            <div key={key}>
              <BudgetInput
                label={BUDGET_LABEL[key]}
                value={levelBudgets[key]}
                onChange={(value) => setLevelBudgets({ ...levelBudgets, [key]: value })}
                title="Each job stops when it reaches this amount and asks you whether to continue."
              />
              {submitted && !isBudget(levelBudgets[key]) ? <span className="field-error">Give a budget in dollars, greater than 0.</span> : null}
            </div>
          ))}
          <p className="field-hint">
            On a project with no confirmed tiers every change counts as tier 3, so the tier 1 parts of Hands-off for tier 1
            do nothing until the project is mapped and its tiers are accepted. You can change this later in Edit project.{" "}
            <a href={AUTOMATION_DOCS_URL} target="_blank" rel="noreferrer">
              What each step does and costs
            </a>
          </p>
        </Fieldset>

        <Fieldset legend="Mode">
          <Select
            label="Where shipyard files live"
            value={storage}
            onChange={(value) => setStorage(value as typeof storage)}
            data={(["overlay", "in-repo"] as const).map((v) => ({ value: v, label: STORAGE_LABEL[v] }))}
            allowDeselect={false}
          />
          <Select
            label="What agents may do"
            value={access}
            onChange={(value) => setAccess(value as typeof access)}
            data={(["observe", "act"] as const).map((v) => ({ value: v, label: ACCESS_LABEL[v] }))}
            allowDeselect={false}
            mt="sm"
          />
        </Fieldset>

        {error ? <ErrorNote error={error} /> : null}
        {submitted && !valid ? (
          <p className="field-error" role="alert">
            Some fields need attention before the project can be added.
          </p>
        ) : null}
        <div className="form-actions">
          <Button type="submit" disabled={busy}>
            {busy ? (repoRemote.trim() && !repoPath.trim() ? "Cloning and adding…" : "Adding…") : "Add project"}
          </Button>
          <Link to="/">Cancel</Link>
        </div>
      </form>
    </div>
  );
}
