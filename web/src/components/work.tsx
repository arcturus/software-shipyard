import { useState, type FormEvent } from "react";
import { Link } from "react-router-dom";
import type {
  CodeArea,
  QueueItem,
  SpecAssumptionRecord,
  SpecPayload,
  SpecQuestion,
  WorkItem,
  WorkStatus,
} from "../../../src/core/types";
import { api } from "../api";
import {
  KIND_LABEL,
  QUESTION_STATE_LABEL,
  WORK_PATH,
  WORK_STATUS_HELP,
  WORK_STATUS_LABEL,
  formatDate,
  formatDateTime,
  specAssumptionsOf,
  specQuestionsOf,
} from "../lib/model";
import { OverLimitMark, overrunsOf } from "./change";
import { ActorText, ErrorNote, TierBadge } from "./ui";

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
 * The work item's position on the path from new to done. A dropped item shows
 * the path greyed out with a note.
 */
export function WorkPath({ status }: { status: WorkStatus }) {
  const index = WORK_PATH.indexOf(status);
  const position = status === "dropped" ? -1 : index;
  return (
    <div className="work-path-wrap">
      <ol className={status === "dropped" ? "work-path dropped" : "work-path"} aria-label="Progress">
        {WORK_PATH.map((step, i) => {
          // "Done" is the end of the path, so reaching it completes it rather than making it the current step.
          const state = position === i && step !== "done" ? "current" : position >= i ? "done" : "todo";
          return (
            <li key={step} className={state} aria-current={position === i ? "step" : undefined}>
              <span className="work-path-dot" aria-hidden="true">
                {state === "done" ? "✓" : i + 1}
              </span>
              <span className="work-path-label">{WORK_STATUS_LABEL[step]}</span>
            </li>
          );
        })}
      </ol>
      <p className="muted work-path-help">{WORK_STATUS_HELP[status]}</p>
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
  hideQuestions = false,
  questions,
  hideAssumptions = false,
  assumptionRecords,
}: {
  projectId: string;
  spec: SpecPayload;
  areas: CodeArea[] | undefined;
  /** When the caller shows its own (editable) list of criteria. */
  hideCriteria?: boolean;
  /** When the caller shows the open questions itself, with their state. */
  hideQuestions?: boolean;
  /** The owner's answers an accepted spec was given with, if any. Shown read-only. */
  questions?: SpecQuestion[];
  /** When the caller shows the assumptions itself, with their state. */
  hideAssumptions?: boolean;
  /** The assumptions as the owner left them on an accepted spec, if any were replaced. Shown read-only. */
  assumptionRecords?: SpecAssumptionRecord[];
}) {
  const byId = new Map((areas ?? []).map((a) => [a.id, a]));
  const overruns = overrunsOf(spec);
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
                <li key={i}>
                  {c} <OverLimitMark overruns={overruns} field={`acceptanceCriteria[${i}]`} />
                </li>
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

      {hideQuestions ? null : (
        <section>
          <h4>Open questions</h4>
          {spec.openQuestions.length === 0 ? (
            <p className="muted">None raised.</p>
          ) : questions && questions.some((q) => q.state !== "open") ? (
            <>
              <p className="muted">
                As you left them when the spec was accepted. The builder and the reviewer were given each answer as
                binding direction; a discarded question was left out of their concern.
              </p>
              <SpecQuestionList questions={specQuestionsOf(spec.openQuestions, questions)} />
            </>
          ) : (
            <ul>
              {spec.openQuestions.map((q, i) => (
                <li key={i}>{q}</li>
              ))}
            </ul>
          )}
        </section>
      )}

      {hideAssumptions || !spec.assumptions || spec.assumptions.length === 0 ? null : (
        <section>
          <h4>Assumptions</h4>
          <p className="muted">
            Open points the shaping agent settled itself, not your word. The builder follows each as direction, and the
            reviewer holds the change to it; one you replaced was given as your answer.
          </p>
          <SpecAssumptionList assumptions={specAssumptionsOf(spec.assumptions, assumptionRecords)} />
        </section>
      )}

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
                <div>
                  {ref.why} <OverLimitMark overruns={overruns} field={`memoryRefs[${i}].why`} />
                </div>
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  );
}

