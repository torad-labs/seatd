import type { TerminalKeyboard } from "./agy-terminal-keyboard.types.ts";
import { recalledTexts } from "./agy-terminal-receipt.service.ts";

/**
 * Stopped, AGY put back all it held queued. Each message is named once, with its own text, for its sender to take
 * back. One that is not in the text was an input AGY dropped before it began: its turn ends with the Stop. The text
 * comes from AGY's own editor, passes through and is never kept.
 */
function handBack(io: TerminalKeyboard, text: string): string[] {
  const texts = recalledTexts(io, text);
  const dropped: string[] = [];
  for (const [id, { kind }] of io.inputIds) {
    const own = texts.get(id);
    if (own === undefined && kind === "submit") {
      dropped.push(id);
    } else {
      io.observe({ kind: "handedBack", id, ...(own !== undefined && { text: own }) });
    }
  }
  io.inputIds.clear();
  return dropped;
}

export { handBack };
