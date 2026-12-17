import { Button, Card, Group, Modal, Select, TextInput, Title } from "@mantine/core";
import { useState, type FormEvent } from "react";
import { Link, useNavigate } from "react-router-dom";
import type { Guide, GuideRole } from "../../../src/core/types";
import { api, type GuideUse } from "../api";
import { PENDING_CHANGED_EVENT } from "../App";
import { GUIDE_ROLE_LABEL, GuideRoleBadge, GuideSourceText, isGuidePayload } from "../components/guides";
import { Empty, ErrorNote, Loading, Note, PageHeader } from "../components/ui";
import { GITHUB_REPO_PATTERN, GUIDE_ROLE_HELP, GUIDE_ROLES, MAX_GUIDE_CHARS, formatDate, formatDateTime } from "../lib/model";
import { useAsync } from "../lib/useAsync";

const COMMIT_PATTERN = /^[0-9a-f]{7,40}$/i;

export function GuidesPage() {
  const overview = useAsync(() => api.listGuides(), []);

  return (
    <div className="page">
      <PageHeader
        title="Guides"
        lead={
          <>
            Text from files in public GitHub repositories that you choose to give to agents: build guides to the build
            and revise agents, review guides to the review agent. Each guide is pinned to one commit and changes only
            when you accept a newer one. Its text goes after the shipyard's own instructions, which always come first.
            Only you can add, update, remove or turn on guides, and only here in the web app.
          </>
        }
      />
      {overview.error ? <ErrorNote error={overview.error} onRetry={() => void overview.reload()} /> : null}
      {!overview.data && !overview.error ? <Loading what="Loading the guides" /> : null}
      {overview.data ? (
        <>
          <section aria-labelledby="pending-guides">
            <h2 id="pending-guides">Waiting for you</h2>
            {overview.data.pending.length === 0 ? (
              <p className="muted">No guide is waiting for your decision.</p>
            ) : (
              <ul className="list">
                {overview.data.pending.map((item) => (
                  <li key={item.id}>
                    <Link to={`/guides/items/${item.id}`}>{item.title}</Link>{" "}
                    {isGuidePayload(item.payload) ? <GuideRoleBadge role={item.payload.role} /> : null}{" "}
                    <span className="muted">proposed {formatDateTime(item.createdAt)}</span>
                  </li>
                ))}
              </ul>
            )}
          </section>

          <section aria-labelledby="yard-guides">
            <h2 id="yard-guides">Guides in the yard</h2>
            {overview.data.guides.length === 0 ? (
              <Empty title="No guides yet">
                <p>Add one below. It comes back here for you to read and accept before any agent sees it.</p>
              </Empty>
            ) : (
              overview.data.guides.map((guide) => (
                <GuideCard
                  key={guide.id}
                  guide={guide}
                  usedBy={overview.data!.usage[guide.id] ?? []}
                  onChanged={() => void overview.reload()}
                />
              ))
            )}
          </section>

          <AddGuideForm />
        </>
      ) : null}
    </div>
  );
}

function GuideCard({ guide, usedBy, onChanged }: { guide: Guide; usedBy: GuideUse[]; onChanged: () => void }) {
  const navigate = useNavigate();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<Error | undefined>(undefined);
  const [message, setMessage] = useState<string | undefined>(undefined);
  const [confirmRemove, setConfirmRemove] = useState(false);

  async function check() {
    setBusy(true);
    setError(undefined);
    setMessage(undefined);
    try {
      const result = await api.checkGuideUpdate(guide.id);
      if (result.item) {
        window.dispatchEvent(new Event(PENDING_CHANGED_EVENT));
        navigate(`/guides/items/${result.item.id}`);
        return;
      }
      setMessage(result.message);
    } catch (e) {
      setError(e instanceof Error ? e : new Error(String(e)));
    } finally {
      setBusy(false);
    }
  }

  async function remove() {
    setBusy(true);
    setError(undefined);
    try {
      await api.removeGuide(guide.id);
      onChanged();
    } catch (e) {
      setError(e instanceof Error ? e : new Error(String(e)));
      setBusy(false);
    }
  }

  return (
    <Card component="article" withBorder radius="lg" padding="lg" mb="md" aria-labelledby={`guide-${guide.id}`}>
      <Title order={3} id={`guide-${guide.id}`}>
        {guide.title} <GuideRoleBadge role={guide.role} />
      </Title>
      <p>
        <code>{guide.id}</code> · <GuideSourceText repo={guide.repo} path={guide.path} commit={guide.commit} {...(guide.licence ? { licence: guide.licence } : {})} />
      </p>
      <p className="muted">
        {guide.versions.length === 1
          ? `Accepted ${formatDate(guide.acceptedAt)}.`
          : `${guide.versions.length} versions accepted: ${guide.versions.map((v) => formatDate(v.acceptedAt)).join(", ")}.`}
      </p>
      <p>
        {usedBy.length === 0 ? (
          <span className="muted">No project uses it.</span>
        ) : (
          <>
            Used by{" "}
            {usedBy.map((use, i) => (
              <span key={`${use.projectId}-${use.role}`}>
                {i > 0 ? ", " : ""}
                <Link to={`/projects/${use.projectId}/edit`}>{use.name}</Link>
              </span>
            ))}
            .
          </>
        )}
      </p>
      <details>
        <summary>Text ({guide.text.length.toLocaleString()} characters)</summary>
        <pre className="transcript-pre">{guide.text}</pre>
      </details>
      {message ? (
        <Note tone="info" role="status">
          {message}
        </Note>
      ) : null}
      {error ? <ErrorNote error={error} /> : null}
      <div className="form-actions">
        <Button variant="default" onClick={() => void check()} disabled={busy}>
          {busy ? "Checking…" : "Check for update"}
        </Button>
        <Button variant="subtle" color="danger" size="compact-sm" onClick={() => setConfirmRemove(true)} disabled={busy}>
          Remove…
        </Button>
      </div>
      <Modal opened={confirmRemove} onClose={() => setConfirmRemove(false)} title={`Remove ${guide.title}?`}>
        <p>
          Remove it from the yard
          {usedBy.length > 0 ? ` and from ${usedBy.length === 1 ? "1 project" : `${usedBy.length} projects`}` : ""}?
        </p>
        {error ? <ErrorNote error={error} /> : null}
        <Group justify="flex-end" mt="md">
          <Button variant="default" onClick={() => setConfirmRemove(false)} disabled={busy}>
            Keep it
          </Button>
          <Button color="danger" onClick={() => void remove()} disabled={busy}>
            Remove
          </Button>
        </Group>
      </Modal>
    </Card>
  );
}

