import { required } from "../../stream/operation-value.policy.ts";
import { digest } from "./agy-editor.policy.ts";
import type { TerminalKeyboard } from "./agy-terminal-keyboard.types.ts";

// AGY can log multiple pastes in one USER_INPUT. Match complete spans
// at the original paste lengths, including embedded LFs and duplicates.
function opening(
  io: TerminalKeyboard,
  text: string,
  keys: readonly string[],
): { readonly ids: readonly string[]; readonly isWhole: boolean } {
  const ids: string[] = [];
  let offset = 0;
  for (const key of keys) {
    const ref = required(io.inputIds.get(key));
    const end = offset + ref.length;
    if ((end !== text.length && text[end] !== "\n") || digest(text.slice(offset, end)) !== ref.fingerprint) {
      break;
    }
    ids.push(key);
    if (end === text.length) {
      return { ids, isWhole: true };
    }
    offset = end + 1;
  }
  return { ids, isWhole: false };
}

/**
 * AGY reads the messages it holds in the order they were typed, so an input of its is the first of them that it fits.
 * When a person says no to a call in so many words, AGY adds those words behind the messages it holds, all in one
 * input: what that begins with are the messages.
 */
function addresses(io: TerminalKeyboard, text: string): readonly string[] {
  const keys = Array.from(io.inputIds.keys());
  const found = keys.map((_, index) => opening(io, text, keys.slice(index)));
  return (found.find(({ isWhole }) => isWhole) ?? found.find(({ ids }) => ids.length > 0))?.ids ?? [];
}
/** Where AGY read an input: its own step, and whether that was within an answer it was giving. */
interface ReadAt {
  readonly step: number;
  readonly isJoined: boolean;
}
/** One native input may name more than one Desktop UUID. */
function receipt(io: TerminalKeyboard, text: string, at: ReadAt): readonly string[] {
  const group = addresses(io, text);
  if (group.length === 0) {
    return group;
  }
  taken(io, group, at);
  return group;
}

/** AGY took these messages. Each is told once, then its address is gone. */
function taken(io: TerminalKeyboard, group: readonly string[], { step, isJoined }: ReadAt): void {
  const count = group.length;
  const id = required(group[0]);
  io.observe({ kind: "inputReceipt", id, step, members: group, ...(isJoined && { isJoined }) });
  for (const [ordinal, one] of group.entries()) {
    const address = io.inputIds.get(one);
    io.inputIds.delete(one);
    if (io.write?.id === one) {
      io.release(io.write);
    }
    if (address?.kind === "submit") {
      io.observe({ kind: "ownerRead", id: one, step });
    } else {
      io.observe({ kind: "pickup", id: one, step, ordinal, count });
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
  const newest = keys
    .map((_, index) => opening(io, text, keys.slice(index)))
    .find(({ ids, isWhole }) => isWhole && ids.at(-1) === keys.at(-1));
  let offset = 0;
  for (const id of newest?.ids ?? []) {
    const { length } = required(io.inputIds.get(id));
    texts.set(id, text.slice(offset, offset + length));
    offset += length + 1;
  }
  return texts;
}

export { recalledTexts, receipt, taken };
