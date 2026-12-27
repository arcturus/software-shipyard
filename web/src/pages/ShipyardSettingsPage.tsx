import { Button, Group, Switch, Tabs, Textarea } from "@mantine/core";
import { useState, type FormEvent } from "react";
import { Link, useSearchParams } from "react-router-dom";
import type { EnabledSkill, InstalledSkill, ShipyardSettings, SkillRole } from "../../../src/core/types";
import { api } from "../api";
import { HostHelpers, SANDBOX_DOMAIN, parseDomains } from "../components/hosts";
import { ErrorNote, Loading, Note, PageHeader, Tag } from "../components/ui";
import { MAX_ALWAYS_SKILL_CHARS, skillRefNotes } from "../lib/model";
import { useAsync } from "../lib/useAsync";
import { SetupPanel } from "./SetupPage";

/** The settings page's tabs; each saves on its own. */
const SETTINGS_TABS = [
  { value: "setup", label: "Setup" },
  { value: "hosts", label: "Allowed hosts" },
  { value: "skills", label: "Skills" },
] as const;
type SettingsTab = (typeof SETTINGS_TABS)[number]["value"];

export function ShipyardSettingsPage() {
  const settings = useAsync(() => api.getShipyardSettings(), []);
  const [search, setSearch] = useSearchParams();
  const tabParam = search.get("tab");
  const tab: SettingsTab = SETTINGS_TABS.some((t) => t.value === tabParam) ? (tabParam as SettingsTab) : "setup";
  const setTab = (value: string) => setSearch({ tab: value }, { replace: true });

  return (
    <div className="page narrow">
      <PageHeader crumbs={[<Link to="/">Projects</Link>]} title="Shipyard settings" lead="Settings for the whole shipyard, which every project gets." />
      <Tabs value={tab} onChange={(value) => setTab(value ?? "setup")}>
        <Tabs.List mb="md">
          {SETTINGS_TABS.map((t) => (
            <Tabs.Tab key={t.value} value={t.value}>
              {t.label}
            </Tabs.Tab>
          ))}
        </Tabs.List>
        <Tabs.Panel value="setup">{tab === "setup" ? <SetupPanel /> : null}</Tabs.Panel>
        {tab !== "setup" && settings.error ? <ErrorNote error={settings.error} onRetry={() => void settings.reload()} /> : null}
        {tab !== "setup" && !settings.data && !settings.error ? <Loading what="Loading the settings" /> : null}
        <Tabs.Panel value="hosts">{settings.data ? <HostsForm saved={settings.data} onSaved={() => void settings.reload()} /> : null}</Tabs.Panel>
        <Tabs.Panel value="skills">{settings.data ? <SkillsForm saved={settings.data} onSaved={() => void settings.reload()} /> : null}</Tabs.Panel>
      </Tabs>
    </div>
  );
}

function HostsForm({ saved, onSaved }: { saved: ShipyardSettings; onSaved: () => void }) {
  const [text, setText] = useState(saved.allowedDomains.join("\n"));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<Error | undefined>(undefined);
  const [done, setDone] = useState(false);

  const list = parseDomains(text);
  const bad = list.filter((d) => !SANDBOX_DOMAIN.test(d));
  const changed = list.join("\n") !== saved.allowedDomains.join("\n");

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (bad.length || !changed) return;
    setBusy(true);
    setError(undefined);
    setDone(false);
    try {
      setText((await api.setShipyardHosts(list)).allowedDomains.join("\n"));
      setDone(true);
      onSaved();
    } catch (e) {
      setError(e instanceof Error ? e : new Error(String(e)));
    } finally {
      setBusy(false);
    }
  }

  return (
    <form onSubmit={submit}>
      <h2>Allowed hosts for every project</h2>
      <p className="field-hint">
        Every project's agents get these hosts, before the project's own: the sandboxed shell of build and revise agents,
        when a project turns it on, and the shaping agent's <code>fetch_url</code>, whether or not the shell is on. A
        project can add hosts on its own settings page, but it cannot remove these.
      </p>
      <Note tone="warn">
        <p>
          <strong>Every project's agents can reach these hosts, including the most private project's.</strong> List only
          hosts where agents hold no credentials and cannot upload anything. A project's own network, or a host that
          accepts uploads, belongs on that one project's list, never here.
        </p>
      </Note>
      <Textarea
        label="Hosts"
        description="One per line: an exact name such as registry.npmjs.org, or a leading wildcard such as *.npmjs.org, without a scheme, path or port."
        error={
          bad.length
            ? `Not a host name: ${bad.join(", ")}. Give names such as registry.npmjs.org or *.npmjs.org, without a scheme, path or port.`
            : undefined
        }
        rows={Math.max(3, list.length + 1)}
        value={text}
        onChange={(e) => {
          setText(e.target.value);
          setDone(false);
        }}
        placeholder="github.com"
        spellCheck={false}
      />
      <HostHelpers
        text={text}
        onChange={(next) => {
          setText(next);
          setDone(false);
        }}
      />
      {error ? <ErrorNote error={error} /> : null}
      {done ? <Note tone="ok">Saved. The next job of every project gets these hosts.</Note> : null}
      <Group mt="md">
        <Button type="submit" disabled={busy || !changed || bad.length > 0}>
          {busy ? "Saving…" : "Save hosts"}
        </Button>
      </Group>
    </form>
  );
}

