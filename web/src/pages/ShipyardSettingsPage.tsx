import { Button, Group, Textarea } from "@mantine/core";
import { useState, type FormEvent } from "react";
import { Link } from "react-router-dom";
import type { ShipyardSettings } from "../../../src/core/types";
import { api } from "../api";
import { HostHelpers, SANDBOX_DOMAIN, parseDomains } from "../components/hosts";
import { ErrorNote, Loading, Note, PageHeader } from "../components/ui";
import { useAsync } from "../lib/useAsync";

export function ShipyardSettingsPage() {
  const settings = useAsync(() => api.getShipyardSettings(), []);

  return (
    <div className="page narrow">
      <PageHeader crumbs={[<Link to="/">Projects</Link>]} title="Shipyard settings" lead="Settings for the whole shipyard, which every project gets." />
      {settings.error ? <ErrorNote error={settings.error} onRetry={() => void settings.reload()} /> : null}
      {!settings.data && !settings.error ? <Loading what="Loading the settings" /> : null}
      {settings.data ? <HostsForm saved={settings.data} onSaved={() => void settings.reload()} /> : null}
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
