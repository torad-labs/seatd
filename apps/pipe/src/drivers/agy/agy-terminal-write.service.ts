import type { PromptReview } from "../../stream/operation.types.ts";
import { digest, type View } from "./agy-editor.policy.ts";
import type { Input, TerminalKeyboard, Write } from "./agy-terminal-keyboard.types.ts";
import { commandOf, safePaste, typedOf } from "./agy-terminal-text.policy.ts";

// PromptModel.Update, installed 1.6.5 at byte 262935010, ignores nonempty
// submits within 300 ms of a previous submit. This is keyboard flow control.
// It never determines membership, steerability, cancellation or pickup.
// A message is one write: its paste and its Enter. What AGY then does with it,
// start it or queue it, is AGY's own, and only AGY's transcript says it was read.
// A message Desktop defers, next or later, is typed alike: AGY starts on it when
// idle and queues it behind the answer it is giving, which is when Claude Code
// runs a later message too.

function sendInput(
  io: TerminalKeyboard,
  command: Input,
  review: Promise<PromptReview> | undefined,
  immediateByDefault = false,
): "scope_mismatch" | "transferring" {
  const { id } = command;
  const text = command.parts.join("");
  if (!safePaste(text)) {
    return "scope_mismatch";
  }
  // Only the binding calls this after writable resolves. No second writer or deferred payload.
  if (io.write) {
    throw new Error("concurrent terminal writer bypassed binding");
  }
  const signal = Promise.withResolvers<void>();
  let selectedAlternate: boolean;
  if (command.kind === "steer") {
    selectedAlternate = !immediateByDefault;
  } else {
    selectedAlternate = command.kind === "defer" && immediateByDefault;
  }
  const w: Write = {
    id,
    fingerprint: digest(text),
    length: text.length,
    stage: "review",
    done: signal.promise,
    release: signal.resolve,
    isAlternate: selectedAlternate,
  };
  io.write = w;

  const type = (verdict: PromptReview | "io_error"): void => {
    if (w !== io.write) {
      return;
    }
    if (verdict !== "approved") {
      io.release(w);
      io.observe({ kind: "unavailable", id, isInput: true, reason: verdict });
      return;
    }
    typeInput(io, w, command);
  };
  if (review === undefined) {
    type("approved");
  } else {
    review.then(type, (error: unknown) => {
      if (!(error instanceof Error)) {
        io.observe({ kind: "callbackIssue", id, reason: "review_invalid" });
      }
      type("io_error");
    });
  }
  return "transferring";
}
function typeInput(io: TerminalKeyboard, w: Write, command: Input): void {
  const text = command.parts.join("");
  const { id } = w;
  if (io.write !== w) {
    return;
  }
  const editor = io.view();
  if (!editor || editor.draft) {
    void io
      .waitForChange()
      .then(() => typeInput(io, w, command))
      .catch((error: unknown) => {
        io.release(w);
        if (error instanceof Error) {
          io.observe({ kind: "unavailable", id, isInput: true, reason: "io_error" });
        } else {
          io.observe({ kind: "unavailable", id, isInput: true, reason: "uncertain" });
        }
      });
    return;
  }
  if (!readyForEnter(io, w, () => typeInput(io, w, command))) {
    return;
  }
  w.stage = "enter";
  const own = commandOf(text);
  io.inputIds.set(id, {
    ...(own !== undefined && { command: own }),
    fingerprint: w.fingerprint,
    length: w.length,
    kind: command.kind,
    ...(command.isForeign === true && { isForeign: true }),
  });
  io.lastEnter = io.clock();
  let selectedEnter: string;
  if (w.isAlternate && !editor.isIdle) {
    selectedEnter = io.ui.keys.alternate;
  } else {
    selectedEnter = io.ui.keys.submit;
  }
  io.put(`\x1b[200~${typedOf(text)}\x1b[201~${selectedEnter}`);
  io.keyboardChanged();
}
function enterDelay(io: TerminalKeyboard): number {
  return Math.ceil(io.lastEnter + io.ui.submitSpacingMs - io.clock());
}
function readyForEnter(io: TerminalKeyboard, w: Write, resume: () => void): boolean {
  const gap = enterDelay(io);
  if (gap > 0) {
    if (!(w.wake !== undefined)) {
      const timer = setTimeout(() => {
        if (w.wake === timer) {
          w.wake = undefined;
        }
        if (io.write === w) {
          resume();
        }
      }, gap);
      w.wake = timer;
    }
    return false;
  }
  return true;
}
/** A key of AGY's own. What is typed next waits for AGY to draw its editor, and so lands on what the key left there. */
function pressKey(io: TerminalKeyboard, id: string, keys: string): void {
  const signal = Promise.withResolvers<void>();
  io.write ??= {
    id,
    fingerprint: "",
    length: 0,
    stage: "key",
    isAlternate: false,
    done: signal.promise,
    release: signal.resolve,
  };
  io.put(keys);
}
/** The same key several times. AGY can take two that come at once for one, so each is typed a moment after the last. */
function pressTimes(io: TerminalKeyboard, id: string, key: string, times: number): void {
  pressKey(io, id, key);
  const w = io.write;
  if (times > 1 && w !== undefined) {
    w.wake = setTimeout(() => {
      w.wake = undefined;
      if (io.write === w) {
        pressTimes(io, id, key, times - 1);
      }
    }, io.ui.keySpacingMs);
  }
}
/** AGY drew its editor: the key was taken, and a blank editor after an Enter says the message was. */
function advanceInput(io: TerminalKeyboard, v: View): void {
  const w = io.write;
  if ((w?.stage === "key" && w.wake === undefined) || (w?.stage === "enter" && !v.draft)) {
    io.release(w);
  }
}

export { advanceInput, enterDelay, pressKey, pressTimes, sendInput };
