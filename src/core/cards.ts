/**
 * The text the core writes about a change: its card and tier reasons, the pull request's body and
 * the comments on it and on the issue.
 */
import {
  isIncident,
  linkedIssue,
  proofByCriterion,
  changeTier,
  specAssumptions,
  type AcceptedOnRed,
  type Actor,
  type ChangeFacts,
  type ChangedFile,
  type CheckResult,
  type DecisionCard,
  type DecisionCardInput,
  type ReviewRound,
  type ProofSet,
  type ProofShot,
  type Tier,
  type TierReason,
  type WorkChange,
  type WorkItem,
  type WorkSpec,
} from "./types.js";

/** Whether every file of a change is in a tier 1 area: only then do tier reasons explain why it waits. */
export function allTier1(files: ChangedFile[]): boolean {
  return files.length > 0 && files.every((file) => file.tier === 1);
}

/** Modified or deleted files in no area: each is governed as tier 3, and gives new files no tier (see `classifyPaths`). */
function existingUnmapped(files: ChangedFile[]): ChangedFile[] {
  return files.filter((file) => file.areaId === null && (file.status === "modified" || file.status === "deleted"));
}

/**
 * Whether every file besides the existing ones in no area is tier 1: only then do tier reasons explain
 * why a change waits. `rest` is the other files; `reasons` holds `unmapped-existing` when there are such files.
 */
export function tier1BesidesUnmapped(files: ChangedFile[]): { rest: ChangedFile[]; reasons: TierReason[] } | undefined {
  const existing = existingUnmapped(files);
  const rest = files.filter((file) => !existing.includes(file));
  if (files.length === 0 || rest.some((file) => file.tier !== 1)) return undefined;
  if (existing.length === 0) return { rest, reasons: [] };
  const paths = existing.map((file) => `\`${file.path}\``).join(", ");
  return { rest, reasons: [{ code: "unmapped-existing", text: `existing files in no area are governed as tier 3: ${paths}` }] };
}

/** The reasons a submitted change waits, from its files, checks and dependencies, in the order the rules run. */
export function submitReasons(files: ChangedFile[], checks: CheckResult[], dependencies: { added: string[]; changed: string[] }): TierReason[] {
  const byFiles = tier1BesidesUnmapped(files);
  if (!byFiles) return [];
  const reasons: TierReason[] = [...byFiles.reasons];
  if (changeTier(byFiles.rest, checks) !== 1) reasons.push(checksReason(checks));
  const parts = [
    ...(dependencies.added.length > 0 ? [`it adds a dependency: ${dependencies.added.join(", ")}`] : []),
    ...(dependencies.changed.length > 0 ? [`it changes a dependency's version: ${dependencies.changed.join(", ")}`] : []),
  ];
  if (parts.length > 0) reasons.push({ code: "dependency", text: parts.join("; ") });
  return reasons;
}

export function checksReason(checks: CheckResult[]): TierReason {
  const failed = checks.filter((check) => !check.ok).map((check) => `\`${check.command}\``);
  return { code: "checks", text: `its checks failed or did not run: ${failed.length > 0 ? failed.join(", ") : "no check ran"}` };
}

export function outsideCommitsReason(count: number): TierReason {
  return { code: "outside-commits", text: `its branch holds ${count} commit(s) no shipyard agent wrote` };
}

/** `reasons` with `reason` last, replacing an earlier one with the same code. */
/** The reasons a later step keeps: only `dependency`, which submit set; the rest describe an earlier step. */
export function sinceSubmit(reasons: TierReason[] | undefined): TierReason[] {
  return (reasons ?? []).filter((reason) => reason.code === "dependency");
}

export function withReason(reasons: TierReason[] | undefined, reason: TierReason): TierReason[] {
  return [...(reasons ?? []).filter((other) => other.code !== reason.code), reason];
}

