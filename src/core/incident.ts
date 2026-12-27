/**
 * The rules of an incident review that need no yard: checking what the owner or a draft job sends,
 * keeping who answered each why, and the text of the `incident` memory entry. The core stores it.
 */
import {
  GUIDE_ROLES,
  INCIDENT_ACTION_KINDS,
  MAX_INCIDENT_WHYS,
  MEMORY_KINDS,
  ShipyardError,
  type IncidentAction,
  type IncidentDraft,
  type IncidentEdit,
  type IncidentReview,
  type IncidentWhy,
  type WorkItem,
} from "./types.js";

function text(value: unknown, what: string): string {
  if (typeof value !== "string" || value.trim() === "") throw new ShipyardError("invalid", `${what} must be text.`);
  return value.trim();
}

function texts(value: unknown, what: string): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw new ShipyardError("invalid", `${what} must be a list of texts.`);
  return value.map((entry) => text(entry, what));
}

/** Checks the actions of a draft or of the owner's edits. */
export function checkIncidentActions(value: unknown): IncidentAction[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw new ShipyardError("invalid", "The actions must be a list.");
  return value.map((raw, index) => {
    const entry = (raw ?? {}) as Partial<IncidentAction>;
    const where = `Action ${index + 1}`;
    if (!(INCIDENT_ACTION_KINDS as readonly unknown[]).includes(entry.kind)) {
      throw new ShipyardError("invalid", `${where}: the kind must be one of ${INCIDENT_ACTION_KINDS.join(", ")}.`);
    }
    const action: IncidentAction = { kind: entry.kind!, title: text(entry.title, `${where}'s title`), body: typeof entry.body === "string" ? entry.body.trim() : "" };
    if (action.kind === "tier") {
      action.areaId = text(entry.areaId, `${where}'s code area`);
      if (entry.to !== 0 && entry.to !== 1 && entry.to !== 2 && entry.to !== 3) throw new ShipyardError("invalid", `${where}: the tier must be 0, 1, 2 or 3.`);
      action.to = entry.to;
    }
    if (action.kind === "memory") {
      if (!(MEMORY_KINDS as readonly unknown[]).includes(entry.memoryKind) || entry.memoryKind === "incident") {
        throw new ShipyardError("invalid", `${where}: the memory kind must be one of ${MEMORY_KINDS.filter((kind) => kind !== "incident").join(", ")}.`);
      }
      action.memoryKind = entry.memoryKind;
    }
    if (action.kind === "guide") {
      action.repo = text(entry.repo, `${where}'s repository`);
      action.path = text(entry.path, `${where}'s file`);
      if (!(GUIDE_ROLES as readonly unknown[]).includes(entry.role)) throw new ShipyardError("invalid", `${where}: the role must be one of ${GUIDE_ROLES.join(", ")}.`);
      action.role = entry.role;
    }
    return action;
  });
}

function checkWhyCount(count: number): void {
  if (count > MAX_INCIDENT_WHYS) throw new ShipyardError("invalid", `A review has at most ${MAX_INCIDENT_WHYS} whys, not ${count}.`);
}

/** Lower case, single spaces: how answers are compared to keep who wrote them. */
function same(a: string, b: string): boolean {
  const norm = (value: string) => value.trim().replace(/\s+/g, " ").toLowerCase();
  return norm(a) === norm(b);
}

function nextId(taken: Set<string>): string {
  let n = 1;
  while (taken.has(`y${n}`)) n++;
  const id = `y${n}`;
  taken.add(id);
  return id;
}

/**
 * A new draft over the review as it was. A why whose answer is word for word one the owner wrote
 * (or confirmed) keeps that provenance; every other answer is the agent's.
 */
export function withDraft(previous: IncidentReview, draft: IncidentDraft): Pick<IncidentReview, "summary" | "whys" | "factors" | "actions"> {
  if (!draft || typeof draft !== "object") throw new ShipyardError("invalid", "A draft is required.");
  if (!Array.isArray(draft.whys) || draft.whys.length === 0) throw new ShipyardError("invalid", "A draft needs at least one why.");
  checkWhyCount(draft.whys.length);
  const taken = new Set<string>();
  const whys = draft.whys.map((raw, index): IncidentWhy => {
    const where = `Why ${index + 1}`;
    const evidence = texts(raw.evidence, `${where}'s evidence`);
    const ownerQuestion = typeof raw.ownerQuestion === "string" && raw.ownerQuestion.trim() ? raw.ownerQuestion.trim() : undefined;
    if (evidence.length === 0 && (raw.guess !== true || !ownerQuestion)) {
      throw new ShipyardError("invalid", `${where} has no evidence: mark it as a guess and ask the owner a question.`);
    }
    const answer = text(raw.answer, `${where}'s answer`);
    const known = previous.whys.find((why) => why.answeredBy !== "agent" && same(why.answer, answer));
    return {
      id: nextId(taken),
      question: text(raw.question, `${where}'s question`),
      answer,
      evidence,
      ...(evidence.length === 0 ? { guess: true, ownerQuestion } : {}),
      answeredBy: known ? known.answeredBy : "agent",
    };
  });
  return { summary: text(draft.summary, "What happened"), whys, factors: texts(draft.factors, "A contributing factor"), actions: checkIncidentActions(draft.actions) };
}

