import { Button } from "@mantine/core";
import { useState } from "react";
import { api } from "../api";
import type { TranscriptLine } from "../../../src/core/types";
import { ErrorNote, Loading } from "./ui";

/** Lines per request. The server allows at most 500. */
const PAGE = 200;
/** A tool result longer than this many lines is cut, with a control to show the rest. */
const CUT_LINES = 8;

type Loaded =
  | { state: "lines"; lines: TranscriptLine[]; total: number }
  | { state: "none"; reason: "not-recorded" | "removed" };

const REASON: Record<"not-recorded" | "removed", string> = {
  "not-recorded":
    "No transcript was kept for this job. Either it ran before the shipyard kept transcripts, or it ran no agent.",
  removed:
    "This job's transcript was deleted: the shipyard keeps the transcripts of the 50 most recent jobs of each project that have one. The log above and the job's result are kept.",
};

/**
 * The job's full agent transcript, closed by default and fetched only when opened.
 * It does not follow a running job; "Load again" shows what was added since.
 */
export function TranscriptSection({ jobId }: { jobId: string }) {
  const [loaded, setLoaded] = useState<Loaded | undefined>(undefined);
  const [error, setError] = useState<Error | undefined>(undefined);
  const [busy, setBusy] = useState(false);

  async function load(from: number, previous: TranscriptLine[]) {
    setBusy(true);
    setError(undefined);
    try {
      const page = await api.getJobTranscript(jobId, { offset: from, limit: PAGE });
      if (page.available) setLoaded({ state: "lines", lines: [...previous, ...page.messages], total: page.total });
      else setLoaded({ state: "none", reason: page.reason });
    } catch (e) {
      setError(e instanceof Error ? e : new Error(String(e)));
    } finally {
      setBusy(false);
    }
  }

  return (
    <details
      className="transcript"
      onToggle={(event) => {
        if ((event.currentTarget as HTMLDetailsElement).open && !loaded && !busy) void load(0, []);
      }}
    >
      <summary>Full transcript</summary>
      {error ? <ErrorNote error={error} onRetry={() => void load(0, [])} /> : null}
      {!loaded && busy ? <Loading what="Loading the transcript" /> : null}
      {loaded?.state === "none" ? <p className="muted">{REASON[loaded.reason]}</p> : null}
      {loaded?.state === "lines" ? (
        <>
          {loaded.lines.length === 0 ? <p className="muted">The transcript is empty so far.</p> : null}
          <ol className="transcript-lines">
            {loaded.lines.map((line, i) => (
              <TranscriptEntry key={i} line={line} />
            ))}
          </ol>
          <p className="transcript-actions">
            {loaded.lines.length < loaded.total ? (
              <Button variant="default" disabled={busy} onClick={() => void load(loaded.lines.length, loaded.lines)}>
                {busy ? "Loading…" : `Load more (${loaded.total - loaded.lines.length} left)`}
              </Button>
            ) : null}
            <Button variant="subtle" size="compact-sm" disabled={busy} onClick={() => void load(0, [])}>
              Load again
            </Button>
          </p>
        </>
      ) : null}
    </details>
  );
}

type Block = { type?: string; text?: string; thinking?: string; name?: string; input?: unknown; content?: unknown; is_error?: boolean };
type Message = {
  type?: string;
  subtype?: string;
  total_cost_usd?: number;
  result?: string;
  structured_output?: unknown;
  errors?: string[];
  message?: { content?: string | Block[] };
};

function TranscriptEntry({ line }: { line: TranscriptLine }) {
  if (line.kind === "task") {
    return (
      <li className="transcript-task">
        <strong>Task: {line.task}</strong>
      </li>
    );
  }
  const message = (line.message ?? {}) as Message;
  const content = message.message?.content;
  if ((message.type === "assistant" || message.type === "user") && content !== undefined) {
    const blocks: Block[] = typeof content === "string" ? [{ type: "text", text: content }] : content;
    return (
      <>
        {blocks.map((block, i) => (
          <BlockEntry key={i} block={block} />
        ))}
      </>
    );
  }
  if (message.type === "result") {
    const cost = typeof message.total_cost_usd === "number" ? `, cost $${message.total_cost_usd.toFixed(2)}` : "";
    return (
      <li className="transcript-result">
        <strong>
          Result: {message.subtype ?? "unknown"}
          {cost}
        </strong>
        {message.errors?.length ? <CutText text={message.errors.join("\n")} /> : null}
        {message.structured_output !== undefined ? <CutText text={pretty(message.structured_output)} /> : null}
      </li>
    );
  }
  return (
    <li className="transcript-other muted">
      {message.type ?? "message"}
      {message.subtype ? `: ${message.subtype}` : ""}
    </li>
  );
}

function BlockEntry({ block }: { block: Block }) {
  if (block.type === "text") {
    return <li className="transcript-text">{block.text}</li>;
  }
  if (block.type === "thinking") {
    return <li className="transcript-text muted">{block.thinking}</li>;
  }
  if (block.type === "tool_use") {
    return (
      <li className="transcript-tool">
        <span className="transcript-label">Tool call: {block.name ?? "unknown"}</span>
        <CutText text={pretty(block.input)} />
      </li>
    );
  }
  if (block.type === "tool_result") {
    return (
      <li className="transcript-tool">
        <span className="transcript-label">{block.is_error ? "Tool result (refused or failed)" : "Tool result"}</span>
        <CutText text={resultText(block.content)} />
      </li>
    );
  }
  return <li className="transcript-other muted">{block.type ?? "block"}</li>;
}

/** Long text is cut to a few lines, with a control to show the rest. */
function CutText({ text }: { text: string }) {
  const [all, setAll] = useState(false);
  const lines = text.split("\n");
  const long = lines.length > CUT_LINES;
  return (
    <>
      <pre className="transcript-pre">{long && !all ? lines.slice(0, CUT_LINES).join("\n") : text}</pre>
      {long ? (
        <Button variant="subtle" size="compact-sm" onClick={() => setAll(!all)}>
          {all ? "Show less" : `Show all (${lines.length} lines)`}
        </Button>
      ) : null}
    </>
  );
}

function resultText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((part: { type?: string; text?: string }) => (part?.type === "text" && typeof part.text === "string" ? part.text : pretty(part)))
      .join("\n");
  }
  return pretty(content);
}

function pretty(value: unknown): string {
  if (value === undefined) return "";
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}
