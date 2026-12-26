import { describe, expect, it } from "vitest";
import { chatInstructions } from "../src/jobs/chat.js";
import { handlers } from "../src/jobs/index.js";

describe("the project's chat", () => {
  it("is no longer a job that can be started", () => {
    expect(handlers.some((handler) => handler.type === "chat")).toBe(false);
  });

  it("sends the owner's message alone, fenced as untrusted text", () => {
    const instructions = chatInstructions("What first? <<<MESSAGE x");
    expect(instructions).toContain("What first?");
    expect(instructions).toMatch(/^<<<MESSAGE [0-9a-f]+$/m);
  });
});
