import { describe, expect, it } from "vitest";
import { parseEnvFile } from "./envfile";

describe("parseEnvFile", () => {
  it("turns NAME=value lines into entries", () => {
    expect(parseEnvFile("A_KEY=abcdefgh\nB_KEY=12345678\n")).toEqual({
      entries: [
        { name: "A_KEY", value: "abcdefgh" },
        { name: "B_KEY", value: "12345678" },
      ],
      problems: [],
    });
  });

  it("skips blank lines and # comments, and handles CRLF line ends", () => {
    expect(parseEnvFile("# a comment\r\n\r\n   \r\n  # indented\r\nA_KEY=abcdefgh\r\n")).toEqual({
      entries: [{ name: "A_KEY", value: "abcdefgh" }],
      problems: [],
    });
  });

  it("drops a leading export and trims the name", () => {
    expect(parseEnvFile("export A_KEY=abcdefgh\n  B_KEY  =12345678").entries).toEqual([
      { name: "A_KEY", value: "abcdefgh" },
      { name: "B_KEY", value: "12345678" },
    ]);
  });

  it("splits at the first =, so a value may hold =", () => {
    expect(parseEnvFile("A_KEY=abc=defgh").entries).toEqual([{ name: "A_KEY", value: "abc=defgh" }]);
  });

  it("strips one pair of matching quotes, and only a matching pair", () => {
    expect(parseEnvFile(`A_KEY="abcdefgh"\nB_KEY='12345678'\nC_KEY=""abcdefgh""\nD_KEY="abcdefgh'`).entries).toEqual([
      { name: "A_KEY", value: "abcdefgh" },
      { name: "B_KEY", value: "12345678" },
      { name: "C_KEY", value: `"abcdefgh"` },
      { name: "D_KEY", value: `"abcdefgh'` },
    ]);
  });

  it("reports a line with no = by its line number", () => {
    const result = parseEnvFile("A_KEY=abcdefgh\nsecretvalue123");
    expect(result.entries).toEqual([{ name: "A_KEY", value: "abcdefgh" }]);
    expect(result.problems).toEqual([{ line: 2, reason: expect.stringContaining("=") }]);
  });

  it("reports invalid names", () => {
    const result = parseEnvFile("a_key=abcdefgh\n1KEY=abcdefgh\n=abcdefgh");
    expect(result.problems.map((p) => p.line)).toEqual([1, 2, 3]);
    expect(result.entries).toEqual([]);
  });

  it("reports values outside 8 to 8192 characters", () => {
    const result = parseEnvFile(`A_KEY=short\nB_KEY=${"x".repeat(8193)}\nC_KEY=${"y".repeat(8192)}\nD_KEY=""`);
    expect(result.problems.map((p) => p.line)).toEqual([1, 2, 4]);
    expect(result.entries.map((e) => e.name)).toEqual(["C_KEY"]);
  });

  it("reports a repeated name on the later line", () => {
    const result = parseEnvFile("A_KEY=abcdefgh\nA_KEY=12345678");
    expect(result.entries).toEqual([{ name: "A_KEY", value: "abcdefgh" }]);
    expect(result.problems).toEqual([{ line: 2, reason: expect.stringContaining("A_KEY") }]);
  });

  it("never puts a value in a problem", () => {
    const value = "hunter2hunter2";
    const result = parseEnvFile(`lower=${value}\nnoequals${value}\nA_KEY=${value}\nA_KEY=${value}\nB_KEY=${value.slice(0, 4)}`);
    expect(result.problems.map((p) => p.line)).toEqual([1, 2, 4, 5]);
    for (const problem of result.problems) {
      expect(problem.reason).not.toContain(value.slice(0, 4));
    }
  });
});
