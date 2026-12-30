/**
 * Checks for what the core is given: payloads of review items and work items, a project's and the
 * shipyard's settings.
 */
import os from "node:os";
import path from "node:path";
import { oneLine } from "./cards.js";
import { SKILL_NAME } from "./skills.js";
import {
  AREA_ACTIONS,
  AUTOMATION_SETTINGS,
  BUDGETLESS_AUTOMATION_SETTINGS,
  FLAKY_REPEATS_DEFAULT,
  FLAKY_REPEATS_MAX,
  BUG_SIGNAL_DEFAULTS,
  IMAGE_TYPES,
  JOB_TYPES,
  MAX_CONCURRENCY,
  MEMORY_KINDS,
  MIN_CONCURRENCY,
  MIN_SCHEDULE_MINUTES,
  SKILL_ROLES,
  ShipyardError,
  TEXT_LIMITS,
  countWords,
  lengthCeiling,
  type AreaChange,
  type AreaPayload,
  type AutomationSettings,
  type AutomationSwitch,
  type BudgetPayload,
  type BuildConfig,
  type CheckResult,
  type CodeArea,
  type DecisionCard,
  type DecisionCardInput,
  type EnabledSkill,
  type IssueImages,
  type JobType,
  type LengthOverrun,
  type MemoryChangePayload,
  type MemoryKind,
  type Project,
  type ReviewFinding,
  type ReviewInput,
  type SandboxSettings,
  type RecheckAreasSchedule,
  type ScheduleSettings,
  type Signal,
  type SpecAssumption,
  type SpecPayload,
  type BugSignalSettings,
  type WorkSource,
} from "./types.js";
import { readPathRefusal, writePathRefusal } from "../worker/sandbox.js";

export const SAFE_ID = /^[a-z0-9][a-z0-9-]*$/;

/** A budget item also remembers the stopped job's params, so accepting it restarts the same work. */
export type StoredBudgetPayload = BudgetPayload & { params?: Record<string, unknown> };

const SIGNAL_KINDS: readonly string[] = ["jira", "sentry", "github", "other"];
const MAX_BUILD_COMMANDS = 10;

/** Validates what a reviewing agent returned. Anything unclear counts against passing. */
export function checkReview(review: unknown): ReviewInput {
  const candidate = review as Partial<ReviewInput> | null;
  if (!candidate || typeof candidate !== "object" || !Array.isArray(candidate.findings) || !Array.isArray(candidate.criteria)) {
    throw new ShipyardError("invalid", "A review needs a summary, a list of findings and a list of criteria.");
  }
  const findings: ReviewFinding[] = candidate.findings.map((entry: Partial<ReviewFinding>) => {
    if (!entry || typeof entry !== "object" || !isText(entry.title)) {
      throw new ShipyardError("invalid", "Each review finding needs a title.");
    }
    return clean({
      // Only an explicit "suggestion" is optional; anything else blocks.
      severity: entry.severity === "suggestion" ? ("suggestion" as const) : ("blocking" as const),
      title: entry.title.trim(),
      detail: typeof entry.detail === "string" ? entry.detail.trim() : "",
      file: isText(entry.file) ? entry.file.trim() : undefined,
      line: typeof entry.line === "number" && Number.isInteger(entry.line) && entry.line > 0 ? entry.line : undefined,
    });
  });
  const criteria = candidate.criteria.map((entry: Partial<ReviewInput["criteria"][number]>) => {
    if (!entry || typeof entry !== "object" || !isText(entry.criterion)) {
      throw new ShipyardError("invalid", "Each reviewed criterion needs its text.");
    }
    return { criterion: entry.criterion.trim(), met: entry.met === true, evidence: typeof entry.evidence === "string" ? entry.evidence.trim() : "" };
  });
  return { summary: typeof candidate.summary === "string" ? candidate.summary.trim() : "", findings, criteria };
}

export function checkBuild(build: unknown): BuildConfig {
  const candidate = build as Partial<BuildConfig> | null;
  if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) {
    throw new ShipyardError("invalid", "The build settings must have setup and checks command lists.");
  }
  const commands = (value: unknown, what: string): string[] => {
    if (value === undefined) return [];
    if (!Array.isArray(value) || !value.every(isText)) {
      throw new ShipyardError("invalid", `Each ${what} command must be non-empty text.`);
    }
    if (value.length > MAX_BUILD_COMMANDS) {
      throw new ShipyardError("invalid", `At most ${MAX_BUILD_COMMANDS} ${what} commands are allowed.`);
    }
    return value.map((command: string) => command.trim());
  };
  return { setup: commands(candidate.setup, "setup"), checks: commands(candidate.checks, "check") };
}

/**
 * Every automatic start carries a spending cap, so a switch that starts jobs cannot be on without
 * a budget > 0. `acceptTier1Specs` starts no job: its budget is ignored and may be 0.
 */
