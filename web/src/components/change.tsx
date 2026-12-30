import { useEffect, useMemo, useState, type ReactNode } from "react";
import type {
  BranchState,
  BranchStateKind,
  ChangeFacts,
  ChangePayload,
  ChangedFile,
  CheckResult,
  CodeArea,
  DecisionCard,
  LengthOverrun,
  ProofSet,
  ProofShot,
  PullRequestRef,
  ReviewFinding,
  ReviewRound,
  Tier,
  WorkChange,
} from "../../../src/core/types";
import { api } from "../api";
import { MAX_REVIEW_ROUNDS, TIER_CHANGE_HELP, formatDateTime, shortCommit } from "../lib/model";
import { glanceOf } from "../lib/glance";
import { useAsync } from "../lib/useAsync";
import { ErrorNote, Loading, Markdown, Note, Tag, TierBadge } from "./ui";

// ---------------------------------------------------------- length limits

/** The fields of a spec or change payload that the shipyard stored over their length limit. Empty for most. */
export function overrunsOf(payload: unknown): LengthOverrun[] {
  const list = (payload as { lengthOverruns?: unknown } | undefined)?.lengthOverruns;
  if (!Array.isArray(list)) return [];
  return list.filter(
    (entry): entry is LengthOverrun =>
      !!entry && typeof entry.field === "string" && typeof entry.count === "number" && typeof entry.limit === "number",
  );
}

/** One overrun in words, for the mark's tooltip: "body: 281 words; the limit is 250". */
function overrunText(overrun: LengthOverrun): string {
  return `${overrun.field}: ${overrun.count} ${overrun.unit === "entries" ? "entries" : "words"}; the limit is ${overrun.limit}`;
}

/**
 * A small mark beside a field stored over its length limit, or nothing. `field` names it as the
 * shipyard does ("body", "account", "acceptanceCriteria[2]"); a list name such as "card.attention"
 * also matches its entries ("card.attention[1]").
 */
export function OverLimitMark({ overruns, field }: { overruns: readonly LengthOverrun[] | undefined; field: string }) {
  const matching = (overruns ?? []).filter((overrun) => overrun.field === field || overrun.field.startsWith(`${field}[`));
  if (matching.length === 0) return null;
  const title = `${matching.map(overrunText).join(". ")}. The agent's text was kept as written after the shorten rounds.`;
  return (
    <Tag tone="warn" title={title}>
      over the length limit
    </Tag>
  );
}

// ---------------------------------------------------------- decision card

/** The decision card of a spec or change payload, if it has one. Items from before cards existed have none. */
export function cardOf(payload: unknown): DecisionCard | undefined {
  const card = (payload as { card?: Partial<DecisionCard> } | undefined)?.card;
  if (!card || typeof card.headline !== "string" || !Array.isArray(card.attention) || !Array.isArray(card.notVerified)) {
    return undefined;
  }
  return card as DecisionCard;
}

function factPhrases(facts: ChangeFacts): string[] {
  const ran = facts.checksPassed + facts.checksFailed;
  const checks =
    ran + facts.checksSkipped === 0
      ? "no checks configured"
      : [
          `${facts.checksPassed} ${facts.checksPassed === 1 ? "check" : "checks"} passed`,
          ...(facts.checksFailed ? [`${facts.checksFailed} failed`] : []),
          ...(facts.checksSkipped ? [`${facts.checksSkipped} not run`] : []),
        ].join(", ");
  return [
    `${facts.files} ${facts.files === 1 ? "file" : "files"}, +${facts.linesAdded} −${facts.linesRemoved} lines`,
    `tier ${facts.tier}`,
    checks,
    facts.outsideSpec.length ? `outside the spec: ${facts.outsideSpec.join(", ")}` : "inside the spec's areas",
    facts.round === 0 ? "as built" : `revision after round ${facts.round}`,
  ];
}

/**
 * The short card shown first on a spec or a change: the headline, what is worth the owner's
 * attention and what was not verified. On a change, the facts and the first attention lines come
 * from the shipyard, not the agent.
 */
