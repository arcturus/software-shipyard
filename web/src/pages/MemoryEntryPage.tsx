import { useState } from "react";
import { Link, useNavigate, useParams } from "react-router-dom";
import type { MemoryEntry } from "../../../src/core/types";
import { api } from "../api";
import { ActorText, AnchorText, ErrorNote, KindBadge, Loading, Markdown, PageHeader } from "../components/ui";
import { ACCEPTANCE_LABEL, KIND_LABEL, formatDateTime, isMemoryKind } from "../lib/model";
import { useAsync } from "../lib/useAsync";

export function MemoryEntryPage() {
  const { projectId = "", kind = "", entryId = "" } = useParams();
  const detail = useAsync(() => api.getProject(projectId), [projectId]);
  const loaded = useAsync(async () => {
    if (!isMemoryKind(kind)) throw new Error(`“${kind}” is not a kind of memory entry.`);
    return api.getMemoryEntry(projectId, kind, entryId);
  }, [projectId, kind, entryId]);

  const navigate = useNavigate();
  const [mode, setMode] = useState<"view" | "edit" | "retire">("view");
  const [title, setTitle] = useState("");
  const [body, setBody] = useState("");
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState<Error | undefined>(undefined);
  // An entry saved in this visit; shown at once instead of waiting for a reload.
  const [saved, setSaved] = useState<MemoryEntry | undefined>(undefined);

  const projectName = detail.data?.project.name ?? projectId;
  const crumbs = (
    <>
      <Link to="/">Projects</Link> / <Link to={`/projects/${projectId}`}>{projectName}</Link> /{" "}
      <Link to={`/projects/${projectId}/memory`}>Collective memory</Link>
    </>
  );

  if (loaded.error) {
    return (
      <div className="page narrow">
        <PageHeader crumbs={crumbs} title="Memory entry" />
        <ErrorNote error={loaded.error} onRetry={() => void loaded.reload()} />
      </div>
    );
  }
  if (!loaded.data) {
    return (
      <div className="page narrow">
        <Loading what="Loading the entry" />
      </div>
    );
  }

  const entry =
    saved && saved.id === loaded.data.id && saved.kind === loaded.data.kind && saved.projectId === loaded.data.projectId
      ? saved
      : loaded.data;
  const titleChanged = title.trim() !== entry.title;
  const bodyChanged = body.trimEnd() !== entry.body.trimEnd();
  const editInvalid = title.trim() === "" || body.trim() === "";

  function startEdit() {
    setTitle(entry.title);
    setBody(entry.body);
    setActionError(undefined);
    setMode("edit");
  }

  function startRetire() {
    setReason("");
    setActionError(undefined);
    setMode("retire");
  }

  async function saveEdit() {
    setBusy(true);
    setActionError(undefined);
    try {
      const input: { title?: string; body?: string } = {};
      if (titleChanged) input.title = title.trim();
      if (bodyChanged) input.body = body;
      setSaved(await api.updateMemoryEntry(entry.projectId, entry.kind, entry.id, input));
      setMode("view");
    } catch (e) {
      setActionError(e instanceof Error ? e : new Error(String(e)));
    } finally {
      setBusy(false);
    }
  }

  async function retire() {
    setBusy(true);
    setActionError(undefined);
    try {
      await api.retireMemoryEntry(entry.projectId, entry.kind, entry.id, { reason: reason.trim() });
      navigate(`/projects/${entry.projectId}/memory`, { replace: true });
    } catch (e) {
      setActionError(e instanceof Error ? e : new Error(String(e)));
      setBusy(false);
    }
  }

  const areaName = detail.data?.policy.codeAreas.find((a) => a.id === entry.areaId)?.name;
  const unreviewed = entry.acceptance.mode === "auto";

  return (
    <div className="page narrow">
      <PageHeader
        crumbs={crumbs}
        title={entry.title}
        actions={
          mode === "view" ? (
            <>
              <button type="button" className="button" onClick={startEdit}>
                Edit
              </button>
              <button type="button" className="button danger" onClick={startRetire}>
                Retire
              </button>
            </>
          ) : undefined
        }
      />
      <div className="item-badges">
        <KindBadge kind={entry.kind} />
        {unreviewed ? <span className="badge unreviewed">{ACCEPTANCE_LABEL.auto}</span> : null}
      </div>

      {unreviewed ? (
        <p className="note note-warn">
          This entry was accepted automatically under a tier 1 rule. No person has read it. Treat it as
          unconfirmed until someone checks it against the source.
        </p>
      ) : null}

      <dl className="meta">
        <div>
          <dt>True as of</dt>
          <dd>
            <AnchorText anchor={entry.anchor} />
          </dd>
        </div>
        {entry.areaId ? (
          <div>
            <dt>Code area</dt>
            <dd>
              <Link to={`/projects/${projectId}/memory?area=${entry.areaId}`}>{areaName ?? entry.areaId}</Link>
            </dd>
          </div>
        ) : null}
        <div>
          <dt>Accepted</dt>
          <dd>
            {ACCEPTANCE_LABEL[entry.acceptance.mode]}
            {entry.acceptance.edited ? ", with edits" : ""} · <ActorText actor={entry.acceptance.by} /> ·{" "}
            {formatDateTime(entry.acceptance.at)}
          </dd>
        </div>
        <div>
          <dt>Proposed by</dt>
          <dd>
            <ActorText actor={entry.source.proposedBy} />
          </dd>
        </div>
        <div>
          <dt>Source</dt>
          <dd>
            {entry.source.itemId ? (
              <Link to={`/projects/${projectId}/queue/${entry.source.itemId}?status=all`}>Review item</Link>
            ) : (
              <span className="muted">No review item</span>
            )}
            {entry.source.jobId ? (
              <>
                {" · "}
                <Link to={`/projects/${projectId}/jobs/${entry.source.jobId}`}>Job {entry.source.jobId}</Link>
              </>
            ) : null}
          </dd>
        </div>
        <div>
          <dt>Last updated</dt>
          <dd>{formatDateTime(entry.updatedAt)}</dd>
        </div>
      </dl>

      {mode === "retire" ? (
        <section className="decision">
          <h3>Retire this entry</h3>
          <p>
            Retiring removes the entry from the collective memory, so agents and briefings stop using it. The
            yard's git history keeps the text.
          </p>
          {unreviewed ? (
            <p className="note note-warn">
              This entry was accepted automatically. Retiring it tightens the autonomy policy for{" "}
              {KIND_LABEL[entry.kind].toLowerCase()} entries by one tier at once, so the next ones wait for a
              person. Only you can loosen it again.
            </p>
          ) : null}
          <label className="field">
            <span className="field-label">Reason</span>
            <textarea
              rows={3}
              value={reason}
              onChange={(e) => setReason(e.target.value)}
              placeholder="What is wrong with it, or why it no longer applies. Kept in the activity log."
            />
          </label>
          {actionError ? <ErrorNote error={actionError} /> : null}
          <div className="decision-buttons">
            <button
              type="button"
              className="button danger"
              disabled={busy || reason.trim() === ""}
              onClick={() => void retire()}
            >
              {busy ? "Retiring…" : "Retire entry"}
            </button>
            <button type="button" className="button" disabled={busy} onClick={() => setMode("view")}>
              Keep entry
            </button>
          </div>
        </section>
      ) : null}

      {mode === "edit" ? (
        <section>
          <h3>Edit entry</h3>
          <p className="muted">
            Saving records the entry as reviewed and edited by you. Its “true as of” date and commit do not
            change.
          </p>
          <label className="field">
            <span className="field-label">Title</span>
            <input type="text" value={title} onChange={(e) => setTitle(e.target.value)} />
          </label>
          <div className="edit-split">
            <label className="field">
              <span className="field-label">Markdown</span>
              <textarea
                className="mono body-editor"
                value={body}
                onChange={(e) => setBody(e.target.value)}
                rows={Math.min(30, Math.max(10, body.split("\n").length + 2))}
              />
            </label>
            <div>
              <span className="field-label">Preview</span>
              <div className="body-box">
                <Markdown text={body} />
              </div>
            </div>
          </div>
          {actionError ? <ErrorNote error={actionError} /> : null}
          <div className="decision-buttons">
            <button
              type="button"
              className="button primary"
              disabled={busy || editInvalid || !(titleChanged || bodyChanged)}
              onClick={() => void saveEdit()}
            >
              {busy ? "Saving…" : "Save changes"}
            </button>
            <button type="button" className="button" disabled={busy} onClick={() => setMode("view")}>
              Discard edits
            </button>
          </div>
        </section>
      ) : (
        <section>
          <div className="body-box">
            <Markdown text={entry.body} />
          </div>
        </section>
      )}

      <section>
        <h3>Evidence</h3>
        {entry.evidence.length > 0 ? (
          <ul className="evidence">
            {entry.evidence.map((e, i) => (
              <li key={i}>{e}</li>
            ))}
          </ul>
        ) : (
          <p className="muted">No evidence was recorded for this entry.</p>
        )}
      </section>
    </div>
  );
}
