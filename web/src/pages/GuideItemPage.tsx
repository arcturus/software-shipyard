import { useState } from "react";
import { Link, useParams } from "react-router-dom";
import { api } from "../api";
import { PENDING_CHANGED_EVENT } from "../App";
import { GuideCommit, GuideDiff, GuideRoleBadge, GuideSourceText, isGuidePayload } from "../components/guides";
import { ActorText, ErrorNote, Field, Loading, PageHeader, StatusBadge } from "../components/ui";
import { GUIDE_ROLE_HELP, acceptEffect, formatDateTime } from "../lib/model";
import { useAsync } from "../lib/useAsync";

export function GuideItemPage() {
  const { itemId = "" } = useParams();
  const loaded = useAsync(() => api.getGuideItem(itemId), [itemId]);
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<Error | undefined>(undefined);

  const crumbs = <Link to="/guides">Guides</Link>;
  if (loaded.error && !loaded.data) {
    return (
      <div className="page narrow">
        <PageHeader crumbs={crumbs} title="Guide item" />
        <ErrorNote error={loaded.error} onRetry={() => void loaded.reload()} />
      </div>
    );
  }
  if (!loaded.data) {
    return (
      <div className="page narrow">
        <Loading what="Loading the guide item" />
      </div>
    );
  }
  const item = loaded.data;
  const payload = isGuidePayload(item.payload) ? item.payload : undefined;

  async function decide(decision: "accept" | "reject") {
    setBusy(true);
    setError(undefined);
    try {
      await api.decideGuideItem(item.id, note.trim() ? { decision, note: note.trim() } : { decision });
      window.dispatchEvent(new Event(PENDING_CHANGED_EVENT));
      await loaded.reload();
    } catch (e) {
      setError(e instanceof Error ? e : new Error(String(e)));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="page narrow">
      <PageHeader
        crumbs={crumbs}
        title={item.title}
        lead={
          payload?.action === "update"
            ? "A newer commit of this guide's file. Read the changes before accepting: the text goes into agents' instructions."
            : "A new guide. Read the whole text before accepting: it goes into agents' instructions."
        }
      />
      <p>
        <StatusBadge status={item.status} /> {payload ? <GuideRoleBadge role={payload.role} /> : null}{" "}
        <span className="muted">
          Proposed by <ActorText actor={item.proposedBy} /> on {formatDateTime(item.createdAt)}
        </span>
      </p>
      {payload ? (
        <>
          <p>
            Guide <code>{payload.guideId}</code> · {GUIDE_ROLE_HELP[payload.role]}
          </p>
          <p>
            <GuideSourceText
              repo={payload.repo}
              path={payload.path}
              commit={payload.commit}
              {...(payload.licence ? { licence: payload.licence } : {})}
            />
          </p>
          {payload.action === "update" && payload.previousCommit ? (
            <>
              <p>
                From commit <GuideCommit repo={payload.repo} commit={payload.previousCommit} /> to commit{" "}
                <GuideCommit repo={payload.repo} commit={payload.commit} />.
              </p>
              <h2>Changes</h2>
              <GuideDiff diff={payload.diff ?? ""} />
              <details>
                <summary>Whole new text ({payload.text.length.toLocaleString()} characters)</summary>
                <pre className="transcript-pre">{payload.text}</pre>
              </details>
            </>
          ) : (
            <>
              <h2>Full text ({payload.text.length.toLocaleString()} characters)</h2>
              <pre className="transcript-pre">{payload.text}</pre>
            </>
          )}
        </>
      ) : (
        <p className="note note-warn">This item carries no guide details.</p>
      )}

      {item.decision ? (
        <p className="note note-info">
          {item.status === "accepted" ? "Accepted" : "Rejected"} by <ActorText actor={item.decision.by} /> on{" "}
          {formatDateTime(item.decision.at)}
          {item.decision.note ? <>: {item.decision.note}</> : "."}
        </p>
      ) : null}

      {item.status === "pending" ? (
        <section className="form" aria-label="Decision">
          <p className="field-hint">{acceptEffect("guide")}</p>
          <Field label="Note (optional)">
            <textarea rows={2} value={note} onChange={(e) => setNote(e.target.value)} />
          </Field>
          {error ? <ErrorNote error={error} /> : null}
          <div className="form-actions">
            <button type="button" className="button primary" onClick={() => void decide("accept")} disabled={busy || !payload}>
              Accept
            </button>
            <button type="button" className="button" onClick={() => void decide("reject")} disabled={busy}>
              Reject
            </button>
          </div>
        </section>
      ) : null}
    </div>
  );
}
