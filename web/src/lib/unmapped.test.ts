import { describe, expect, it } from "vitest";
import { canAddExactly, groupByFolder, pathsToSend, unmappedState } from "./unmapped";

describe("unmappedState", () => {
  it("is none when no tracked file is in no area", () => {
    expect(unmappedState({ files: [], total: 0 })).toBe("none");
    expect(unmappedState({ files: [], total: 0, reason: "No checkout." })).toBe("none");
  });

  it("is some when every file is listed", () => {
    expect(unmappedState({ files: [{ path: "a.ts" }, { path: "b.ts" }], total: 2 })).toBe("some");
  });

  it("is over-limit when the total is more than the files returned", () => {
    const files = Array.from({ length: 500 }, (_, i) => ({ path: `f${i}.ts` }));
    expect(unmappedState({ files, total: 501 })).toBe("over-limit");
  });
});

describe("groupByFolder", () => {
  it("groups by the folder each file sits directly in, with the root as its own folder", () => {
    const groups = groupByFolder([
      { path: "README.md" },
      { path: "src/server/schemas.ts", suggestedAreaId: "http-server" },
      { path: "src/server/sub/x.ts" },
      { path: "src/server/z.ts" },
      { path: "zeta.md" },
    ]);
    expect(groups).toEqual([
      { folder: "", files: [{ path: "README.md" }, { path: "zeta.md" }] },
      { folder: "src/server", files: [{ path: "src/server/schemas.ts", suggestedAreaId: "http-server" }, { path: "src/server/z.ts" }] },
      { folder: "src/server/sub", files: [{ path: "src/server/sub/x.ts" }] },
    ]);
  });
});

describe("pathsToSend", () => {
  const existing = ["src/server/app.ts", "src/server/main.ts", "test/**"];

  it("adds one file's exact path to the area's existing paths", () => {
    expect(pathsToSend(existing, ["src/server/schemas.ts"])).toEqual([...existing, "src/server/schemas.ts"]);
  });

  it("adds a folder's files, leaving out paths the area has and names read as globs", () => {
    expect(pathsToSend(existing, ["src/server/main.ts", "src/server/schemas.ts", "src/server/what?.ts", "src/server/tokens.ts"])).toEqual([
      ...existing,
      "src/server/schemas.ts",
      "src/server/tokens.ts",
    ]);
  });

  it("does not drop or reorder the existing paths", () => {
    expect(pathsToSend(["b", "a"], [])).toEqual(["b", "a"]);
  });
});

describe("canAddExactly", () => {
  it("refuses names with * or ?", () => {
    expect(canAddExactly("src/a.ts")).toBe(true);
    expect(canAddExactly("src/*.ts")).toBe(false);
    expect(canAddExactly("src/a?.ts")).toBe(false);
  });
});
