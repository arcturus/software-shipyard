import { Button, FileButton, Fieldset, PasswordInput, TextInput } from "@mantine/core";
import { useRef, useState, type FormEvent } from "react";
import type { Project } from "../../../src/core/types";
import { api } from "../api";
import { NAME, parseEnvFile, SECRET_LIMITS } from "../lib/envfile";
import { formatDateTime } from "../lib/model";
import { useAsync } from "../lib/useAsync";
import { ErrorNote, Loading, Note } from "./ui";

/** The warning the owner reads next to the form. */
export const SECRETS_WARNING = "Use test accounts and keys with a spending limit. Agents can use these values in the commands they run.";

/**
 * A project's secrets: names and the date each was last set, never a value. Saves on its own.
 * With the project's sandbox off it only says that secrets need it.
 */
export function ProjectSecretsSection({ project }: { project: Project }) {
  const sandboxOn = project.sandbox?.enabled === true;
  const list = useAsync(() => api.listSecrets(project.id), [project.id]);
  const [name, setName] = useState("");
  const [value, setValue] = useState("");
  /** The name whose value is being replaced, if any. */
  const [replacing, setReplacing] = useState<string | undefined>(undefined);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<Error | undefined>(undefined);
  const [message, setMessage] = useState<string | undefined>(undefined);
  /** Why the last env file was not imported: line numbers and reasons, never a value. */
  const [problems, setProblems] = useState<string[]>([]);
  const resetFile = useRef<() => void>(null);

  const secrets = list.data ?? [];
  const nameError = name && !NAME.test(name) ? "Capital letters, digits and underscores, not starting with a digit." : undefined;
  const valueError =
    value && (value.length < SECRET_LIMITS.minValue || value.length > SECRET_LIMITS.maxValue)
      ? `${SECRET_LIMITS.minValue} to ${SECRET_LIMITS.maxValue} characters.`
      : undefined;

  async function run(action: () => Promise<unknown>, done: string) {
    setBusy(true);
    setError(undefined);
    setMessage(undefined);
    setProblems([]);
    try {
      await action();
      setMessage(done);
      setName("");
      setValue("");
      setReplacing(undefined);
      await list.reload();
    } catch (e) {
      setError(e instanceof Error ? e : new Error(String(e)));
    } finally {
      setBusy(false);
    }
  }

  function save(event: FormEvent) {
    event.preventDefault();
    const target = replacing ?? name;
    if (!target || nameError || !value || valueError) return;
    void run(
      () => api.setSecret(project.id, target, value, replacing !== undefined),
      replacing ? `Replaced the value of ${target}.` : `Added ${target}.`,
    );
  }

  /** Adds each new secret in the file in turn, through the same route as the form. Names already set are skipped. */
  async function importFile(file: File | null) {
    resetFile.current?.();
    if (!file) return;
    setBusy(true);
    setError(undefined);
    setMessage(undefined);
    setProblems([]);
    const added: string[] = [];
    try {
      const parsed = parseEnvFile(await file.text());
      const existing = new Set(secrets.map((secret) => secret.name));
      const fresh = parsed.entries.filter((entry) => !existing.has(entry.name));
      const skipped = parsed.entries.filter((entry) => existing.has(entry.name)).map((entry) => entry.name);
      const found = parsed.problems.map((problem) => `Line ${problem.line}: ${problem.reason}`);
      if (secrets.length + fresh.length > SECRET_LIMITS.perProject) {
        found.push(
          `The file would bring the project to ${secrets.length + fresh.length} secrets. A project can have at most ${SECRET_LIMITS.perProject}.`,
        );
      }
      if (found.length) return setProblems(found);
      if (!fresh.length && !skipped.length) return setMessage("The file holds no secrets.");
      for (const entry of fresh) {
        await api.setSecret(project.id, entry.name, entry.value, false);
        added.push(entry.name);
      }
      setMessage(
        [added.length ? `Added ${added.join(", ")}.` : "", skipped.length ? `Skipped ${skipped.join(", ")}, already set.` : ""]
          .filter(Boolean)
          .join(" "),
      );
    } catch (e) {
      const reason = e instanceof Error ? e.message : String(e);
      setError(new Error(`${reason} Saved before this: ${added.length ? added.join(", ") : "none"}.`));
    } finally {
      if (added.length) await list.reload();
      setBusy(false);
    }
  }

  return (
    <section className="form" aria-label="Secrets">
      <Fieldset legend="Secrets">
        <p className="field-hint">
          Values the sandboxed commands of build and revise agents get as environment variables, for a test that calls a
          real service or a screenshot of a page behind a sign-in. Shaping, review and chat agents never get them, nor do
          the setup and check commands, even when those run in the sandbox. Values are kept on this machine in{" "}
          <code>.state/secrets.json</code>, readable only by your user, and never committed. After saving, a value is never
          shown again.
        </p>
        {!sandboxOn ? (
          <Note tone="info">
            Secrets need the project's sandbox: only sandboxed commands get them. Turn on the shell for build agents under{" "}
            <strong>Build and sandbox</strong> first.
          </Note>
        ) : null}
        {list.error ? <ErrorNote error={list.error} onRetry={() => void list.reload()} /> : null}
        {list.loading && !list.data ? <Loading what="Loading the secrets" /> : null}
        {list.data ? (
          secrets.length ? (
            <ul className="list" aria-label="The project's secrets">
              {secrets.map((secret) => (
                <li key={secret.name}>
                  <code>{secret.name}</code> <span className="muted">set {formatDateTime(secret.setAt)}</span>{" "}
                  {sandboxOn ? (
                    <Button variant="subtle" size="compact-sm" disabled={busy} onClick={() => (setReplacing(secret.name), setValue(""))}>
                      Replace value
                    </Button>
                  ) : null}
                  <Button
                    variant="subtle"
                    color="red"
                    size="compact-sm"
                    disabled={busy}
                    aria-label={`Remove ${secret.name}`}
                    onClick={() => void run(() => api.removeSecret(project.id, secret.name), `Removed ${secret.name}.`)}
                  >
                    Remove
                  </Button>
                </li>
              ))}
            </ul>
          ) : (
            <p className="muted">No secrets.</p>
          )
        ) : null}
        {sandboxOn ? (
          <form onSubmit={save} noValidate>
            <Note tone="warn">{SECRETS_WARNING}</Note>
            {replacing ? (
              <p>
                New value for <code>{replacing}</code>.{" "}
                <Button variant="subtle" size="compact-sm" onClick={() => (setReplacing(undefined), setValue(""))}>
                  Cancel
                </Button>
              </p>
            ) : (
              <TextInput
                label="Name"
                description="An environment variable name, such as COOKIDOO_PASSWORD."
                value={name}
                error={nameError}
                onChange={(e) => setName(e.currentTarget.value)}
                spellCheck={false}
                autoComplete="off"
              />
            )}
            <PasswordInput
              label="Value"
              description={`${SECRET_LIMITS.minValue} to ${SECRET_LIMITS.maxValue} characters. At most ${SECRET_LIMITS.perProject} secrets per project.`}
              value={value}
              error={valueError}
              onChange={(e) => setValue(e.currentTarget.value)}
              autoComplete="new-password"
            />
            {error ? <ErrorNote error={error} /> : null}
            {message ? <Note tone="ok">{message}</Note> : null}
            {problems.length ? (
              <Note tone="error" role="alert" title="Nothing was imported">
                <ul aria-label="Problems in the env file">
                  {problems.map((problem) => (
                    <li key={problem}>{problem}</li>
                  ))}
                </ul>
              </Note>
            ) : null}
            <div className="form-actions">
              <Button type="submit" disabled={busy || !(replacing ?? name) || !!nameError || !value || !!valueError}>
                {busy ? "Saving…" : replacing ? "Replace value" : "Add secret"}
              </Button>
              <FileButton onChange={(file) => void importFile(file)} resetRef={resetFile}>
                {(props) => (
                  <Button {...props} variant="default" disabled={busy || !list.data}>
                    Import from env file
                  </Button>
                )}
              </FileButton>
            </div>
            <p className="field-hint">
              An env file has one <code>NAME=value</code> line per secret. Names already set are skipped. If any line has a
              problem, nothing is imported.
            </p>
          </form>
        ) : (
          <>
            {error ? <ErrorNote error={error} /> : null}
            {message ? <Note tone="ok">{message}</Note> : null}
          </>
        )}
      </Fieldset>
    </section>
  );
}