export function whoAccepts(tier: Tier): string {
  if (tier === 0) return "It touches an observe-only (tier 0) path: it cannot be accepted, only rejected.";
  if (tier === 1) return "Tier 1: it merges without a person once the agent review passes.";
  if (tier === 2) return "Tier 2: the owner accepts it, in the shipyard's web app or by instructing an agent.";
  return "Tier 3: only the owner can accept it, in the shipyard's web app.";
}

/** One line of text taken from a model or an issue, safe to put in a markdown list. */
export function oneLine(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

/**
 * The comment posted on a work item's source issue about its latest screenshots: each one's
 * criterion, caption and page, with the link to see them. Text only: the pictures are uploaded to
 * the pull request's comment (`proofPrComment`), not here. Undefined when there is no issue or no screenshot.
 * Exported for tests.
 */
export function proofIssueComment(work: WorkItem, set: ProofSet | undefined, publicUrl?: string): string | undefined {
  if (work.source.type !== "github-issue" || !set || set.shots.length === 0) return undefined;
  const count = set.shots.length === 1 ? "1 screenshot" : `${set.shots.length} screenshots`;
  return [
    `**Proof of work:** ${count} by the building agent, at commit \`${set.commit.slice(0, 12)}\`.`,
    "",
    ...set.shots.map((shot) => `- Criterion ${shot.criterion}: ${oneLine(shot.caption)} (${oneLine(shot.url)}, ${oneLine(shot.viewport)})`),
    "",
    itemLink(publicUrl, work.projectId, work.id),
  ].join("\n");
}

/** Said instead of the pictures for a change built with secrets: nobody has checked them for a secret yet. */
export const PROOF_SECRETS_SENTENCE = "Screenshots are not posted here because this change was built with secrets. They are in the shipyard.";

/**
 * The comment posted on a pull request with a proof set's screenshots: the heading, then each
 * criterion that has shots with its pictures (`![caption](./<file>)`) and their captions. With
 * secrets, the heading and `PROOF_SECRETS_SENTENCE` and no picture. Undefined without shots.
 * Exported for tests.
 */
export function proofPrComment(
  set: ProofSet | undefined,
  criteria: readonly string[],
  builtWithSecrets: boolean,
): { body: string; shots: ProofShot[] } | undefined {
  if (!set || set.shots.length === 0) return undefined;
  const lines = [`Proof of work: screenshots by the building agent at commit \`${set.commit.slice(0, 12)}\``];
  if (builtWithSecrets) return { body: [...lines, "", PROOF_SECRETS_SENTENCE].join("\n"), shots: [] };
  proofByCriterion(criteria, set).forEach((group, index) => {
    if (group.shots.length === 0) return;
    lines.push("", `### Criterion ${index + 1}: ${oneLine(group.criterion)}`);
    for (const shot of group.shots) {
      const caption = oneLine(shot.caption);
      lines.push("", `![${caption.replace(/[[\]\\]/g, "\\$&")}](./${shot.file})`, "", caption);
    }
  });
  return { body: lines.join("\n"), shots: set.shots.filter((shot) => shot.criterion >= 1 && shot.criterion <= criteria.length) };
}

/** The heading above the building agent's text for the pull request, in its description and in revision comments. */
export const PR_TEXT_HEADING = "## From the building agent";

/** The description of a change's pull request. Exported for tests. */
export function pullRequestBody(
  work: WorkItem,
  spec: WorkSpec | undefined,
  change: WorkChange,
  repo: string,
  publicUrl?: string,
): string {
  const lines: string[] = [];
  lines.push(`Opened by the Software Shipyard for work item \`${work.id}\`.`);
  // An incident's issue stays open until its review is accepted or skipped.
  const issue = linkedIssue(work);
  if (issue && issue.repo.toLowerCase() === repo.toLowerCase() && !isIncident(work)) {
    lines.push("", `Closes #${issue.number}`);
  }
  // The card first; the agent's full account stays in the shipyard, behind the link.
  if (change.card) lines.push("", cardMarkdown(change.card));
  // The agent's own text for the pull request, from the latest round (the build's when the pull request opens).
  const prText = change.accounts?.at(-1)?.prText;
  if (prText) lines.push("", PR_TEXT_HEADING, "", prText);
  lines.push("", itemLink(publicUrl, work.projectId, work.id));
  // A count only: the pictures are posted in a comment once the pull request is open. No line when none were asked for.
  const proof = change.proofs?.at(-1);
  if (proof && proof.noteBy !== "shipyard") {
    const shots = proof.shots.length;
    lines.push("", `**Proof of work:** ${shots === 1 ? "1 screenshot" : `${shots} screenshots`} by the building agent, in a comment below and in the Software Shipyard (link above).`);
  }
  lines.push("", "## Acceptance criteria", "");
  const criteria = spec?.acceptanceCriteria ?? [];
  lines.push(...(criteria.length > 0 ? criteria.map((criterion) => `- ${oneLine(criterion)}`) : ["None recorded."]));
  const assumptions = specAssumptions(spec?.assumptions, spec?.assumptionRecords);
  if (assumptions.length > 0) {
    lines.push("", "## Assumptions", "", "Open points the shaping agent settled itself; the change was built on them.", "");
    for (const entry of assumptions) {
      lines.push(
        entry.state === "replaced"
          ? `- ${oneLine(entry.question)} Replaced by the owner's answer: ${oneLine(entry.answer ?? "")}`
          : `- ${oneLine(entry.question)} Assumed: ${oneLine(entry.assumption)} (${oneLine(entry.reason)})`,
      );
    }
  }
  lines.push("", "## Files, by area", "");
  const areas = new Map<string, ChangedFile[]>();
  for (const file of change.files) {
    const key = file.areaId ?? "(no area)";
    areas.set(key, [...(areas.get(key) ?? []), file]);
  }
  for (const [areaId, files] of areas) {
    lines.push(`**${areaId}** (tier ${files[0]!.tier})`, "", ...files.map((file) => `- \`${file.path}\` (${file.status})`), "");
  }
  lines.push(`**Governing tier: ${change.tier}.** ${whoAccepts(change.tier)}`);
  if (change.outsideSpec.length > 0) lines.push("", `Touches areas the spec did not name: ${change.outsideSpec.join(", ")}.`);
  lines.push("", "## Checks", "");
  lines.push(
    ...(change.checks.length > 0
      ? change.checks.map((check) => `- ${check.ok ? "passed" : "FAILED"}: \`${oneLine(check.command)}\``)
      : ["No checks are configured for this project."]),
  );
  lines.push("", "An agent review follows as comments. No person has read this change yet.");
  return lines.join("\n");
}

/** The line that starts the core's attention line for an escalated change. */
export const ESCALATED_PREFIX = "Escalated to a person: ";
/** How the card's line about commits resolved by hand starts, so a later adoption replaces it. */
export const OUTSIDE_PREFIX = "Not written by a shipyard agent: ";
/** How `outsideSpec` names paths in no code area. */
const NO_AREA = "(no area)";

/** Where a work item is in the shipyard's web app: a link with a public address, otherwise its path. */
export function itemLink(publicUrl: string | undefined, projectId: string, workItemId: string): string {
  const itemPath = `/projects/${projectId}/work/${workItemId}`;
  return publicUrl
    ? `[Open work item \`${workItemId}\` in the Software Shipyard](${publicUrl}${itemPath})`
    : `In the Software Shipyard: work item \`${workItemId}\`, at \`${itemPath}\` in its web app. The full account is there.`;
}

/** Up to five entries, then how many more. */
function shortList(entries: string[]): string {
  return entries.length <= 5 ? entries.join(", ") : `${entries.slice(0, 5).join(", ")} and ${entries.length - 5} more`;
}

/** The facts of a change's card as short phrases. */
function factLines(facts: ChangeFacts): string[] {
  const checks =
    facts.checksPassed + facts.checksFailed + facts.checksSkipped === 0
      ? "no checks configured"
      : [
          `${facts.checksPassed} check(s) passed`,
          ...(facts.checksFailed ? [`${facts.checksFailed} failed`] : []),
          ...(facts.checksSkipped ? [`${facts.checksSkipped} not run`] : []),
        ].join(", ");
  return [
    `${facts.files} file(s), +${facts.linesAdded} −${facts.linesRemoved} lines`,
    `tier ${facts.tier}`,
    checks,
    facts.outsideSpec.length ? `outside the spec: ${facts.outsideSpec.join(", ")}` : "inside the spec's areas",
    facts.round === 0 ? "build" : `revision after round ${facts.round}`,
  ];
}

/** A card as markdown, for pull requests and their comments. */
export function cardMarkdown(card: DecisionCard): string {
  const lines = [`**${oneLine(card.headline)}**`];
  if (card.facts) lines.push("", factLines(card.facts).join(" · "));
  lines.push("", "**Worth your attention**", "");
  lines.push(...(card.attention.length ? card.attention.map((line) => `- ${oneLine(line)}`) : ["Nothing unusual."]));
  lines.push("", "**Not verified**", "");
  lines.push(...(card.notVerified.length ? card.notVerified.map((line) => `- ${oneLine(line)}`) : ["Nothing listed."]));
  return lines.join("\n");
}

/** The card's line for a change accepted over failed checks on GitHub: the known flaky pattern they match, or none. */
export function acceptedOnRedLine(red: AcceptedOnRed): string {
  const checks = red.checks.map((check) => `\`${oneLine(check.name)}\``).join(", ");
  return red.pattern
    ? `Accepted on a red check (${checks}): red check matches known flaky pattern ${red.pattern}.`
    : `Accepted on a red check (${checks}): it matches no known flaky pattern${red.signatures.length ? ` (its failure: ${red.signatures.join(", ")})` : ""}.`;
}

/** Configured checks with no result: they did not run. */
export function skippedChecks(configured: readonly string[], checks: readonly CheckResult[]): string[] {
  const ran = new Set(checks.map((check) => check.command));
  return configured.filter((command) => !ran.has(command));
}

/**
 * The lines the core always puts under "Worth your attention" when they apply, whatever the agent
 * wrote: failed or skipped checks, areas outside the spec, paths in no area, an escalation, the
 * shaping agent's assumptions, deleted files and new dependencies.
 */
export function requiredAttention(input: {
  files: ChangedFile[];
  checks: CheckResult[];
  configured: readonly string[];
  outsideSpec: string[];
  escalated: string | undefined;
  assumptions: number;
  dependencies: { added: string[]; changed: string[] };
}): string[] {
  const lines: string[] = [];
  if (input.escalated) lines.push(`${ESCALATED_PREFIX}${oneLine(input.escalated)}`);
  for (const check of input.checks.filter((entry) => !entry.ok)) lines.push(`Check failed: \`${oneLine(check.command)}\`.`);
  for (const command of skippedChecks(input.configured, input.checks)) lines.push(`Check not run: \`${oneLine(command)}\`.`);
  const areas = input.outsideSpec.filter((id) => id !== NO_AREA);
  if (areas.length) lines.push(`Touches areas the spec did not name: ${areas.join(", ")}.`);
  const existing = existingUnmapped(input.files);
  if (existing.length) lines.push(`Existing files in no area, governed as tier 3: ${shortList(existing.map((file) => `\`${file.path}\``))}.`);
  const unmapped = input.files.filter((file) => file.areaId === null && !existing.includes(file)).map((file) => `\`${file.path}\``);
  if (unmapped.length) lines.push(`Paths in ${NO_AREA}, governed as tier 3: ${shortList(unmapped)}.`);
  // Every one is listed: each is a tier the policy did not set.
  const inherited = input.files.filter((file) => file.inherited).map((file) => `\`${file.path}\` (${file.areaId}, tier ${file.tier})`);
  if (inherited.length) lines.push(`New paths in no area that took the tier of the rest of the change: ${inherited.join(", ")}.`);
  if (input.assumptions > 0) lines.push(`Built on ${input.assumptions} assumption(s) of the shaping agent.`);
  const deleted = input.files.filter((file) => file.status === "deleted").map((file) => `\`${file.path}\``);
  if (deleted.length) lines.push(`Deletes ${shortList(deleted)}.`);
  if (input.dependencies.added.length) lines.push(`New dependency: ${shortList(input.dependencies.added)}.`);
  if (input.dependencies.changed.length) lines.push(`Changed dependency version: ${shortList(input.dependencies.changed)}.`);
  return lines;
}

