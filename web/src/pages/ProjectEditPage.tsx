import { useState, type FormEvent } from "react";
import { Link, useNavigate, useParams } from "react-router-dom";
import type { Project, Signal, UpdateProjectInput } from "../../../src/core/types";
import { api } from "../api";
import { ErrorNote, Field, Loading, PageHeader } from "../components/ui";
import { DEFAULT_EXCLUDE_LABELS, GITHUB_REPO_PATTERN } from "../lib/model";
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
        <PageHeader crumbs={<Link to="/projects">Projects</Link>} title="Edit project" />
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
  return <EditForm project={detail.data.project} />;
}

function EditForm({ project }: { project: Project }) {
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

  const ownerChanged = ownerName.trim() !== project.owner.name;
  const turningOnAct = project.mode.access === "observe" && access === "act";
  const needsConfirm = turningOnAct && !confirmAct;
  const valid = !nameError && !ownerError && !pathError && signalsValid && !needsConfirm;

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
    setBusy(true);
    setError(undefined);
    try {
      await api.updateProject(project.id, input);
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
            <Link to="/projects">Projects</Link> / <Link to={`/projects/${project.id}`}>{project.name}</Link>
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
            hint="Absolute path of a checkout the worker can read. Relearn and Shape need it."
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
            for new issues. The shipyard only reads from GitHub; it never writes there.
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
          {turningOnAct ? (
            <div className="note note-warn" role="alert">
              <p>
                <strong>You are about to let agents write to this project.</strong>
              </p>
              <p>
                Until now the project was observe-only, so the tiers had no effect. Once it is acting, they do:
              </p>
              <ul>
                <li>Tier 1 areas: an agent changes the code alone and you are told afterwards.</li>
                <li>Tier 2 areas: an agent proposes a change and a person approves it.</li>
                <li>Tier 3 areas: a person leads and the agent only assists.</li>
                <li>Tier 0 areas stay read-only.</li>
              </ul>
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
    </div>
  );
}
