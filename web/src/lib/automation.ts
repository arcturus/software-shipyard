import { AUTOMATION_SETTINGS, type AutomationSetting, type AutomationSettings } from "../../../src/core/types";

/** Where new owners read what each switch does. Linked from registration and Edit project. */
export const AUTOMATION_DOCS_URL = "https://github.com/arcturus/software-shipyard/blob/main/docs/automation.md";

/** The default budget, in US dollars, of each switch that starts a job. Decided by the owner. */
export const DEFAULT_AUTOMATION_BUDGET = { shapeOnArrival: 5, buildOnSpecAccepted: 100, learnAfterMerge: 5 } as const;
export type BudgetedSetting = keyof typeof DEFAULT_AUTOMATION_BUDGET;

export const LEVELS = ["By hand", "Assisted", "Hands-off for tier 1"] as const;
export type Level = (typeof LEVELS)[number];

/** The switches each level turns on; every other switch is off. A level is only a preset: nothing stores it. */
const LEVEL_ON: Record<Level, readonly AutomationSetting[]> = {
  "By hand": [],
  Assisted: ["shapeOnArrival", "learnAfterMerge"],
  "Hands-off for tier 1": AUTOMATION_SETTINGS,
};

/** What each level runs by itself and what it costs, in two short lines. */
export const LEVEL_HELP: Record<Level, { runs: string; costs: string }> = {
  "By hand": {
    runs: "Nothing runs by itself: every step waits for your click.",
    costs: "Nothing is spent without a click.",
  },
  Assisted: {
    runs: "New work items are drafted into specs for you to review, and after a merge an agent proposes what to remember.",
    costs: "Agent cost for each new issue (and each merge with something to learn from), each job within its budget.",
  },
  "Hands-off for tier 1": {
    runs: "Also builds accepted specs, and accepts specs that stay in tier 1 areas, with small open points settled by the agent, without asking you.",
    costs: "More cost, and fewer decisions reach you.",
  },
};

/** The settings of a level: its switches on with the given budgets (the defaults when none given), the others off. */
export function levelPreset(level: Level, budgets: Partial<Record<BudgetedSetting, number>> = {}): AutomationSettings {
  const result: AutomationSettings = {};
  for (const key of AUTOMATION_SETTINGS) {
    const enabled = LEVEL_ON[level].includes(key);
    const budget = key in DEFAULT_AUTOMATION_BUDGET ? (budgets[key as BudgetedSetting] ?? DEFAULT_AUTOMATION_BUDGET[key as BudgetedSetting]) : 0;
    result[key] = { enabled, budgetUsd: enabled ? budget : 0 };
  }
  return result;
}

/** The level whose switches match these, or "Custom". Budgets do not count; a missing switch is off. */
export function levelOf(automation: AutomationSettings | undefined): Level | "Custom" {
  return (
    LEVELS.find((level) => AUTOMATION_SETTINGS.every((key) => (automation?.[key]?.enabled ?? false) === LEVEL_ON[level].includes(key))) ??
    "Custom"
  );
}