export function checkAutomation(automation: unknown): AutomationSettings {
  if (!automation || typeof automation !== "object" || Array.isArray(automation)) {
    throw new ShipyardError("invalid", "The automation settings must be an object.");
  }
  const candidate = automation as Record<string, unknown>;
  const known = [...AUTOMATION_SETTINGS, "watchDefaultBranch", "flakyRepeats", "watchIssuesForPeople"];
  for (const key of Object.keys(candidate)) {
    if (!known.includes(key)) {
      throw new ShipyardError("invalid", `Unknown automation setting "${key}". Use one of: ${known.join(", ")}.`);
    }
  }
  const result: AutomationSettings = {};
  // The watch only reads, so it needs no budget. Off, and the default number of repeats, are stored as no value.
  const watch = candidate.watchDefaultBranch;
  if (watch !== undefined && typeof watch !== "boolean") throw new ShipyardError("invalid", "watchDefaultBranch must be true or false.");
  if (watch === true) result.watchDefaultBranch = true;
  const forPeople = candidate.watchIssuesForPeople;
  if (forPeople !== undefined && typeof forPeople !== "boolean") throw new ShipyardError("invalid", "watchIssuesForPeople must be true or false.");
  if (forPeople === true) result.watchIssuesForPeople = true;
  const repeats = candidate.flakyRepeats;
  if (repeats !== undefined) {
    if (typeof repeats !== "number" || !Number.isInteger(repeats) || repeats < 1 || repeats > FLAKY_REPEATS_MAX) {
      throw new ShipyardError("invalid", `flakyRepeats must be a whole number from 1 to ${FLAKY_REPEATS_MAX}.`);
    }
    if (repeats !== FLAKY_REPEATS_DEFAULT) result.flakyRepeats = repeats;
  }
  for (const key of AUTOMATION_SETTINGS) {
    const value = candidate[key];
    if (value === undefined) continue;
    const entry = value as Partial<AutomationSwitch> | null;
    if (!entry || typeof entry !== "object" || Array.isArray(entry) || typeof entry.enabled !== "boolean") {
      throw new ShipyardError("invalid", `The ${key} setting needs enabled (true or false) and budgetUsd.`);
    }
    const budget = entry.budgetUsd ?? 0;
    if (typeof budget !== "number" || !Number.isFinite(budget) || budget < 0) {
      throw new ShipyardError("invalid", `The ${key} budget must be a number of US dollars.`);
    }
    // A setting that starts no job has nothing to spend, so it needs no budget.
    if (entry.enabled && budget <= 0 && !BUDGETLESS_AUTOMATION_SETTINGS.includes(key)) {
      throw new ShipyardError("invalid", `The ${key} setting needs a budget greater than 0 to be turned on.`);
    }
    result[key] = { enabled: entry.enabled, budgetUsd: budget };
  }
  return result;
}

/** Jobs at a time: a whole number from 1 to 4. */
export function checkConcurrency(value: unknown): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < MIN_CONCURRENCY || value > MAX_CONCURRENCY) {
    throw new ShipyardError("invalid", `Jobs at a time must be a whole number from ${MIN_CONCURRENCY} to ${MAX_CONCURRENCY}.`);
  }
  return value;
}

/** A schedule's interval: a whole number of minutes, at least 5. */
export function isScheduleInterval(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= MIN_SCHEDULE_MINUTES;
}

/**
 * Intake and the default-branch watch can be scheduled, each at a whole number of minutes, at least 5.
 * The area recheck is scheduled in whole days, at least 1, with a budget greater than 0.
 */
export function checkSchedule(schedule: unknown): ScheduleSettings {
  if (!schedule || typeof schedule !== "object" || Array.isArray(schedule)) {
    throw new ShipyardError("invalid", "The schedule settings must be an object.");
  }
  const candidate = schedule as Record<string, unknown>;
  for (const key of Object.keys(candidate)) {
    if (key !== "intake" && key !== "watch" && key !== "recheckAreas") {
      throw new ShipyardError("invalid", `Unknown schedule setting "${key}". Only intake, watch and recheckAreas can be scheduled.`);
    }
  }
  const result: ScheduleSettings = {};
  for (const key of ["intake", "watch"] as const) {
    const value = candidate[key];
    if (value === undefined) continue;
    const entry = value as { enabled?: unknown; everyMinutes?: unknown } | null;
    if (!entry || typeof entry !== "object" || Array.isArray(entry) || typeof entry.enabled !== "boolean") {
      throw new ShipyardError("invalid", `The ${key} schedule needs enabled (true or false) and everyMinutes.`);
    }
    if (!isScheduleInterval(entry.everyMinutes)) {
      throw new ShipyardError("invalid", `The ${key} schedule's interval must be a whole number of minutes, at least ${MIN_SCHEDULE_MINUTES}.`);
    }
    result[key] = { enabled: entry.enabled, everyMinutes: entry.everyMinutes };
  }
  if (candidate.recheckAreas !== undefined) result.recheckAreas = checkRecheckSchedule(candidate.recheckAreas);
  return result;
}

/** `schedule.recheckAreas`: exactly enabled, everyDays (a whole number, at least 1) and budgetUsd (greater than 0). */
export function checkRecheckSchedule(value: unknown): RecheckAreasSchedule {
  const entry = value as Record<string, unknown> | null;
  const shape = "The recheckAreas schedule needs exactly enabled (true or false), everyDays and budgetUsd.";
  if (!entry || typeof entry !== "object" || Array.isArray(entry) || typeof entry.enabled !== "boolean") throw new ShipyardError("invalid", shape);
  if (Object.keys(entry).some((key) => !["enabled", "everyDays", "budgetUsd"].includes(key))) throw new ShipyardError("invalid", shape);
  if (!isRecheckDays(entry.everyDays)) throw new ShipyardError("invalid", "The recheckAreas schedule's interval must be a whole number of days, at least 1.");
  const budget = entry.budgetUsd;
  if (typeof budget !== "number" || !Number.isFinite(budget) || budget <= 0) {
    throw new ShipyardError("invalid", "The recheckAreas schedule needs a budget greater than 0 US dollars.");
  }
  return { enabled: entry.enabled, everyDays: entry.everyDays, budgetUsd: budget };
}

/** The area recheck's interval: a whole number of days, at least 1. */
export function isRecheckDays(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 1;
}

