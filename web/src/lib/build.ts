/** Setup and check commands, as the registration form and Edit project take them. */

/** Mirrors the core's limit on each list. */
export const MAX_COMMANDS = 10;

/** One command per line; empty lines are dropped. */
export function parseCommands(text: string): string[] {
  return text
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);
}

/** The error both forms show when either list is too long, or undefined. */
export function commandsError(setup: readonly string[], checks: readonly string[]): string | undefined {
  return setup.length > MAX_COMMANDS || checks.length > MAX_COMMANDS
    ? `At most ${MAX_COMMANDS} setup commands and ${MAX_COMMANDS} check commands.`
    : undefined;
}

/** True when builds start by themselves but nothing would test their changes. */
export function noChecksWarning(buildOnSpecAccepted: boolean, checkCount: number): boolean {
  return buildOnSpecAccepted && checkCount === 0;
}

/** What the notice says when `noChecksWarning` is true. Matches `changeTier`: no checks holds a change at tier 2. */
export const NO_CHECKS_WARNING =
  "Builds will start by themselves, but this project has no check commands: nothing tests a change before it reaches you, and changes in tier 1 areas wait for you instead of merging on their own.";
