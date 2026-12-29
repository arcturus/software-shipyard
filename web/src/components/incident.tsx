import { Button, Checkbox, Group, Textarea, TextInput } from "@mantine/core";
import { useEffect, useState, type FormEvent } from "react";
import { Link } from "react-router-dom";
import type { IncidentReview, IncidentWhy, WorkItem } from "../../../src/core/types";
import { api, type ListedJob } from "../api";
import { formatDateTime, isJobActive } from "../lib/model";
import { ActorText, BudgetInput, ErrorNote, isBudget, JobStatusBadge, Note, Tag } from "./ui";

const ANSWERED_BY: Record<IncidentWhy["answeredBy"], { label: string; tone: "neutral" | "ok" | "accent" }> = {
  agent: { label: "Agent, not confirmed", tone: "neutral" },
  confirmed: { label: "Agent, confirmed by you", tone: "ok" },
  owner: { label: "Your answer", tone: "accent" },
};

/** One why as the form edits it: a stored why keeps its id, so the core keeps who answered it. */
interface WhyDraft {
  id?: string;
  question: string;
  answer: string;
  evidence: string;
  confirmed: boolean;
  stored?: IncidentWhy;
}

const toDraft = (why: IncidentWhy): WhyDraft => ({ id: why.id, question: why.question, answer: why.answer, evidence: why.evidence.join("\n"), confirmed: why.answeredBy === "confirmed", stored: why });
const lines = (text: string) => text.split("\n").map((line) => line.trim()).filter(Boolean);

function useAction(onDone: () => void) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<Error | undefined>(undefined);
  const run = async (action: () => Promise<unknown>) => {
    setBusy(true);
    setError(undefined);
    try {
      await action();
      onDone();
    } catch (e) {
      setError(e instanceof Error ? e : new Error(String(e)));
    } finally {
      setBusy(false);
    }
  };
  return { busy, error, run };
}

/** For an incident not yet in review: the owner starts its review without waiting for a change. */
export function StartIncidentReview({ item, onStarted }: { item: WorkItem; onStarted: () => void }) {
  const { busy, error, run } = useAction(onStarted);
  return (
    <section className="panel">
      <h3>Incident review</h3>
      <p>
        This is an incident. Its review starts on its own once its change merges. If it needs no change, start the
        review now: anything in flight for it (a spec waiting for you, a build, a change in review) is let go, as when
        a work item is dropped.
      </p>
      <Button variant="default" disabled={busy} onClick={() => void run(() => api.startIncidentReview(item.projectId, item.id))}>
        {busy ? "Starting…" : "Start the incident review now"}
      </Button>
      {error ? <ErrorNote error={error} /> : null}
    </section>
  );
}