export function DecisionCardView({ card, overruns }: { card: DecisionCard; overruns?: readonly LengthOverrun[] }) {
  return (
    <section className="panel decision-card" aria-label="Decision card">
      <p className="decision-card-headline">
        <strong>{card.headline}</strong> <OverLimitMark overruns={overruns} field="card.headline" />
      </p>
      {card.facts ? <p className="muted decision-card-facts">{factPhrases(card.facts).join(" · ")}</p> : null}
      {/* On a change the shipyard's own lines come first, so a mark goes on the list, not on one bullet. */}
      <h4>
        Worth your attention <OverLimitMark overruns={overruns} field="card.attention" />
      </h4>
      {card.attention.length === 0 ? (
        <p className="muted">Nothing unusual</p>
      ) : (
        <ul className="decision-card-attention">
          {card.attention.map((line, i) => (
            <li key={i}>{line}</li>
          ))}
        </ul>
      )}
      <h4>
        Not verified <OverLimitMark overruns={overruns} field="card.notVerified" />
      </h4>
      {card.notVerified.length === 0 ? (
        <p className="muted">Nothing listed</p>
      ) : (
        <ul>
          {card.notVerified.map((line, i) => (
            <li key={i}>{line}</li>
          ))}
        </ul>
      )}
    </section>
  );
}

/**
 * Everything below the card, under a closed "Details". Without a card (an item from before cards
 * existed) the content is shown as it always was. `open` forces it open, for example while editing.
 */
export function FoldedDetails({ folded, open, children }: { folded: boolean; open?: boolean; children: ReactNode }) {
  if (!folded) return <>{children}</>;
  return (
    <details className="item-details" open={open || undefined}>
      <summary>Details</summary>
      {children}
    </details>
  );
}

/** A change's accounts, one per round, oldest first; a change from before rounds were kept shows its one account. */
export function AccountsByRound({ change }: { change: Pick<WorkChange, "account" | "accounts"> }) {
  const accounts = Array.isArray(change.accounts) ? change.accounts : [];
  if (accounts.length === 0) {
    return (
      <div className="body-box">
        <Markdown text={change.account} />
      </div>
    );
  }
  return (
    <ol className="accounts-by-round plain-list">
      {accounts.map((entry) => (
        <li key={`${entry.round}-${entry.at}`}>
          <h4>
            {entry.round === 0 ? "Build" : `Revision after round ${entry.round}`}{" "}
            <span className="muted">{formatDateTime(entry.at)}</span>
          </h4>
          <div className="body-box">
            <Markdown text={entry.details ? `${entry.account}\n\n${entry.details}` : entry.account} />
          </div>
          {entry.prText ? (
            <>
              <h5>For the pull request</h5>
              <div className="body-box">
                <Markdown text={entry.prText} />
              </div>
            </>
          ) : null}
        </li>
      ))}
    </ol>
  );
}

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

/** The review rounds of a change. Older items were stored before reviews existed, so the list may be missing. */
export function reviewsOf(change: Pick<ChangePayload, "reviews">): ReviewRound[] {
  return Array.isArray(change.reviews) ? change.reviews : [];
}

/** The pull request of a change, as a link that opens GitHub in a new tab. */
export function PullRequestLink({ pr }: { pr: PullRequestRef }) {
  return (
    <a href={pr.url} target="_blank" rel="noreferrer noopener">
      {pr.repo} #{pr.number}
    </a>
  );
}

/**
 * What a reader must see before anything else about a change: that it came to
 * a person for a reason other than its tier.
 */
export function ChangeAlerts({ change }: { change: Pick<ChangePayload, "escalated" | "reviews" | "conflict" | "handResolution"> }) {
  const hand = change.handResolution;
  if (hand?.state === "adopted" && hand.reviewedAt && change.escalated) {
    return (
      <Note tone="warn" role="alert">
        <p>
          <strong>This change has commits that no shipyard agent wrote.</strong> {change.escalated}
        </p>
        <p>
          It came to you for that reason, whatever its tier, and it will not merge on its own. The commits are listed
          below with their authors.
        </p>
      </Note>
    );
  }
  if (change.conflict?.byHand && change.escalated) {
    return (
      <Note tone="error" role="alert">
        <p>
          <strong>The conflicts must be resolved by hand.</strong> {change.escalated}
        </p>
        <p>
          Merge <code>{change.conflict.target}</code> into the change's branch and resolve{" "}
          {change.conflict.files.length === 1 ? "the conflicting file" : `the ${change.conflict.files.length} conflicting files`}{" "}
          yourself, or reject the change.
        </p>
      </Note>
    );
  }
  if (!change.escalated) return null;
  const last = reviewsOf(change).at(-1);
  const blocking = last ? last.findings.filter((f) => f.severity === "blocking").length : 0;
  return (
    <Note tone="error" role="alert">
      <p>
        <strong>This change did not pass the agent review.</strong> {change.escalated}
      </p>
      <p>
        It came to you for that reason, whatever its tier, and it will not merge on its own.{" "}
        {blocking > 0
          ? `Read the ${blocking === 1 ? "open blocking finding" : `${blocking} open blocking findings`} of the last review round below before deciding.`
          : "Read the review rounds below before deciding."}
      </p>
    </Note>
  );
}

