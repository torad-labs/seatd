import type { Input } from "./agy-terminal-keyboard.types.ts";

const FIRST_PRINTABLE = 32;
const DELETE_KEY = 127;
function safePaste(text: string): boolean {
  if (!text || text.startsWith("/") || text !== text.trim()) {
    return false;
  }
  for (const character of text) {
    const code = character.charCodeAt(0);
    if ((code < FIRST_PRINTABLE && character !== "\n") || code === DELETE_KEY) {
      return false;
    }
  }
  return true;
}

// The terminal folds multiline drafts into a preview. Only a full receipt can
// identify these or an addressed envelope. Never send their lines separately.
function requiresFullReceipt(command: Input): boolean {
  return Boolean(command.origin) || command.parts.some((part) => part.includes("\n"));
}

export { requiresFullReceipt, safePaste };
