import { Table } from "@mantine/core";
import { Link } from "react-router-dom";
import type { Activity } from "../../../src/core/types";
import { formatDateTime } from "../lib/model";
import { ActorText } from "./ui";

export const ACTION_LABEL: Record<string, string> = {
  "project.created": "Created the project",
  "project.updated": "Changed the project's definition",
  "work.created": "Added a work item",
  "work.status": "Work item moved",
  "work.dropped": "Dropped a work item",
  "work.restored": "Restored a dropped work item",
  "work.reshaped": "Sent a work item's accepted spec back to shaping",
  "work.issue-reread": "Read a work item's GitHub issue again",
  "change.merged": "Merged a change an agent built",
  "change.rejected": "Rejected a change an agent built",
  "change.built": "An agent built a change",
  "change.revised": "An agent revised a change after review",
  "change.pr-opened": "Opened a pull request",
  "change.reviewed": "An agent reviewed a change",
  "change.held": "A change's chain stopped; it waits for the owner",
  "change.over-limit": "A change's account was stored over the length limit, marked",
  "item.over-limit": "An item was stored over the length limit, marked",
  "change.merged-outside": "A change's pull request was merged on GitHub, outside the shipyard",
  "change.closed-outside": "A change's pull request was closed on GitHub, outside the shipyard",
  "change.branch-kept": "Rejected a change and kept its branch",
  "change.branch-continued": "A build continued from a kept branch",
  "change.branch-removed": "Removed a kept branch and its worktree",
  "change.remote-branch-deleted": "Deleted a kept branch on GitHub",
  "change.branch-held": "A kept branch could not be removed or used",
  "policy.tier-proposed": "Proposed a tier for a code area",
  "item.proposed": "Proposed an item",
  "item.accepted": "Accepted an item",
  "item.rejected": "Rejected an item",
  "job.started": "Started a job",
  "job.succeeded": "Job finished",
  "job.failed": "Job failed",
  "job.cancelled": "Cancelled a job",
  "job.stopped-budget": "Job stopped at its budget",
  "policy.area-added": "Added a code area to the autonomy policy",
  "policy.area-updated": "Updated a code area in the autonomy policy",
  "policy.area-removed": "Removed a code area from the autonomy policy",
  "policy.tier-changed": "Changed a tier in the autonomy policy",
  "policy.loosened": "Autonomy loosened: agents may do more",
  "policy.tightened": "Autonomy tightened automatically",
  "memory.updated": "Edited a memory entry",
  "memory.retired": "Retired a memory entry",
};

/**
 * Shown highlighted so they are not missed: changes to how much agents may do, and a
 * merge that happened on GitHub without passing through the shipyard's tier rules.
 */
export const ATTENTION = new Set(["policy.tightened", "policy.loosened", "change.merged-outside"]);

/** Where an activity line's subject lives in the app, if it can be linked. */
export function refLink(a: Activity): string | undefined {
  const ref = a.ref;
  if (!ref) return undefined;
  switch (ref.type) {
    case "project":
      return `/projects/${ref.id}`;
    case "job":
      // Without a project the old path resolves the job's project when opened.
      return a.projectId ? `/projects/${a.projectId}/jobs/${ref.id}` : `/jobs/${ref.id}`;
    case "item":
      return a.projectId ? `/projects/${a.projectId}/queue/${ref.id}?status=all` : undefined;
    case "work":
      return a.projectId ? `/projects/${a.projectId}/work/${ref.id}` : undefined;
    case "memory":
      // A retired entry no longer exists, so there is nothing to open.
      return a.projectId && ref.kind && a.action !== "memory.retired"
        ? `/projects/${a.projectId}/memory/${ref.kind}/${ref.id}`
        : undefined;
  }
}

/** Activity rows, newest first as given. With `projectName` it adds a Project column. */
export function ActivityTable({ rows, projectName }: { rows: Activity[]; projectName?: (id: string) => string }) {
  return (
    <div className="table-wrap">
      <Table>
        <Table.Thead>
          <Table.Tr>
            <Table.Th>When</Table.Th>
            <Table.Th>Who</Table.Th>
            <Table.Th>What</Table.Th>
            {projectName ? <Table.Th>Project</Table.Th> : null}
          </Table.Tr>
        </Table.Thead>
        <Table.Tbody>
          {rows.map((a, i) => (
            <Table.Tr key={`${a.at}-${i}`} className={ATTENTION.has(a.action) ? "row-attention" : undefined}>
              <Table.Td className="nowrap">{formatDateTime(a.at)}</Table.Td>
              <Table.Td>
                <ActorText actor={a.actor} />
              </Table.Td>
              <Table.Td>
                <strong>{ACTION_LABEL[a.action] ?? a.action}</strong>
                {a.subject ?? a.ref?.id ? (
                  <>
                    {" "}
                    {refLink(a) ? (
                      <Link to={refLink(a)!}>
                        <code>{a.subject ?? a.ref?.id}</code>
                      </Link>
                    ) : (
                      <code>{a.subject ?? a.ref?.id}</code>
                    )}
                  </>
                ) : null}
                {a.detail ? <div className="muted">{a.detail}</div> : null}
              </Table.Td>
              {projectName ? (
                <Table.Td>
                  {a.projectId ? (
                    <Link to={`/projects/${a.projectId}`}>{projectName(a.projectId)}</Link>
                  ) : (
                    <span className="muted">None</span>
                  )}
                </Table.Td>
              ) : null}
            </Table.Tr>
          ))}
        </Table.Tbody>
      </Table>
    </div>
  );
}
