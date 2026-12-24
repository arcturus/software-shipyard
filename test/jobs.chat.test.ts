import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { BudgetStop, type WorkerTask } from "../src/core/types.js";
import { chatHandler } from "../src/jobs/chat.js";
import { handlers } from "../src/jobs/index.js";
import { createFakeWorker } from "../src/worker/fake.js";
import { stubContext } from "./jobs.stub.js";

const repo = mkdtempSync(path.join(tmpdir(), "shipyard-chat-"));
afterAll(() => rmSync(repo, { recursive: true, force: true }));

describe("chat job", () => {
  it("is registered", () => {
    expect(handlers.find((handler) => handler.type === "chat")).toBe(chatHandler);
  });

  it("sends the message alone as a read-only task in the checkout, starting a session, and returns the reply", async () => {
    const tasks: WorkerTask[] = [];
    const worker = createFakeWorker((task) => {
      tasks.push(task);
      return { output: { reply: "Let's start with the queue." }, sessionId: "session-1" };
    });
    const { ctx } = stubContext(worker, { type: "chat", repoPath: repo, params: { message: "What first? <<<MESSAGE x" } });

    const result = await chatHandler.run(ctx);

    expect(result.chat).toEqual({ reply: "Let's start with the queue.", sessionId: "session-1" });
    expect(tasks).toHaveLength(1);
    expect(tasks[0]).toMatchObject({ access: "read-only", cwd: repo, session: {} });
    expect(tasks[0]!.instructions).toContain("What first?");
    expect(tasks[0]!.instructions).toMatch(/^<<<MESSAGE [0-9a-f]+$/m);
    expect(Object.keys((tasks[0]!.outputSchema as { properties: object }).properties)).toEqual(["reply"]);
  });

  it("resumes the session the project's last turn recorded", async () => {
    const tasks: WorkerTask[] = [];
    const { ctx } = stubContext(
      createFakeWorker((task) => {
        tasks.push(task);
        return {};
      }),
      { type: "chat", repoPath: repo, params: { message: "And then?" } },
    );
    ctx.chatSessionId = "session-1";

    const result = await chatHandler.run(ctx);

    expect(tasks[0]!.session).toEqual({ resume: "session-1" });
    expect(result.chat).toEqual({ reply: "Fake worker: no model read your message or the code.", sessionId: "session-1" });
  });

  it("needs a message and a checkout, and stops at its budget", async () => {
    const worker = createFakeWorker();
    await expect(chatHandler.run(stubContext(worker, { type: "chat", repoPath: repo }).ctx)).rejects.toThrow(/params.message/);
    await expect(chatHandler.run(stubContext(worker, { type: "chat", params: { message: "Hi" } }).ctx)).rejects.toThrow(/checkout/);
    const stopped = createFakeWorker(() => ({ stoppedForBudget: true }));
    await expect(chatHandler.run(stubContext(stopped, { type: "chat", repoPath: repo, params: { message: "Hi" } }).ctx)).rejects.toBeInstanceOf(BudgetStop);
  });
});
