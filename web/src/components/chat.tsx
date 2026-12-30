import { ActionIcon, Button, Textarea } from "@mantine/core";
import { useEffect, useRef, useState, type FormEvent } from "react";
import { api } from "../api";
import { conversationsOf, formatDateTime } from "../lib/model";
import { useAsync } from "../lib/useAsync";
import { ErrorNote, JobStatusBadge, Markdown } from "./ui";

/** Sent on `window` when a turn the panel sent or cancelled has ended; `detail` is the project id. Pages may reload. */
export const CHAT_TURN_ENDED_EVENT = "shipyard:chat-turn-ended";

/** The turn this panel sent and is reading as it streams: the message, the reply so far and what the agent does. */
interface LiveTurn {
  message: string;
  text: string;
  progress?: string;
}

/**
 * The project's chat, on every page of the project: a round button fixed at the bottom right opens a
 * panel with one conversation, a New chat action, the past conversations and a send box. A message
 * starts a turn at once, outside the project's jobs; in a new conversation it starts a new session,
 * in a past one it continues that conversation's session. Its reply streams into the panel as it is
 * written. Closing the panel, or moving between the project's pages, leaves a turn running; only
 * Cancel stops it.
 */
export function ProjectChat({ projectId }: { projectId: string }) {
  const [open, setOpen] = useState(false);
  const [message, setMessage] = useState("");
  /** The open conversation; undefined is a new one, not sent yet. */
  const [conversationId, setConversationId] = useState<string | undefined>(undefined);
  const [showPast, setShowPast] = useState(false);
  const [live, setLive] = useState<LiveTurn | undefined>(undefined);
  const [cancelling, setCancelling] = useState(false);
  const [error, setError] = useState<Error | undefined>(undefined);
  const detail = useAsync(() => api.getProject(projectId), [projectId]);
  const turns = useAsync(() => api.listChat(projectId), [projectId]);
  const history = useRef<HTMLOListElement>(null);
  const list = turns.data ?? [];
  const conversations = conversationsOf(list);
  const shown = conversations.find((c) => c.id === conversationId)?.turns ?? [];
  // One turn at a time per project, whatever its conversation.
  const running = live !== undefined || list.some((turn) => turn.status === "running");
  const project = detail.data?.project;
  const name = project?.name ?? projectId;
  const panelId = `chat-${projectId}`;

  // Keep the newest text in view.
  useEffect(() => {
    if (open && !showPast && history.current) history.current.scrollTop = history.current.scrollHeight;
  }, [open, showPast, conversationId, turns.data, live]);

  async function ended() {
    await turns.reload();
    window.dispatchEvent(new CustomEvent(CHAT_TURN_ENDED_EVENT, { detail: projectId }));
  }

  async function send(event: FormEvent) {
    event.preventDefault();
    const text = message.trim();
    if (!text || running) return;
    setError(undefined);
    setMessage("");
    setLive({ message: text, text: "" });
    try {
      await api.sendChat(projectId, conversationId ? { message: text, conversationId } : { message: text }, (event) => {
        if (event.type === "progress") setLive((turn) => turn && { ...turn, progress: event.message });
        if (event.type === "text") setLive((turn) => turn && { ...turn, text: turn.text + event.text, progress: undefined });
        // A new conversation is named after its first turn, known once the turn ends.
        if (event.type === "done" && event.turn.conversationId) setConversationId(event.turn.conversationId);
      });
    } catch (e) {
      setError(e instanceof Error ? e : new Error(String(e)));
      setMessage((current) => current || text); // a refused message is not lost
    } finally {
      await ended();
      setLive(undefined);
    }
  }

  async function cancel() {
    setCancelling(true);
    setError(undefined);
    try {
      await api.cancelChat(projectId);
    } catch (e) {
      setError(e instanceof Error ? e : new Error(String(e)));
    } finally {
      setCancelling(false);
      await ended();
    }
  }

  function openConversation(id: string | undefined) {
    setConversationId(id);
    setShowPast(false);
    setError(undefined);
  }

  return (
    <>
      {open ? (
        <section id={panelId} className="chat-panel" aria-label={`Chat about ${name}`}>
          <div className="chat-top">
            <h2 className="chat-head">Chat about {name}</h2>
            <div className="chat-actions">
              <Button variant="default" size="compact-sm" disabled={live !== undefined} onClick={() => openConversation(undefined)}>
                New chat
              </Button>
              <Button
                variant="subtle"
                size="compact-sm"
                aria-expanded={showPast}
                aria-controls={`${panelId}-past`}
                disabled={live !== undefined}
                onClick={() => setShowPast(!showPast)}
              >
                Past chats ({conversations.length})
              </Button>
            </div>
          </div>
          {project && !project.repo.path ? (
            <p className="muted">The chat reads the project's checkout, and this project has no checkout path set.</p>
          ) : null}
          {turns.error ? <ErrorNote error={turns.error} onRetry={() => void turns.reload()} /> : null}
          {showPast ? (
            <ol id={`${panelId}-past`} className="chat-history chat-past" aria-label="Past chats, newest first">
              {conversations.length === 0 ? <li className="muted">No past chats yet.</li> : null}
              {conversations.map((c) => (
                <li key={c.id}>
                  <button type="button" className="chat-past-item" aria-current={c.id === conversationId ? "true" : undefined} onClick={() => openConversation(c.id)}>
                    <span className="chat-past-title">{c.title}</span>
                    <span className="muted">Last used {formatDateTime(c.lastUsedAt)}</span>
                  </button>
                </li>
              ))}
            </ol>
          ) : (
            <ol className="chat-history" ref={history} aria-live="polite">
              {turns.data && shown.length === 0 && !live ? (
                <li className="muted">
                  A new chat. The agent reads the project's files and can act for this project when you ask it to. For example:
                  <ul>
                    <li>"Create a work item to add a login page."</li>
                    <li>"Open a GitHub issue for the bug we just discussed."</li>
                    <li>"Shape the newest work item with a $5 budget."</li>
                    <li>"What is waiting in the review queue?"</li>
                  </ul>
                </li>
              ) : null}
              {shown.map((turn) => (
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
          )}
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
      <ActionIcon
        className="chat-toggle"
        size={52}
        radius="xl"
        aria-label={open ? "Close chat" : "Open chat"}
        aria-expanded={open}
        aria-controls={panelId}
        onClick={() => setOpen(!open)}
      >
        <svg viewBox="0 0 24 24" width="26" height="26" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M21 12a8 8 0 0 1-11.6 7.1L4 20.5l1.4-4.6A8 8 0 1 1 21 12z" />
        </svg>
        {running ? <span className="chat-dot" aria-hidden="true" /> : null}
      </ActionIcon>
    </>
  );
}