// ------------------------------------------------------------ branch state

/** What each state of a change's branch is called, on the item and in the queue list. */
export const BRANCH_STATE_LABEL: Record<BranchStateKind, string> = {
  "up-to-date": "up to date",
  behind: "behind, mergeable",
  conflict: "in conflict",
  "changed-outside": "changed outside the shipyard",
  unknown: "could not be read",
};

/** The branch state stored on a change payload, if it has one. */
export function branchStateOf(payload: unknown): BranchState | undefined {
  const state = (payload as { branchState?: Partial<BranchState> } | undefined)?.branchState;
  if (!state || typeof state.kind !== "string" || !(state.kind in BRANCH_STATE_LABEL) || !Array.isArray(state.files)) return undefined;
  return state as BranchState;
}

/** The states in which Accept is not offered. The queue list marks these, and only these. */
export function blocksAccept(state: BranchState | undefined): boolean {
  return state?.kind === "conflict" || state?.kind === "changed-outside";
}

/**
 * The state of a pending change's branch against its target, as the shipyard read it when the item
 * was opened or GitHub was last checked. The actions below follow it.
 */
export function BranchStateNote({ state, branch }: { state: BranchState; branch: string }) {
  const target = state.target ? <code>{state.target}</code> : "the default branch";
  const tone = blocksAccept(state) ? "warn" : state.kind === "unknown" ? "info" : "ok";
  return (
    <Note tone={tone} className="branch-state" role="status" aria-label="Branch state">
      <p>
        <strong>Branch {BRANCH_STATE_LABEL[state.kind]}.</strong>{" "}
        {state.kind === "up-to-date" ? (
          <>
            <code>{branch}</code> already contains the tip of {target}.
          </>
        ) : state.kind === "behind" ? (
          <>
            {target} moved since this change was built
            {state.targetCommit ? (
              <>
                {" "}
                (now <code title={state.targetCommit}>{shortCommit(state.targetCommit)}</code>)
              </>
            ) : null}
            , and merges into it without conflicts.
          </>
        ) : state.kind === "conflict" ? (
          <>
            Merging {target} into the change conflicts in{" "}
            {state.files.length === 1 ? "this file" : `these ${state.files.length} files`}. Accept is not offered: resolve
            the conflicts, or reject the change.
          </>
        ) : state.kind === "changed-outside" ? (
          <>
            {state.reason ?? <>The head of <code>{branch}</code> is not the commit the shipyard recorded.</>} Accept is not
            offered: the branch must be adopted ("I resolved it by hand"), or the change merged on GitHub.
          </>
        ) : (
          <>
            The state of the branch could not be read{state.reason ? `: ${state.reason}` : "."} Accept is still offered,
            and reports the real error if there is one.
          </>
        )}
      </p>
      {state.kind === "conflict" && state.files.length > 0 ? (
        <ul className="plain-list mono">
          {state.files.map((file) => (
            <li key={file}>{file}</li>
          ))}
        </ul>
      ) : null}
      <p className="muted">Read {formatDateTime(state.checkedAt)}.</p>
    </Note>
  );
}

const SEVERITY_LABEL: Record<ReviewFinding["severity"], string> = { blocking: "Blocking", suggestion: "Suggestion" };

function FindingRow({ finding }: { finding: ReviewFinding }) {
  return (
    <li className={`finding finding-${finding.severity}`}>
      <div className="finding-head">
        <Tag tone={finding.severity === "blocking" ? "danger" : "neutral"}>{SEVERITY_LABEL[finding.severity]}</Tag>
        <strong>{finding.title}</strong>
        {finding.file ? (
          <code>
            {finding.file}
            {finding.line !== undefined ? `:${finding.line}` : ""}
          </code>
        ) : null}
      </div>
      <p className="preserve">{finding.detail}</p>
    </li>
  );
}

