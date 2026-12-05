import { Link } from "react-router-dom";
import type { CodeArea, SpecPayload, WorkItem, WorkStatus } from "../../../src/core/types";
import { KIND_LABEL, WORK_PATH, WORK_STATUS_HELP, WORK_STATUS_LABEL, formatDate } from "../lib/model";
import { TierBadge } from "./ui";

export function WorkStatusBadge({ status }: { status: WorkStatus }) {
  return (
    <span className={`badge work work-${status}`} title={WORK_STATUS_HELP[status]}>
      {WORK_STATUS_LABEL[status]}
    </span>
  );
}

/** Where a work item came from. An issue links to GitHub. */
export function WorkSourceText({ source }: { source: WorkItem["source"] }) {
  if (source.type !== "github-issue") return <span>Added by hand</span>;
  return (
    <a href={source.url} target="_blank" rel="noreferrer noopener">
      {source.repo} #{source.number}
    </a>
  );
}

/**
 * The work item's position on the path new -> shaping -> spec review -> ready.
 * A dropped item shows the path greyed out with a note.
 */
export function WorkPath({ status }: { status: WorkStatus }) {
  const index = WORK_PATH.indexOf(status);
  // States after "ready" are not in use yet; show them as past the end of the path.
  const position = index >= 0 ? index : status === "dropped" ? -1 : WORK_PATH.length;
  return (
    <div className="work-path-wrap">
      <ol className={status === "dropped" ? "work-path dropped" : "work-path"} aria-label="Progress">
        {WORK_PATH.map((step, i) => {
          const state = position === i ? "current" : position > i ? "done" : "todo";
          return (
            <li key={step} className={state} aria-current={state === "current" ? "step" : undefined}>
              <span className="work-path-dot" aria-hidden="true">
                {state === "done" ? "✓" : i + 1}
              </span>
              <span className="work-path-label">{WORK_STATUS_LABEL[step]}</span>
            </li>
          );
        })}
      </ol>
      <p className="muted work-path-help">
        {index < 0 && status !== "dropped" ? `${WORK_STATUS_LABEL[status]}: ` : ""}
        {WORK_STATUS_HELP[status]}
      </p>
    </div>
  );
}

export function WorkTable({
  items,
  projectName,
}: {
  items: WorkItem[];
  /** Given when the table mixes projects, to show a project column. */
  projectName?: (projectId: string) => string;
}) {
  return (
    <div className="table-wrap">
      <table>
        <thead>
          <tr>
            <th>Work item</th>
            <th>Status</th>
            <th>Source</th>
            {projectName ? <th>Project</th> : null}
            <th>Added</th>
          </tr>
        </thead>
        <tbody>
          {items.map((item) => (
            <tr key={`${item.projectId}/${item.id}`}>
              <td>
                <Link to={`/projects/${item.projectId}/work/${item.id}`}>
                  <strong>{item.title}</strong>
                </Link>
              </td>
              <td>
                <WorkStatusBadge status={item.status} />
              </td>
              <td>
                <WorkSourceText source={item.source} />
              </td>
              {projectName ? (
                <td>
                  <Link to={`/projects/${item.projectId}`}>{projectName(item.projectId)}</Link>
                </td>
              ) : null}
              <td className="nowrap">{formatDate(item.createdAt)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/**
 * The structured part of a spec: acceptance criteria, the areas it touches and
 * the tier that governs it, open questions, what is out of scope, and the
 * memory it relied on. `areas` are the project's code areas, for names and tiers.
 */
export function SpecDetails({
  projectId,
  spec,
  areas,
  hideCriteria = false,
}: {
  projectId: string;
  spec: SpecPayload;
  areas: CodeArea[] | undefined;
  /** When the caller shows its own (editable) list of criteria. */
  hideCriteria?: boolean;
}) {
  const byId = new Map((areas ?? []).map((a) => [a.id, a]));
  return (
    <div className="spec-details">
      {hideCriteria ? null : (
        <section>
          <h4>Acceptance criteria</h4>
          {spec.acceptanceCriteria.length === 0 ? (
            <p className="note note-warn">This spec has no acceptance criteria, so there is nothing to check the work against.</p>
          ) : (
            <ol className="criteria">
              {spec.acceptanceCriteria.map((c, i) => (
                <li key={i}>{c}</li>
              ))}
            </ol>
          )}
        </section>
      )}

      <section>
        <h4>Areas it touches</h4>
        {spec.areaIds.length === 0 ? (
          <p className="muted">No known code area. The work may be outside every confirmed area.</p>
        ) : (
          <ul className="spec-areas">
            {spec.areaIds.map((id) => {
              const area = byId.get(id);
              return (
                <li key={id}>
                  <span>
                    <strong>{area?.name ?? id}</strong> <code>{id}</code>
                  </span>
                  {area ? <TierBadge tier={area.tierInEffect} context="code" /> : <span className="muted">Not in the policy</span>}
                </li>
              );
            })}
          </ul>
        )}
        <p>
          Governing tier:{" "}
          {spec.tier === null ? (
            <span className="muted">none known</span>
          ) : (
            <>
              <TierBadge tier={spec.tier} context="code" />{" "}
              <span className="muted">the most restrictive tier in effect among these areas</span>
            </>
          )}
        </p>
      </section>

      <section>
        <h4>Open questions</h4>
        {spec.openQuestions.length === 0 ? (
          <p className="muted">None raised.</p>
        ) : (
          <ul>
            {spec.openQuestions.map((q, i) => (
              <li key={i}>{q}</li>
            ))}
          </ul>
        )}
      </section>

      <section>
        <h4>Out of scope</h4>
        {spec.outOfScope.length === 0 ? (
          <p className="muted">Nothing listed.</p>
        ) : (
          <ul>
            {spec.outOfScope.map((q, i) => (
              <li key={i}>{q}</li>
            ))}
          </ul>
        )}
      </section>

      <section>
        <h4>Memory it relied on</h4>
        {spec.memoryRefs.length === 0 ? (
          <p className="muted">No memory entries were cited.</p>
        ) : (
          <ul className="memory-refs">
            {spec.memoryRefs.map((ref, i) => (
              <li key={i}>
                <Link to={`/projects/${projectId}/memory/${ref.kind}/${ref.id}`}>{ref.id}</Link>{" "}
                <span className="muted">{KIND_LABEL[ref.kind]}</span>
                <div>{ref.why}</div>
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  );
}

export function isSpecPayload(payload: unknown): payload is SpecPayload {
  const p = payload as Partial<SpecPayload> | undefined;
  return (
    !!p &&
    typeof p.workItemId === "string" &&
    Array.isArray(p.acceptanceCriteria) &&
    Array.isArray(p.areaIds) &&
    Array.isArray(p.openQuestions) &&
    Array.isArray(p.outOfScope) &&
    Array.isArray(p.memoryRefs)
  );
}
