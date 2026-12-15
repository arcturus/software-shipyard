import { useState, type FormEvent } from "react";
import { Link, useNavigate } from "react-router-dom";
import type { CreateProjectInput, Project } from "../../../src/core/types";
import { ApiError, api } from "../api";
import { ErrorNote, Field, PageHeader } from "../components/ui";
import { PROJECT_ID_PATTERN, slugify } from "../lib/model";
import { ACCESS_LABEL, ENTRY_LABEL, STORAGE_LABEL } from "./ProjectsPage";

type Person = { name: string; role: string };
type Signal = { kind: Project["signals"][number]["kind"]; ref: string; note: string };

const SIGNAL_KINDS: Signal["kind"][] = ["jira", "sentry", "github", "other"];
const SIGNAL_LABEL: Record<Signal["kind"], string> = {
  jira: "Jira",
  sentry: "Sentry",
  github: "GitHub",
  other: "Other",
};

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
  const [signals, setSignals] = useState<Signal[]>([]);
  const [storage, setStorage] = useState<Project["mode"]["storage"]>("overlay");
  const [access, setAccess] = useState<Project["mode"]["access"]>("observe");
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
  const valid = !idError && !nameError && !ownerError && !pathError;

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
    setBusy(true);
    setError(undefined);
    try {
      const project = await api.createProject(input);
      navigate(`/projects/${project.id}`);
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
        crumbs={<Link to="/">Projects</Link>}
        title="Add a project"
        lead="A project starts with no code areas and a cautious knowledge policy. Areas and tiers are proposed later and wait for your review."
      />
      <form onSubmit={submit} className="form" noValidate>
        <fieldset>
          <legend>Identity</legend>
          <Field label="Name" error={show(nameError)}>
            <input type="text" value={name} onChange={(e) => setName(e.target.value)} autoFocus />
          </Field>
          <Field
            label="Id"
            hint="Used as the folder name in the yard. It can't be changed later."
            error={show(idError)}
          >
            <input
              type="text"
              className="mono"
              value={effectiveId}
              onChange={(e) => {
                setIdTouched(true);
                setId(e.target.value);
              }}
              spellCheck={false}
            />
          </Field>
          <Field label="Description (optional)">
            <textarea rows={2} value={description} onChange={(e) => setDescription(e.target.value)} />
          </Field>
        </fieldset>

        <fieldset>
          <legend>How it enters</legend>
          <div className="radio-group">
            {(["relearn", "shape"] as const).map((value) => (
              <label key={value} className="radio">
                <input type="radio" name="entry" checked={entry === value} onChange={() => setEntry(value)} />
                <span>
                  <strong>{ENTRY_LABEL[value]}</strong>
                  <span className="field-hint">
                    {value === "relearn"
                      ? "The code already exists. A Relearn pass reads it and proposes its areas and system map."
                      : "The project is new. It starts from a spec, and areas are refined once there is code."}
                  </span>
                </span>
              </label>
            ))}
          </div>
        </fieldset>

        <fieldset>
          <legend>People</legend>
          <p className="field-hint">Accountability is always human: one named person answers for the project.</p>
          <div className="form-row">
            <Field label="Owner" error={show(ownerError)}>
              <input type="text" value={ownerName} onChange={(e) => setOwnerName(e.target.value)} />
            </Field>
            <Field label="Owner contact (optional)">
              <input type="text" value={ownerContact} onChange={(e) => setOwnerContact(e.target.value)} />
            </Field>
          </div>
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
            hint="Absolute path of a checkout the worker can read. A Relearn pass needs it. Leave it empty with a remote and the shipyard clones the remote into its checkouts folder."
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
              <input
                type="text"
                className="mono"
                value={repoRemote}
                onChange={(e) => setRepoRemote(e.target.value)}
                spellCheck={false}
              />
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
          {repoRemote.trim() && !repoPath.trim() ? (
            <p className="note note-info">
              The project is added only once the remote has been cloned. For a large repository that can take minutes.
              If the clone fails, nothing is added.
            </p>
          ) : null}
        </fieldset>

        <fieldset>
          <legend>Signals</legend>
          <p className="field-hint">Where bugs, incidents and errors come from. This can stay empty for now.</p>
          {signals.map((signal, i) => (
            <div className="form-row repeat" key={i}>
              <select
                aria-label={`Signal ${i + 1} source`}
                value={signal.kind}
                onChange={(e) =>
                  setSignals(signals.map((s, j) => (j === i ? { ...s, kind: e.target.value as Signal["kind"] } : s)))
                }
              >
                {SIGNAL_KINDS.map((k) => (
                  <option key={k} value={k}>
                    {SIGNAL_LABEL[k]}
                  </option>
                ))}
              </select>
              <input
                type="text"
                aria-label={`Signal ${i + 1} reference`}
                placeholder="Reference, e.g. a project key or URL"
                value={signal.ref}
                onChange={(e) => setSignals(signals.map((s, j) => (j === i ? { ...s, ref: e.target.value } : s)))}
              />
              <input
                type="text"
                aria-label={`Signal ${i + 1} note`}
                placeholder="Note"
                value={signal.note}
                onChange={(e) => setSignals(signals.map((s, j) => (j === i ? { ...s, note: e.target.value } : s)))}
              />
              <button type="button" className="link-button" onClick={() => setSignals(signals.filter((_, j) => j !== i))}>
                Remove
              </button>
            </div>
          ))}
          <button
            type="button"
            className="button"
            onClick={() => setSignals([...signals, { kind: "jira", ref: "", note: "" }])}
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
          <Field label="What agents may do">
            <select value={access} onChange={(e) => setAccess(e.target.value as typeof access)}>
              {(["observe", "act"] as const).map((v) => (
                <option key={v} value={v}>
                  {ACCESS_LABEL[v]}
                </option>
              ))}
            </select>
          </Field>
        </fieldset>

        {error ? <ErrorNote error={error} /> : null}
        {submitted && !valid ? (
          <p className="field-error" role="alert">
            Some fields need attention before the project can be added.
          </p>
        ) : null}
        <div className="form-actions">
          <button type="submit" className="button primary" disabled={busy}>
            {busy ? (repoRemote.trim() && !repoPath.trim() ? "Cloning and adding…" : "Adding…") : "Add project"}
          </button>
          <Link to="/">Cancel</Link>
        </div>
      </form>
    </div>
  );
}