/** One review round: verdict, summary, findings (blocking first) and the reviewer's check of each criterion. */
export function ReviewRoundView({ round, open, jobLink }: { round: ReviewRound; open: boolean; jobLink?: ReactNode }) {
  const findings = [...round.findings].sort(
    (x, y) => Number(y.severity === "blocking") - Number(x.severity === "blocking"),
  );
  const blocking = findings.filter((f) => f.severity === "blocking").length;
  const unmet = round.criteria.filter((c) => !c.met).length;
  return (
    <details className={round.passed ? "review-round review-passed" : "review-round review-failed"} open={open}>
      <summary>
        <Tag tone={round.passed ? "ok" : "danger"}>{round.passed ? "Passed" : "Changes requested"}</Tag>
        <strong>Round {round.round}</strong>
        <span className="muted">
          {formatDateTime(round.at)} · reviewed commit <code title={round.headCommit}>{shortCommit(round.headCommit)}</code>
          {round.passed
            ? ""
            : ` · ${blocking} blocking ${blocking === 1 ? "finding" : "findings"}${unmet > 0 ? `, ${unmet} ${unmet === 1 ? "criterion" : "criteria"} not met` : ""}`}
        </span>
      </summary>
      <div className="review-body">
        <p className="preserve">{round.summary}</p>
        {jobLink ? <p className="muted">{jobLink}</p> : null}
        <h4>Findings</h4>
        {findings.length === 0 ? (
          <p className="muted">The reviewer raised nothing.</p>
        ) : (
          <ul className="findings">
            {findings.map((f, i) => (
              <FindingRow key={i} finding={f} />
            ))}
          </ul>
        )}
        <h4>Acceptance criteria, as the reviewer checked them</h4>
        {round.criteria.length === 0 ? (
          <p className="muted">The reviewer reported on no criteria.</p>
        ) : (
          <ul className="review-criteria">
            {round.criteria.map((c, i) => (
              <li key={i}>
                <Tag tone={c.met ? "ok" : "danger"}>{c.met ? "Met" : "Not met"}</Tag>
                <span>
                  {c.criterion}
                  {c.evidence ? <span className="muted review-evidence"> {c.evidence}</span> : null}
                </span>
              </li>
            ))}
          </ul>
        )}
      </div>
    </details>
  );
}

/** Every agent review round of a change, newest open. */
export function ReviewRounds({ change }: { change: Pick<ChangePayload, "reviews" | "headCommit" | "escalated"> }) {
  const rounds = reviewsOf(change);
  const last = rounds.at(-1);
  return (
    <section>
      <h3>Agent review</h3>
      {rounds.length === 0 ? (
        <p className="muted">
          No review round has finished yet. A second agent reads every change against its spec before it can merge or
          come to you.
        </p>
      ) : (
        <>
          <p className="muted">
            A second agent read the change against the accepted spec, without seeing the builder's account. It can only
            read. The shipyard works out the verdict: a round passes only with no blocking finding and every criterion
            met. After {MAX_REVIEW_ROUNDS} rounds without a pass, the change goes to a person.
          </p>
          {last && last.headCommit !== change.headCommit ? (
            <Note tone="warn">
              The last round reviewed commit <code>{shortCommit(last.headCommit)}</code>, but the change is now at{" "}
              <code>{shortCommit(change.headCommit)}</code>. What changed since has not been reviewed by an agent.
            </Note>
          ) : null}
          {rounds.map((round, i) => (
            <ReviewRoundView key={round.round} round={round} open={i === rounds.length - 1} />
          ))}
        </>
      )}
    </section>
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
        <Note tone="warn" role="alert">
          <p>
            <strong>This change goes beyond the accepted spec.</strong>
          </p>
          <p>
            The spec did not name {outside.size === 1 ? "this area" : "these areas"}, but the change touches{" "}
            {outside.size === 1 ? "it" : "them"}: {[...outside].map(areaLabel).join(", ")}. Check that this is work you
            authorised before accepting.
          </p>
        </Note>
      ) : null}

      <HandResolutionNotes change={change} />

      <section>
        <h3>Files changed</h3>
        <p className="muted">
          {change.files.length} {change.files.length === 1 ? "file" : "files"} on branch <code>{change.branch}</code>,
          from <code title={change.baseCommit}>{shortCommit(change.baseCommit)}</code> to{" "}
          <code title={change.headCommit}>{shortCommit(change.headCommit)}</code>
          {change.pr ? (
            <>
              , in pull request <PullRequestLink pr={change.pr} />
            </>
          ) : null}
          . The shipyard worked out the areas
          and tiers from git and the policy; the agent cannot set them.
        </p>
        {change.files.length === 0 ? <Note tone="warn">This change lists no files.</Note> : null}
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
                  {outside.has(key) ? <Tag tone="warn">Not in the spec</Tag> : null}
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
              ? change.escalated
                ? " Every file is in a tier 1 area, but the agent review did not pass, so the change is held for a person."
                : " Every file is in a tier 1 area, but a change only merges on its own when at least one check ran and all passed."
              : ""}
          </span>
        </p>
      </section>

      <section>
        <h3>Checks</h3>
        {change.checks.length === 0 ? (
          <Note tone="warn">
            No checks ran: this project has no check commands. Nothing but your reading stands between this change and
            the default branch.
          </Note>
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

      <ReviewRounds change={change} />
    </div>
  );
}