/** An environment variable name: capital letters, digits and underscores, not starting with a digit. */
export const SECRET_NAME = /^[A-Z_][A-Z0-9_]*$/;
/** Names `sandboxEnv` and the worker treat as their own (`src/worker/sandbox.ts`). */
export const RESERVED_SECRET_PREFIX = /^(SHIPYARD_|GH_|GITHUB_|CLAUDE_|ANTHROPIC_)/;
export const RESERVED_SECRET_NAMES = new Set([
  "DBUS_SESSION_BUS_ADDRESS",
  "XDG_RUNTIME_DIR",
  "SSH_AUTH_SOCK",
  "GPG_AGENT_INFO",
  "DOCKER_HOST",
  "PATH",
  "HOME",
  "NODE_OPTIONS",
  "NPM_CONFIG_CACHE",
  // The scratch home's variables (`homeVars` in `src/worker/sandbox.ts`).
  "XDG_CONFIG_HOME",
  "XDG_CACHE_HOME",
  "XDG_DATA_HOME",
  "GIT_CONFIG_GLOBAL",
]);

/** A host name of letters, digits and dashes, optionally after a leading `*.`; nothing else. */
const SANDBOX_DOMAIN = /^(\*\.)?([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)*$/;

/**
 * The sandbox setting: enabled, hosts that are exact names or a leading wildcard (no scheme, path,
 * port or bare `*`), localSockets as a boolean when given, macosCertificateService and localPorts as
 * booleans (each kept only when true), and readPaths as folders that
 * `readPathRefusal` accepts against the real home and `yard`, and writePaths as folders that
 * `writePathRefusal` accepts against the real home and `writeRefused`, each kept as given (trimmed,
 * without duplicates; an empty list is no value). Missing means off.
 */
export function checkSandbox(sandbox: unknown, yard: string, writeRefused: readonly string[]): SandboxSettings {
  const entry = sandbox as { enabled?: unknown; allowedDomains?: unknown; localSockets?: unknown; macosCertificateService?: unknown; localPorts?: unknown; readPaths?: unknown; writePaths?: unknown } | null;
  if (!entry || typeof entry !== "object" || Array.isArray(entry) || typeof entry.enabled !== "boolean") {
    throw new ShipyardError("invalid", "The sandbox setting needs enabled (true or false) and allowedDomains.");
  }
  if (entry.localSockets !== undefined && typeof entry.localSockets !== "boolean") {
    throw new ShipyardError("invalid", "The sandbox's localSockets must be true or false.");
  }
  if (entry.macosCertificateService !== undefined && typeof entry.macosCertificateService !== "boolean") {
    throw new ShipyardError("invalid", "The sandbox's macosCertificateService must be true or false.");
  }
  if (entry.localPorts !== undefined && typeof entry.localPorts !== "boolean") {
    throw new ShipyardError("invalid", "The sandbox's localPorts must be true or false.");
  }
  const readPaths = entry.readPaths ?? [];
  if (!Array.isArray(readPaths) || !readPaths.every((item) => typeof item === "string")) {
    throw new ShipyardError("invalid", "The sandbox's readPaths must be a list of folders.");
  }
  const folders = [...new Set((readPaths as string[]).map((item) => item.trim()).filter(Boolean))];
  for (const folder of folders) {
    const checked = readPathRefusal(folder, os.homedir(), yard);
    if ("reason" in checked) throw new ShipyardError("invalid", `${checked.reason} It cannot be one of the sandbox's readPaths.`);
  }
  const writePaths = entry.writePaths ?? [];
  if (!Array.isArray(writePaths) || !writePaths.every((item) => typeof item === "string")) {
    throw new ShipyardError("invalid", "The sandbox's writePaths must be a list of folders.");
  }
  const writable = [...new Set((writePaths as string[]).map((item) => item.trim()).filter(Boolean))];
  for (const folder of writable) {
    const checked = writePathRefusal(folder, os.homedir(), writeRefused);
    if ("reason" in checked) throw new ShipyardError("invalid", `${checked.reason} It cannot be one of the sandbox's writePaths.`);
  }
  return {
    enabled: entry.enabled,
    allowedDomains: checkDomains(entry.allowedDomains),
    ...(entry.localSockets !== undefined ? { localSockets: entry.localSockets } : {}),
    ...(entry.macosCertificateService === true ? { macosCertificateService: true } : {}),
    ...(entry.localPorts === true ? { localPorts: true } : {}),
    ...(folders.length > 0 ? { readPaths: folders } : {}),
    ...(writable.length > 0 ? { writePaths: writable } : {}),
  };
}

/** `bugSignal` of `shipyard.yaml`, with `BUG_SIGNAL_DEFAULTS` for what it leaves out. Each number must be a positive whole number. */
export function bugSignalSettings(value: unknown): BugSignalSettings {
  if (value === undefined || value === null) return { ...BUG_SIGNAL_DEFAULTS };
  if (typeof value !== "object" || Array.isArray(value)) throw new ShipyardError("invalid", "bugSignal in shipyard.yaml must be a mapping.");
  const out = { ...BUG_SIGNAL_DEFAULTS };
  for (const key of ["windowDays", "threshold", "quietDays"] as const) {
    const given = (value as Record<string, unknown>)[key];
    if (given === undefined || given === null) continue;
    if (typeof given !== "number" || !Number.isInteger(given) || given <= 0) {
      throw new ShipyardError("invalid", `bugSignal.${key} in shipyard.yaml must be a positive whole number.`);
    }
    out[key] = given;
  }
  return out;
}

/** Allowed hosts, a project's or the shipyard's: trimmed, lower case, without duplicates. Missing means none. */
export function checkDomains(value: unknown): string[] {
  const domains = value ?? [];
  if (!Array.isArray(domains) || !domains.every((domain) => typeof domain === "string")) {
    throw new ShipyardError("invalid", "The sandbox's allowed domains must be a list of host names.");
  }
  const cleaned = domains.map((domain: string) => domain.trim().toLowerCase()).filter(Boolean);
  for (const domain of cleaned) {
    if (domain.length > 253 || !SANDBOX_DOMAIN.test(domain)) {
      throw new ShipyardError(
        "invalid",
        `"${domain}" is not an allowed domain. Give a host name such as registry.npmjs.org, or a leading wildcard such as *.npmjs.org, without a scheme, path or port.`,
      );
    }
  }
  return [...new Set(cleaned)];
}

/**
 * The shipyard's enabled skills: each a plain name, a source, and one or more known roles (kept in
 * the order of `SKILL_ROLES`, without duplicates). Two entries may not share a name and a source,
 * nor a name and a role: both would be staged at `skills/<name>`. Missing means none.
 */
export function checkSkills(value: unknown): EnabledSkill[] {
  const list = value ?? [];
  if (!Array.isArray(list)) throw new ShipyardError("invalid", "The skills must be a list of entries with a name, a source and roles.");
  const result: EnabledSkill[] = [];
  for (const raw of list as unknown[]) {
    const entry = raw as { name?: unknown; source?: unknown; roles?: unknown; always?: unknown } | null;
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      throw new ShipyardError("invalid", "Each skill needs a name, a source and roles.");
    }
    const { name, source, roles, always } = entry;
    if (typeof name !== "string" || !SKILL_NAME.test(name)) {
      throw new ShipyardError("invalid", `${JSON.stringify(name ?? null)} is not a skill name: give letters, digits, dots, dashes or underscores.`);
    }
    if (typeof source !== "string" || source.trim() === "" || source.length > 300 || /[\u0000-\u001f]/.test(source)) {
      throw new ShipyardError("invalid", `The skill "${name}" needs its source: user, or the plugin it comes from.`);
    }
    if (!Array.isArray(roles) || roles.length === 0) {
      throw new ShipyardError("invalid", `The skill "${name}" needs at least one role: ${SKILL_ROLES.join(", ")}.`);
    }
    for (const role of roles as unknown[]) {
      if (!(SKILL_ROLES as readonly unknown[]).includes(role)) {
        throw new ShipyardError("invalid", `${JSON.stringify(role)} is not a role for the skill "${name}": give ${SKILL_ROLES.join(", ")}.`);
      }
    }
    if (always !== undefined && typeof always !== "boolean") {
      throw new ShipyardError("invalid", `${JSON.stringify(always)} is not a setting for always loading the skill "${name}": give true or false.`);
    }
    const given = SKILL_ROLES.filter((role) => (roles as unknown[]).includes(role));
    if (result.some((other) => other.name === name && other.source === source)) {
      throw new ShipyardError("invalid", `The skill "${name}" from ${source} is listed twice.`);
    }
    const clash = result.find((other) => other.name === name && other.roles.some((role) => given.includes(role)));
    if (clash) {
      const role = clash.roles.find((r) => given.includes(r))!;
      throw new ShipyardError("invalid", `Two skills named "${name}" are given to ${role} (from ${clash.source} and ${source}). A role can have only one skill of a name.`);
    }
    result.push({ name, source, roles: given, ...(always ? { always: true } : {}) });
  }
  return result;
}