function QuestionStateBadge({ state }: { state: SpecQuestion["state"] }) {
  const tone = state === "answered" ? "status-accepted" : state === "discarded" ? "kind" : "status-pending";
  return <span className={`badge status ${tone}`}>{QUESTION_STATE_LABEL[state]}</span>;
}

/** What the owner said about one question, and who settled it when. */
function QuestionOutcome({ question }: { question: SpecQuestion }) {
  return (
    <>
      {question.state === "answered" ? (
        <p className="question-answer">
          <strong>Answer:</strong> {question.answer}
        </p>
      ) : question.state === "discarded" ? (
        <p className="question-answer muted">
          Needs no answer{question.reason ? <>: {question.reason}</> : "."}
        </p>
      ) : null}
      {question.settledBy && question.settledAt ? (
        <p className="muted question-by">
          {question.state === "open" ? "Reopened" : question.state === "answered" ? "Answered" : "Discarded"} by{" "}
          <ActorText actor={question.settledBy} />, {formatDateTime(question.settledAt)}
        </p>
      ) : null}
    </>
  );
}

/** A spec's open questions with their final state, read-only. */
export function SpecQuestionList({ questions }: { questions: SpecQuestion[] }) {
  return (
    <ol className="spec-questions">
      {questions.map((question, i) => (
        <li key={i}>
          <div className="question-head">
            <span>{question.text}</span> <QuestionStateBadge state={question.state} />
          </div>
          <QuestionOutcome question={question} />
        </li>
      ))}
    </ol>
  );
}

/**
 * The open questions of a spec in review. While the spec is pending and `editable`, the owner can
 * answer, discard, change or reopen each one; otherwise they are shown with their final state.
 */
export function SpecQuestions({
  item,
  spec,
  editable,
  onChanged,
}: {
  item: QueueItem;
  spec: SpecPayload;
  editable: boolean;
  onChanged: (item: QueueItem) => void;
}) {
  const questions = specQuestionsOf(spec.openQuestions, item.questions);
  const open = questions.filter((q) => q.state === "open").length;
  return (
    <section className="panel">
      <h3>Open questions</h3>
      {questions.length === 0 ? (
        <p className="muted">The agent raised none.</p>
      ) : editable ? (
        <>
          <p>
            {open === 0
              ? `All ${questions.length} questions are settled.`
              : `${open} of ${questions.length} question${questions.length === 1 ? "" : "s"} still open.`}{" "}
            <span className="muted">
              Answer a question, or discard it if it needs no answer. The spec's text and its questions stay as they
              are; you can change or reopen an answer until the spec is decided.
            </span>
          </p>
          <ol className="spec-questions">
            {questions.map((question, i) => (
              <li key={`${i}-${question.state}-${question.settledAt ?? ""}`}>
                <div className="question-head">
                  <span>{question.text}</span> <QuestionStateBadge state={question.state} />
                </div>
                <QuestionOutcome question={question} />
                <QuestionControls item={item} index={i} question={question} onChanged={onChanged} />
              </li>
            ))}
          </ol>
        </>
      ) : (
        <>
          {item.status !== "pending" ? <p className="muted">Fixed when the spec was {item.status}.</p> : null}
          <SpecQuestionList questions={questions} />
        </>
      )}
    </section>
  );
}

