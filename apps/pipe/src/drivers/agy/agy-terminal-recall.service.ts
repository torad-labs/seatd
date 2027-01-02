import type { HandedBack, TerminalKeyboard } from "./agy-terminal-keyboard.types.ts";
import { recalledTexts } from "./agy-terminal-receipt.service.ts";

/**
 * Stopped, AGY put back all it held queued. Each message is named once, with its own text, for its sender to take
 * back. One that is not in the text was an input AGY dropped before it began: its turn ends with the Stop. The text
 * comes from AGY's own editor, passes through and is never kept. The person has back what they sent themself: a
 * message of another program is that program's again. Text that is not exactly the messages' stays as AGY put it.
 */
function handBack(io: TerminalKeyboard, text: string): HandedBack {
  const texts = recalledTexts(io, text);
  const dropped: string[] = [];
  const typed: string[] = [];
  for (const [id, { kind, isForeign }] of io.inputIds) {
    const own = texts.get(id);
    if (own === undefined && kind === "submit") {
      dropped.push(id);
    } else {
      io.observe({
        kind: "handedBack",
        id,
        ...(own !== undefined && { text: own }),
        ...(isForeign === true && { isForeign }),
      });
    }
    if (own !== undefined && isForeign !== true) {
      typed.push(own);
    }
  }
  io.inputIds.clear();
  if (texts.size === 0) {
    return { dropped, draft: text };
  }
  return { dropped, draft: typed.join("\n") };
}

export { handBack };
