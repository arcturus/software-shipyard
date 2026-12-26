import { wrapUntrusted } from "./shape.js";

/**
 * The instructions of one turn of the project's chat (see `Core.sendChat`): the owner's message
 * only, fenced as untrusted text. The resumed session already holds the earlier turns.
 */
export function chatInstructions(message: string): string {
  return ["The owner wrote this in the project's chat. Reply to it.", "", wrapUntrusted("MESSAGE", message)].join("\n");
}