/** The roles in the order of their switches, with their labels. */
const SKILL_ROLE_LABELS: [SkillRole, string][] = [
  ["shape", "Shaping"],
  ["build", "Building"],
  ["review", "Review"],
];

type SkillRow = InstalledSkill & { roles: SkillRole[]; always: boolean; missing: boolean };

const rowKey = (skill: { name: string; source: string }) => `${skill.source}\u0000${skill.name}`;

/** Installed skills first, in the order found, then enabled ones that are no longer installed. */
function skillRows(installed: InstalledSkill[], enabled: EnabledSkill[]): SkillRow[] {
  const byKey = new Map(enabled.map((skill) => [rowKey(skill), skill] as const));
  const rows: SkillRow[] = installed.map((skill) => {
    const on = byKey.get(rowKey(skill));
    return { ...skill, roles: on?.roles ?? [], always: on?.always === true, missing: false };
  });
  const found = new Set(installed.map(rowKey));
  for (const skill of enabled) {
    if (!found.has(rowKey(skill))) {
      rows.push({ name: skill.name, source: skill.source, description: "", size: 0, refs: [], roles: skill.roles, always: skill.always === true, missing: true });
    }
  }
  return rows;
}

/** The list as text that does not depend on its order. */
const comparable = (skills: EnabledSkill[]) =>
  JSON.stringify(skills.map((skill) => `${rowKey(skill)}\u0000${skill.roles.join(",")}\u0000${skill.always === true}`).sort());

const enabledOf = (rows: SkillRow[]): EnabledSkill[] =>
  rows
    .filter((row) => row.roles.length > 0)
    .map((row) => ({ name: row.name, source: row.source, roles: row.roles, ...(row.always ? { always: true } : {}) }));

