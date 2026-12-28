import { Button, Group } from "@mantine/core";
import { useState } from "react";
import { ApiError, api } from "../api";
import type { Job } from "../../../src/core/types";
import { ErrorNote } from "./ui";

/** How long an opened or downloaded output's object URL lives: long enough for the new tab or the download to read it. */
const URL_LIFETIME_MS = 60_000;

/**
 * Open and Download for the whole output of one of a job's failed commands. The file is fetched with
 * the owner token, so a plain link cannot do it. A file removed by the retention limit shows the error.
 */
export function KeptOutputButtons({ jobId, index, file }: { jobId: string; index: number; file: string }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<Error | undefined>(undefined);

  async function fetchUrl(): Promise<string | undefined> {
    setBusy(true);
    setError(undefined);
    try {
      const url = await api.jobOutputUrl(jobId, index);
      setTimeout(() => URL.revokeObjectURL(url), URL_LIFETIME_MS);
      return url;
    } catch (e) {
      if (e instanceof ApiError && e.status === 404) setError(new Error("This output is no longer kept: only the project's 50 newest jobs keep theirs."));
      else setError(e instanceof Error ? e : new Error(String(e)));
      return undefined;
    } finally {
      setBusy(false);
    }
  }

  async function open() {
    // Opened before the fetch, so the browser treats it as the click's own window.
    const tab = window.open("", "_blank");
    const url = await fetchUrl();
    if (url && tab) tab.location.href = url;
    else tab?.close();
  }

  async function download() {
    const url = await fetchUrl();
    if (!url) return;
    const link = document.createElement("a");
    link.href = url;
    link.download = file;
    link.click();
  }

  return (
    <>
      <Group gap="xs">
        <Button size="xs" variant="default" onClick={() => void open()} disabled={busy}>
          Open full output
        </Button>
        <Button size="xs" variant="default" onClick={() => void download()} disabled={busy}>
          Download
        </Button>
      </Group>
      {error ? <ErrorNote error={error} /> : null}
    </>
  );
}

/** The job page's list of failed commands whose whole output was kept. Nothing when there are none. */
export function KeptOutputs({ job }: { job: Job }) {
  const outputs = job.outputs ?? [];
  if (outputs.length === 0) return null;
  return (
    <section className="panel" aria-labelledby="job-outputs">
      <h3 id="job-outputs">Full output of failed commands ({outputs.length})</h3>
      <p className="muted">The log shows the last 4,000 characters of each. The whole output is kept here, up to 5 MB, while the job is one of the project's 50 newest.</p>
      <ul className="list">
        {outputs.map((output, index) => (
          <li key={output.file}>
            <p>
              <code>{output.command}</code>
            </p>
            <KeptOutputButtons jobId={job.id} index={index} file={output.file} />
          </li>
        ))}
      </ul>
    </section>
  );
}
