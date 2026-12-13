import { useMemo, useState } from "react";
import { Link } from "react-router-dom";
import type { Guide, GuidePayload, GuideRole, Project, ProjectGuides } from "../../../src/core/types";
import { api } from "../api";
import { GUIDE_ROLE_HELP, GUIDE_ROLES, guideCommitUrl, guideFileUrl, shortCommit } from "../lib/model";
import { useAsync } from "../lib/useAsync";
import { parseDiff } from "./change";
import { ErrorNote, Loading } from "./ui";

export const GUIDE_ROLE_LABEL: Record<GuideRole, string> = {
  build: "Build guide",
  review: "Review guide",
};

export function isGuidePayload(payload: unknown): payload is GuidePayload {
  if (typeof payload !== "object" || payload === null) return false;
  const p = payload as Partial<GuidePayload>;
  return (p.action === "add" || p.action === "update") && typeof p.guideId === "string" && typeof p.text === "string";
}

export function GuideRoleBadge({ role }: { role: GuideRole }) {
  return (
    <span className="badge kind" title={GUIDE_ROLE_HELP[role]}>
      {GUIDE_ROLE_LABEL[role]}
    </span>
  );
}

/** A commit of a guide's repository, shortened and linked to GitHub. */
export function GuideCommit({ repo, commit }: { repo: string; commit: string }) {
  return (
    <a href={guideCommitUrl(repo, commit)} target="_blank" rel="noreferrer noopener" title={commit}>
      <code>{shortCommit(commit)}</code>
    </a>
  );
}

/** Where a guide's text comes from: the file at its pinned commit. */
export function GuideSourceText({ repo, path, commit, licence }: { repo: string; path: string; commit: string; licence?: string }) {
  return (
    <span>
      <a href={guideFileUrl(repo, commit, path)} target="_blank" rel="noreferrer noopener">
        <code>{path}</code>
      </a>{" "}
      in <code>{repo}</code> at <GuideCommit repo={repo} commit={commit} />
      {" · "}
      {licence ? <>licence {licence}</> : <span className="muted">no licence found</span>}
    </span>
  );
}

/** The diff between two versions of a guide's text, as the core wrote it. */
export function GuideDiff({ diff }: { diff: string }) {
  const files = useMemo(() => parseDiff(diff), [diff]);
  const lines = files.flatMap((f) => f.lines);
  if (lines.length === 0) return <p className="note note-warn">The diff is empty.</p>;
  return (
    <div className="diff">
      <div className="diff-scroll">
        <table className="diff-table">
          <tbody>
            {lines.map((line, n) =>
              line.type === "hunk" || line.type === "meta" ? (
                <tr key={n} className={`diff-${line.type}`}>
                  <td colSpan={4}>{line.text}</td>
                </tr>
              ) : (
                <tr key={n} className={`diff-${line.type}`}>
                  <td className="diff-no">{line.oldNo ?? ""}</td>
                  <td className="diff-no">{line.newNo ?? ""}</td>
                  <td className="diff-sign" aria-label={line.type === "add" ? "added" : line.type === "del" ? "removed" : undefined}>
                    {line.type === "add" ? "+" : line.type === "del" ? "−" : ""}
                  </td>
                  <td className="diff-text">{line.text}</td>
                </tr>
              ),
            )}
          </tbody>
        </table>
      </div>
    </div>
  );
}

/**
 * The project's guides, per role and in order. Saved on its own, apart from the project form:
 * saving replaces the whole setting.
 */