/** The incident review of a work item: drafting, the owner's edits, and the decision. */
export function IncidentPanel({ item, review, jobs, onChanged }: { item: WorkItem; review: IncidentReview; jobs: ListedJob[]; onChanged: () => void }) {
  const [summary, setSummary] = useState(review.summary);
  const [whys, setWhys] = useState<WhyDraft[]>(review.whys.map(toDraft));
  const [factors, setFactors] = useState(review.factors.join("\n"));
  const [chosen, setChosen] = useState<number[]>([]);
  const [budget, setBudget] = useState("1");
  const [reason, setReason] = useState("");
  const { busy, error, run } = useAction(onChanged);
  // A new draft or a saved edit replaces what the form shows.
  const version = `${review.drafted?.jobId ?? ""}:${review.edited?.at ?? ""}:${review.state}`;
  useEffect(() => {
    setSummary(review.summary);
    setWhys(review.whys.map(toDraft));
    setFactors(review.factors.join("\n"));
    setChosen([]);
  }, [version]); // eslint-disable-line react-hooks/exhaustive-deps

  const drafting = jobs.find((job) => job.type === "incident-review" && isJobActive(job.status));
  const lastDraft = jobs.filter((job) => job.type === "incident-review").at(-1);

  if (review.state === "accepted" || review.state === "skipped") {
    const decision = review.decision;
    return (
      <section className="panel">
        <h3>Incident review {review.state}</h3>
        {decision ? (
          <p>
            {review.state === "accepted" ? "Accepted" : "Skipped"} by <ActorText actor={decision.by} /> on {formatDateTime(decision.at)}
            {decision.reason ? `: ${decision.reason}` : "."}
          </p>
        ) : null}
        {decision?.memoryEntryId ? (
          <p>
            Kept as the incident memory entry{" "}
            <Link to={`/projects/${item.projectId}/memory/incident/${decision.memoryEntryId}`}>{decision.memoryEntryId}</Link>
            {decision.created?.length ? `, with ${decision.created.length} action(s) created.` : ", with no action created."}
          </p>
        ) : null}
      </section>
    );
  }

  const edit = () => ({
    summary,
    whys: whys.map((why) => ({ ...(why.id ? { id: why.id } : {}), question: why.question, answer: why.answer, evidence: lines(why.evidence), confirmed: why.confirmed })),
    factors: lines(factors),
    actions: review.actions,
  });
  const setWhy = (index: number, change: Partial<WhyDraft>) => setWhys((list) => list.map((why, i) => (i === index ? { ...why, ...change } : why)));
  const save = (event: FormEvent) => {
    event.preventDefault();
    void run(() => api.editIncidentReview(item.projectId, item.id, edit()));
  };

  return (
    <section className="panel incident-review">
      <h3>Incident review</h3>
      <p>
        An agent drafts the five whys from the issue, the change and the history; you confirm or correct each answer.
        The issue on GitHub stays open until you accept or skip the review. Only you can do either, here.
      </p>
      <Note tone="info">{review.limitation}</Note>

      {drafting ? (
        <p>
          <Link to={`/projects/${item.projectId}/jobs/${drafting.id}`}>Drafting</Link> <JobStatusBadge status={drafting.status} />
        </p>
      ) : (
        <form
          className="start-job plain"
          onSubmit={(event) => {
            event.preventDefault();
            if (isBudget(budget)) void run(() => api.startJob(item.projectId, { type: "incident-review", budgetUsd: Number(budget), params: { workItemId: item.id } }));
          }}
        >
          <BudgetInput value={budget} onChange={setBudget} hint="A redraft gets your saved edits and answers. Save them first." />
          <Button variant="default" type="submit" disabled={busy || !isBudget(budget)}>
            {review.state === "draft" ? "Redraft with an agent" : "Draft with an agent"}
          </Button>
          {lastDraft && !isJobActive(lastDraft.status) && lastDraft.status !== "succeeded" ? (
            <span className="muted">
              The last draft job <JobStatusBadge status={lastDraft.status} />
            </span>
          ) : null}
        </form>
      )}

      <form onSubmit={save}>
        <Textarea label="What happened" autosize minRows={2} value={summary} onChange={(e) => setSummary(e.currentTarget.value)} />
        <h4>Whys</h4>
        {whys.length === 0 ? <p className="muted">No why yet. Draft them with an agent, or add your own.</p> : null}
        <ol className="incident-whys">
          {whys.map((why, index) => {
            const changed = why.stored && (why.stored.question !== why.question || why.stored.answer !== why.answer);
            const who = !why.stored || changed ? ANSWERED_BY.owner : why.confirmed && why.stored.answeredBy === "agent" ? ANSWERED_BY.confirmed : ANSWERED_BY[why.stored.answeredBy];
            return (
              <li key={why.id ?? `new-${index}`}>
                <Group gap="xs">
                  <Tag tone={who.tone}>{who.label}</Tag>
                  {why.stored?.guess && !changed ? <Tag tone="warn">Guess</Tag> : null}
                </Group>
                <TextInput label="Why" value={why.question} onChange={(e) => setWhy(index, { question: e.currentTarget.value })} />
                {why.stored?.ownerQuestion ? <p className="muted">The agent asks you: {why.stored.ownerQuestion} Answer it by editing the answer.</p> : null}
                <Textarea label="Answer" autosize minRows={1} value={why.answer} onChange={(e) => setWhy(index, { answer: e.currentTarget.value })} />
                <Textarea label="Evidence, one per line" autosize minRows={1} value={why.evidence} onChange={(e) => setWhy(index, { evidence: e.currentTarget.value })} />
                <Group gap="sm" mt="xs">
                  {why.stored && why.stored.answeredBy !== "owner" && !changed ? (
                    <Checkbox label="Confirm this answer" checked={why.confirmed} onChange={(e) => setWhy(index, { confirmed: e.currentTarget.checked })} />
                  ) : null}
                  <Button variant="subtle" size="xs" onClick={() => setWhy(index, { question: "", answer: "", evidence: "", confirmed: false })}>
                    Replace
                  </Button>
                  <Button variant="subtle" size="xs" color="red" onClick={() => setWhys((list) => list.filter((_, i) => i !== index))}>
                    Remove
                  </Button>
                </Group>
              </li>
            );
          })}
        </ol>
        <Button variant="default" size="xs" disabled={whys.length >= 7} onClick={() => setWhys((list) => [...list, { question: "", answer: "", evidence: "", confirmed: false }])}>
          Add a why
        </Button>
        <Textarea label="Contributing factors, one per line" autosize minRows={2} mt="md" value={factors} onChange={(e) => setFactors(e.currentTarget.value)} />
        <Button type="submit" variant="default" mt="sm" disabled={busy}>
          Save edits
        </Button>
      </form>

      <h4>Actions</h4>
      {review.actions.length === 0 ? <p className="muted">No action proposed.</p> : null}
      {review.actions.map((action, index) => (
        <Checkbox
          key={index}
          mb="xs"
          label={`${action.kind}: ${action.title}${action.kind === "tier" ? ` (${action.areaId} to tier ${action.to})` : ""}`}
          description={action.body || undefined}
          checked={chosen.includes(index)}
          onChange={(e) => {
            const on = e.currentTarget.checked;
            setChosen((list) => (on ? [...list, index] : list.filter((i) => i !== index)));
          }}
        />
      ))}
      <p className="muted">Each action you tick becomes its own item at its usual tier. Save your edits before accepting.</p>
      <Group gap="sm">
        <Button disabled={busy || review.state !== "draft"} onClick={() => void run(() => api.acceptIncidentReview(item.projectId, item.id, chosen))}>
          Accept the review
        </Button>
      </Group>
      <form
        className="start-job plain"
        onSubmit={(event) => {
          event.preventDefault();
          if (reason.trim()) void run(() => api.skipIncidentReview(item.projectId, item.id, reason.trim()));
        }}
      >
        <TextInput label="Skip with a reason" placeholder="Labelled as an incident by mistake" value={reason} onChange={(e) => setReason(e.currentTarget.value)} />
        <Button variant="default" type="submit" disabled={busy || !reason.trim()}>
          Skip the review
        </Button>
      </form>
      {error ? <ErrorNote error={error} /> : null}
    </section>
  );
}