export function checkChecks(checks: unknown): CheckResult[] {
  if (checks === undefined) return [];
  if (!Array.isArray(checks)) throw new ShipyardError("invalid", "A change's checks must be a list.");
  return checks.map((entry: Partial<CheckResult>) => {
    if (!entry || typeof entry !== "object" || typeof entry.command !== "string" || typeof entry.ok !== "boolean") {
      throw new ShipyardError("invalid", "Each check needs a command and whether it passed.");
    }
    return {
      command: entry.command,
      ok: entry.ok,
      exitCode: typeof entry.exitCode === "number" ? entry.exitCode : null,
      durationMs: typeof entry.durationMs === "number" && entry.durationMs >= 0 ? entry.durationMs : 0,
      outputTail: typeof entry.outputTail === "string" ? entry.outputTail.slice(-4000) : "",
      ...(entry.sandboxed === true ? { sandboxed: true } : {}),
    };
  });
}

export function checkAreaPayload(payload: unknown): AreaPayload {
  const candidate = payload as Partial<AreaPayload> | undefined;
  if (!candidate || typeof candidate !== "object") {
    throw new ShipyardError("invalid", "An area item needs a payload with id, name, paths and description.");
  }
  if (typeof candidate.id !== "string" || !SAFE_ID.test(candidate.id)) {
    throw new ShipyardError("invalid", "The area id must be lowercase letters, digits and dashes.");
  }
  if (!isText(candidate.name)) throw new ShipyardError("invalid", "The area needs a name.");
  if (!Array.isArray(candidate.paths) || candidate.paths.length === 0 || !candidate.paths.every(isText)) {
    throw new ShipyardError("invalid", "The area needs at least one path.");
  }
  const { action, fromAreaId, tier } = candidate;
  if (action !== undefined && !(AREA_ACTIONS as readonly string[]).includes(action)) {
    throw new ShipyardError("invalid", `Unknown area action "${String(action)}".`);
  }
  if (fromAreaId !== undefined && (action !== "split" || typeof fromAreaId !== "string" || !SAFE_ID.test(fromAreaId))) {
    throw new ShipyardError("invalid", "Only a split names the area it comes from, by its id.");
  }
  if (action === "split" && fromAreaId === undefined) throw new ShipyardError("invalid", "A split names the area it comes from.");
  if (tier !== undefined && (action !== "create" || ![0, 1, 2, 3].includes(tier))) {
    throw new ShipyardError("invalid", "Only a new area starts at a tier, which must be 0, 1, 2 or 3.");
  }
  return clean({
    id: candidate.id,
    name: candidate.name.trim(),
    paths: candidate.paths.map((entry) => entry.trim()),
    description: typeof candidate.description === "string" ? candidate.description.trim() : "",
    action,
    fromAreaId,
    tier,
  });
}

