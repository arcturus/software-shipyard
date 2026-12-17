import { Button, Group, Select, TextInput } from "@mantine/core";
import { useEffect, useState, type FormEvent } from "react";
import { Link, useParams, useSearchParams } from "react-router-dom";
import type { MemoryEntry, MemoryKind } from "../../../src/core/types";
import { api } from "../api";
import { Empty, ErrorNote, Loading, PageHeader, Tag } from "../components/ui";
import { ACCEPTANCE_LABEL, KIND_HELP, KIND_PLURAL, MEMORY_KINDS, formatDate, isMemoryKind } from "../lib/model";
import { useAsync } from "../lib/useAsync";

/** The "all" choice of a filter. Not a valid kind or area id, so it never collides with one. */
const ANY = "*";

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
        crumbs={[<Link to="/">Projects</Link>, <Link to={`/projects/${projectId}`}>{projectName}</Link>]}
        title="Collective memory"
        lead="What the team knows about this project and why it is the way it is. Each entry says when it was true and how it was accepted."
      />

      <Group className="filters" role="group" aria-label="Filters" align="flex-end">
        <Select
          label="Kind"
          value={kind || ANY}
          onChange={(value) => setParam("kind", !value || value === ANY ? "" : value)}
          data={[{ value: ANY, label: "All kinds" }, ...MEMORY_KINDS.map((k) => ({ value: k, label: KIND_PLURAL[k] }))]}
          allowDeselect={false}
          w={200}
        />
        <Select
          label="Code area"
          value={areaId || ANY}
          onChange={(value) => setParam("area", !value || value === ANY ? "" : value)}
          data={[
            { value: ANY, label: "All areas" },
            ...areas.map((a) => ({ value: a.id, label: a.name })),
            ...(areaId && !areas.some((a) => a.id === areaId) ? [{ value: areaId, label: areaId }] : []),
          ]}
          allowDeselect={false}
          w={220}
        />
        <form onSubmit={submitSearch} className="search" role="search">
          <TextInput
            type="search"
            label="Search"
            value={draft}
            onChange={(e) => setDraft(e.currentTarget.value)}
            placeholder="Words in a title or text"
            w={260}
          />
          <Button variant="default" type="submit">
            Search
          </Button>
        </form>
        {entries.data ? (
          <span className="filters-count muted">
            {entries.data.length} {entries.data.length === 1 ? "entry" : "entries"}
          </span>
        ) : null}
      </Group>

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
                  {entry.acceptance.mode === "auto" ? <Tag tone="warn">{ACCEPTANCE_LABEL.auto}</Tag> : null}
                </span>
              </li>
            ))}
          </ul>
        </section>
      ))}
    </div>
  );
}