function SkillsForm({ saved, onSaved }: { saved: ShipyardSettings; onSaved: () => void }) {
  const installed = useAsync(() => api.listInstalledSkills(), []);
  const [edited, setEdited] = useState<SkillRow[] | undefined>(undefined);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<Error | undefined>(undefined);
  const [done, setDone] = useState(false);

  const rows = edited ?? (installed.data ? skillRows(installed.data, saved.skills) : undefined);
  const next = rows ? enabledOf(rows) : saved.skills;
  const changed = comparable(next) !== comparable(saved.skills);
  // Two skills of one name cannot be given to the same role: both would be staged at skills/<name>.
  const clashes = SKILL_ROLE_LABELS.flatMap(([role, label]) => {
    const names = next.filter((skill) => skill.roles.includes(role)).map((skill) => skill.name);
    return [...new Set(names.filter((name, i) => names.indexOf(name) !== i))].map((name) => `${name} (${label.toLowerCase()})`);
  });
  // The always-loaded text each role's agents get, as installed now; a missing skill counts nothing (jobs skip it).
  const totals = SKILL_ROLE_LABELS.map(([role, label]) => ({
    role,
    label,
    total: (rows ?? []).filter((row) => row.always && row.roles.includes(role)).reduce((sum, row) => sum + row.size, 0),
  }));
  const over = totals.filter((one) => one.total > MAX_ALWAYS_SKILL_CHARS);

  function update(key: string, change: (row: SkillRow) => SkillRow | undefined) {
    if (!rows) return;
    setEdited(rows.flatMap((row) => (rowKey(row) === key ? (change(row) ?? []) : [row])));
    setDone(false);
  }

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (!changed || clashes.length || over.length) return;
    setBusy(true);
    setError(undefined);
    setDone(false);
    try {
      const settings = await api.setShipyardSkills(saved.allowedDomains, next);
      setEdited(installed.data ? skillRows(installed.data, settings.skills) : undefined);
      setDone(true);
      onSaved();
    } catch (e) {
      setError(e instanceof Error ? e : new Error(String(e)));
    } finally {
      setBusy(false);
    }
  }

  return (
    <form onSubmit={submit}>
      <h2>Skills</h2>
      <p className="field-hint">
        The Claude skills installed on this machine, in <code>~/.claude/skills</code> and in installed plugins. Turn a
        skill on for shaping, building (build and revise agents) or review, and every job of that kind, in every
        project, gets it. Only the skill's own folder is copied for each job; its plugin's hooks, commands and MCP
        servers are not. An agent is offered its skills and loads the ones that fit; a skill set to{" "}
        <em>always load</em> has its <code>SKILL.md</code> text put into the prompt of every job of its roles, up to{" "}
        {MAX_ALWAYS_SKILL_CHARS.toLocaleString()} characters per role.
      </p>
      <Note tone="warn">
        <p>
          <strong>Agents follow an enabled skill's instructions, and the skill is read live from this machine.</strong>{" "}
          Updating it changes what agents do with no review; each job records a hash of the skills it got. Shaping and
          review agents have no shell, so they cannot run a skill's scripts, and shell commands written into a skill's
          text are always refused.
        </p>
      </Note>
      {installed.error ? <ErrorNote error={installed.error} onRetry={() => void installed.reload()} /> : null}
      {!rows && !installed.error ? <Loading what="Looking for installed skills" /> : null}
      {rows && rows.length === 0 ? <p className="muted">No skills are installed on this machine.</p> : null}
      {rows && rows.length > 0 ? (
        <ul className="list">
          {rows.map((row) => {
            const key = rowKey(row);
            return (
              <li key={key}>
                <div>
                  <strong>{row.name}</strong> <span className="muted">from {row.source === "user" ? "your skills" : row.source}</span>
                  {row.missing ? (
                    <>
                      {" "}
                      <Tag tone="danger" title="Enabled, but no longer installed: jobs skip it.">
                        Missing
                      </Tag>
                    </>
                  ) : null}
                </div>
                {row.description ? <div className="muted">{row.description}</div> : null}
                {skillRefNotes(row, rows).map(({ ref, roles }) => (
                  <div key={ref} className="field-hint">
                    <code>{row.name}</code> points to <code>{ref}</code>, which is not enabled for{" "}
                    {roles.map((role) => SKILL_ROLE_LABELS.find(([r]) => r === role)![1].toLowerCase()).join(" or ")}.
                  </div>
                ))}
                <Group mt="xs" gap="lg">
                  {SKILL_ROLE_LABELS.map(([role, label]) => (
                    <Switch
                      key={role}
                      label={label}
                      aria-label={`${label}: ${row.name} from ${row.source}`}
                      checked={row.roles.includes(role)}
                      onChange={(e) => {
                        const on = e.currentTarget.checked;
                        update(key, (current) => ({
                          ...current,
                          roles: SKILL_ROLE_LABELS.map(([r]) => r).filter((r) => (r === role ? on : current.roles.includes(r))),
                        }));
                      }}
                    />
                  ))}
                  <Switch
                    label="Always load"
                    aria-label={`Always load: ${row.name} from ${row.source}`}
                    description={row.missing ? undefined : `${row.size.toLocaleString()} characters`}
                    disabled={row.roles.length === 0}
                    checked={row.always && row.roles.length > 0}
                    onChange={(e) => {
                      const on = e.currentTarget.checked;
                      update(key, (current) => ({ ...current, always: on }));
                    }}
                  />
                  {row.missing ? (
                    <Button variant="subtle" color="red" size="xs" onClick={() => update(key, () => undefined)}>
                      Remove
                    </Button>
                  ) : null}
                </Group>
              </li>
            );
          })}
        </ul>
      ) : null}
      {rows && rows.length > 0 ? (
        <p className="muted" aria-live="polite">
          Always loaded:{" "}
          {totals
            .map(({ label, total }) => `${label.toLowerCase()} ${total.toLocaleString()} of ${MAX_ALWAYS_SKILL_CHARS.toLocaleString()} characters`)
            .join("; ")}
          .
        </p>
      ) : null}
      {over.length ? (
        <span className="field-error" role="alert">
          The always-loaded text is over {MAX_ALWAYS_SKILL_CHARS.toLocaleString()} characters for{" "}
          {over.map(({ label, total }) => `${label.toLowerCase()} (${total.toLocaleString()})`).join(", ")}. Turn some of it to offered only.
        </span>
      ) : null}
      {clashes.length ? (
        <span className="field-error" role="alert">
          Two skills of the same name cannot be given to one role: {clashes.join(", ")}. Turn one of them off.
        </span>
      ) : null}
      {error ? <ErrorNote error={error} /> : null}
      {done ? <Note tone="ok">Saved. The next job of each kind gets these skills.</Note> : null}
      <Group mt="md">
        <Button type="submit" disabled={busy || !changed || clashes.length > 0 || over.length > 0}>
          {busy ? "Saving…" : "Save skills"}
        </Button>
      </Group>
    </form>
  );
}