/**
 * The owner's edits over the review as it was. A why with a stored id and the same question and
 * answer keeps its provenance (`confirmed` makes an agent's answer confirmed, and `false` undoes
 * that); a changed or new why is the owner's.
 */
export function withEdit(previous: IncidentReview, input: IncidentEdit): Pick<IncidentReview, "summary" | "whys" | "factors" | "actions"> {
  if (!input || typeof input !== "object" || !Array.isArray(input.whys)) throw new ShipyardError("invalid", "Send the review's summary, whys, factors and actions.");
  checkWhyCount(input.whys.length);
  const taken = new Set(input.whys.flatMap((why) => (typeof why?.id === "string" && previous.whys.some((stored) => stored.id === why.id) ? [why.id] : [])));
  const seen = new Set<string>();
  const whys = input.whys.map((raw, index): IncidentWhy => {
    const where = `Why ${index + 1}`;
    const question = text(raw?.question, `${where}'s question`);
    const answer = text(raw.answer, `${where}'s answer`);
    const evidence = texts(raw.evidence, `${where}'s evidence`);
    const stored = typeof raw.id === "string" && !seen.has(raw.id) ? previous.whys.find((why) => why.id === raw.id) : undefined;
    if (stored) seen.add(stored.id);
    if (stored && same(stored.question, question) && same(stored.answer, answer)) {
      const answeredBy =
        stored.answeredBy === "owner" ? "owner" : raw.confirmed === true ? "confirmed" : raw.confirmed === false ? "agent" : stored.answeredBy;
      return { ...stored, question, answer, evidence, answeredBy };
    }
    // An answer the owner wrote is no guess, but the question the agent asked stays for the record.
    return {
      id: stored ? stored.id : nextId(taken),
      question,
      answer,
      evidence,
      ...(stored?.ownerQuestion ? { ownerQuestion: stored.ownerQuestion } : {}),
      answeredBy: "owner",
    };
  });
  return {
    summary: typeof input.summary === "string" ? input.summary.trim() : previous.summary,
    whys,
    factors: texts(input.factors, "A contributing factor"),
    actions: checkIncidentActions(input.actions),
  };
}

const ANSWERED_BY: Record<IncidentWhy["answeredBy"], string> = {
  agent: "the agent",
  confirmed: "the agent, confirmed by the owner",
  owner: "the owner",
};

/** The body of the `incident` memory entry an accepted review writes. */
export function incidentMemoryBody(review: IncidentReview, work: WorkItem, created: Map<number, string>): string {
  const lines = ["## What happened", "", review.summary || "Not written.", "", "## Whys", ""];
  review.whys.forEach((why, index) => {
    lines.push(`${index + 1}. **${why.question}** ${why.answer}`);
    lines.push(`   - Evidence: ${why.evidence.length ? why.evidence.join("; ") : why.guess ? "none (a guess)" : "the owner's word"}`);
    if (why.ownerQuestion) lines.push(`   - The agent asked the owner: ${why.ownerQuestion}`);
    lines.push(`   - Answered by: ${ANSWERED_BY[why.answeredBy]}`);
  });
  lines.push("", "## Contributing factors", "", ...(review.factors.length ? review.factors.map((factor) => `- ${factor}`) : ["None recorded."]));
  lines.push("", "## Actions", "");
  lines.push(
    ...(review.actions.length
      ? review.actions.map((action, index) => {
          const made = created.get(index);
          return `- ${action.kind}: ${action.title}${made ? ` (created as ${made})` : " (not taken)"}`;
        })
      : ["None proposed."]),
  );
  lines.push("", "## Limits of this review", "", review.limitation, "", `Reviewed from work item \`${work.id}\` ("${work.title}")${work.mergeCommit ? `, merged as \`${work.mergeCommit.slice(0, 12)}\`` : ""}.`);
  return lines.join("\n");
}