/** The change an area item with an `action` stands for; undefined for one without (it adds or replaces). */
export function areaChangeOf(payload: AreaPayload): AreaChange | undefined {
  const { action, id, name, description, paths } = payload;
  if (action === "create") return clean({ action, id, name, description, paths, tier: payload.tier });
  if (action === "edit") return { action, id, name, description, paths };
  if (action === "split") return { action, fromAreaId: payload.fromAreaId!, id, name, description, paths };
  if (action === "delete") return { action, id };
  return undefined;
}

/** An area's paths, trimmed and without repeats. Each must be non-empty and stay inside the repository. */
export function checkAreaPaths(paths: unknown): string[] {
  if (!Array.isArray(paths) || paths.length === 0 || !paths.every(isText)) {
    throw new ShipyardError("invalid", "The area needs at least one path.");
  }
  const cleaned = [...new Set(paths.map((entry) => entry.trim()))];
  const escaping = cleaned.filter((entry) => {
    const resolved = path.posix.normalize(entry.replace(/\\/g, "/"));
    return path.posix.isAbsolute(resolved) || resolved === "." || resolved === ".." || resolved.startsWith("../");
  });
  if (escaping.length > 0) {
    throw new ShipyardError("invalid", `These paths are not inside the repository: ${escaping.join(", ")}.`);
  }
  return cleaned;
}

/** A path as written in an area, compared for exact ties: `./a/` and `a` are the same. */
function samePathKey(entry: string): string {
  return path.posix.normalize(entry.replace(/\\/g, "/")).replace(/\/+$/, "");
}

/**
 * The code areas after `change`, as new objects; `areas` is left as it is. Checks ids, names and
 * paths, and refuses a path that another area lists exactly the same, naming that area. Also returns
 * the ids of the areas the change itself adds, edits or removes.
 */
export function planAreaChange(areas: readonly CodeArea[], change: AreaChange): { areas: CodeArea[]; changed: string[] } {
  if (!change || typeof change !== "object") throw new ShipyardError("invalid", "An area change is required.");
  const { action, id } = change;
  if (!(AREA_ACTIONS as readonly string[]).includes(action)) throw new ShipyardError("invalid", `Unknown area action "${String(action)}".`);
  if (typeof id !== "string" || !SAFE_ID.test(id)) throw new ShipyardError("invalid", "The area id must be lowercase letters, digits and dashes.");
  const next = areas.map((area) => ({ ...area, paths: [...area.paths] }));
  const find = (areaId: string): CodeArea => {
    const area = next.find((entry) => entry.id === areaId);
    if (!area) throw new ShipyardError("invalid", `No code area "${areaId}" in the policy.`);
    return area;
  };
  const name = (value: unknown): string => {
    if (!isText(value)) throw new ShipyardError("invalid", "The area needs a name.");
    return value.trim();
  };
  const description = (value: unknown, fallback: string): string => {
    if (value === undefined) return fallback;
    if (typeof value !== "string") throw new ShipyardError("invalid", "The description must be text.");
    return value.trim();
  };
  const assertNew = (areaId: string): void => {
    if (next.some((area) => area.id === areaId)) throw new ShipyardError("conflict", `A code area "${areaId}" already exists.`);
  };

  let target: CodeArea | undefined;
  const changed = [id];
  if (action === "create") {
    assertNew(id);
    const tier = change.tier ?? 0;
    if (![0, 1, 2, 3].includes(tier)) throw new ShipyardError("invalid", "A tier must be 0, 1, 2 or 3.");
    target = { id, name: name(change.name), paths: checkAreaPaths(change.paths), description: description(change.description, ""), tierInEffect: tier };
    next.push(target);
  } else if (action === "edit") {
    target = find(id);
    if (change.name !== undefined) target.name = name(change.name);
    target.description = description(change.description, target.description);
    if (change.paths !== undefined) target.paths = checkAreaPaths(change.paths);
  } else if (action === "split") {
    const from = find(typeof change.fromAreaId === "string" ? change.fromAreaId : "");
    assertNew(id);
    const tier = change.tier ?? from.tierInEffect;
    if (![0, 1, 2, 3].includes(tier)) throw new ShipyardError("invalid", "A tier must be 0, 1, 2 or 3.");
    const moved = checkAreaPaths(change.paths);
    const missing = moved.filter((entry) => !from.paths.includes(entry));
    if (missing.length > 0) {
      throw new ShipyardError("invalid", `"${from.name}" (${from.id}) does not list these paths: ${missing.join(", ")}. A split moves paths exactly as the area lists them.`);
    }
    if (moved.length === from.paths.length) {
      throw new ShipyardError("invalid", `A split must leave "${from.name}" (${from.id}) at least one path.`);
    }
    from.paths = from.paths.filter((entry) => !moved.includes(entry));
    target = { id, name: name(change.name), paths: moved, description: description(change.description, ""), tierInEffect: tier };
    next.splice(next.indexOf(from) + 1, 0, target);
    changed.push(from.id);
  } else {
    next.splice(next.indexOf(find(id)), 1);
  }

  if (target) {
    for (const entry of target.paths) {
      const holder = next.find((area) => area !== target && area.paths.some((other) => samePathKey(other) === samePathKey(entry)));
      if (holder) throw new ShipyardError("conflict", `"${entry}" is already listed in the code area "${holder.name}" (${holder.id}).`);
    }
  }
  return { areas: next, changed };
}

