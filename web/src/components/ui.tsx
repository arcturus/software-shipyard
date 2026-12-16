import type { ReactNode } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import type { Actor, Anchor, JobStatus, QueueStatus, ReviewKind, Tier } from "../../../src/core/types";
import {
  FAMILY_LABEL,
  JOB_STATUS_LABEL,
  KIND_LABEL,
  STATUS_LABEL,
  TIER_CHANGE_HELP,
  TIER_CODE_HELP,
  TIER_NAME,
  TIER_REVIEW_HELP,
  actorLabel,
  actorVia,
  formatDate,
  reviewFamilyOf,
  shortCommit,
} from "../lib/model";

/**
 * Renders markdown from agents and people. react-markdown builds React
 * elements and ignores raw HTML, and its default URL transform drops unsafe
 * protocols, so nothing in the text can run as script.
 */
export function Markdown({ text }: { text: string }) {
  if (!text.trim()) return <p className="muted">No text.</p>;
  return (
    <div className="markdown">
      <ReactMarkdown
        remarkPlugins={[remarkGfm]}
        components={{
          a: ({ children, href }) => (
            <a href={href} target="_blank" rel="noreferrer noopener">
              {children}
            </a>
          ),
          img: ({ alt }) => <span className="muted">[image: {alt || "no description"}]</span>,
        }}
      >
        {text}
      </ReactMarkdown>
    </div>
  );
}

export function TierBadge({ tier, context = "code" }: { tier: Tier; context?: "code" | "review" | "change" }) {
  const help =
    context === "code" ? TIER_CODE_HELP[tier] : context === "change" ? TIER_CHANGE_HELP[tier] : TIER_REVIEW_HELP[tier];
  return (
    <span className={`badge tier tier-${tier}`} title={help}>
      Tier {tier} · {TIER_NAME[tier]}
    </span>
  );
}

export function KindBadge({ kind }: { kind: ReviewKind }) {
  const family = reviewFamilyOf(kind);
  // Memory kinds name their family in words, so the cue does not rest on colour alone.
  return (
    <span className={family ? `badge kind kind-family-${family}` : "badge kind"}>
      {family === "memory" ? `${FAMILY_LABEL.memory} · ` : ""}
      {KIND_LABEL[kind]}
    </span>
  );
}

export function StatusBadge({ status }: { status: QueueStatus }) {
  return <span className={`badge status status-${status}`}>{STATUS_LABEL[status]}</span>;
}

export function JobStatusBadge({ status }: { status: JobStatus }) {
  return <span className={`badge job job-${status}`}>{JOB_STATUS_LABEL[status]}</span>;
}

export function ActorText({ actor }: { actor: Actor }) {
  return (
    <span>
      {actorLabel(actor)} <span className="muted">via {actorVia(actor)}</span>
    </span>
  );
}

export function AnchorText({ anchor }: { anchor: Anchor }) {
  return (
    <span>
      {formatDate(anchor.date)}
      {anchor.commit ? (
        <>
          {" "}
          at commit <code title={anchor.commit}>{shortCommit(anchor.commit)}</code>
        </>
      ) : (
        <span className="muted"> (no commit recorded)</span>
      )}
    </span>
  );
}

export function TierLegend({ context }: { context: "code" | "review" }) {
  const help = context === "code" ? TIER_CODE_HELP : TIER_REVIEW_HELP;
  const tiers: Tier[] = context === "code" ? [0, 1, 2, 3] : [1, 2, 3];
  return (
    <dl className="tier-legend">
      {tiers.map((tier) => (
        <div key={tier}>
          <dt>
            <span className={`badge tier tier-${tier}`}>
              Tier {tier} · {TIER_NAME[tier]}
            </span>
          </dt>
          <dd>{help[tier]}</dd>
        </div>
      ))}
    </dl>
  );
}

export function PageHeader({
  title,
  lead,
  actions,
  crumbs,
}: {
  title: ReactNode;
  lead?: ReactNode;
  actions?: ReactNode;
  crumbs?: ReactNode;
}) {
  return (
    <header className="page-header">
      {crumbs ? <div className="crumbs">{crumbs}</div> : null}
      <div className="page-header-row">
        <h1>{title}</h1>
        {actions ? <div className="page-actions">{actions}</div> : null}
      </div>
      {lead ? <p className="lead">{lead}</p> : null}
    </header>
  );
}

export function Loading({ what = "Loading" }: { what?: string }) {
  return (
    <p className="muted" role="status">
      {what}…
    </p>
  );
}

export function ErrorNote({ error, onRetry }: { error: Error; onRetry?: () => void }) {
  return (
    <div className="note note-error" role="alert">
      <p>{error.message}</p>
      {onRetry ? (
        <button type="button" className="button" onClick={onRetry}>
          Try again
        </button>
      ) : null}
    </div>
  );
}

export function Empty({ title, children }: { title: string; children?: ReactNode }) {
  return (
    <div className="empty">
      <h2>{title}</h2>
      {children}
    </div>
  );
}

export function Field({
  label,
  hint,
  error,
  children,
}: {
  label: string;
  hint?: ReactNode;
  error?: string;
  children: ReactNode;
}) {
  return (
    <div className="field">
      <label className="field-control">
        <span className="field-label">{label}</span>
        {children}
      </label>
      {hint ? <span className="field-hint">{hint}</span> : null}
      {error ? (
        <span className="field-error" role="alert">
          {error}
        </span>
      ) : null}
    </div>
  );
}
