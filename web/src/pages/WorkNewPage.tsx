import { useState, type FormEvent } from "react";
import { Link, useNavigate, useParams } from "react-router-dom";
import { api } from "../api";
import { ErrorNote, Field, Markdown, PageHeader } from "../components/ui";
import { useAsync } from "../lib/useAsync";

/** Add a work item by hand. GitHub issues are one source of work, not the only one. */
export function WorkNewPage() {
  const { projectId = "" } = useParams();
  const navigate = useNavigate();
  const detail = useAsync(() => api.getProject(projectId), [projectId]);
  const [title, setTitle] = useState("");
  const [intent, setIntent] = useState("");
  const [submitted, setSubmitted] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<Error | undefined>(undefined);

  const titleError = title.trim() ? undefined : "A title is needed.";
  const intentError = intent.trim() ? undefined : "Say what is wanted, even in a sentence.";
  const valid = !titleError && !intentError;

  async function submit(event: FormEvent) {
    event.preventDefault();
    setSubmitted(true);
    if (!valid) return;
    setBusy(true);
    setError(undefined);
    try {
      const item = await api.createWorkItem(projectId, { title: title.trim(), intent: intent.trim() });
      navigate(`/projects/${projectId}/work/${item.id}`);
    } catch (e) {
      setError(e instanceof Error ? e : new Error(String(e)));
      setBusy(false);
    }
  }

  const projectName = detail.data?.project.name ?? projectId;

  return (
    <div className="page narrow">
      <PageHeader
        crumbs={
          <>
            <Link to="/projects">Projects</Link> / <Link to={`/projects/${projectId}`}>{projectName}</Link> /{" "}
            <Link to={`/work?project=${projectId}`}>Work</Link>
          </>
        }
        title="Add a work item"
        lead="State what you want and why. Shape turns it into a spec with acceptance criteria, which waits for your review before anything is built."
      />
      {detail.error ? <ErrorNote error={detail.error} onRetry={() => void detail.reload()} /> : null}
      <form onSubmit={submit} className="form" noValidate>
        <fieldset>
          <legend>Intent</legend>
          <Field label="Title" error={submitted ? titleError : undefined}>
            <input type="text" value={title} onChange={(e) => setTitle(e.target.value)} autoFocus />
          </Field>
          <Field
            label="What is wanted"
            hint="Markdown. The outcome you want and why it matters; how to build it is for the spec."
            error={submitted ? intentError : undefined}
          >
            <textarea rows={8} value={intent} onChange={(e) => setIntent(e.target.value)} />
          </Field>
          {intent.trim() ? (
            <div>
              <span className="field-label">Preview</span>
              <div className="body-box">
                <Markdown text={intent} />
              </div>
            </div>
          ) : null}
        </fieldset>
        {error ? <ErrorNote error={error} /> : null}
        <div className="form-actions">
          <button type="submit" className="button primary" disabled={busy}>
            {busy ? "Adding…" : "Add work item"}
          </button>
          <Link to={`/projects/${projectId}`}>Cancel</Link>
        </div>
      </form>
    </div>
  );
}
