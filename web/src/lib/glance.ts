/** What the "at a glance" block on a change shows: the latest review's verdicts and the latest screenshots. */
import type { ProofSet, ProofShot, ReviewRound } from "../../../src/core/types";

export interface Glance {
  /** The latest round's criteria, not met first, otherwise in the reviewer's order. Absent with no round or no criteria. */
  criteria?: ReviewRound["criteria"];
  /** The latest proof set's shots, each with the text of the criterion it shows. Absent with no screenshots. */
  shots?: { set: ProofSet; shot: ProofShot; criterion: string }[];
}

export function glanceOf(reviews: unknown, proofs: readonly ProofSet[] | undefined, criteria: readonly string[]): Glance {
  const round = Array.isArray(reviews) ? (reviews.at(-1) as ReviewRound | undefined) : undefined;
  const set = proofs?.at(-1);
  const glance: Glance = {};
  // Array.prototype.sort is stable, so met and not-met criteria each keep their order.
  if (round?.criteria.length) glance.criteria = [...round.criteria].sort((x, y) => Number(x.met) - Number(y.met));
  if (set?.shots.length) {
    glance.shots = set.shots.map((shot) => ({ set, shot, criterion: criteria[shot.criterion - 1] ?? `Criterion ${shot.criterion}` }));
  }
  return glance;
}