export function ProjectGuidesSection({ project }: { project: Project }) {
  const all = useAsync(() => api.listGuides(), []);
  const [chosen, setChosen] = useState<Record<GuideRole, string[]>>({
    build: [...(project.guides?.build ?? [])],
    review: [...(project.guides?.review ?? [])],
  });
  const [saved, setSaved] = useState<Record<GuideRole, string[]>>(chosen);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<Error | undefined>(undefined);
  const [message, setMessage] = useState<string | undefined>(undefined);

  const changed = GUIDE_ROLES.some((role) => chosen[role].join("\n") !== saved[role].join("\n"));

  function move(role: GuideRole, index: number, by: -1 | 1) {
    const list = [...chosen[role]];
    const target = index + by;
    if (target < 0 || target >= list.length) return;
    [list[index], list[target]] = [list[target]!, list[index]!];
    setChosen({ ...chosen, [role]: list });
    setMessage(undefined);
  }

  async function save() {
    setBusy(true);
    setError(undefined);
    setMessage(undefined);
    const input: ProjectGuides = {};
    for (const role of GUIDE_ROLES) if (chosen[role].length > 0) input[role] = chosen[role];
    try {
      const updated = await api.setProjectGuides(project.id, input);
      const next = { build: [...(updated.guides?.build ?? [])], review: [...(updated.guides?.review ?? [])] };
      setChosen(next);
      setSaved(next);
      setMessage("Saved. Jobs started from now on use these guides.");
    } catch (e) {
      setError(e instanceof Error ? e : new Error(String(e)));
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="form guides-settings" aria-labelledby="project-guides">
      <fieldset>
        <legend id="project-guides">Guides</legend>
        <p className="field-hint">
          Guides are files from public GitHub repositories, pinned to a commit and accepted by you on the{" "}
          <Link to="/guides">Guides page</Link>. A build guide is added to the build and revise agents' instructions,
          a review guide to the review agent's, after the shipyard's own instructions, which always come first. Each
          job records the guides and commits it used. Saved here, on its own: the Save changes button above does not
          save guides.
        </p>
        {all.error ? <ErrorNote error={all.error} onRetry={() => void all.reload()} /> : null}
        {!all.data && !all.error ? <Loading what="Loading the guides" /> : null}
        {all.data
          ? GUIDE_ROLES.map((role) => {
              const byId = new Map(all.data!.guides.map((g) => [g.id, g] as const));
              const available = all.data!.guides.filter((g) => g.role === role && !chosen[role].includes(g.id));
              return (
                <div key={role} className="field">
                  <span className="field-label">{GUIDE_ROLE_LABEL[role]}s</span>
                  <span className="field-hint">{GUIDE_ROLE_HELP[role]} In this order.</span>
                  {chosen[role].length === 0 ? <p className="muted">None.</p> : null}
                  <ol>
                    {chosen[role].map((id, i) => (
                      <li key={id}>
                        <GuideName guide={byId.get(id)} id={id} />{" "}
                        <button type="button" className="link-button" onClick={() => move(role, i, -1)} disabled={i === 0}>
                          Up
                        </button>{" "}
                        <button
                          type="button"
                          className="link-button"
                          onClick={() => move(role, i, 1)}
                          disabled={i === chosen[role].length - 1}
                        >
                          Down
                        </button>{" "}
                        <button
                          type="button"
                          className="link-button"
                          onClick={() => {
                            setChosen({ ...chosen, [role]: chosen[role].filter((x) => x !== id) });
                            setMessage(undefined);
                          }}
                        >
                          Turn off
                        </button>
                      </li>
                    ))}
                  </ol>
                  {available.length > 0 ? (
                    <select
                      aria-label={`Turn on a ${role} guide`}
                      value=""
                      onChange={(e) => {
                        if (!e.target.value) return;
                        setChosen({ ...chosen, [role]: [...chosen[role], e.target.value] });
                        setMessage(undefined);
                      }}
                    >
                      <option value="">Turn on a {role} guide…</option>
                      {available.map((g) => (
                        <option key={g.id} value={g.id}>
                          {g.title} ({g.id})
                        </option>
                      ))}
                    </select>
                  ) : all.data!.guides.every((g) => g.role !== role) ? (
                    <p className="field-hint">
                      The yard has no {role} guides yet. Add one on the <Link to="/guides">Guides page</Link>.
                    </p>
                  ) : null}
                </div>
              );
            })
          : null}
        {error ? <ErrorNote error={error} /> : null}
        {message ? (
          <p className="note note-info" role="status">
            {message}
          </p>
        ) : null}
        <div className="form-actions">
          <button type="button" className="button" onClick={() => void save()} disabled={busy || !changed || !all.data}>
            {busy ? "Saving…" : "Save guides"}
          </button>
        </div>
      </fieldset>
    </section>
  );
}

function GuideName({ guide, id }: { guide: Guide | undefined; id: string }) {
  if (!guide) {
    return (
      <span>
        <code>{id}</code> <span className="muted">(no longer in the yard)</span>
      </span>
    );
  }
  return (
    <span>
      {guide.title} <span className="muted">· </span>
      <GuideCommit repo={guide.repo} commit={guide.commit} />
    </span>
  );
}
