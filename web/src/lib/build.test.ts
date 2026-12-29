import { describe, expect, it } from "vitest";
import { MAX_COMMANDS, commandsError, noChecksWarning, parseCommands } from "./build";

describe("parseCommands", () => {
  it("takes one trimmed command per line and drops empty lines", () => {
    expect(parseCommands("  npm ci \n\n   \nnpm test\n")).toEqual(["npm ci", "npm test"]);
    expect(parseCommands("")).toEqual([]);
  });
});

describe("commandsError", () => {
  const lines = (n: number) => Array.from({ length: n }, (_, i) => `cmd ${i}`);

  it("allows up to the limit in each list and refuses one more in either", () => {
    expect(MAX_COMMANDS).toBe(10);
    expect(commandsError(lines(10), lines(10))).toBeUndefined();
    const message = "At most 10 setup commands and 10 check commands.";
    expect(commandsError(lines(11), [])).toBe(message);
    expect(commandsError([], lines(11))).toBe(message);
  });
});

describe("noChecksWarning", () => {
  it("is true only with automatic build on and no check commands", () => {
    expect(noChecksWarning(true, 0)).toBe(true);
    expect(noChecksWarning(true, 1)).toBe(false);
    expect(noChecksWarning(false, 0)).toBe(false);
    expect(noChecksWarning(false, 2)).toBe(false);
  });
});
