import { Button, Textarea } from "@mantine/core";
import { useEffect, useRef, useState, type FormEvent } from "react";
import { Link } from "react-router-dom";
import type { Project } from "../../../src/core/types";
import { api } from "../api";
import { isJobActive } from "../lib/model";
import { useAsync } from "../lib/useAsync";
import { BudgetInput, ErrorNote, isBudget, JobStatusBadge, Markdown } from "./ui";

/**
 * The project's chat: a button fixed at the bottom right opens a panel with the history, a budget
 * and a send box. Each message is one chat job, which resumes the project's Claude Code session.
 */
export function ProjectChat({ project, onStarted }: { project: Project; onStarted: () => void }) {
  const [open, setOpen] = useState(false);
  const [message, setMessage] = useState("");
  const [budget, setBudget] = useState("0.5");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<Error | undefined>(undefined);
  const turns = useAsync(() => api.listChat(project.id), [project.id], {
    pollMs: 2000,
    shouldPoll: (list) => list.some((turn) => isJobActive(turn.status)),
  });
  const history = useRef<HTMLOListElement>(null);
  const list = turns.data ?? [];
  const running = list.some((turn) => isJobActive(turn.status));
  const panelId = `chat-${project.id}`;

  // Keep the newest turn in view.
  useEffect(() => {
    if (open && history.current) history.current.scrollTop = history.current.scrollHeight;
  }, [open, turns.data]);

  async function send(event: FormEvent) {
    event.preventDefault();
    if (!message.trim() || !isBudget(budget) || running) return;
    setBusy(true);
    setError(undefined);
    try {
      await api.sendChat(project.id, { message: message.trim(), budgetUsd: Number(budget) });
      setMessage("");
      onStarted();
      await turns.reload();
    } catch (e) {
      setError(e instanceof Error ? e : new Error(String(e)));
    } finally {
      setBusy(false);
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
            {turns.data && list.length === 0 ? <li className="muted">No messages yet. The agent can read the project's files.</li> : null}
            {list.map((turn) => (
              <li key={turn.jobId} className="chat-turn">
                <div className="chat-message">{turn.message}</div>
                {turn.reply !== undefined ? (
                  <div className="chat-reply">
                    <Markdown text={turn.reply} />
                  </div>
                ) : (
                  <div className="chat-reply">
                    <JobStatusBadge status={turn.status} />{" "}
                    {turn.error ? <span className="muted">{turn.error}</span> : null}{" "}
                    <Link to={`/projects/${project.id}/jobs/${turn.jobId}`}>Follow the job</Link>
                  </div>
                )}
              </li>
            ))}
          </ol>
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
            <BudgetInput value={budget} onChange={setBudget} label="Budget for this turn (US dollars)" />
            <Button type="submit" disabled={busy || running || !message.trim() || !isBudget(budget)}>
              {running ? "Waiting for the reply…" : busy ? "Sending…" : "Send"}
            </Button>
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
