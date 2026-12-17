import { Button, Fieldset, Radio, Select, Stack, Textarea, TextInput } from "@mantine/core";
import { useState, type FormEvent } from "react";
import { Link, useNavigate } from "react-router-dom";
import type { CreateProjectInput, Project } from "../../../src/core/types";
import { ApiError, api } from "../api";
import { ErrorNote, Note, PageHeader } from "../components/ui";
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
        </Fieldset>

        <Fieldset legend="Signals">
          <p className="field-hint">Where bugs, incidents and errors come from. This can stay empty for now.</p>
          {signals.map((signal, i) => (
            <div className="form-row repeat" key={i}>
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
                placeholder="Reference, e.g. a project key or URL"
                value={signal.ref}
                onChange={(e) => setSignals(signals.map((s, j) => (j === i ? { ...s, ref: e.target.value } : s)))}
              />
              <TextInput
                aria-label={`Signal ${i + 1} note`}
                placeholder="Note"
                value={signal.note}
                onChange={(e) => setSignals(signals.map((s, j) => (j === i ? { ...s, note: e.target.value } : s)))}
              />
              <Button variant="subtle" size="compact-sm" onClick={() => setSignals(signals.filter((_, j) => j !== i))}>
                Remove
              </Button>
            </div>
          ))}
          <Button variant="default"
            onClick={() => setSignals([...signals, { kind: "jira", ref: "", note: "" }])}
          >
            Add a signal
          </Button>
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