/**
 * What "I resolved it by hand" did to a change: the commits on it that no shipyard agent wrote, a
 * waived round limit, and an attempt whose checks failed, with the failing checks.
 */
function HandResolutionNotes({ change }: { change: ChangePayload }) {
  const commits = Array.isArray(change.outsideCommits) ? change.outsideCommits : [];
  const hand = change.handResolution;
  const failed = hand?.state === "failed" ? hand : undefined;
  if (commits.length === 0 && !failed && hand?.state !== "checking") return null;
  return (
    <>
      {failed ? (
        <Note tone="error" role="alert">
          <p>
            <strong>The branch you resolved by hand was not adopted.</strong> {failed.failure}
          </p>
          {(failed.checks ?? []).some((c) => !c.ok) ? (
            <ul className="checks">
              {(failed.checks ?? [])
                .filter((c) => !c.ok)
                .map((check, i) => (
                  <CheckRow key={i} check={check} />
                ))}
            </ul>
          ) : null}
          <p>
            Nothing about the change was altered: its head is still{" "}
            <code title={change.headCommit}>{shortCommit(change.headCommit)}</code>. Fix the branch and choose “I
            resolved it by hand” again, or reject the change.
          </p>
          <OutsideCommitList commits={failed.commits} />
        </Note>
      ) : null}
      {hand?.state === "checking" ? (
        <Note tone="info">
          <p>
            You said the branch was resolved by hand, at <code title={hand.tip}>{shortCommit(hand.tip)}</code>. The
            shipyard runs the checks on it; the result comes back to the review queue after an agent review.
          </p>
          <OutsideCommitList commits={hand.commits} />
        </Note>
      ) : null}
      {commits.length > 0 ? (
        <section>
          <h3>Commits made outside the shipyard</h3>
          <p className="muted">
            {commits.length === 1 ? "This commit was" : `These ${commits.length} commits were`} not written by a shipyard
            agent. They were adopted after you said the branch was resolved by hand and the checks passed on them; the
            agent review was told which they are. This change does not merge without a person.
          </p>
          {hand?.state === "adopted" && hand.pastRoundLimit ? (
            <Note tone="warn">
              The change had used all {MAX_REVIEW_ROUNDS} review rounds. The limit was waived this once because a person
              did the work; it cannot be waived again for this change.
            </Note>
          ) : null}
          <OutsideCommitList commits={commits} />
        </section>
      ) : null}
    </>
  );
}

function OutsideCommitList({ commits }: { commits: NonNullable<ChangePayload["outsideCommits"]> }) {
  if (commits.length === 0) return null;
  return (
    <ul className="plain-list outside-commits">
      {commits.map((commit) => (
        <li key={commit.sha}>
          <code title={commit.sha}>{shortCommit(commit.sha)}</code> {commit.subject}{" "}
          <span className="muted">by {commit.author}</span>{" "}
          <Tag tone="warn">Not written by a shipyard agent</Tag>
        </li>
      ))}
    </ul>
  );
}

