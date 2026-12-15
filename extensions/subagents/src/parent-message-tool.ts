import { defineTool } from "@earendil-works/pi-coding-agent";
import { Type } from "@sinclair/typebox";

export const PARENT_MESSAGE_TOOL_NAME = "send_to_parent";

export function createParentMessageTool(send: (message: string) => void | Promise<void>) {
  return defineTool({
    name: PARENT_MESSAGE_TOOL_NAME,
    label: "Send to Parent",
    description: "Send a message to the main agent. The main agent can reply while you continue working.",
    parameters: Type.Object({
      message: Type.String({ minLength: 1, description: "The full message to show in the main session." }),
    }, { additionalProperties: false }),
    execute: async (_toolCallId, params, signal) => {
      signal?.throwIfAborted();
      if (!params.message.trim()) throw new Error("Please provide a non-blank message.");
      await send(params.message);
      return {
        content: [{ type: "text", text: "Sent to the main agent. Continue with the work you can do now." }],
        details: {},
      };
    },
  });
}