function AddGuideForm() {
  const navigate = useNavigate();
  const [repo, setRepo] = useState("");
  const [path, setPath] = useState("");
  const [role, setRole] = useState<GuideRole>("build");
  const [commit, setCommit] = useState("");
  const [submitted, setSubmitted] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<Error | undefined>(undefined);

  const repoError = GITHUB_REPO_PATTERN.test(repo.trim()) ? undefined : "Write the repository as owner/repo.";
  const pathError = path.trim() ? undefined : "Give the path of a file in the repository.";
  const commitError = commit.trim() && !COMMIT_PATTERN.test(commit.trim()) ? "A commit is 7 to 40 hexadecimal characters." : undefined;
  const valid = !repoError && !pathError && !commitError;
  const show = (m: string | undefined) => (submitted ? m : undefined);

  async function submit(event: FormEvent) {
    event.preventDefault();
    setSubmitted(true);
    if (!valid) return;
    setBusy(true);
    setError(undefined);
    try {
      const item = await api.addGuide({
        repo: repo.trim(),
        path: path.trim().replace(/^\/+/, ""),
        role,
        ...(commit.trim() ? { commit: commit.trim() } : {}),
      });
      window.dispatchEvent(new Event(PENDING_CHANGED_EVENT));
      navigate(`/guides/items/${item.id}`);
    } catch (e) {
      setError(e instanceof Error ? e : new Error(String(e)));
      setBusy(false);
    }
  }

  return (
    <section aria-labelledby="add-guide">
      <h2 id="add-guide">Add a guide</h2>
      <p className="field-hint">
        The shipyard fetches the file once, at the commit you give or the latest commit of the default branch, and
        shows you its full text. Nothing becomes a guide until you accept it. The file must be in a public repository
        and at most {MAX_GUIDE_CHARS.toLocaleString()} characters long.
      </p>
      <form className="form" onSubmit={submit} noValidate>
        <div className="form-row">
          <TextInput label="Repository" error={show(repoError)} classNames={{ input: "mono" }} value={repo} onChange={(e) => setRepo(e.target.value)} placeholder="owner/repo" spellCheck={false}
/>
          <TextInput label="File path" error={show(pathError)} classNames={{ input: "mono" }} value={path} onChange={(e) => setPath(e.target.value)} placeholder="skills/example/SKILL.md" spellCheck={false}
/>
        </div>
        <div className="form-row">
          <Select
            label="Role"
            description={GUIDE_ROLE_HELP[role]}
            value={role}
            onChange={(value) => setRole(value as GuideRole)}
            data={GUIDE_ROLES.map((r) => ({ value: r, label: GUIDE_ROLE_LABEL[r] }))}
            allowDeselect={false}
          />
          <TextInput label="Commit (optional)" description="Leave empty for the latest commit." error={show(commitError)} classNames={{ input: "mono" }} value={commit} onChange={(e) => setCommit(e.target.value)} spellCheck={false}
/>
        </div>
        {error ? <ErrorNote error={error} /> : null}
        <div className="form-actions">
          <Button type="submit" disabled={busy}>
            {busy ? "Fetching…" : "Fetch and review"}
          </Button>
        </div>
      </form>
    </section>
  );
}