function CheckRow({ check }: { check: CheckResult }) {
  return (
    <li className={check.ok ? "check check-ok" : "check check-failed"}>
      <details open={!check.ok}>
        <summary>
          <Tag tone={check.ok ? "ok" : "danger"}>{check.ok ? "Passed" : "Failed"}</Tag>
          <code>{check.command}</code>
          <span className="muted">
            {formatDuration(check.durationMs)}
            {check.sandboxed ? " · in the sandbox" : " · on the host"}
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

/**
 * The diff of a change, loaded from the server and rendered file by file. Give `itemId` for a
 * review item, or `workItemId` for a change that has no review item yet. `version` reloads it
 * when the change moves (pass the head commit).
 */
export function ChangeDiffView({
  projectId,
  itemId,
  workItemId,
  version,
}: {
  projectId: string;
  itemId?: string;
  workItemId?: string;
  version?: string;
}) {
  const loaded = useAsync(
    () =>
      itemId !== undefined
        ? api.getChangeDiff(projectId, itemId)
        : api.getWorkChangeDiff(projectId, workItemId ?? ""),
    [projectId, itemId, workItemId, version],
  );
  const files = useMemo(() => (loaded.data ? parseDiff(loaded.data.diff) : []), [loaded.data]);

  if (loaded.error) return <ErrorNote error={loaded.error} onRetry={() => void loaded.reload()} />;
  if (!loaded.data) return <Loading what="Loading the diff" />;

  if (!loaded.data.available) {
    return (
      <Note tone="info">
        The diff is no longer available. The branch was removed and its commits can no longer be found, which is
        normal after a change is rejected or its pull request is closed.
      </Note>
    );
  }
  if (files.length === 0) return <Note tone="warn">The diff is empty.</Note>;

  const added = files.reduce((n, f) => n + f.added, 0);
  const removed = files.reduce((n, f) => n + f.removed, 0);
  return (
    <div className="diff">
      <p className="muted">
        {files.length} {files.length === 1 ? "file" : "files"}, <span className="diff-added-count">+{added}</span>{" "}
        <span className="diff-removed-count">−{removed}</span> lines.
      </p>
      {loaded.data.truncated ? (
        <Note tone="warn" role="alert">
          <strong>This diff was cut short because it is very large.</strong> What is shown below is not the whole
          change. Read the rest in the branch itself before accepting.
        </Note>
      ) : null}
      {files.map((file, i) => (
        <details className="diff-file" key={`${file.path}-${i}`} open={file.lines.length <= COLLAPSE_OVER_LINES}>
          <summary>
            <code>{file.path}</code>
            {file.note ? <Tag>{file.note}</Tag> : null}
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

// ---------------------------------------------------------- proof of work

/**
 * The building agent's screenshots of the change's latest build or revision, under the acceptance
 * criterion each shows. A criterion with none says so; with none at all, the agent's note or the
 * shipyard's reason is shown. Absent on changes from before proof was kept.
 */
export function ProofOfWork({ projectId, workItemId, change, criteria }: { projectId: string; workItemId: string; change: WorkChange; criteria: string[] }) {
  const set = change.proofs?.at(-1);
  if (!set) return null;
  // Kept apart from the core's grouping helper: the contract is imported for types only.
  const groups = criteria.map((criterion, index) => ({ criterion, shots: set.shots.filter((shot) => shot.criterion === index + 1) }));
  return (
    <section aria-label="Proof of work">
      <h3>Proof of work</h3>
      <p className="muted">
        Taken by the building agent at commit <code title={set.commit}>{shortCommit(set.commit)}</code>. The shipyard checked
        only that each is an image; the captions are the agent&apos;s.
      </p>
      {change.builtWithSecrets ? (
        <Note tone="warn" role="status">
          <p>This change was built with secrets. Check that no picture shows one.</p>
        </Note>
      ) : null}
      {set.commit !== change.headCommit ? (
        <Note tone="warn" role="status">
          <p>
            These screenshots are from an earlier commit: the branch is now at{" "}
            <code title={change.headCommit}>{shortCommit(change.headCommit)}</code>.
          </p>
        </Note>
      ) : null}
      {set.shots.length === 0 ? (
        <Note tone="info">
          <p>
            No screenshots. {set.noteBy === "agent" ? "The agent said: " : ""}
            {set.note ?? "No reason was recorded."}
          </p>
        </Note>
      ) : (
        <ol className="proof-criteria">
          {groups.map((group, index) => (
            <li key={index}>
              <p>{group.criterion}</p>
              {group.shots.length === 0 ? (
                <p className="muted">No screenshot shows this criterion.</p>
              ) : (
                group.shots.map((shot) => <ProofImage key={shot.file} projectId={projectId} workItemId={workItemId} set={set} shot={shot} />)
              )}
            </li>
          ))}
        </ol>
      )}
      {set.skipped?.length ? (
        <Note tone="warn">
          <p>These screenshots were not kept:</p>
          <ul>
            {set.skipped.map((entry, index) => (
              <li key={index}>
                <code>{entry.file}</code>: {entry.reason}
              </li>
            ))}
          </ul>
        </Note>
      ) : null}
    </section>
  );
}

/**
 * Before Details: the latest review round's verdict on each criterion, not met first, and the latest
 * screenshots as thumbnails. A part with nothing to show is left out; with neither, nothing renders.
 */
export function AtAGlance({ projectId, workItemId, change, criteria }: { projectId: string; workItemId: string; change: WorkChange; criteria: string[] }) {
  const glance = glanceOf(change.reviews, change.proofs, criteria);
  if (!glance.criteria && !glance.shots) return null;
  return (
    <section aria-label="At a glance" className="at-a-glance">
      {glance.criteria ? (
        <ul className="review-criteria">
          {glance.criteria.map((c, i) => (
            <li key={i}>
              <Tag tone={c.met ? "ok" : "danger"}>{c.met ? "Met" : "Not met"}</Tag>
              <span>{c.criterion}</span>
            </li>
          ))}
        </ul>
      ) : null}
      {glance.shots ? (
        <div className="glance-shots">
          {glance.shots.map(({ set, shot, criterion }) => (
            <ProofThumbnail key={shot.file} projectId={projectId} workItemId={workItemId} set={set} shot={shot} criterion={criterion} />
          ))}
        </div>
      ) : null}
    </section>
  );
}

function ProofThumbnail({ projectId, workItemId, set, shot, criterion }: { projectId: string; workItemId: string; set: ProofSet; shot: ProofShot; criterion: string }) {
  const { url, error } = useProofImageUrl(projectId, workItemId, set, shot);
  if (error) return <ErrorNote error={error} />;
  return url ? (
    <a href={url} target="_blank" rel="noreferrer" title={criterion}>
      <img src={url} alt={criterion} />
    </a>
  ) : null;
}

/** An object URL for one kept screenshot, revoked when the component goes away. */
function useProofImageUrl(projectId: string, workItemId: string, set: ProofSet, shot: ProofShot): { url?: string; error?: Error } {
  const [url, setUrl] = useState<string | undefined>(undefined);
  const [error, setError] = useState<Error | undefined>(undefined);
  useEffect(() => {
    let current: string | undefined;
    let live = true;
    api.proofImageUrl(projectId, workItemId, set.jobId, shot.file).then(
      (made) => {
        if (live) setUrl((current = made));
        else URL.revokeObjectURL(made);
      },
      (e: unknown) => live && setError(e instanceof Error ? e : new Error(String(e))),
    );
    return () => {
      live = false;
      if (current) URL.revokeObjectURL(current);
    };
  }, [projectId, workItemId, set.jobId, shot.file]);
  return { url, error };
}

function ProofImage({ projectId, workItemId, set, shot }: { projectId: string; workItemId: string; set: ProofSet; shot: ProofShot }) {
  const { url, error } = useProofImageUrl(projectId, workItemId, set, shot);
  return (
    <figure className="body-box">
      {url ? (
        <a href={url} target="_blank" rel="noreferrer" title="Open at full size">
          <img src={url} alt={shot.caption} style={{ maxWidth: "100%" }} />
        </a>
      ) : null}
      {error ? <ErrorNote error={error} /> : null}
      <figcaption>
        {shot.caption}{" "}
        <span className="muted">
          ({shot.url || "no address given"}, {shot.viewport || "window size not given"})
        </span>
      </figcaption>
    </figure>
  );
}
