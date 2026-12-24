import { z } from "zod";
import { ShipyardError, type JobContext, type JobHandler } from "../core/types.js";
import { requireCheckout, runWorkerTask, toJsonSchema } from "./common.js";
import { wrapUntrusted } from "./shape.js";

export const chatOutputSchema = z.object({
  reply: z.string().min(1).describe("Your reply to the owner's message, in markdown."),
});
export const chatJsonSchema = toJsonSchema(chatOutputSchema);

/** One turn: the owner's message only. The resumed session already holds the earlier turns. */
export function chatInstructions(message: string): string {
  return ["The owner wrote this in the project's chat. Reply to it.", "", wrapUntrusted("MESSAGE", message)].join("\n");
}

/**
 * chat: one turn of the owner's chat about the project. The agent reads the checkout and resumes
 * the Claude Code session of the project's last turn (`ctx.chatSessionId`); the reply and the
 * session the run was kept in are recorded on the job, which is the history the web app shows.
 */
export const chatHandler: JobHandler = {
  type: "chat",

  async run(ctx: JobContext) {
    const message = ctx.job.params?.["message"];
    if (typeof message !== "string" || message.trim() === "") {
      throw new ShipyardError("invalid", "A chat job needs params.message, the owner's message.");
    }
    const cwd = requireCheckout(ctx);
    ctx.log(ctx.chatSessionId ? `Resuming the chat session ${ctx.chatSessionId}` : "Starting a new chat session");
    const { output, result } = await runWorkerTask(ctx, {
      instructions: chatInstructions(message),
      cwd,
      schema: chatOutputSchema,
      jsonSchema: chatJsonSchema,
      maxTurns: 50,
      what: "a reply",
      session: ctx.chatSessionId ? { resume: ctx.chatSessionId } : {},
    });
    return {
      summary: "Replied in the project's chat.",
      chat: { reply: output.reply, ...(result.sessionId ? { sessionId: result.sessionId } : {}) },
    };
  },
};
