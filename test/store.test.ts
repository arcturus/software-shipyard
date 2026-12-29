import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Yard } from "../src/core/store.js";

let root: string;
let yard: Yard;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "shipyard-store-"));
  yard = new Yard(root);
});

afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(root, { recursive: true, force: true });
});

/** Rewrites a file outside the yard and moves its mtime, as a `git pull` or an editor would. */
function rewrite(file: string, text: string, mtimeMs: number): void {
  fs.writeFileSync(path.join(root, file), text);
  const at = new Date(mtimeMs);
  fs.utimesSync(path.join(root, file), at, at);
}

const kinds = [
  { name: "readYaml", file: "a.yaml", write: (v: { n: number }) => yard.writeYaml(v, "a.yaml"), read: () => yard.readYaml<{ n: number }>("a.yaml"), text: (n: number) => `n: ${n}\n` },
  { name: "readJson", file: "a.json", write: (v: { n: number }) => yard.writeJson(v, "a.json"), read: () => yard.readJson<{ n: number }>("a.json"), text: (n: number) => `{"n": ${n}}\n` },
  {
    name: "readDoc",
    file: "a.md",
    write: (v: { n: number }) => yard.writeDoc(v, "body", "a.md"),
    read: () => yard.readDoc<{ n: number }>("a.md").meta,
    text: (n: number) => `---\nn: ${n}\n---\n\nbody\n`,
  },
];

describe.each(kinds)("$name keeps parsed copies", ({ file, write, read, text }) => {
  it("parses an unchanged file only once", () => {
    write({ n: 1 });
    const reads = vi.spyOn(fs, "readFileSync");
    expect(read()).toEqual({ n: 1 });
    expect(read()).toEqual({ n: 1 });
    expect(reads.mock.calls.filter(([p]) => p === path.join(root, file))).toHaveLength(1);
  });

  it("reads again a file changed on disk outside the yard", () => {
    write({ n: 1 });
    expect(read()).toEqual({ n: 1 });
    const later = fs.statSync(path.join(root, file)).mtimeMs + 5000;
    rewrite(file, text(2), later);
    expect(read()).toEqual({ n: 2 });
    rewrite(file, text(345), later); // same mtime, different size
    expect(read()).toEqual({ n: 345 });
  });

  it("never returns old content after a write or a remove", () => {
    const at = new Date("2026-01-01T00:00:00.000Z");
    write({ n: 1 });
    fs.utimesSync(path.join(root, file), at, at);
    expect(read()).toEqual({ n: 1 });
    write({ n: 2 });
    // Same size and, set back, the same mtime: only dropping the kept copy on write shows the new content.
    fs.utimesSync(path.join(root, file), at, at);
    expect(read()).toEqual({ n: 2 });
    yard.remove(file);
    expect(() => read()).toThrow(/ENOENT/);
    write({ n: 3 });
    expect(read()).toEqual({ n: 3 });
  });

  it("gives each caller its own copy", () => {
    write({ n: 1 });
    read().n = 99;
    expect(read()).toEqual({ n: 1 });
  });
});

describe("parse errors", () => {
  it("still throw, and are not kept", () => {
    fs.writeFileSync(path.join(root, "bad.json"), "{nope");
    expect(() => yard.readJson("bad.json")).toThrow();
    expect(() => yard.readJson("bad.json")).toThrow();
    yard.writeJson({ ok: true }, "bad.json");
    expect(yard.readJson("bad.json")).toEqual({ ok: true });
  });
});