/**
 * A change's card: the core's required lines first, then the agent's bullets, and the facts.
 * Without an agent's card, the core writes a plain headline from the facts.
 */
export function changeCard(
  agent: DecisionCardInput | undefined,
  input: { facts: ChangeFacts; required: string[]; first: boolean },
): DecisionCard {
  const { facts } = input;
  const checks =
    facts.checksFailed > 0
      ? `${facts.checksFailed} check(s) failed`
      : facts.checksPassed > 0
        ? "checks passed"
        : "no checks ran";
  const headline = agent?.headline ?? `${input.first ? "Built" : "Revised"} the change: ${facts.files} file(s); ${checks}.`;
  return {
    headline,
    attention: [...input.required, ...(agent?.attention ?? [])],
    notVerified: [...(agent?.notVerified ?? [])],
    facts,
  };
}

/** The accounts of a change by round, for its review item. A change without rounds gives its one account. */
export function accountsBody(change: WorkChange): string {
  if (!change.accounts?.length) return change.account;
  return change.accounts
    .map((entry) =>
      [
        `### ${entry.round === 0 ? "Build" : `Revision after round ${entry.round}`}`,
        "",
        ...(entry.note ? [`_${entry.note}_`, ""] : []),
        entry.account,
        ...(entry.details ? ["", entry.details] : []),
      ].join("\n"),
    )
    .join("\n\n");
}

