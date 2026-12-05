import { Link, useParams } from "react-router-dom";
import { api } from "../api";
import { ActorText, AnchorText, ErrorNote, KindBadge, Loading, Markdown, PageHeader } from "../components/ui";
import { ACCEPTANCE_LABEL, formatDateTime, isMemoryKind } from "../lib/model";
import { useAsync } from "../lib/useAsync";

export function MemoryEntryPage() {
  const { projectId = "", kind = "", entryId = "" } = useParams();
  const detail = useAsync(() => api.getProject(projectId), [projectId]);
  const loaded = useAsync(async () => {
    if (!isMemoryKind(kind)) throw new Error(`“${kind}” is not a kind of memory entry.`);
    return api.getMemoryEntry(projectId, kind, entryId);
  }, [projectId, kind, entryId]);

  const projectName = detail.data?.project.name ?? projectId;
  const crumbs = (
    <>
      <Link to="/projects">Projects</Link> / <Link to={`/projects/${projectId}`}>{projectName}</Link> /{" "}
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

  const entry = loaded.data;
  const areaName = detail.data?.policy.codeAreas.find((a) => a.id === entry.areaId)?.name;
  const unreviewed = entry.acceptance.mode === "auto";

  return (
    <div className="page narrow">
      <PageHeader crumbs={crumbs} title={entry.title} />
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
              <Link to={`/queue/${projectId}/${entry.source.itemId}?status=all`}>Review item</Link>
            ) : (
              <span className="muted">No review item</span>
            )}
            {entry.source.jobId ? (
              <>
                {" · "}
                <Link to={`/jobs/${entry.source.jobId}`}>Job {entry.source.jobId}</Link>
              </>
            ) : null}
          </dd>
        </div>
        <div>
          <dt>Last updated</dt>
          <dd>{formatDateTime(entry.updatedAt)}</dd>
        </div>
      </dl>

      <section>
        <div className="body-box">
          <Markdown text={entry.body} />
        </div>
      </section>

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