export function checkBudgetPayload(payload: unknown): StoredBudgetPayload {
  const candidate = payload as Partial<StoredBudgetPayload> | undefined;
  if (!candidate || typeof candidate !== "object") {
    throw new ShipyardError("invalid", "A budget item needs a payload with jobId, type and budgetUsd.");
  }
  if (typeof candidate.jobId !== "string" || candidate.jobId === "") {
    throw new ShipyardError("invalid", "A budget item needs the id of the job that stopped.");
  }
  if (!(JOB_TYPES as readonly string[]).includes(candidate.type as string)) {
    throw new ShipyardError("invalid", `Unknown job type "${String(candidate.type)}".`);
  }
  if (typeof candidate.budgetUsd !== "number" || !Number.isFinite(candidate.budgetUsd) || candidate.budgetUsd <= 0) {
    throw new ShipyardError("invalid", "The budget must be a number of US dollars greater than 0.");
  }
  const params = candidate.params;
  if (params !== undefined && (params === null || typeof params !== "object" || Array.isArray(params))) {
    throw new ShipyardError("invalid", "A budget item's params must be an object.");
  }
  return clean({ jobId: candidate.jobId, type: candidate.type as JobType, budgetUsd: candidate.budgetUsd, params });
}

export function checkSpecPayload(payload: unknown): SpecPayload {
  const candidate = payload as Partial<SpecPayload> | undefined;
  if (!candidate || typeof candidate !== "object") {
    throw new ShipyardError("invalid", "A spec item needs a payload naming its work item.");
  }
  if (typeof candidate.workItemId !== "string" || !SAFE_ID.test(candidate.workItemId)) {
    throw new ShipyardError("invalid", "A spec item needs the id of its work item.");
  }
  const texts = (value: unknown, name: string): string[] => {
    if (value === undefined || value === null) return [];
    if (!Array.isArray(value) || !value.every((entry) => typeof entry === "string")) {
      throw new ShipyardError("invalid", `${name} must be a list of text.`);
    }
    return value.map((entry: string) => entry.trim()).filter(Boolean);
  };
  const tier = candidate.tier ?? null;
  if (tier !== null && tier !== 0 && tier !== 1 && tier !== 2 && tier !== 3) {
    throw new ShipyardError("invalid", "The spec's tier must be 0, 1, 2, 3 or null.");
  }
  const refs = candidate.memoryRefs ?? [];
  if (!Array.isArray(refs)) throw new ShipyardError("invalid", "memoryRefs must be a list.");
  const memoryRefs = refs.map((ref) => {
    if (!ref || typeof ref !== "object" || !(MEMORY_KINDS as readonly string[]).includes(ref.kind) || !isText(ref.id)) {
      throw new ShipyardError("invalid", "Each memory reference needs a memory kind and an entry id.");
    }
    return { kind: ref.kind, id: ref.id.trim(), why: typeof ref.why === "string" ? ref.why.trim() : "" };
  });
  const rawAssumptions = candidate.assumptions ?? [];
  if (!Array.isArray(rawAssumptions)) throw new ShipyardError("invalid", "assumptions must be a list.");
  const assumptions = rawAssumptions.map((entry: Partial<SpecAssumption> | null): SpecAssumption => {
    if (!entry || typeof entry !== "object" || !isText(entry.question) || !isText(entry.assumption) || !isText(entry.reason)) {
      throw new ShipyardError("invalid", "Each assumption needs a question, the assumption and a reason.");
    }
    return { question: entry.question.trim(), assumption: entry.assumption.trim(), reason: entry.reason.trim() };
  });
  const card = candidate.card === undefined || candidate.card === null ? undefined : checkCardShape(candidate.card);
  return {
    workItemId: candidate.workItemId,
    acceptanceCriteria: texts(candidate.acceptanceCriteria, "acceptanceCriteria"),
    areaIds: texts(candidate.areaIds, "areaIds"),
    tier,
    openQuestions: texts(candidate.openQuestions, "openQuestions"),
    outOfScope: texts(candidate.outOfScope, "outOfScope"),
    memoryRefs,
    ...(assumptions.length > 0 ? { assumptions } : {}),
    ...(card ? { card } : {}),
  };
}

/** A card's headline and bullets, trimmed. Only the shape is checked here; `checkCardLimits` checks the lengths. */
export function checkCardShape(value: unknown): DecisionCardInput {
  const candidate = value as Partial<DecisionCard> | null;
  if (!candidate || typeof candidate !== "object") {
    throw new ShipyardError("invalid", "card must be an object with a headline, attention bullets and not-verified bullets.");
  }
  if (!isText(candidate.headline)) throw new ShipyardError("invalid", "card.headline: a card needs a headline.");
  const bullets = (list: unknown, name: string): string[] => {
    if (list === undefined || list === null) return [];
    if (!Array.isArray(list) || !list.every((entry) => typeof entry === "string")) {
      throw new ShipyardError("invalid", `${name} must be a list of text.`);
    }
    return list.map((entry: string) => oneLine(entry)).filter(Boolean);
  };
  return {
    headline: oneLine(candidate.headline),
    attention: bullets(candidate.attention, "card.attention"),
    notVerified: bullets(candidate.notVerified, "card.notVerified"),
  };
}

