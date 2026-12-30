import type { JobHandler } from "../core/types.js";
import { buildHandler } from "./build.js";
import { createGhIssueSource } from "./github.js";
import { createIntakeHandler } from "./intake.js";
import { incidentReviewHandler } from "./incident.js";
import { learnHandler } from "./learn.js";
import { adoptHandler, mergeHandler, openPrHandler } from "./pipeline.js";
import { relearnMapHandler } from "./relearn-map.js";
import { relearnPolicyHandler } from "./relearn-policy.js";
import { recheckAreasHandler } from "./recheck-areas.js";
import { recheckMemoryHandler } from "./recheck-memory.js";
import { reviewHandler } from "./review.js";
import { reviseHandler } from "./revise.js";
import { shapeHandler } from "./shape.js";

export { buildHandler, createBuildHandler } from "./build.js";
export { createShellRunner, type CommandRunner } from "./runner.js";
export { createGhIssueSource, type Issue, type IssueSource } from "./github.js";
export { createIntakeHandler } from "./intake.js";
export { incidentReviewHandler } from "./incident.js";
export { learnHandler } from "./learn.js";
export { adoptHandler, createAdoptHandler, createMergeHandler, mergeHandler, openPrHandler } from "./pipeline.js";
export { reviewHandler } from "./review.js";
export { createReviseHandler, reviseHandler } from "./revise.js";
export { relearnMapHandler } from "./relearn-map.js";
export { relearnPolicyHandler } from "./relearn-policy.js";
export { recheckAreasHandler } from "./recheck-areas.js";
export { recheckMemoryHandler } from "./recheck-memory.js";
export { shapeHandler } from "./shape.js";

/** The intake that reads GitHub through the `gh` command-line tool. */
export const intakeHandler: JobHandler = createIntakeHandler({ issues: createGhIssueSource() });

export const handlers: JobHandler[] = [
  relearnMapHandler,
  relearnPolicyHandler,
  intakeHandler,
  shapeHandler,
  buildHandler,
  openPrHandler,
  reviewHandler,
  reviseHandler,
  mergeHandler,
  learnHandler,
  adoptHandler,
  incidentReviewHandler,
  recheckAreasHandler,
  recheckMemoryHandler,
];
