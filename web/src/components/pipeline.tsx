import { Button, Table } from "@mantine/core";
import { useState, type FormEvent, type ReactNode } from "react";
import { Link } from "react-router-dom";
import type { ChangeTask, GithubCheck, Project, QueueItem, WorkChange, WorkItem } from "../../../src/core/types";
import { api, type ListedJob } from "../api";
import type { Tone } from "../theme";
import {
  CHANGE_TASK_HELP,
  CHANGE_TASK_LABEL,
  FREE_JOB_TYPES,
  JOB_STATUS_LABEL,
  actorLabel,
  buildSummaryText,
  formatDateTime,
  formatUsd,
  githubRepoOf,
  isChangeTask,
  isJobActive,
  skillsUsedLine,
} from "../lib/model";
import { PullRequestLink, reviewsOf } from "./change";
import { BudgetInput, ErrorNote, isBudget, Note, Tag } from "./ui";

type Step = ChangeTask | "build";
const STEPS: readonly Step[] = ["build", "open-pr", "review", "revise", "merge", "adopt"];

function isStep(type: string): type is Step {
  return (STEPS as readonly string[]).includes(type);
}

type RowState = "done" | "running" | "failed" | "next" | "held" | "waiting";

const ROW_STATE_LABEL: Record<RowState, string> = {
  done: "Done",
  running: "Running",
  failed: "Failed",
  next: "Next",
  held: "Not started",
  waiting: "Waiting for you",
};

const ROW_STATE_TONE: Record<RowState, Tone> = {
  done: "ok",
  running: "accent",
  failed: "danger",
  next: "neutral",
  held: "warn",
  waiting: "accent",
};

export interface PipelineRow {
  key: string;
  label: string;
  help: string;
  state: RowState;
  /** Replaces the default label of the state, e.g. "Cancelled" or "Changes requested". */
  stateLabel?: string;
  detail?: ReactNode;
  job?: ListedJob;
  free: boolean;
}

/** The jobs of the current attempt: from the last build onwards. Earlier ones belong to discarded changes. */
export function splitAttempts(jobs: ListedJob[]): { current: ListedJob[]; earlier: ListedJob[] } {
  const steps = jobs.filter((j) => isStep(j.type));
  let start = -1;
  steps.forEach((j, i) => {
    if (j.type === "build") start = i;
  });
  if (start < 0) return { current: steps, earlier: [] };
  return { current: steps.slice(start), earlier: steps.slice(0, start) };
}

/**
 * One row per task that has run or is next, in the order they happened.
 * `jobs` are this work item's jobs, oldest first.
 */