/** Adds an overrun to `overruns` when `text` has more words than `lengthCeiling(limit)`. */
export function checkWords(overruns: LengthOverrun[], field: string, text: string, limit: number): void {
  const words = countWords(text);
  if (words > lengthCeiling(limit)) overruns.push({ field, count: words, limit, unit: "words" });
}

/** Adds an overrun to `overruns` when `list` has more entries than `lengthCeiling(limit)`. */
function checkCount(overruns: LengthOverrun[], field: string, list: readonly unknown[], limit: number): void {
  if (list.length > lengthCeiling(limit)) overruns.push({ field, count: list.length, limit, unit: "entries" });
}

/** Every field of a card an agent wrote that is over its limit of `TEXT_LIMITS`, past the margin. */
export function checkCardLimits(card: DecisionCardInput): LengthOverrun[] {
  const overruns: LengthOverrun[] = [];
  checkWords(overruns, "card.headline", card.headline, TEXT_LIMITS.headlineWords);
  checkCount(overruns, "card.attention", card.attention, TEXT_LIMITS.attentionItems);
  card.attention.forEach((entry, index) => checkWords(overruns, `card.attention[${index}]`, entry, TEXT_LIMITS.bulletWords));
  checkCount(overruns, "card.notVerified", card.notVerified, TEXT_LIMITS.notVerifiedItems);
  card.notVerified.forEach((entry, index) => checkWords(overruns, `card.notVerified[${index}]`, entry, TEXT_LIMITS.bulletWords));
  return overruns;
}

/** Every field of a proposed spec over its limit: its body, each criterion, the reason of each memory reference, and its card. */
export function checkSpecLimits(body: string, spec: SpecPayload): LengthOverrun[] {
  const overruns: LengthOverrun[] = [];
  checkWords(overruns, "body", body, TEXT_LIMITS.specBodyWords);
  spec.acceptanceCriteria.forEach((criterion, index) => checkWords(overruns, `acceptanceCriteria[${index}]`, criterion, TEXT_LIMITS.criterionWords));
  spec.memoryRefs.forEach((ref, index) => checkWords(overruns, `memoryRefs[${index}].why`, ref.why, TEXT_LIMITS.memoryRefWhyWords));
  if (spec.card) overruns.push(...checkCardLimits(spec.card));
  return overruns;
}

export function checkIssueImages(value: unknown): IssueImages | undefined {
  if (value === undefined) return undefined;
  const candidate = value as { images?: unknown; skipped?: unknown } | null;
  if (!candidate || typeof candidate !== "object" || !Array.isArray(candidate.images) || !Array.isArray(candidate.skipped)) {
    throw new ShipyardError("invalid", "Images must list the images and the skipped links.");
  }
  for (const image of candidate.images as { link?: unknown; type?: unknown; data?: unknown }[]) {
    if (!isText(image?.link) || !(IMAGE_TYPES as readonly unknown[]).includes(image.type) || !(image.data instanceof Uint8Array)) {
      throw new ShipyardError("invalid", "Each image needs its link, an image type and its bytes.");
    }
  }
  for (const entry of candidate.skipped as { link?: unknown; reason?: unknown }[]) {
    if (!isText(entry?.link) || !isText(entry.reason)) throw new ShipyardError("invalid", "Each skipped image needs its link and a reason.");
  }
  return candidate as IssueImages;
}

export function checkWorkSource(source: unknown): WorkSource {
  if (source === undefined || source === null) return { type: "manual" };
  const candidate = source as { type?: unknown; repo?: unknown; number?: unknown; url?: unknown; labels?: unknown; author?: unknown };
  if (typeof candidate !== "object") throw new ShipyardError("invalid", "The source must be an object.");
  if (candidate.type === "manual") return { type: "manual" };
  if (candidate.type !== "github-issue") throw new ShipyardError("invalid", `Unknown work source "${String(candidate.type)}".`);
  if (!isText(candidate.repo)) throw new ShipyardError("invalid", "An issue source needs its repository.");
  if (typeof candidate.number !== "number" || !Number.isInteger(candidate.number) || candidate.number <= 0) {
    throw new ShipyardError("invalid", "An issue source needs its issue number.");
  }
  if (!isText(candidate.url)) throw new ShipyardError("invalid", "An issue source needs its address.");
  const labels = candidate.labels ?? [];
  if (!Array.isArray(labels) || !labels.every((label) => typeof label === "string")) {
    throw new ShipyardError("invalid", "An issue source's labels must be a list of text.");
  }
  return clean({
    type: "github-issue" as const,
    repo: candidate.repo.trim(),
    number: candidate.number,
    url: candidate.url.trim(),
    labels: [...(labels as string[])],
    author: isText(candidate.author) ? candidate.author.trim() : undefined,
  });
}

export function checkRepo(repo: unknown): Project["repo"] {
  if (repo === undefined || repo === null) return {};
  if (typeof repo !== "object") throw new ShipyardError("invalid", "repo must be an object.");
  const candidate = repo as { path?: unknown; remote?: unknown; defaultBranch?: unknown };
  const repoPath = candidate.path;
  if (repoPath !== undefined && repoPath !== null && typeof repoPath !== "string") {
    throw new ShipyardError("invalid", "repo.path must be a string.");
  }
  if (isText(repoPath) && !path.isAbsolute(repoPath.trim())) {
    throw new ShipyardError("invalid", "repo.path must be an absolute path to a local checkout.");
  }
  return clean({
    path: isText(repoPath) ? path.normalize(repoPath.trim()) : undefined,
    remote: isText(candidate.remote) ? fullRemote(candidate.remote.trim()) : undefined,
    defaultBranch: isText(candidate.defaultBranch) ? candidate.defaultBranch.trim() : undefined,
  });
}

