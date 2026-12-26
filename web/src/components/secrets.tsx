import { Button, Fieldset, PasswordInput, TextInput } from "@mantine/core";
import { useState, type FormEvent } from "react";
import type { Project } from "../../../src/core/types";
import { api } from "../api";
import { formatDateTime } from "../lib/model";
import { useAsync } from "../lib/useAsync";
import { ErrorNote, Loading, Note } from "./ui";

/** The warning the owner reads next to the form. */
export const SECRETS_WARNING = "Use test accounts and keys with a spending limit. Agents can use these values in the commands they run.";

const NAME = /^[A-Z_][A-Z0-9_]*$/;
/** Mirrors the core's `SECRET_LIMITS`: the contract is imported for types only. The core checks again. */
const SECRET_LIMITS = { perProject: 20, minValue: 8, maxValue: 8192 } as const;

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
            <div className="form-actions">
              <Button type="submit" disabled={busy || !(replacing ?? name) || !!nameError || !value || !!valueError}>
                {busy ? "Saving…" : replacing ? "Replace value" : "Add secret"}
              </Button>
            </div>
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
