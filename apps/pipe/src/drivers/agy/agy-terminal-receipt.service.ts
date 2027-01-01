import { required } from "../../stream/operation-value.policy.ts";
import { digest } from "./agy-editor.policy.ts";
import type { TerminalKeyboard } from "./agy-terminal-keyboard.types.ts";

// AGY can log multiple pastes in one USER_INPUT. Match complete spans
// at the original paste lengths, including embedded LFs and duplicates.
function span(io: TerminalKeyboard, text: string, keys: string[], start: number): string[] | undefined {
  let offset = 0;
  for (let index = start; index < keys.length; index += 1) {
    const ref = required(io.inputIds.get(required(keys[index])));
    const end = offset + ref.length;
    if ((end !== text.length && text[end] !== "\n") || digest(text.slice(offset, end)) !== ref.fingerprint) {
      return;
    }
    if (end === text.length) {
      return keys.slice(start, index + 1);
    }
    offset = end + 1;
  }
  return undefined;
}

/** AGY reads the messages it holds in the order they were typed, so an input of its is the first of them that it fits. */
function addresses(io: TerminalKeyboard, text: string): string[] {
  const keys = Array.from(io.inputIds.keys());
  for (const index of keys.keys()) {
    const found = span(io, text, keys, index);
    if (found !== undefined) {
      return found;
    }
  }
  return [];
}
/** One native input may name more than one Desktop UUID. */
function receipt(io: TerminalKeyboard, text: string, step: number): string[] {
  const group = addresses(io, text);
  if (group.length === 0) {
    return group;
  }
  taken(io, group, step);
  return group;
}

/** AGY took these messages. Each is told once, then its address is gone. */
function taken(io: TerminalKeyboard, group: readonly string[], step: number): void {
  const count = group.length;
  io.observe({ kind: "inputReceipt", id: required(group[0]), step, members: group });
  for (const [ordinal, id] of group.entries()) {
    const address = io.inputIds.get(id);
    io.inputIds.delete(id);
    if (io.write?.id === id) {
      io.release(io.write);
    }
    if (address?.kind === "submit") {
      io.observe({ kind: "ownerRead", id, step });
    } else {
      io.observe({ kind: "pickup", id, step, ordinal, count });
    }
  }
  io.keyboardChanged();
}

/**
 * The messages AGY put in its editor, each with its own text, when they are the newest of those it has not read. Text
 * that is not exactly theirs names none of them.
 */
function recalledTexts(io: TerminalKeyboard, text: string): Map<string, string> {
  const keys = Array.from(io.inputIds.keys());
  const texts = new Map<string, string>();
  const ids = keys
    .map((_, index) => span(io, text, keys, index))
    .find((found) => found !== undefined && found.at(-1) === keys.at(-1));
  let offset = 0;
  for (const id of ids ?? []) {
    const { length } = required(io.inputIds.get(id));
    texts.set(id, text.slice(offset, offset + length));
    offset += length + 1;
  }
  return texts;
}

export { recalledTexts, receipt, taken };
