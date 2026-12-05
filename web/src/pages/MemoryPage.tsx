import { useEffect, useState, type FormEvent } from "react";
import { Link, useParams, useSearchParams } from "react-router-dom";
import type { MemoryEntry, MemoryKind } from "../../../src/core/types";
import { api } from "../api";
import { Empty, ErrorNote, Loading, PageHeader } from "../components/ui";
import { ACCEPTANCE_LABEL, KIND_HELP, KIND_PLURAL, MEMORY_KINDS, formatDate, isMemoryKind } from "../lib/model";
import { useAsync } from "../lib/useAsync";

export function MemoryPage() {
  const { projectId = "" } = useParams();
  const [search, setSearch] = useSearchParams();
  const kindParam = search.get("kind") ?? "";
  const kind: MemoryKind | "" = isMemoryKind(kindParam) ? kindParam : "";
  const areaId = search.get("area") ?? "";
  const q = search.get("q") ?? "";
  const [draft, setDraft] = useState(q);
  useEffect(() => setDraft(q), [q]);

  const detail = useAsync(() => api.getProject(projectId), [projectId]);
  const entries = useAsync(
    () => api.listMemory(projectId, { kind: kind || undefined, areaId: areaId || undefined, q: q || undefined }),
    [projectId, kind, areaId, q],
  );

  function setParam(key: string, value: string) {
    const next = new URLSearchParams(search);
    if (value) next.set(key, value);
    else next.delete(key);
    setSearch(next, { replace: true });
  }

  function submitSearch(event: FormEvent) {
    event.preventDefault();
    setParam("q", draft.trim());
  }

  const projectName = detail.data?.project.name ?? projectId;
  const areas = detail.data?.policy.codeAreas ?? [];
  const areaName = (id: string) => areas.find((a) => a.id === id)?.name ?? id;
  const filtered = kind !== "" || areaId !== "" || q !== "";

  const groups: { kind: MemoryKind; entries: MemoryEntry[] }[] = MEMORY_KINDS.map((k) => ({
    kind: k,
    entries: (entries.data ?? []).filter((e) => e.kind === k),
  })).filter((g) => g.entries.length > 0);

  return (
    <div className="page">
      <PageHeader
        crumbs={
          <>
            <Link to="/projects">Projects</Link> / <Link to={`/projects/${projectId}`}>{projectName}</Link>
          </>
        }
        title="Collective memory"
        lead="What the team knows about this project and why it is the way it is. Each entry says when it was true and how it was accepted."
      />

      <div className="filters">
        <label>
          <span>Kind</span>
          <select value={kind} onChange={(e) => setParam("kind", e.target.value)}>
            <option value="">All kinds</option>
            {MEMORY_KINDS.map((k) => (
              <option key={k} value={k}>
                {KIND_PLURAL[k]}
              </option>
            ))}
          </select>
        </label>
        <label>
          <span>Code area</span>
          <select value={areaId} onChange={(e) => setParam("area", e.target.value)}>
            <option value="">All areas</option>
            {areas.map((a) => (
              <option key={a.id} value={a.id}>
                {a.name}
              </option>
            ))}
            {areaId && !areas.some((a) => a.id === areaId) ? <option value={areaId}>{areaId}</option> : null}
          </select>
        </label>
        <form onSubmit={submitSearch} className="search" role="search">
          <label>
            <span>Search</span>
            <input
              type="search"
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
              placeholder="Words in a title or text"
            />
          </label>
          <button type="submit" className="button">
            Search
          </button>
        </form>
        {entries.data ? (
          <span className="filters-count muted">
            {entries.data.length} {entries.data.length === 1 ? "entry" : "entries"}
          </span>
        ) : null}
      </div>

      {entries.error ? <ErrorNote error={entries.error} onRetry={() => void entries.reload()} /> : null}
      {entries.loading && !entries.data ? <Loading what="Loading memory" /> : null}

      {entries.data && entries.data.length === 0 ? (
        filtered ? (
          <Empty title="No entries match">
            <p>
              <Link to={`/projects/${projectId}/memory`}>Show all entries</Link>
            </p>
          </Empty>
        ) : (
          <Empty title="No memory yet">
            <p>
              Entries appear when you accept items in the review queue. A Relearn map pass, started from the
              project page, proposes the first ones.
            </p>
            <p>
              <Link to={`/projects/${projectId}`}>Go to the project</Link>
            </p>
          </Empty>
        )
      ) : null}

      {groups.map((group) => (
        <section className="section" key={group.kind}>
          <h2>
            {KIND_PLURAL[group.kind]} <span className="muted count-inline">{group.entries.length}</span>
          </h2>
          <p className="section-lead">{KIND_HELP[group.kind]}</p>
          <ul className="entry-list">
            {group.entries.map((entry) => (
              <li key={entry.id}>
                <Link className="entry-title" to={`/projects/${projectId}/memory/${entry.kind}/${entry.id}`}>
                  {entry.title}
                </Link>
                <span className="entry-meta">
                  {entry.areaId ? <span>{areaName(entry.areaId)}</span> : null}
                  <span>True as of {formatDate(entry.anchor.date)}</span>
                  {entry.acceptance.mode === "auto" ? (
                    <span className="badge unreviewed">{ACCEPTANCE_LABEL.auto}</span>
                  ) : null}
                </span>
              </li>
            ))}
          </ul>
        </section>
      ))}
    </div>
  );
}
