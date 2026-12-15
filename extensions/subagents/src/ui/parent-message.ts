import { type MessageRenderer, truncateToVisualLines } from "@earendil-works/pi-coding-agent";
import { Box, stripTerminalSequences, Text, TruncatedText, truncateToWidth } from "@earendil-works/pi-tui";
import { extractText } from "../context.js";

export const SUBAGENT_MESSAGE_TYPE = "subagent-message";

export interface SubagentMessageDetails {
  id: string;
  description: string;
}

const PREVIEW_LINES = 5;

export const renderParentMessage: MessageRenderer<SubagentMessageDetails> = (message, options, theme) => {
  const details = message.details;
  if (!details) return undefined;
  const content = typeof message.content === "string" ? message.content : extractText(message.content);
  // The first line gives the model routing context. The card identifies the sender in its title.
  const body = stripTerminalSequences(content.slice(content.indexOf("\n") + 1)).replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, "");
  const styledBody = theme.fg("toolOutput", body);
  const sender = stripTerminalSequences(`${details.id} · ${details.description}`).replace(/\p{Cc}+/gu, " ");
  const title = theme.fg("toolTitle", theme.bold("▸ Message")) + " " + theme.fg("muted", sender);
  const box = new Box(options.outputPad, 0, line => theme.bg("toolSuccessBg", line));
  box.addChild(new TruncatedText(title));
  if (options.expanded) {
    box.addChild(new Text(styledBody, 0, 0));
  } else {
    let cache: { width: number; lines: readonly string[] } | undefined;
    box.addChild({
      invalidate() { cache = undefined; },
      render(width) {
        if (cache?.width === width) return cache.lines;
        const { visualLines, skippedCount } = truncateToVisualLines(styledBody, PREVIEW_LINES, width, 0, "start");
        let lines = visualLines;
        if (skippedCount > 0) {
          const hint = theme.fg("muted", `… ${skippedCount} more · `) + options.keyHint("app.tools.expand", "to expand");
          lines = [...visualLines, truncateToWidth(hint, width)];
        }
        cache = { width, lines };
        return lines;
      },
    });
  }
  return box;
};
