import { useMemo } from "react";
import type { ChangePayload, ChangedFile, CheckResult, CodeArea, Tier } from "../../../src/core/types";
import { api } from "../api";
import { TIER_CHANGE_HELP, shortCommit } from "../lib/model";
import { useAsync } from "../lib/useAsync";
import { ErrorNote, Loading, TierBadge } from "./ui";

export function isChangePayload(payload: unknown): payload is ChangePayload {
  const p = payload as Partial<ChangePayload> | undefined;
  return (
    !!p &&
    typeof p.workItemId === "string" &&
    typeof p.branch === "string" &&
    typeof p.baseCommit === "string" &&
    typeof p.headCommit === "string" &&
    Array.isArray(p.files) &&
    Array.isArray(p.checks) &&
    typeof p.tier === "number"
  );
}

/** The label the core uses in `outsideSpec` for paths that are in no code area. */
const NO_AREA = "(no area)";

const FILE_STATUS_LABEL: Record<ChangedFile["status"], string> = {
  added: "Added",
  modified: "Modified",
  deleted: "Deleted",
  renamed: "Renamed",
};

function formatDuration(ms: number): string {
  if (ms < 1000) return `${ms} ms`;
  const seconds = ms / 1000;
  if (seconds < 60) return `${seconds.toFixed(seconds < 10 ? 1 : 0)} s`;
  return `${Math.floor(seconds / 60)} min ${Math.round(seconds % 60)} s`;
}

/**
 * The structured part of a change: where it was built, the files it touches
 * grouped by code area with the tier of each, the governing tier, the checks
 * the shipyard ran, and a warning for anything the spec did not name.
 * `areas` are the project's code areas, for names.
 */
export function ChangeDetails({ change, areas }: { change: ChangePayload; areas: CodeArea[] | undefined }) {
  const names = new Map((areas ?? []).map((a) => [a.id, a.name]));
  const outside = new Set(change.outsideSpec ?? []);

  // Group by area, keeping the order in which areas first appear; paths in no area go last.
  const groups: { areaId: string | null; tier: Tier; files: ChangedFile[] }[] = [];
  for (const file of change.files) {
    let group = groups.find((g) => g.areaId === file.areaId);
    if (!group) {
      group = { areaId: file.areaId, tier: file.tier, files: [] };
      groups.push(group);
    }
    group.files.push(file);
  }
  groups.sort((x, y) => Number(x.areaId === null) - Number(y.areaId === null));

  const areaLabel = (id: string) => (id === NO_AREA ? "paths in no code area" : (names.get(id) ?? id));
  const failed = change.checks.filter((c) => !c.ok);

  return (
    <div className="change-details">
      {outside.size > 0 ? (
        <div className="note note-warn" role="alert">
          <p>
            <strong>This change goes beyond the accepted spec.</strong>
          </p>
          <p>
            The spec did not name {outside.size === 1 ? "this area" : "these areas"}, but the change touches{" "}
            {outside.size === 1 ? "it" : "them"}: {[...outside].map(areaLabel).join(", ")}. Check that this is work you
            authorised before accepting.
          </p>
        </div>
      ) : null}

      <section>
        <h3>Files changed</h3>
        <p className="muted">
          {change.files.length} {change.files.length === 1 ? "file" : "files"} on branch <code>{change.branch}</code>,
          from <code title={change.baseCommit}>{shortCommit(change.baseCommit)}</code> to{" "}
          <code title={change.headCommit}>{shortCommit(change.headCommit)}</code>. The shipyard worked out the areas
          and tiers from git and the policy; the agent cannot set them.
        </p>
        {change.files.length === 0 ? <p className="note note-warn">This change lists no files.</p> : null}
        {groups.map((group) => {
          const key = group.areaId ?? NO_AREA;
          return (
            <div className="change-area" key={key}>
              <div className="change-area-head">
                <span>
                  {group.areaId === null ? (
                    <strong>In no code area</strong>
                  ) : (
                    <>
                      <strong>{names.get(group.areaId) ?? group.areaId}</strong> <code>{group.areaId}</code>
                    </>
                  )}
                  {outside.has(key) ? <span className="badge unreviewed change-outside">Not in the spec</span> : null}
                </span>
                <TierBadge tier={group.tier} context="change" />
              </div>
              {group.areaId === null ? (
                <p className="muted change-area-note">A path in no area is governed as tier 3.</p>
              ) : null}
              <ul className="change-files">
                {group.files.map((file) => (
                  <li key={file.path}>
                    <span className={`file-status file-${file.status}`}>{FILE_STATUS_LABEL[file.status]}</span>
                    <code>{file.path}</code>
                    {file.tier !== group.tier ? <TierBadge tier={file.tier} context="change" /> : null}
                  </li>
                ))}
              </ul>
            </div>
          );
        })}
        <p className="change-governing">
          Governing tier: <TierBadge tier={change.tier} context="change" />{" "}
          <span className="muted">
            the most restrictive tier among these files. {TIER_CHANGE_HELP[change.tier]}
            {change.tier === 2 && change.files.length > 0 && change.files.every((f) => f.tier === 1)
              ? " Every file is in a tier 1 area, but a change only merges on its own when at least one check ran and all passed."
              : ""}
          </span>
        </p>
      </section>

      <section>
        <h3>Checks</h3>
        {change.checks.length === 0 ? (
          <p className="note note-warn">
            No checks ran: this project has no check commands. Nothing but your reading stands between this change and
            the default branch.
          </p>
        ) : (
          <>
            <p className="muted">
              The shipyard ran these in the build's worktree after the agent finished. The agent cannot run commands
              itself.{" "}
              {failed.length === 0
                ? "All passed."
                : `${failed.length} of ${change.checks.length} failed.`}
            </p>
            <ul className="checks">
              {change.checks.map((check, i) => (
                <CheckRow key={i} check={check} />
              ))}
            </ul>
          </>
        )}
      </section>
    </div>
  );
}