export function pipelineRows(
  item: WorkItem,
  change: WorkChange | undefined,
  jobs: ListedJob[],
  changeItem: QueueItem | undefined,
): PipelineRow[] {
  const rows: PipelineRow[] = [];
  const reviews = change ? reviewsOf(change) : [];
  let reviewRound = 0;
  let reviseRound = 0;

  for (const job of jobs) {
    if (!isStep(job.type)) continue;
    const step = job.type;
    let label = CHANGE_TASK_LABEL[step];
    let stateLabel: string | undefined;
    let detail: ReactNode = job.status === "failed" ? (job.error ?? job.summary) : job.summary;
    let state: RowState =
      job.status === "succeeded" ? "done" : isJobActive(job.status) ? "running" : "failed";
    if (job.status === "cancelled" || job.status === "stopped-budget") stateLabel = JOB_STATUS_LABEL[job.status];

    if (step === "review") {
      // A review that did not finish does not count as a round: the next one takes its number.
      const round = reviewRound + 1;
      if (job.status === "succeeded") reviewRound = round;
      label = `Review (round ${round})`;
      const recorded = reviews.find((r) => r.jobId === job.id);
      if (recorded) {
        const blocking = recorded.findings.filter((f) => f.severity === "blocking").length;
        const unmet = recorded.criteria.filter((c) => !c.met).length;
        stateLabel = recorded.passed ? "Passed" : "Changes requested";
        if (!recorded.passed) state = "failed";
        detail = recorded.passed
          ? recorded.summary
          : `${blocking} blocking ${blocking === 1 ? "finding" : "findings"}${unmet > 0 ? `, ${unmet} ${unmet === 1 ? "criterion" : "criteria"} not met` : ""}. ${recorded.summary}`;
      }
    } else if (step === "revise") {
      const round = reviseRound + 1;
      if (job.status === "succeeded") reviseRound = round;
      label = `Revise (round ${round})`;
    } else if (step === "build" && job.status === "succeeded" && job.summary) {
      detail = buildSummaryText(job.summary);
    } else if (step === "merge" && job.status === "succeeded") {
      if (changeItem?.decision?.mode === "auto" || (item.status === "done" && !changeItem)) {
        stateLabel = "Merged";
      } else if (item.status === "in-review") {
        // Still in review: this merge did not hand the change over; it waits for checks on GitHub or was sent back.
        stateLabel = change?.next === "merge" && change.githubChecks?.waitingSince ? "Waiting" : "Sent back";
      } else {
        stateLabel = "Handed to a person";
      }
    }
    rows.push({
      key: job.id,
      label,
      help: CHANGE_TASK_HELP[step],
      state,
      stateLabel,
      detail,
      job,
      free: FREE_JOB_TYPES.includes(job.type),
    });
  }

  if (!change) return rows;

  const active = jobs.some((j) => isStep(j.type) && isJobActive(j.status));
  if (isChangeTask(change.next) && !active) {
    const step = change.next;
    const label =
      step === "review"
        ? `Review (round ${reviewRound + 1})`
        : step === "revise"
          ? `Revise (round ${reviseRound + 1})`
          : CHANGE_TASK_LABEL[step];
    rows.push({
      key: `next-${step}`,
      label,
      help: CHANGE_TASK_HELP[step],
      state: change.held ? "held" : "next",
      stateLabel: !change.held && step === "merge" && change.githubChecks?.waitingSince ? "Waiting" : undefined,
      detail: change.held ?? (step === "merge" && change.githubChecks?.waitingSince ? "Waiting for checks on GitHub." : "Not started yet."),
      free: FREE_JOB_TYPES.includes(step),
    });
  }

  if (change.next === "decision") {
    rows.push({
      key: "decision",
      label: "Your decision",
      help: "A person accepts or rejects the change in the review queue. Accepting merges it.",
      state: "waiting",
      detail: change.itemId ? (
        <Link to={`/projects/${item.projectId}/queue/${change.itemId}`}>Review the change</Link>
      ) : (
        "The review item could not be found."
      ),
      free: true,
    });
  } else if (changeItem?.decision && changeItem.decision.mode !== "auto") {
    const d = changeItem.decision;
    const outside = d.mode === "outside";
    const accepted = changeItem.status === "accepted";
    rows.push({
      key: "decision",
      label: outside ? "Decided on GitHub" : "Decision",
      help: outside
        ? "The pull request was merged or closed on GitHub, not through the shipyard. The shipyard noticed and recorded it."
        : "A person accepted or rejected the change in the review queue.",
      state: accepted ? "done" : "failed",
      stateLabel: outside
        ? accepted
          ? "Merged on GitHub"
          : "Closed on GitHub"
        : accepted
          ? "Accepted and merged"
          : "Rejected",
      detail: (
        <>
          {outside ? "Recorded" : `By ${actorLabel(d.by)}`} on {formatDateTime(d.at)}
          {d.note ? (
            <>
              : <em>{d.note}</em>
            </>
          ) : (
            "."
          )}
        </>
      ),
      free: true,
    });
  }
  return rows;
}

/**
 * The path of a built change, task by task: build, pull request, review rounds,
 * revisions and merge, with the job, state and cost of each, the change's one
 * budget, and a way to start the next task when the chain has stopped.
 */