export function reviewComment(round: ReviewRound, wantedCriteria: number, escalated: string | undefined): string {
  const lines: string[] = [];
  lines.push(`## Agent review, round ${round.round}: ${round.passed ? "passed" : "changes needed"}`, "", `Reviewed \`${round.headCommit.slice(0, 12)}\`.`, "", round.summary || "(no summary)");
  const ordered = [...round.findings].sort((a, b) => (a.severity === b.severity ? 0 : a.severity === "blocking" ? -1 : 1));
  if (ordered.length > 0) {
    lines.push("", "### Findings", "");
    for (const finding of ordered) {
      const where = finding.file ? ` (\`${finding.file}${finding.line !== undefined ? `:${finding.line}` : ""}\`)` : "";
      lines.push(`- **${finding.severity}**: ${oneLine(finding.title)}${where}`, `  ${oneLine(finding.detail)}`);
    }
  }
  if (round.criteria.length > 0) {
    lines.push("", "### Acceptance criteria", "");
    for (const entry of round.criteria) lines.push(`- ${entry.met ? "met" : "NOT met"}: ${oneLine(entry.criterion)}`, `  ${oneLine(entry.evidence)}`);
  }
  if (round.criteria.length < wantedCriteria) {
    lines.push("", `The review covered ${round.criteria.length} of the spec's ${wantedCriteria} acceptance criteria, so it cannot pass.`);
  }
  if (escalated) lines.push("", `**${escalated}**`);
  lines.push("", "_Written by a reviewing agent of the Software Shipyard, not by a person._");
  return lines.join("\n");
}

export function describe(actor: Actor): string {
  return `${actor.kind}:${actor.id} via ${actor.via}`;
}
