import { Core, type CoreOptions, type TierTarget } from "./core.js";
import { ShipyardError, type Actor, type Policy, type ShipyardCore, type Tier } from "./types.js";

export * from "./types.js";
export type { CoreOptions, GitExecutor, TierTarget } from "./core.js";

/** Opens (and if needed creates) the yard and returns the core over it. */
export async function createCore(options: CoreOptions): Promise<ShipyardCore> {
  const core = new Core(options);
  await core.init();
  return core;
}

/**
 * Shuts a core down: clears the timer of the projects' schedules and waits for a scheduled turn
 * under way to finish, so no scheduled job starts afterwards. Then waits, cancelling nothing,
 * for the jobs already running (and the tasks their chains start), the chat turns and the yard's
 * queued writes to settle. Does nothing for a core not made by `createCore`.
 */
export async function shutdownCore(core: ShipyardCore): Promise<void> {
  if (core instanceof Core) await core.shutdown();
}

/**
 * Tightens a code or knowledge area's tier at once, with no review item, and
 * logs `policy.tightened`. Without `to` it moves one step (1 to 2, 2 to 3).
 * It can never loosen: that only happens through an accepted `tier` item.
 */
export async function tighten(
  core: ShipyardCore,
  projectId: string,
  target: TierTarget,
  reason: string,
  actor: Actor,
  to?: Tier,
): Promise<Policy> {
  if (!(core instanceof Core)) {
    throw new ShipyardError("invalid", "tighten needs a core made by createCore.");
  }
  return core.tighten(projectId, target, reason, actor, to);
}