/** `owner/name` (as `gh` writes it) becomes `https://github.com/owner/name`; anything else is kept as given. */
function fullRemote(remote: string): string {
  const match = /^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(\.git)?$/.exec(remote);
  if (!match || [match[1], match[2]].some((part) => part === "." || part === "..")) return remote;
  return `https://github.com/${match[1]}/${match[2]}`;
}

export function checkPeople(people: unknown): Project["people"] {
  if (!Array.isArray(people)) throw new ShipyardError("invalid", "people must be a list.");
  return people.map((person: { name?: unknown; role?: unknown }) => {
    if (!person || typeof person !== "object" || !isText(person.name)) {
      throw new ShipyardError("invalid", "Each person needs a name.");
    }
    return clean({ name: person.name.trim(), role: isText(person.role) ? person.role.trim() : undefined });
  });
}

export function checkSignals(signals: unknown): Signal[] {
  if (!Array.isArray(signals)) throw new ShipyardError("invalid", "signals must be a list.");
  return signals.map((signal: Partial<Signal>) => {
    if (!signal || typeof signal !== "object" || !SIGNAL_KINDS.includes(signal.kind as string)) {
      throw new ShipyardError("invalid", `A signal's kind must be one of: ${SIGNAL_KINDS.join(", ")}.`);
    }
    if (!isText(signal.ref)) throw new ShipyardError("invalid", "A signal needs a ref.");
    const labels = signal.excludeLabels;
    if (labels !== undefined && (!Array.isArray(labels) || !labels.every((label) => typeof label === "string"))) {
      throw new ShipyardError("invalid", "A signal's excludeLabels must be a list of text.");
    }
    if (signal.trustedAuthors !== undefined && signal.kind !== "github") {
      throw new ShipyardError("invalid", "Only a github signal can have trustedAuthors.");
    }
    return clean({
      kind: signal.kind as Signal["kind"],
      ref: signal.ref.trim(),
      note: isText(signal.note) ? signal.note.trim() : undefined,
      excludeLabels: labels?.map((label) => label.trim()).filter(Boolean),
      trustedAuthors: signal.trustedAuthors === undefined ? undefined : checkTrustedAuthors(signal.trustedAuthors),
    });
  });
}

/** GitHub's username format: 1 to 39 letters, digits or single dashes, not starting or ending with a dash. */
const GITHUB_LOGIN = /^[a-z0-9](?:[a-z0-9]|-(?=[a-z0-9])){0,38}$/;

/** A github signal's `trustedAuthors`: trimmed, without `@`, lower-case, without duplicates. */
function checkTrustedAuthors(authors: unknown): string[] {
  if (!Array.isArray(authors)) throw new ShipyardError("invalid", "A signal's trustedAuthors must be a list of GitHub usernames.");
  const logins = authors.map((author) => {
    const login = typeof author === "string" ? author.trim().replace(/^@/, "").toLowerCase() : "";
    if (!GITHUB_LOGIN.test(login)) throw new ShipyardError("invalid", `"${String(author)}" is not a GitHub username.`);
    return login;
  });
  return [...new Set(logins)];
}

export function checkMode(mode: { storage?: unknown; access?: unknown }): Project["mode"] {
  if (mode.storage !== "overlay" && mode.storage !== "in-repo") {
    throw new ShipyardError("invalid", 'The storage mode must be "overlay" or "in-repo".');
  }
  if (mode.access !== "observe" && mode.access !== "act") {
    throw new ShipyardError("invalid", 'The access mode must be "observe" or "act".');
  }
  return { storage: mode.storage, access: mode.access };
}

export function checkMemoryKind(kind: string): asserts kind is MemoryKind {
  if (!(MEMORY_KINDS as readonly string[]).includes(kind)) {
    throw new ShipyardError("invalid", `Unknown memory kind "${kind}".`);
  }
}

/**
 * The change a memory item's payload asks for, checked; undefined when the payload has no `action`,
 * so the item creates a new entry (a learn job's payload, for example, carries other fields).
 */
export function memoryChangeOf(payload: unknown): MemoryChangePayload | undefined {
  if (!payload || typeof payload !== "object" || !("action" in payload)) return undefined;
  const candidate = payload as Partial<MemoryChangePayload>;
  if (candidate.action !== "update" && candidate.action !== "retire") {
    throw new ShipyardError("invalid", `Unknown memory action "${String(candidate.action)}": use "update" or "retire".`);
  }
  if (typeof candidate.entryId !== "string" || !SAFE_ID.test(candidate.entryId)) {
    throw new ShipyardError("invalid", "An update or retire names the entry by its id.");
  }
  if (candidate.reason !== undefined && typeof candidate.reason !== "string") throw new ShipyardError("invalid", "The reason must be text.");
  if (candidate.action === "retire" && !isText(candidate.reason)) throw new ShipyardError("invalid", "Say why the entry should be retired.");
  return clean({ action: candidate.action, entryId: candidate.entryId, reason: isText(candidate.reason) ? candidate.reason.trim() : undefined });
}

export function isText(value: unknown): value is string {
  return typeof value === "string" && value.trim() !== "";
}

/** Drops undefined values so files stay tidy. */
export function clean<T extends object>(value: T): T {
  for (const key of Object.keys(value) as (keyof T)[]) {
    if (value[key] === undefined) delete value[key];
  }
  return value;
}
