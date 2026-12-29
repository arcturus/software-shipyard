import { Button, Textarea } from "@mantine/core";
import { useEffect, useRef, useState, type FormEvent } from "react";
import type { Project } from "../../../src/core/types";
import { api } from "../api";
import { formatUsd } from "../lib/model";
import { useAsync } from "../lib/useAsync";
import { ErrorNote, JobStatusBadge, Markdown } from "./ui";

/** The turn this page sent and is reading as it streams: the message, the reply so far and what the agent does. */
interface LiveTurn {
  message: string;
  text: string;
  progress?: string;
}

/**
 * The project's chat: a button fixed at the bottom right opens a panel with the history, what the
 * chat has cost and a send box. A message starts a turn at once, outside the project's jobs, and
 * its reply streams into the panel as it is written. A turn has no budget: its cost is information
 * only. Closing the panel or the page leaves a turn running; only Cancel stops it.
 */
export function ProjectChat({ project, onTurnEnded }: { project: Project; onTurnEnded: () => void }) {
  const [open, setOpen] = useState(false);
  const [message, setMessage] = useState("");
  const [live, setLive] = useState<LiveTurn | undefined>(undefined);
  const [cancelling, setCancelling] = useState(false);
  const [error, setError] = useState<Error | undefined>(undefined);
  const turns = useAsync(() => api.listChat(project.id), [project.id]);
  const history = useRef<HTMLOListElement>(null);
  const list = turns.data ?? [];
  const running = live !== undefined || list.some((turn) => turn.status === "running");
  const totalUsd = list.reduce((sum, turn) => sum + turn.spentUsd, 0);
  const panelId = `chat-${project.id}`;

  // Keep the newest text in view.
  useEffect(() => {
    if (open && history.current) history.current.scrollTop = history.current.scrollHeight;
  }, [open, turns.data, live]);

  async function send(event: FormEvent) {
    event.preventDefault();
    const text = message.trim();
    if (!text || running) return;
    setError(undefined);
    setMessage("");
    setLive({ message: text, text: "" });
    try {
      await api.sendChat(project.id, { message: text }, (event) => {
        if (event.type === "progress") setLive((turn) => turn && { ...turn, progress: event.message });
        if (event.type === "text") setLive((turn) => turn && { ...turn, text: turn.text + event.text, progress: undefined });
      });
    } catch (e) {
      setError(e instanceof Error ? e : new Error(String(e)));
      setMessage((current) => current || text); // a refused message is not lost
    } finally {
      await turns.reload();
      setLive(undefined);
      onTurnEnded();
    }
  }

  async function cancel() {
    setCancelling(true);
    setError(undefined);
    try {
      await api.cancelChat(project.id);
    } catch (e) {
      setError(e instanceof Error ? e : new Error(String(e)));
    } finally {
      setCancelling(false);
      await turns.reload();
      onTurnEnded();
    }
  }

  return (
    <>
      {open ? (
        <section id={panelId} className="chat-panel" aria-label={`Chat about ${project.name}`}>
          <h2 className="chat-head">Chat about {project.name}</h2>
          {!project.repo.path ? (
            <p className="muted">The chat reads the project's checkout, and this project has no checkout path set.</p>
          ) : null}
          {turns.error ? <ErrorNote error={turns.error} onRetry={() => void turns.reload()} /> : null}
          <ol className="chat-history" ref={history} aria-live="polite">
            {turns.data && list.length === 0 && !live ? (
              <li className="muted">
                The agent reads the project's files and can act for this project when you ask it to. For example:
                <ul>
                  <li>"Create a work item to add a login page."</li>
                  <li>"Open a GitHub issue for the bug we just discussed."</li>
                  <li>"Shape the newest work item with a $5 budget."</li>
                  <li>"What is waiting in the review queue?"</li>
                </ul>
              </li>
            ) : null}
            {list.map((turn) => (
              <li key={turn.id} className="chat-turn">
                <div className="chat-message">{turn.message}</div>
                {turn.reply !== undefined && turn.status !== "running" ? (
                  <div className="chat-reply">
                    <Markdown text={turn.reply} />
                  </div>
                ) : (
                  <div className="chat-reply">
                    {turn.reply ? <Markdown text={turn.reply} /> : null}
                    <JobStatusBadge status={turn.status} /> {turn.error ? <span className="muted">{turn.error}</span> : null}
                    {turn.status === "running" && !live ? (
                      <Button variant="subtle" size="compact-xs" onClick={() => void turns.reload()}>
                        Show the latest
                      </Button>
                    ) : null}
                  </div>
                )}
                <div className="chat-cost muted">Cost {formatUsd(turn.spentUsd)}</div>
              </li>
            ))}
            {live ? (
              <li className="chat-turn">
                <div className="chat-message">{live.message}</div>
                <div className="chat-reply">
                  {live.text ? <Markdown text={live.text} /> : null}
                  <p className="chat-progress muted" role="status">
                    {live.progress ?? (live.text ? "Writing…" : "Thinking…")}
                  </p>
                </div>
              </li>
            ) : null}
          </ol>
          {list.length > 0 ? <p className="chat-total muted">This chat has used {formatUsd(totalUsd)}</p> : null}
          <form className="chat-form" onSubmit={send}>
            <Textarea
              label="Message"
              autosize
              minRows={2}
              maxRows={6}
              value={message}
              onChange={(e) => setMessage(e.currentTarget.value)}
              data-autofocus
              autoFocus
            />
            <div className="chat-actions">
              <Button type="submit" disabled={running || !message.trim()}>
                {running ? "Waiting for the reply…" : "Send"}
              </Button>
              {running ? (
                <Button variant="default" onClick={() => void cancel()} loading={cancelling}>
                  Cancel
                </Button>
              ) : null}
            </div>
            {error ? <ErrorNote error={error} /> : null}
          </form>
        </section>
      ) : null}
      <Button className="chat-toggle" aria-expanded={open} aria-controls={panelId} onClick={() => setOpen(!open)}>
        {open ? "Close chat" : "Chat"}
      </Button>
    </>
  );
}