export function ChangePipeline({
  item,
  change,
  jobs,
  changeItem,
  project,
  activeJob,
  onStarted,
}: {
  item: WorkItem;
  change: WorkChange | undefined;
  /** This work item's jobs, oldest first. */
  jobs: ListedJob[];
  changeItem: QueueItem | undefined;
  project: Project | undefined;
  /** The job that stops a start now: one of this item's, or any when the project's jobs at a time are all in use. */
  activeJob: ListedJob | undefined;
  onStarted: () => void;
}) {
  const { current, earlier } = splitAttempts(jobs);
  const rows = pipelineRows(item, change, current, changeItem);
  const running = current.find((j) => isJobActive(j.status));
  const nextTask = change && isChangeTask(change.next) ? change.next : undefined;
  const repo = githubRepoOf(project?.repo.remote);

  return (
    <div className="pipeline">
      {change?.pr ? (
        <p className="pipeline-pr">
          <Button component="a" variant="default" href={change.pr.url} target="_blank" rel="noreferrer noopener">
            Pull request {change.pr.repo} #{change.pr.number} ↗
          </Button>{" "}
          <span className="muted">Opened by the shipyard. Reviews and revisions are posted there as comments.</span>
        </p>
      ) : change ? (
        <p className="muted">
          {change.next === "open-pr"
            ? "The pull request has not been opened yet."
            : repo
              ? "This change has no pull request, so it is reviewed here and merges into the local checkout."
              : "This project has no GitHub repository, so there is no pull request: the change is reviewed here and merges into the local checkout."}
        </p>
      ) : null}

      {rows.length === 0 ? (
        <p className="muted">No task has run yet.</p>
      ) : (
        <div className="table-wrap">
          <Table className="pipeline-table">
            <Table.Thead>
              <Table.Tr>
                <Table.Th>Task</Table.Th>
                <Table.Th>State</Table.Th>
                <Table.Th>What happened</Table.Th>
                <Table.Th className="num">Cost</Table.Th>
              </Table.Tr>
            </Table.Thead>
            <Table.Tbody>
              {rows.map((row) => (
                <Table.Tr key={row.key} className={`pipeline-row pipeline-${row.state}`}>
                  <Table.Td>
                    <strong title={row.help}>{row.label}</strong>
                    {row.job?.startedBy.kind === "system" && row.job.startedBy.id === "pipeline" ? null : row.job ? (
                      <div className="muted pipeline-by">started by {actorLabel(row.job.startedBy)}</div>
                    ) : null}
                  </Table.Td>
                  <Table.Td>
                    <Tag tone={ROW_STATE_TONE[row.state]}>{row.stateLabel ?? ROW_STATE_LABEL[row.state]}</Tag>
                  </Table.Td>
                  <Table.Td>
                    {row.detail ? <div className="pipeline-detail">{row.detail}</div> : null}
                    {row.job && skillsUsedLine([row.job]) ? <div className="muted">{skillsUsedLine([row.job])}</div> : null}
                    {row.job ? (
                      <div>
                        <Link to={`/projects/${row.job.projectId}/jobs/${row.job.id}`}>{isJobActive(row.job.status) ? "Follow the job" : "Job log"}</Link>
                      </div>
                    ) : null}
                  </Table.Td>
                  <Table.Td className="num nowrap">
                    {row.job ? (row.free ? <span className="muted">No cost</span> : formatUsd(row.job.spentUsd)) : ""}
                  </Table.Td>
                </Table.Tr>
              ))}
            </Table.Tbody>
          </Table>
        </div>
      )}

      {change ? <SendBackNotes change={change} /> : null}

      {change?.githubChecks && !change.sentBack ? <GithubChecksNote change={change} /> : null}

      {change ? (
        <p className="pipeline-budget">
          <strong>
            {formatUsd(change.spentUsd)} of {formatUsd(change.budgetUsd)} spent
          </strong>{" "}
          <span className="muted">
            One budget covers the whole change, from build to merge.
            {running && !FREE_JOB_TYPES.includes(running.type)
              ? ` The running task has spent ${formatUsd(running.spentUsd)} so far, which is added when it ends.`
              : ""}
          </span>
        </p>
      ) : null}

      {change && nextTask && !running ? (
        <StartTask
          item={item}
          change={change}
          task={nextTask}
          activeJob={activeJob}
          onStarted={onStarted}
        />
      ) : null}

      {earlier.length > 0 ? (
        <details className="pipeline-earlier">
          <summary>
            Earlier attempts ({earlier.length} {earlier.length === 1 ? "job" : "jobs"})
          </summary>
          <ul>
            {earlier.map((j) => (
              <li key={j.id}>
                {CHANGE_TASK_LABEL[j.type as Step]}: {JOB_STATUS_LABEL[j.status].toLowerCase()},{" "}
                {formatDateTime(j.createdAt)}. <Link to={`/projects/${j.projectId}/jobs/${j.id}`}>Job log</Link>
              </li>
            ))}
          </ul>
        </details>
      ) : null}
    </div>
  );
}

