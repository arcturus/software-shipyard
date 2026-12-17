import {
  Alert,
  Badge,
  Breadcrumbs,
  Button,
  Group,
  Loader,
  Paper,
  Text,
  TextInput,
  Title,
  type AlertProps,
} from "@mantine/core";
import { Children, type ReactNode } from "react";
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
import type { Tone } from "../theme";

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

/** A short label in one of the theme's tones. Its words carry the meaning; the colour only repeats it. */
export function Tag({
  tone = "neutral",
  title,
  strike,
  children,
}: {
  tone?: Tone;
  title?: string;
  /** Struck through, for something that no longer applies (a dropped work item). */
  strike?: boolean;
  children: ReactNode;
}) {
  return (
    <Badge component="span" color={tone} title={title} td={strike ? "line-through" : undefined}>
      {children}
    </Badge>
  );
}

export const TIER_TONE: Record<Tier, Tone> = { 0: "neutral", 1: "ok", 2: "warn", 3: "danger" };
const STATUS_TONE: Record<QueueStatus, Tone> = { pending: "accent", accepted: "ok", rejected: "danger", replaced: "neutral" };
const JOB_TONE: Record<JobStatus, Tone> = {
  queued: "accent",
  running: "accent",
  succeeded: "ok",
  failed: "danger",
  "stopped-budget": "warn",
  cancelled: "neutral",
};

export function TierBadge({ tier, context = "code" }: { tier: Tier; context?: "code" | "review" | "change" }) {
  const help =
    context === "code" ? TIER_CODE_HELP[tier] : context === "change" ? TIER_CHANGE_HELP[tier] : TIER_REVIEW_HELP[tier];
  return (
    <Tag tone={TIER_TONE[tier]} title={help}>
      Tier {tier} · {TIER_NAME[tier]}
    </Tag>
  );
}

export function KindBadge({ kind }: { kind: ReviewKind }) {
  const family = reviewFamilyOf(kind);
  // Memory kinds name their family in words, so the cue does not rest on colour alone.
  return (
    <Tag tone={family ?? "neutral"}>
      {family === "memory" ? `${FAMILY_LABEL.memory} · ` : ""}
      {KIND_LABEL[kind]}
    </Tag>
  );
}

export function StatusBadge({ status }: { status: QueueStatus }) {
  return <Tag tone={STATUS_TONE[status]}>{STATUS_LABEL[status]}</Tag>;
}

export function JobStatusBadge({ status }: { status: JobStatus }) {
  return <Tag tone={JOB_TONE[status]}>{JOB_STATUS_LABEL[status]}</Tag>;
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
            <Tag tone={TIER_TONE[tier]}>
              Tier {tier} · {TIER_NAME[tier]}
            </Tag>
          </dt>
          <dd>{help[tier]}</dd>
        </div>
      ))}
    </dl>
  );
}

/** The page's title. `crumbs` are the links above it, from the top of the app down. */
export function PageHeader({
  title,
  lead,
  actions,
  crumbs,
}: {
  title: ReactNode;
  lead?: ReactNode;
  actions?: ReactNode;
  crumbs?: ReactNode[];
}) {
  return (
    <header className="page-header">
      {crumbs ? (
        <Breadcrumbs className="crumbs" separator="/">
          {Children.toArray(crumbs)}
        </Breadcrumbs>
      ) : null}
      <Group justify="space-between" align="center" gap="md">
        <Title order={1}>{title}</Title>
        {actions ? <Group gap="xs">{actions}</Group> : null}
      </Group>
      {lead ? <p className="lead">{lead}</p> : null}
    </header>
  );
}

export function Loading({ what = "Loading" }: { what?: string }) {
  return (
    <Group gap="xs" role="status" my="md">
      <Loader size="xs" />
      <Text c="dimmed">{what}…</Text>
    </Group>
  );
}

const NOTE_TONE = { info: "accent", ok: "ok", warn: "warn", error: "danger" } as const;

/**
 * A tinted box with something to say: information, a success, a warning or an error. It is not
 * announced unless `role` says so; an error passes `role="alert"`.
 */
export function Note({
  tone = "info",
  title,
  role,
  className,
  children,
  ...rest
}: {
  tone?: keyof typeof NOTE_TONE;
  title?: ReactNode;
  role?: string;
  className?: string;
  children: ReactNode;
} & Pick<AlertProps, "aria-label">) {
  return (
    <Alert color={NOTE_TONE[tone]} title={title} role={role ?? "note"} className={["note", className].filter(Boolean).join(" ")} my="sm" {...rest}>
      {children}
    </Alert>
  );
}

export function ErrorNote({ error, onRetry }: { error: Error; onRetry?: () => void }) {
  return (
    <Note tone="error" role="alert">
      <p>{error.message}</p>
      {onRetry ? (
        <Button variant="default" size="xs" onClick={onRetry}>
          Try again
        </Button>
      ) : null}
    </Note>
  );
}

export function Empty({ title, children }: { title: string; children?: ReactNode }) {
  return (
    <Paper className="empty" withBorder radius="lg" p="xl">
      <Title order={2} size="h3" mb="xs">
        {title}
      </Title>
      {children}
    </Paper>
  );
}

/** Whether a budget as typed is an amount above zero. */
export function isBudget(text: string): boolean {
  const amount = Number(text);
  return text.trim() !== "" && Number.isFinite(amount) && amount > 0;
}

/** A budget in US dollars for a job, as text. It says so when the amount is not above zero. */
export function BudgetInput({
  value,
  onChange,
  label = "Budget (US dollars)",
  hint,
  disabled,
  title,
}: {
  value: string;
  onChange: (value: string) => void;
  label?: string;
  hint?: ReactNode;
  disabled?: boolean;
  title?: string;
}) {
  return (
    <TextInput
      type="number"
      min="0.5"
      step="0.5"
      inputMode="decimal"
      label={label}
      description={hint}
      value={value}
      onChange={(e) => onChange(e.currentTarget.value)}
      disabled={disabled}
      title={title}
      error={disabled || isBudget(value) ? undefined : "Enter an amount above zero."}
      maw={260}
    />
  );
}
