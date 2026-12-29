import { SegmentedControl, Table, Tooltip } from "@mantine/core";
import { useState } from "react";
import { Link } from "react-router-dom";
import type { Coverage, Headline, MetricsDays, ProjectMetrics } from "../../../src/server/metrics";
import { api } from "../api";
import { formatDuration, formatUsd, TIER_REASON_LABELS } from "../lib/model";
import { useAsync } from "../lib/useAsync";
import { Empty, ErrorNote, Loading } from "./ui";

const PERIODS = [
  { value: "7", label: "7 days" },
  { value: "30", label: "30 days" },
  { value: "90", label: "90 days" },
  { value: "all", label: "All time" },
];

const NONE = "—";
const duration = (ms: number | null) => (ms === null ? NONE : formatDuration(ms));
const usd = (value: number | null) => (value === null ? NONE : formatUsd(value));

/** "covers 11 of 14", only when some items were left out for lack of a recorded field. */
function covers(c: Coverage): string {
  return c.of < c.total ? ` (${c.of} of ${c.total})` : "";
}

/** The headline numbers of one period, one line each, in the order of the table. */
function headlineValues(h: Headline): string[] {
  const share = h.untouched.share === null ? "" : `, ${Math.round(h.untouched.share * 100)}%`;
  return [
    String(h.merged),
    String(h.dropped),
    `median ${duration(h.timeToMergeMs.median)}, slowest ${duration(h.timeToMergeMs.slowest)}${covers(h.timeToMergeMs)}`,
    `median ${duration(h.waitingMs.median)}${covers(h.waitingMs)}`,
    `${h.untouched.count}${share}${covers(h.untouched)}`,
    `${h.decisionsPerMerged.average === null ? NONE : h.decisionsPerMerged.average.toFixed(1)}${covers(h.decisionsPerMerged)}`,
    `median ${h.rounds.median ?? NONE} (1 or none: ${h.rounds.oneOrNone}, 2: ${h.rounds.two}, 3 or more: ${h.rounds.threeOrMore})${covers(h.rounds)}`,
    `median ${usd(h.costUsd.median)}, total ${formatUsd(h.costUsd.sumUsd)}${covers(h.costUsd)}`,
    `${formatUsd(h.spentNotMergedUsd.sumUsd)}${covers(h.spentNotMergedUsd)}`,
  ];
}

/** In the order of headlineValues; each help follows the Flow metrics table of docs/contract.md. */
const HEADLINE_LABELS = [
  { label: "Merged changes", help: "Work items merged in the period." },
  { label: "Dropped", help: "Work items dropped in the period." },
  {
    label: "Time to merge",
    help: "From when a work item was created until it was merged. Shown as the median and the slowest.",
  },
  {
    label: "Time waiting for a person",
    help: "Per merged item, the time its queue items waited until a person decided them. Time before an automatic decision is not counted. Shown as the median.",
  },
  {
    label: "Untouched",
    help: "Merged items where no person decided any of their queue items. Shown as a count and as a share of the items it covers.",
  },
  {
    label: "Decisions per merged change",
    help: "Decisions a person made on a merged item's queue items: spec, change, budget and replaced items. Shown as the average.",
  },
  {
    label: "Rounds per change",
    help: "Rounds a merged change used: its reviews plus its send-backs. Shown as the median, and how many changes used 1 or none, 2, or 3 and more.",
  },
  {
    label: "Cost per merged change",
    help: "What all the jobs of a merged item spent. Shown as the median and the total.",
  },
  { label: "Spent on work not merged", help: "What the jobs of items dropped in the period spent." },
];

/** The Metrics tab of a project: how its finished work flowed in the chosen period. */
export function MetricsPanel({ projectId }: { projectId: string }) {
  const [period, setPeriod] = useState("30");
  const days: MetricsDays = period === "all" ? "all" : (Number(period) as 7 | 30 | 90);
  const metrics = useAsync(() => api.getMetrics(projectId, days), [projectId, period]);
  return (
    <section>
      <div className="section-head">
        <h2>Metrics</h2>
        <SegmentedControl aria-label="Period" data={PERIODS} value={period} onChange={setPeriod} />
      </div>
      <p className="section-lead">
        Computed from the yard's records when the page is opened. A work item counts in the period in which it
        was merged or dropped. A number marked "(11 of 14)" covers only the items whose records hold what it needs.
      </p>
      {metrics.error ? <ErrorNote error={metrics.error} onRetry={() => void metrics.reload()} /> : null}
      {!metrics.data && !metrics.error ? <Loading what="Computing metrics" /> : null}
      {metrics.data ? <MetricsBody projectId={projectId} m={metrics.data} /> : null}
    </section>
  );
}