/**
 * Why the shipyard sent the change back before merging (a conflict with the
 * target, or checks failing after it brought the target in), the earlier send-backs,
 * and the update commit the merge relies on.
 */
function SendBackNotes({ change }: { change: WorkChange }) {
  const current = change.sentBack;
  const earlier = (change.sendBacks ?? []).filter((s) => s !== current && s.at !== current?.at);
  const update = change.update;
  if (!current && earlier.length === 0 && !update) return null;
  return (
    <>
      {current ? (
        <Note tone="warn" role="alert">
          <p>
            <strong>
              Sent back before merging:{" "}
              {current.reason === "conflict"
                ? `bringing ${current.target} into the change conflicts.`
                : current.reason === "github-checks"
                  ? "checks failed on GitHub."
                  : `the checks failed after bringing ${current.target} into the change.`}
            </strong>{" "}
            A revision resolves it, then the agent reviews the change again. Each send-back counts as one of the
            change's review rounds.
          </p>
          {current.files.length > 0 ? (
            <ul>
              {current.files.map((f) => (
                <li key={f}>
                  <code>{f}</code>
                </li>
              ))}
            </ul>
          ) : null}
          {current.githubChecks?.length ? <GithubCheckList checks={current.githubChecks} /> : null}
          {(current.githubChecks ?? []).filter((c) => c.logTail).map((c) => (
            <details key={`log-${c.name}`}>
              <summary>
                Failed log of <code>{c.name}</code>
              </summary>
              <pre className="preserve">{c.logTail}</pre>
            </details>
          ))}
          {current.checks.filter((c) => !c.ok).map((c) => (
            <details key={c.command}>
              <summary>
                <code>{c.command}</code> failed{c.exitCode !== null ? ` (exit code ${c.exitCode})` : ""}
              </summary>
              <pre className="preserve">{c.outputTail}</pre>
            </details>
          ))}
        </Note>
      ) : null}
      {update && !current ? (
        <p className="muted">
          The shipyard merged {update.targetCommit.slice(0, 7)} from the target into the branch as{" "}
          <code>{update.commit.slice(0, 7)}</code> on {formatDateTime(update.at)}
          {update.checkedAt
            ? update.checks.every((c) => c.ok)
              ? `; the checks passed after it (${update.checks.length}).`
              : "; checks failed after it."
            : "; the checks have not run after it yet."}
        </p>
      ) : null}
      {earlier.length > 0 ? (
        <details className="pipeline-earlier">
          <summary>
            Earlier send-backs ({earlier.length})
          </summary>
          <ul>
            {earlier.map((s) => (
              <li key={s.at}>
                {formatDateTime(s.at)}: {s.reason === "conflict"
                  ? `conflict in ${s.files.join(", ") || "the branch"}`
                  : s.reason === "github-checks"
                    ? `checks failing on GitHub: ${(s.githubChecks ?? []).map((c) => c.name).join(", ")}`
                    : "failing checks"}
              </li>
            ))}
          </ul>
        </details>
      ) : null}
    </>
  );
}

const CHECK_STATE: Record<GithubCheck["state"], { label: string; tone: Tone }> = {
  running: { label: "Running", tone: "accent" },
  passed: { label: "Passed", tone: "ok" },
  failed: { label: "Failed", tone: "danger" },
};

/** The checks GitHub reported for one commit: name, state and link. */
function GithubCheckList({ checks }: { checks: GithubCheck[] }) {
  return (
    <ul className="github-checks">
      {checks.map((check, index) => (
        <li key={`${check.name}-${index}`}>
          <Tag tone={CHECK_STATE[check.state].tone}>{CHECK_STATE[check.state].label}</Tag>{" "}
          <a href={check.url} target="_blank" rel="noreferrer noopener">
            {check.name} ↗
          </a>
          {check.workflowPath ? (
            <>
              {" "}
              <span className="muted">
                (<code>{check.workflowPath}</code>)
              </span>
            </>
          ) : null}
        </li>
      ))}
    </ul>
  );
}

