import type { Command } from "../../stream/operation.types.ts";
import { digest, editorRows, emptyPrompt } from "./agy-editor.policy.ts";
import type { TerminalKeyboard, Write } from "./agy-terminal-keyboard.types.ts";
import { recalledTexts } from "./agy-terminal-receipt.service.ts";
import { readyForEnter } from "./agy-terminal-write.service.ts";

/*
 * AGY's queue, taken out of AGY's own editor. AGY opens its editor's text in the program it was started with as its
 * editor, and that program asks here (`agy-terminal-hook.adapter.ts`). The text passes through and is never kept.
 */

/**
 * AGY has no key that takes back one message. Its recall key puts all it holds queued in its editor, while it goes on
 * answering, and its editor key hands that text over. The keyboard is in use until AGY has the rest again.
 */
function recall(
  io: TerminalKeyboard,
  { id, target }: Extract<Command, { kind: "withdraw" }>,
): "transferring" {
  const signal = Promise.withResolvers<void>();
  io.write = {
    id,
    target,
    fingerprint: "",
    length: 0,
    stage: "recall",
    isAlternate: false,
    done: signal.promise,
    release: signal.resolve,
  };
  io.put(`${io.ui.keys.recall}${io.ui.keys.editor}`);
  return "transferring";
}

/** AGY's queue without the message `w` takes back, for AGY to hold again. */
function withoutTarget(io: TerminalKeyboard, w: Write, text: string): string {
  const { id, target = "" } = w;
  const texts = recalledTexts(io, text);
  const isTaken = texts.delete(target);
  let rest = Array.from(texts.values()).join("\n");
  if (isTaken) {
    io.inputIds.delete(target);
    io.observe({ kind: "withdrawal", id, target, disposition: "taken_back" });
  } else {
    // AGY read the message before its recall key reached it. What it still holds goes back to it whole. With no
    // message left unread, the text is one AGY has already taken, and its editor is left empty.
    io.observe({ kind: "withdrawal", id, target, disposition: "kept_queued" });
    rest = "";
    if (io.inputIds.size > 0) {
      rest = text;
    }
  }
  if (rest === "") {
    io.release(w);
    return rest;
  }
  w.stage = "return";
  w.fingerprint = digest(io.frame());
  return rest;
}

/** AGY draws nothing while its editor program runs. The first drawing after it holds the rest: Enter queues that. */
function requeue(io: TerminalKeyboard): void {
  const w = io.write;
  if (w?.stage !== "return") {
    return;
  }
  const frame = io.frame();
  const shown = editorRows(frame, io.ui);
  if (shown === undefined || digest(frame) === w.fingerprint) {
    return;
  }
  const isEmpty = shown.rows.length === 1 && emptyPrompt(shown.rows[0], io.ui);
  if (isEmpty || !readyForEnter(io, w, () => requeue(io))) {
    return;
  }
  w.stage = "enter";
  io.lastEnter = io.clock();
  io.put(io.ui.keys.submit);
}

/**
 * Stopped, AGY put back all it held queued. Each message is named once, with its own text, for its sender to take
 * back. One that is not in the text was an input AGY dropped before it began: its turn ends with the Stop.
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

export { handBack, recall, requeue, withoutTarget };