function CheckRow({ check }: { check: CheckResult }) {
  return (
    <li className={check.ok ? "check check-ok" : "check check-failed"}>
      <details open={!check.ok}>
        <summary>
          <span className={check.ok ? "badge status status-accepted" : "badge status status-rejected"}>
            {check.ok ? "Passed" : "Failed"}
          </span>
          <code>{check.command}</code>
          <span className="muted">
            {formatDuration(check.durationMs)}
            {check.ok ? "" : check.exitCode === null ? " · stopped before it exited" : ` · exit code ${check.exitCode}`}
          </span>
        </summary>
        {check.outputTail.trim() ? (
          <pre className="check-output">{check.outputTail}</pre>
        ) : (
          <p className="muted">The command printed nothing.</p>
        )}
      </details>
    </li>
  );
}

// -------------------------------------------------------------------- diff

type DiffLine = { type: "add" | "del" | "context" | "hunk" | "meta"; text: string; oldNo?: number; newNo?: number };
interface DiffFile {
  path: string;
  oldPath?: string;
  note?: string;
  added: number;
  removed: number;
  lines: DiffLine[];
}

function stripPrefix(path: string): string {
  const clean = path.replace(/\t.*$/, "").replace(/^"(.*)"$/, "$1");
  return clean === "/dev/null" ? clean : clean.replace(/^[ab]\//, "");
}

/** Splits a unified git diff into files and typed lines. Unknown lines are kept as context, never dropped. */
export function parseDiff(diff: string): DiffFile[] {
  const files: DiffFile[] = [];
  let file: DiffFile | undefined;
  let inHunk = false;
  let oldNo = 0;
  let newNo = 0;
  const raw = diff.split("\n");
  if (raw[raw.length - 1] === "") raw.pop();
  for (const line of raw) {
    if (line.startsWith("diff --git ")) {
      const match = /^diff --git a\/(.*) b\/(.*)$/.exec(line);
      file = { path: match?.[2] ?? line.slice("diff --git ".length), added: 0, removed: 0, lines: [] };
      files.push(file);
      inHunk = false;
      continue;
    }
    if (!file) {
      // Text before the first file header (should not happen for git output).
      file = { path: "(diff)", added: 0, removed: 0, lines: [] };
      files.push(file);
    }
    if (!inHunk) {
      if (line.startsWith("@@")) {
        // falls through to the hunk handling below
      } else {
        if (line.startsWith("--- ")) {
          const p = stripPrefix(line.slice(4));
          if (p !== "/dev/null") file.oldPath = p;
        } else if (line.startsWith("+++ ")) {
          const p = stripPrefix(line.slice(4));
          if (p !== "/dev/null") file.path = p;
          else if (file.oldPath) file.path = file.oldPath;
        } else if (line.startsWith("new file")) file.note = "new file";
        else if (line.startsWith("deleted file")) file.note = "deleted";
        else if (line.startsWith("rename from ")) file.oldPath = line.slice("rename from ".length);
        else if (line.startsWith("rename to ")) {
          file.path = line.slice("rename to ".length);
          file.note = "renamed";
        } else if (line.startsWith("Binary files") || line.startsWith("GIT binary patch")) {
          file.note = "binary file";
        }
        continue;
      }
    }
    if (line.startsWith("@@")) {
      const match = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
      oldNo = match ? Number(match[1]) : 0;
      newNo = match ? Number(match[2]) : 0;
      inHunk = true;
      file.lines.push({ type: "hunk", text: line });
    } else if (line.startsWith("+")) {
      file.lines.push({ type: "add", text: line.slice(1), newNo: newNo++ });
      file.added++;
    } else if (line.startsWith("-")) {
      file.lines.push({ type: "del", text: line.slice(1), oldNo: oldNo++ });
      file.removed++;
    } else if (line.startsWith("\\")) {
      file.lines.push({ type: "meta", text: line.slice(2) });
    } else {
      file.lines.push({ type: "context", text: line.startsWith(" ") ? line.slice(1) : line, oldNo: oldNo++, newNo: newNo++ });
    }
  }
  return files;
}

/** Files longer than this start collapsed, so one generated file does not bury the rest. */
const COLLAPSE_OVER_LINES = 400;

/** The diff of a change item, loaded from the server and rendered file by file. */
export function ChangeDiffView({ projectId, itemId }: { projectId: string; itemId: string }) {
  const loaded = useAsync(() => api.getChangeDiff(projectId, itemId), [projectId, itemId]);
  const files = useMemo(() => (loaded.data ? parseDiff(loaded.data.diff) : []), [loaded.data]);

  if (loaded.error) return <ErrorNote error={loaded.error} onRetry={() => void loaded.reload()} />;
  if (!loaded.data) return <Loading what="Loading the diff" />;

  if (!loaded.data.available) {
    return (
      <p className="note note-info">
        The diff is no longer available. The branch was removed and its commits can no longer be found, which is
        normal after a change is rejected.
      </p>
    );
  }
  if (files.length === 0) return <p className="note note-warn">The diff is empty.</p>;

  const added = files.reduce((n, f) => n + f.added, 0);
  const removed = files.reduce((n, f) => n + f.removed, 0);
  return (
    <div className="diff">
      <p className="muted">
        {files.length} {files.length === 1 ? "file" : "files"}, <span className="diff-added-count">+{added}</span>{" "}
        <span className="diff-removed-count">−{removed}</span> lines.
      </p>
      {loaded.data.truncated ? (
        <p className="note note-warn" role="alert">
          <strong>This diff was cut short because it is very large.</strong> What is shown below is not the whole
          change. Read the rest in the branch itself before accepting.
        </p>
      ) : null}
      {files.map((file, i) => (
        <details className="diff-file" key={`${file.path}-${i}`} open={file.lines.length <= COLLAPSE_OVER_LINES}>
          <summary>
            <code>{file.path}</code>
            {file.note ? <span className="badge kind">{file.note}</span> : null}
            {file.oldPath && file.oldPath !== file.path ? <span className="muted">was {file.oldPath}</span> : null}
            <span className="diff-counts">
              <span className="diff-added-count">+{file.added}</span>{" "}
              <span className="diff-removed-count">−{file.removed}</span>
            </span>
          </summary>
          {file.lines.length === 0 ? (
            <p className="muted diff-empty">
              {file.note === "binary file" ? "Binary file; its content is not shown." : "No line changes to show."}
            </p>
          ) : (
            <div className="diff-scroll">
              <table className="diff-table">
                <tbody>
                  {file.lines.map((line, n) =>
                    line.type === "hunk" || line.type === "meta" ? (
                      <tr key={n} className={`diff-${line.type}`}>
                        <td colSpan={4}>{line.text}</td>
                      </tr>
                    ) : (
                      <tr key={n} className={`diff-${line.type}`}>
                        <td className="diff-no">{line.oldNo ?? ""}</td>
                        <td className="diff-no">{line.newNo ?? ""}</td>
                        <td className="diff-sign" aria-label={line.type === "add" ? "added" : line.type === "del" ? "removed" : undefined}>
                          {line.type === "add" ? "+" : line.type === "del" ? "−" : ""}
                        </td>
                        <td className="diff-text">{line.text}</td>
                      </tr>
                    ),
                  )}
                </tbody>
              </table>
            </div>
          )}
        </details>
      ))}
    </div>
  );
}
