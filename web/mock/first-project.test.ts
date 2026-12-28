import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { PROOF_SVG, STAGES, STAGE_NOW, firstProjectState } from "./first-project.ts";
import { MAX_FILE_BYTES, MAX_TOTAL_BYTES, OUT_DIR, SHOTS } from "./screenshots.ts";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));
const read = (file: string) => readFileSync(path.join(ROOT, file), "utf8");

describe("the first project's mock data", () => {
  const all = STAGES.map((stage) => JSON.stringify(firstProjectState(stage))).join("\n") + PROOF_SVG;

  it("has a state and a fixed clock for every stage, each holding only Lantern Notes", () => {
    for (const stage of STAGES) {
      expect(Number.isNaN(Date.parse(STAGE_NOW[stage]))).toBe(false);
      expect(firstProjectState(stage).projects.map((p) => p.id)).toEqual(stage === "register" ? [] : ["lantern-notes"]);
    }
  });

  it("holds no real hostname, email address or token", () => {
    const hosts = [...all.matchAll(/https?:\/\/([^/"\s:]+)/g)].map((m) => m[1]!);
    expect(hosts.filter((host) => !host.endsWith(".invalid") && host !== "127.0.0.1" && host !== "www.w3.org")).toEqual([]);
    expect(all).not.toMatch(/github\.com/);
    expect(all).not.toMatch(/[\w.+-]+@[\w-]+\.[\w.]+/);
    expect(all).not.toMatch(/\b(gh[pousr]_|sk-|xox[bp]-)[A-Za-z0-9]/);
  });
});

describe("docs/first-project.md", () => {
  const page = read("docs/first-project.md");
  const sections = page.split(/^## /m).slice(1);
  const images = [...page.matchAll(/!\[([^\]]*)\]\(images\/first-project\/([^)]+\.png)\)/g)].map((m) => ({ alt: m[1]!, file: m[2]! }));

  it("has eleven stage headings, each with a picture under docs/images/first-project/ and its text alternative", () => {
    expect(sections).toHaveLength(11);
    for (const section of sections) expect(section, section.split("\n")[0]).toMatch(/!\[[^\]\s][^\]]*\]\(images\/first-project\/[^)]+\.png\)/);
    for (const image of images) expect(image.alt.trim(), image.file).not.toBe("");
  });

  it("uses exactly the pictures the script takes", () => {
    expect(images.map((i) => i.file).sort()).toEqual(SHOTS.map((s) => s.file).sort());
  });

  it("references pictures that exist, none over 400 KB and under 3 MB in all", () => {
    const sizes = images.map((image) => {
      const file = path.join(OUT_DIR, image.file);
      expect(existsSync(file), image.file).toBe(true);
      return statSync(file).size;
    });
    for (const size of sizes) expect(size).toBeLessThanOrEqual(MAX_FILE_BYTES);
    expect(sizes.reduce((a, b) => a + b, 0)).toBeLessThan(MAX_TOTAL_BYTES);
  });

  it("is linked from the README's Your first project and Documentation, which shows the Getting started picture", () => {
    const readme = read("README.md");
    const section = (title: string) => readme.split(/^#{2,3} /m).find((s) => s.startsWith(title)) ?? "";
    expect(section("Your first project")).toContain("](docs/first-project.md)");
    expect(section("Your first project")).toContain("](docs/images/first-project/02-getting-started.png)");
    expect(section("Documentation")).toContain("](docs/first-project.md)");
  });
});

describe("npm run docs:screenshots", () => {
  it("exits non-zero naming SHIPYARD_BROWSER when no browser is found, before building anything", () => {
    const script = path.join(ROOT, "web/mock/screenshots.ts");
    const run = (env: NodeJS.ProcessEnv) => spawnSync(process.execPath, ["--import", "tsx", script], { cwd: ROOT, env, encoding: "utf8" });
    const unset = run({ PATH: "" });
    expect(unset.status).toBe(1);
    expect(unset.stderr).toContain("SHIPYARD_BROWSER");
    const wrong = run({ PATH: "", SHIPYARD_BROWSER: "/nonexistent/chrome" });
    expect(wrong.status).toBe(1);
    expect(wrong.stderr).toContain("SHIPYARD_BROWSER is set to /nonexistent/chrome");
  });
});