function MetricsBody({ projectId, m }: { projectId: string; m: ProjectMetrics }) {
  const unplaced =
    m.unplaced > 0 ? (
      <p className="muted">
        {m.unplaced} finished {m.unplaced === 1 ? "work item has" : "work items have"} no recorded finish time and
        {m.unplaced === 1 ? " is" : " are"} left out.
      </p>
    ) : null;
  if (m.empty) {
    return (
      <>
        <Empty title="No finished work in this period" />
        {unplaced}
      </>
    );
  }
  const current = headlineValues(m.headline);
  const previous = m.previous ? headlineValues(m.previous) : undefined;
  return (
    <>
      <h3>Headline numbers</h3>
      <div className="table-wrap">
        <Table>
          <Table.Thead>
            <Table.Tr>
              <Table.Th>Number</Table.Th>
              <Table.Th>This period</Table.Th>
              {previous ? <Table.Th>Previous period</Table.Th> : null}
            </Table.Tr>
          </Table.Thead>
          <Table.Tbody>
            {HEADLINE_LABELS.map(({ label, help }, i) => (
              <Table.Tr key={label}>
                <Table.Td>
                  {label}{" "}
                  <Tooltip label={help} multiline w={280} withArrow events={{ hover: true, focus: true, touch: false }}>
                    <span className="metric-help" tabIndex={0} aria-label={`What is ${label}?`}>
                      <svg viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                        <circle cx="12" cy="12" r="10" />
                        <path d="M9.1 9a3 3 0 0 1 5.8 1c0 2-3 3-3 3" />
                        <path d="M12 17h.01" />
                      </svg>
                    </span>
                  </Tooltip>
                </Table.Td>
                <Table.Td>{current[i]}</Table.Td>
                {previous ? <Table.Td className="muted">{previous[i]}</Table.Td> : null}
              </Table.Tr>
            ))}
          </Table.Tbody>
        </Table>
      </div>
      {unplaced}

      <h3>Why changes waited</h3>
      {m.reasons.rows.length === 0 ? (
        <p className="muted">No change in this period waited for a reason other than its files' tier{covers(m.reasons)}.</p>
      ) : (
        <div className="table-wrap">
          <Table>
            <Table.Thead>
              <Table.Tr>
                <Table.Th>Reason</Table.Th>
                <Table.Th>Changes</Table.Th>
                <Table.Th>Most recent</Table.Th>
              </Table.Tr>
            </Table.Thead>
            <Table.Tbody>
              {m.reasons.rows.map((row) => (
                <Table.Tr key={row.code}>
                  <Table.Td>{TIER_REASON_LABELS[row.code] ?? row.code}</Table.Td>
                  <Table.Td>{row.count}</Table.Td>
                  <Table.Td>
                    {row.recent.map((w, i) => (
                      <span key={w.id}>
                        {i > 0 ? ", " : null}
                        <Link to={`/projects/${projectId}/work/${w.id}`}>{w.title}</Link>
                      </span>
                    ))}
                  </Table.Td>
                </Table.Tr>
              ))}
            </Table.Tbody>
          </Table>
        </div>
      )}
      <p>
        {m.specWaits.waited} {m.specWaits.waited === 1 ? "spec" : "specs"} waited for the owner: {m.specWaits.openQuestions}{" "}
        had open questions, {m.specWaits.aboveTier1} named an area above tier 1{covers(m.specWaits)}.
      </p>

      <h3>Send-backs</h3>
      <p>
        Review findings: {m.sendBacks.reviewFindings}. Conflict: {m.sendBacks.conflict}. Checks failed after merging the
        target: {m.sendBacks.checks}. Checks failed on GitHub: {m.sendBacks.githubChecks}.
      </p>

      <h3>Default branch after a merge</h3>
      {m.defaultBranch.watched === 0 ? (
        <p className="muted">No merge was watched in this period (Watch the default branch after a merge is off, or nothing merged).</p>
      ) : (
        <p>
          Red on the default branch: {m.defaultBranch.red} of {m.defaultBranch.watched} watched merges
          {m.defaultBranch.share === null ? "" : ` (${Math.round(m.defaultBranch.share * 100)}%)`}. Time back to green: median{" "}
          {duration(m.defaultBranch.timeBackToGreenMs.median)}
          {covers(m.defaultBranch.timeBackToGreenMs)}.
        </p>
      )}

      <h3>Bugs by area</h3>
      {m.bugsByArea.length === 0 ? (
        <p className="muted">No fix of a bug or incident issue was merged in this period.</p>
      ) : (
        <>
          <p className="muted">
            Merged fixes of issues labelled bug, counted once in each area the change touched. An incident counts as two.
          </p>
          <div className="table-wrap">
            <Table>
              <Table.Thead>
                <Table.Tr>
                  <Table.Th>Area</Table.Th>
                  <Table.Th>Bugs</Table.Th>
                  <Table.Th>Tier now</Table.Th>
                </Table.Tr>
              </Table.Thead>
              <Table.Tbody>
                {m.bugsByArea.map((row) => (
                  <Table.Tr key={row.areaId}>
                    <Table.Td>{row.name}</Table.Td>
                    <Table.Td>{row.count}</Table.Td>
                    <Table.Td>{row.tier === null ? "no longer in the policy" : `Tier ${row.tier}`}</Table.Td>
                  </Table.Tr>
                ))}
              </Table.Tbody>
            </Table>
          </div>
        </>
      )}

      <h3>By week</h3>
      <div className="table-wrap">
        <Table>
          <Table.Thead>
            <Table.Tr>
              <Table.Th>Week of</Table.Th>
              <Table.Th>Merged</Table.Th>
              <Table.Th>Untouched</Table.Th>
              <Table.Th>Median time to merge</Table.Th>
              <Table.Th>Total cost</Table.Th>
            </Table.Tr>
          </Table.Thead>
          <Table.Tbody>
            {m.weeks.map((week) => (
              <Table.Tr key={week.weekStart}>
                <Table.Td>{week.weekStart}</Table.Td>
                <Table.Td>{week.merged}</Table.Td>
                <Table.Td>
                  {week.untouched.count}
                  {covers(week.untouched)}
                </Table.Td>
                <Table.Td>{duration(week.medianTimeToMergeMs)}</Table.Td>
                <Table.Td>
                  {formatUsd(week.costUsd.sumUsd)}
                  {covers(week.costUsd)}
                </Table.Td>
              </Table.Tr>
            ))}
          </Table.Tbody>
        </Table>
      </div>
    </>
  );
}
