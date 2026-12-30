import type { PromptReview } from "../../stream/operation.types.ts";
import { digest, type View } from "./agy-editor.policy.ts";
import { uniqueSuffix } from "./agy-terminal-gesture.service.ts";
import type { Input, TerminalKeyboard, Write } from "./agy-terminal-keyboard.types.ts";
import { requiresFullReceipt, safePaste } from "./agy-terminal-text.policy.ts";

// PromptModel.Update, installed 1.6.5 at byte 262935010, ignores nonempty
// submits within 300 ms of a previous submit. This is keyboard flow control.
// It never determines membership, steerability, cancellation or pickup.

function sendInput(
  io: TerminalKeyboard,
  command: Input,
  review: Promise<PromptReview> | undefined,
  {
    isImmediateByDefault,
    closed = (): boolean => false,
  }: {
    isImmediateByDefault: boolean;
    closed: (() => boolean) | undefined;
  },
): "scope_mismatch" | "transferring" {
  const { id } = command;
  const text = command.parts.join("");
  if (!safePaste(text) || (command.kind === "defer" && command.priority !== "next")) {
    return "scope_mismatch";
  }
  // Host review owns a callback only. Claim a physical writer after approval.
  let selectedAlternate: boolean;
  if (command.kind === "steer") {
    selectedAlternate = !isImmediateByDefault;
  } else {
    selectedAlternate = command.kind === "defer" && isImmediateByDefault;
  }
  const type = (verdict: PromptReview | "io_error"): void => {
    typeInput(io, command, { isAlternate: selectedAlternate, closed }, verdict);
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
function typeInput(
  io: TerminalKeyboard,
  command: Input,
  transfer: { isAlternate: boolean; closed(): boolean },
  verdict: PromptReview | "io_error",
): void {
  if (transfer.closed() || verdict === "withdrawn") {
    return;
  }
  if (verdict !== "approved") {
    io.observe({ kind: "unavailable", id: command.id, isInput: true, reason: verdict });
    return;
  }
  // Approval may arrive during another physical paste. Recheck that
  // writer only. An unrelated unanswered review has no keyboard effect.
  const waiting = io.writable(command);
  if (waiting !== undefined) {
    void waiting.then(
      () => typeInput(io, command, transfer, verdict),
      (error: unknown) => {
        if (!(error instanceof Error)) {
          throw error;
        }
        typeInput(io, command, transfer, "io_error");
      },
    );
    return;
  }
  const text = command.parts.join("");
  const signal = Promise.withResolvers<void>();
  const w: Write = {
    id: command.id,
    fingerprint: digest(text),
    length: text.length,
    stage: "review",
    done: signal.promise,
    release: signal.resolve,
    isAlternate: transfer.isAlternate,
  };
  io.write = w;
  typePaste(io, w, command);
}
function typePaste(io: TerminalKeyboard, w: Write, command: Input): void {
  const text = command.parts.join("");
  const isDirected = Boolean(command.origin);
  const { id } = w;
  if (io.write !== w) {
    return;
  }
  const editor = io.view();
  if (!editor || editor.draft) {
    void io
      .waitForChange()
      .then(() => typePaste(io, w, command))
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
  const isAtIdle = editor.isIdle;
  if (isAtIdle || requiresFullReceipt(command)) {
    // Desktop can send several paragraphs or a peer envelope. AGY folds these
    // drafts. Use a single bracketed paste and correlate the next
    // physical input with its entire original digest, never a preview.
    if (!readyForEnter(io, w, () => typePaste(io, w, command))) {
      return;
    }
    w.stage = "enter";
    io.inputIds.set(id, { fingerprint: w.fingerprint, length: w.length, kind: command.kind, isDirected });
    io.lastEnter = io.clock();
    let selectedEnter: string;
    if (w.isAlternate && !isAtIdle) {
      selectedEnter = io.ui.keys.alternate;
    } else {
      selectedEnter = io.ui.keys.submit;
    }
    io.put(`\x1b[200~${text}\x1b[201~${selectedEnter}`);
    io.keyboardChanged();
    return;
  }
  w.stage = "draft";
  io.put(`\x1b[200~${text}\x1b[201~`);
}
function enterDelay(io: TerminalKeyboard): number {
  return Math.ceil(io.lastEnter + io.ui.submitSpacingMs - io.clock());
}
function readyForEnter(io: TerminalKeyboard, w: Write, resume: () => void): boolean {
  const gap = enterDelay(io);
  if (gap > 0) {
    if (!(w.wake !== undefined)) {
      w.wake = setTimeout(() => {
        w.wake = undefined;
        if (io.write === w) {
          resume();
        }
      }, gap);
    }
    return false;
  }
  return true;
}
function advanceInput(io: TerminalKeyboard, v: View): boolean {
  const w = io.write;
  if (!w) {
    return false;
  }
  if (w.stage === "draft" && v.draft && digest(v.draft) === w.fingerprint) {
    if (readyForEnter(io, w, () => io.redraw())) {
      io.enter(w, w.isAlternate && !v.isIdle);
    }
    return true;
  }
  if (w.stage === "enter" && !v.draft) {
    // A new blank editor frees the physical writer, including after a folded
    // paste. Only exact native rows can report a pending message to Desktop.
    // This write owns the new editor. A prior click with no native
    // confirmation has no claim on its rows, even if text repeats.
    if (io.action?.kind === "promote" && io.action.isIssued) {
      io.resolve("uncertain");
    }
    io.release(w);
  }
  return false;
}
function observePending(io: TerminalKeyboard, v: View): void {
  if (v.draft || io.action?.kind === "clear" || io.action?.kind === "recall") {
    return;
  }
  const ids = Array.from(io.inputIds.keys());
  const visible = ids.slice(ids.length - v.rows.length);
  const previous = io.visibleCount;
  const replaced =
    io.write?.stage === "enter" &&
    io.write.id === visible.at(-1) &&
    !io.same(v, ids.slice(0, -1).slice(-v.rows.length));
  if ((previous === v.rows.length && !replaced) || !uniqueSuffix(io, v, ids)) {
    return;
  }
  io.observe({
    kind: "pendingRows",
    id: visible[0] ?? io.action?.id ?? ids[0] ?? "terminal",
    previous,
    members: visible,
  });
  io.visibleCount = v.rows.length;
  if (replaced && previous >= visible.length && io.write) {
    io.observe({ kind: "pendingInput", id: io.write.id, count: visible.length });
  }
  for (const id of visible.slice(previous)) {
    io.observe({ kind: "pendingInput", id, count: visible.length });
  }
}

export { advanceInput, observePending, sendInput };
