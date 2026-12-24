import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { BudgetStop, type ChatMessage, type WorkerTask } from "../src/core/types.js";
import { CHAT_HISTORY_CHAR_LIMIT, chatHandler, recentHistory } from "../src/jobs/chat.js";
import { handlers } from "../src/jobs/index.js";
import { createFakeWorker } from "../src/worker/fake.js";
import { stubContext } from "./jobs.stub.js";

let repo: string;

beforeAll(() => {
  repo = mkdtempSync(path.join(tmpdir(), "shipyard-chat-"));
});
afterAll(() => rmSync(repo, { recursive: true, force: true }));

const line = (role: ChatMessage["role"], text: string, jobId = "job-0"): ChatMessage => ({ at: "2026-12-05T00:00:00.000Z", role, text, jobId });

describe("chat handler", () => {
  it("is registered", () => {
    expect(handlers.map((handler) => handler.type)).toContain("chat");
  });

  it("replies with the earlier chat and the new message in the prompt, read-only in the checkout", async () => {
    let task: WorkerTask | undefined;
    const worker = createFakeWorker((seen) => {
      task = seen;
      return { output: { reply: "Sounds good." }, costUsd: 0.1 };
    });
    const stub = stubContext(worker, {
      type: "chat",
      repoPath: repo,
      project: { description: "A shipyard." },
      params: { message: "What about dark mode?" },
      // The core has already appended this turn's message: it must not count as history too.
      chat: [line("owner", "EARLIER-QUESTION"), line("agent", "EARLIER-REPLY"), line("owner", "What about dark mode?", "job-1")],
    });

    const { summary } = await chatHandler.run(stub.ctx);

    expect(task!.access).toBe("read-only");
    expect(task!.cwd).toBe(repo);
    expect(task!.instructions).toContain("A shipyard.");
    expect(task!.instructions).toContain("EARLIER-QUESTION");
    expect(task!.instructions).toContain("EARLIER-REPLY");
    expect(task!.instructions.split("What about dark mode?")).toHaveLength(2);
    expect(stub.chat.at(-1)).toMatchObject({ role: "agent", text: "Sounds good.", jobId: "job-1" });
    expect(stub.chat.at(-1)!.workItemId).toBeUndefined();
    expect(stub.created).toEqual([]);
    expect(summary).toContain("Replied");
  });

  it("creates the proposed work item and stores its id on the reply", async () => {
    const worker = createFakeWorker(() => ({
      output: { reply: "I proposed it.", workItem: { title: "Add dark mode", intent: "The owner wants a dark theme." } },
      costUsd: 0.1,
    }));
    const stub = stubContext(worker, { type: "chat", repoPath: repo, params: { message: "Please add dark mode." } });

    await chatHandler.run(stub.ctx);

    expect(stub.created).toEqual([{ title: "Add dark mode", intent: "The owner wants a dark theme." }]);
    const item = stub.workItems.at(-1)!;
    expect(item.status).toBe("new");
    expect(stub.chat.at(-1)).toMatchObject({ role: "agent", text: "I proposed it.", workItemId: item.id });
  });

  it("appends no reply when the worker stops at its budget", async () => {
    const worker = createFakeWorker(() => ({ output: undefined, costUsd: 0.5, stoppedForBudget: true }));
    const stub = stubContext(worker, { type: "chat", repoPath: repo, params: { message: "Hi" } });
    await expect(chatHandler.run(stub.ctx)).rejects.toBeInstanceOf(BudgetStop);
    expect(stub.chat).toEqual([]);
  });

  it("keeps only the newest messages within the character cap", () => {
    const big = "x".repeat(CHAT_HISTORY_CHAR_LIMIT / 2 - 10);
    const kept = recentHistory([line("owner", `A${big}`), line("agent", `B${big}`), line("owner", `C${big}`)]);
    expect(kept.map((one) => one.text[0])).toEqual(["B", "C"]);
  });
});
