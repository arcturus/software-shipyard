import { Button, Textarea } from "@mantine/core";
import { useEffect, useRef, useState, type FormEvent } from "react";
import { Link } from "react-router-dom";
import { api } from "../api";
import { isJobActive, formatDateTime } from "../lib/model";
import { useAsync } from "../lib/useAsync";
import { BudgetInput, ErrorNote, isBudget, JobStatusBadge, Markdown } from "./ui";

/**
 * The project's chat: a button fixed at the bottom right that opens a panel with the history and a
 * send box. Each message starts a `chat` job; the panel polls it and shows the reply once it ends.
 */
export function ChatPanel({ projectId }: { projectId: string }) {
  const [open, setOpen] = useState(false);
  const [message, setMessage] = useState("");
  const [budget, setBudget] = useState("1");
  const [jobId, setJobId] = useState<string | undefined>(undefined);
  const [sending, setSending] = useState(false);
  const [sendError, setSendError] = useState<Error | undefined>(undefined);
  const chat = useAsync(() => (open ? api.getChat(projectId) : Promise.resolve([])), [projectId, open]);
  const job = useAsync(() => (jobId ? api.getJob(jobId).then((r) => r.job) : Promise.resolve(undefined)), [jobId], {
    pollMs: 2000,
    shouldPoll: (j) => j !== undefined && isJobActive(j.status),
  });
  const running = job.data !== undefined && isJobActive(job.data.status);
  const end = useRef<HTMLDivElement>(null);
  const toggle = useRef<HTMLButtonElement>(null);

  // The owner's message is added when the job starts, and the reply when it ends.
  const reloadChat = chat.reload;
  const status = job.data?.status;
  useEffect(() => {
    if (status) void reloadChat();
  }, [status, reloadChat]);

  const count = chat.data?.length ?? 0;
  useEffect(() => {
    end.current?.scrollIntoView({ block: "end" });
  }, [count, open]);

  const close = () => {
    setOpen(false);
    toggle.current?.focus();
  };

  const send = async (e: FormEvent) => {
    e.preventDefault();
    if (!message.trim() || !isBudget(budget) || running) return;
    setSending(true);
    setSendError(undefined);
    try {
      const started = await api.sendChat(projectId, { message: message.trim(), budgetUsd: Number(budget) });
      setJobId(started.id);
      setMessage("");
    } catch (error) {
      setSendError(error instanceof Error ? error : new Error(String(error)));
    } finally {
      setSending(false);
    }
  };

  return (
    <>
      {open ? (
        <section
          id="project-chat"
          className="chat-panel"
          aria-label="Chat with the project's agent"
          onKeyDown={(e) => {
            if (e.key === "Escape") close();
          }}
        >
          <header className="chat-head">
            <h2>Chat</h2>
            <Button variant="subtle" size="compact-sm" onClick={close}>
              Close
            </Button>
          </header>
          <div className="chat-history" aria-live="polite">
            {chat.error ? <ErrorNote error={chat.error} onRetry={() => void chat.reload()} /> : null}
            {chat.data?.length === 0 ? (
              <p className="muted">Share an idea or ask about the code. Ask for a change and the agent proposes a work item.</p>
            ) : null}
            {(chat.data ?? []).map((line, i) => (
              <div key={`${line.at}-${i}`} className={`chat-line ${line.role}`}>
                <div className="chat-meta muted">
                  {line.role === "owner" ? "You" : "Agent"} · {formatDateTime(line.at)}
                </div>
                <Markdown text={line.text} />
                {line.workItemId ? (
                  <Link to={`/projects/${projectId}/work/${line.workItemId}`}>Proposed work item {line.workItemId}</Link>
                ) : null}
              </div>
            ))}
            {job.data && running ? (
              <p className="muted">
                <JobStatusBadge status={job.data.status} /> The agent is replying.{" "}
                <Link to={`/projects/${projectId}/jobs/${job.data.id}`}>Open the job</Link>
              </p>
            ) : null}
            <div ref={end} />
          </div>
          <form className="chat-form" onSubmit={(e) => void send(e)}>
            {sendError ? <ErrorNote error={sendError} /> : null}
            <Textarea
              label="Message"
              autosize
              minRows={2}
              maxRows={8}
              value={message}
              onChange={(e) => setMessage(e.currentTarget.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) void send(e);
              }}
            />
            <div className="chat-actions">
              <BudgetInput value={budget} onChange={setBudget} label="Budget per message (US dollars)" />
              <Button type="submit" loading={sending} disabled={!message.trim() || !isBudget(budget) || running}>
                Send
              </Button>
            </div>
          </form>
        </section>
      ) : null}
      <Button
        ref={toggle}
        className="chat-toggle"
        aria-expanded={open}
        aria-controls="project-chat"
        onClick={() => (open ? close() : setOpen(true))}
      >
        {open ? "Close chat" : "Chat"}
      </Button>
    </>
  );
}