/** The checks GitHub reported for the change's head commit, and whether the merge waits for them. */
function GithubChecksNote({ change }: { change: WorkChange }) {
  const state = change.githubChecks!;
  if (state.headCommit !== change.headCommit) return null;
  const waiting = change.next === "merge" && state.waitingSince !== undefined;
  if (!waiting && state.checks.length === 0) return null;
  return (
    <Note tone={waiting ? "info" : state.checks.some((c) => c.state === "failed") ? "warn" : "info"} role="status">
      <p>
        <strong>{waiting ? "Waiting for checks on GitHub" : "Checks on GitHub"}</strong>{" "}
        <span className="muted">
          {waiting
            ? state.checks.length === 0
              ? `for ${state.headCommit.slice(0, 7)}: none reported yet. Without any after two minutes, the change merges as without CI.`
              : `for ${state.headCommit.slice(0, 7)}, since ${formatDateTime(state.waitingSince!)}. The merge is tried again each minute; after 30 minutes the change goes to a person.`
            : `for ${state.headCommit.slice(0, 7)}.`}
        </span>
      </p>
      {state.checks.length > 0 ? <GithubCheckList checks={state.checks} /> : null}
    </Note>
  );
}

/** Starts the change's next task by hand: how a held or failed step is resumed. */
function StartTask({
  item,
  change,
  task,
  activeJob,
  onStarted,
}: {
  item: WorkItem;
  change: WorkChange;
  task: ChangeTask;
  activeJob: ListedJob | undefined;
  onStarted: () => void;
}) {
  const free = FREE_JOB_TYPES.includes(task);
  const [budget, setBudget] = useState("2");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<Error | undefined>(undefined);

  const amount = Number(budget);
  const valid = free || isBudget(budget);
  const left = Math.max(0, change.budgetUsd - change.spentUsd);
  const label = CHANGE_TASK_LABEL[task].toLowerCase();

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (!valid) return;
    setBusy(true);
    setError(undefined);
    try {
      await api.startJob(item.projectId, {
        type: task,
        ...(free ? {} : { budgetUsd: amount }),
        params: { workItemId: item.id },
      });
      onStarted();
    } catch (e) {
      setError(e instanceof Error ? e : new Error(String(e)));
      setBusy(false);
    }
  }

  return (
    <Note tone={change.held ? "warn" : "info"} className="pipeline-held" role={change.held ? "alert" : undefined}>
      {change.held ? (
        <>
          <p>
            <strong>The chain stopped before “{CHANGE_TASK_LABEL[task]}”.</strong>
          </p>
          <p className="preserve">{change.held}</p>
          <p>
            Nothing was lost: the branch{change.pr ? ", the pull request" : ""} and the review rounds are as they were.
            Start the task to carry on.
          </p>
        </>
      ) : (
        <p>
          <strong>Next: {label}.</strong> {CHANGE_TASK_HELP[task]} It normally starts on its own; you can start it here.
        </p>
      )}
      {activeJob ? (
        <p>
          {activeJob.params?.workItemId === item.id
            ? "A job is running for this work item. "
            : "Another job is running for this project and no slot is free. "}
          <Link to={`/projects/${activeJob.projectId}/jobs/${activeJob.id}`}>Follow it</Link>. The task can start once it ends.
        </p>
      ) : (
        <form className="start-job plain" onSubmit={submit}>
          {free ? null : (
            <BudgetInput
              label="Budget to add (US dollars)"
              value={budget}
              onChange={setBudget}
              hint={
                <>
                  Added to the change's budget, of which {formatUsd(left)} is left. This task and the ones after it
                  draw on the total.
                </>
              }
            />
          )}
          <Button type="submit" disabled={busy || !valid}>
            {busy ? "Starting…" : `Start: ${label}`}
          </Button>
          {free ? <span className="field-hint">This task calls no agent and costs nothing.</span> : null}
          {error ? <ErrorNote error={error} /> : null}
        </form>
      )}
    </Note>
  );
}

/** The pull request of a change, or a plain statement that it has none. For places that only need one line. */
export function PullRequestLine({ change }: { change: Pick<WorkChange, "pr"> }) {
  return change.pr ? (
    <>
      Pull request <PullRequestLink pr={change.pr} />
    </>
  ) : (
    <span className="muted">No pull request (local flow)</span>
  );
}