function QuestionControls({
  item,
  index,
  question,
  onChanged,
}: {
  item: QueueItem;
  index: number;
  question: SpecQuestion;
  onChanged: (item: QueueItem) => void;
}) {
  const [mode, setMode] = useState<"idle" | "answer" | "discard">("idle");
  const [answer, setAnswer] = useState(question.answer ?? "");
  const [reason, setReason] = useState(question.reason ?? "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<Error | undefined>(undefined);

  async function settle(input: Parameters<typeof api.settleQuestion>[3]) {
    setBusy(true);
    setError(undefined);
    try {
      const updated = await api.settleQuestion(item.projectId, item.id, index, input);
      setMode("idle");
      setBusy(false);
      onChanged(updated);
    } catch (e) {
      setError(e instanceof Error ? e : new Error(String(e)));
      setBusy(false);
    }
  }

  function submitAnswer(event: FormEvent) {
    event.preventDefault();
    if (!answer.trim()) return;
    void settle({ state: "answered", answer: answer.trim() });
  }

  function submitDiscard(event: FormEvent) {
    event.preventDefault();
    void settle(reason.trim() ? { state: "discarded", reason: reason.trim() } : { state: "discarded" });
  }

  return (
    <div className="question-controls">
      {mode === "answer" ? (
        <form className="plain" onSubmit={submitAnswer}>
          <label className="field">
            <span className="field-label">Your answer</span>
            <textarea rows={2} value={answer} onChange={(e) => setAnswer(e.target.value)} />
          </label>
          <button type="submit" className="button primary" disabled={busy || !answer.trim()}>
            {busy ? "Saving…" : "Save the answer"}
          </button>{" "}
          <button type="button" className="link-button" onClick={() => setMode("idle")} disabled={busy}>
            Cancel
          </button>
        </form>
      ) : mode === "discard" ? (
        <form className="plain" onSubmit={submitDiscard}>
          <label className="field">
            <span className="field-label">Why it needs no answer (optional)</span>
            <input type="text" value={reason} onChange={(e) => setReason(e.target.value)} />
          </label>
          <button type="submit" className="button" disabled={busy}>
            {busy ? "Saving…" : "Discard the question"}
          </button>{" "}
          <button type="button" className="link-button" onClick={() => setMode("idle")} disabled={busy}>
            Cancel
          </button>
        </form>
      ) : (
        <div className="question-buttons">
          <button type="button" className="button" onClick={() => setMode("answer")} disabled={busy}>
            {question.state === "answered" ? "Change the answer" : "Answer"}
          </button>{" "}
          {question.state !== "discarded" ? (
            <button type="button" className="button" onClick={() => setMode("discard")} disabled={busy}>
              Discard
            </button>
          ) : null}{" "}
          {question.state !== "open" ? (
            <button type="button" className="link-button" onClick={() => void settle({ state: "open" })} disabled={busy}>
              {busy ? "Reopening…" : "Reopen"}
            </button>
          ) : null}
        </div>
      )}
      {error ? <ErrorNote error={error} /> : null}
    </div>
  );
}

/** One assumption: the question, what the agent assumed and why, or the owner's answer that replaced it. */
function AssumptionBody({ entry }: { entry: SpecAssumptionRecord }) {
  return (
    <>
      <div className="question-head">
        <span>{entry.question}</span>{" "}
        <span className={`badge status ${entry.state === "replaced" ? "status-accepted" : "kind"}`}>
          {entry.state === "replaced" ? "Replaced by you" : "Agent's assumption"}
        </span>
      </div>
      <p className={entry.state === "replaced" ? "question-answer muted" : "question-answer"}>
        <strong>Assumed:</strong> {entry.assumption} <span className="muted">({entry.reason})</span>
      </p>
      {entry.state === "replaced" ? (
        <p className="question-answer">
          <strong>Your answer:</strong> {entry.answer}
        </p>
      ) : null}
      {entry.settledBy && entry.settledAt ? (
        <p className="muted question-by">
          {entry.state === "replaced" ? "Replaced" : "Put back"} by <ActorText actor={entry.settledBy} />,{" "}
          {formatDateTime(entry.settledAt)}
        </p>
      ) : null}
    </>
  );
}

/** A spec's assumptions with their state, read-only. */
export function SpecAssumptionList({ assumptions }: { assumptions: SpecAssumptionRecord[] }) {
  return (
    <ol className="spec-questions">
      {assumptions.map((entry, i) => (
        <li key={i}>
          <AssumptionBody entry={entry} />
        </li>
      ))}
    </ol>
  );
}

/**
 * The assumptions of a spec in review, apart from its open questions. While the spec is pending and
 * `editable`, the owner can replace each with their own answer, or put the agent's assumption back.
 * Renders nothing when the spec has none.
 */
export function SpecAssumptions({
  item,
  spec,
  editable,
  onChanged,
}: {
  item: QueueItem;
  spec: SpecPayload;
  editable: boolean;
  onChanged: (item: QueueItem) => void;
}) {
  const assumptions = specAssumptionsOf(spec.assumptions, item.assumptionRecords);
  if (assumptions.length === 0) return null;
  const replaced = assumptions.filter((entry) => entry.state === "replaced").length;
  return (
    <section className="panel">
      <h3>Assumptions</h3>
      <p>
        The shaping agent settled {assumptions.length} open point{assumptions.length === 1 ? "" : "s"} itself
        {replaced > 0 ? `; you replaced ${replaced}` : ""}.{" "}
        <span className="muted">
          These are the agent's assumptions, not your word. The builder follows each as direction and the reviewer holds
          the change to it. {editable ? "Replace one with your own answer, or leave it." : ""}
        </span>
      </p>
      {editable ? (
        <ol className="spec-questions">
          {assumptions.map((entry, i) => (
            <li key={`${i}-${entry.state}-${entry.settledAt ?? ""}`}>
              <AssumptionBody entry={entry} />
              <AssumptionControls item={item} index={i} entry={entry} onChanged={onChanged} />
            </li>
          ))}
        </ol>
      ) : (
        <>
          {item.status !== "pending" ? <p className="muted">Fixed when the spec was {item.status}.</p> : null}
          <SpecAssumptionList assumptions={assumptions} />
        </>
      )}
    </section>
  );
}

function AssumptionControls({
  item,
  index,
  entry,
  onChanged,
}: {
  item: QueueItem;
  index: number;
  entry: SpecAssumptionRecord;
  onChanged: (item: QueueItem) => void;
}) {
  const [replacing, setReplacing] = useState(false);
  const [answer, setAnswer] = useState(entry.answer ?? "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<Error | undefined>(undefined);

  async function settle(input: Parameters<typeof api.settleAssumption>[3]) {
    setBusy(true);
    setError(undefined);
    try {
      const updated = await api.settleAssumption(item.projectId, item.id, index, input);
      setReplacing(false);
      setBusy(false);
      onChanged(updated);
    } catch (e) {
      setError(e instanceof Error ? e : new Error(String(e)));
      setBusy(false);
    }
  }

  function submit(event: FormEvent) {
    event.preventDefault();
    if (!answer.trim()) return;
    void settle({ state: "replaced", answer: answer.trim() });
  }

  return (
    <div className="question-controls">
      {replacing ? (
        <form className="plain" onSubmit={submit}>
          <label className="field">
            <span className="field-label">Your answer, in place of the assumption</span>
            <textarea rows={2} value={answer} onChange={(e) => setAnswer(e.target.value)} />
          </label>
          <button type="submit" className="button primary" disabled={busy || !answer.trim()}>
            {busy ? "Saving…" : "Replace the assumption"}
          </button>{" "}
          <button type="button" className="link-button" onClick={() => setReplacing(false)} disabled={busy}>
            Cancel
          </button>
        </form>
      ) : (
        <div className="question-buttons">
          <button type="button" className="button" onClick={() => setReplacing(true)} disabled={busy}>
            {entry.state === "replaced" ? "Change the answer" : "Replace"}
          </button>{" "}
          {entry.state === "replaced" ? (
            <button type="button" className="link-button" onClick={() => void settle({ state: "kept" })} disabled={busy}>
              {busy ? "Putting back…" : "Put the assumption back"}
            </button>
          ) : null}
        </div>
      )}
      {error ? <ErrorNote error={error} /> : null}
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
