import type { PromptReview } from "../../stream/operation.types.ts";
import { required } from "../../stream/operation-value.policy.ts";
import { digest, type View } from "./agy-editor.policy.ts";
import type { Input, TerminalKeyboard, Write } from "./agy-terminal-keyboard.types.ts";
import { acceptable, safePaste } from "./agy-terminal-text.policy.ts";

// PromptModel.Update, installed 1.6.5 at byte 262935010, ignores nonempty
// submits within 300 ms of a previous submit. This is keyboard flow control.
// It never determines membership, steerability, cancellation or pickup.
const ENTER_GUARD_MS = 301;
function sendInput(
  io: TerminalKeyboard,
  command: Input,
  review: Promise<PromptReview> | undefined,
  immediateByDefault = false,
): "scope_mismatch" | "transferring" {
  const { id } = command;
  const text = command.parts.join("");
  let selectedIsSafe: boolean;
  if (command.origin) {
    selectedIsSafe = safePaste(text);
  } else {
    selectedIsSafe = acceptable(text);
  }
  if (!selectedIsSafe || (command.kind === "defer" && command.priority !== "next")) {
    return "scope_mismatch";
  }
  if (io.refs.has(id)) {
    return "transferring";
  }
  // Only the binding calls this after writable resolves. No second writer or deferred payload.
  if (io.write || io.before !== undefined) {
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
    w.type = (): void => typeInput(io, w, text, Boolean(command.origin));
    io.redraw();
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
function typeInput(io: TerminalKeyboard, w: Write, text: string, isPeer: boolean): void {
  const { id } = w;
  if (isPeer) {
    // Desktop's peer envelope is multiline. The editor folds such
    // drafts. Use a single bracketed paste and correlate the next
    // physical input with its entire original digest, never a preview.
    if (!readyForEnter(io, w)) {
      return;
    }
    w.type = undefined;
    w.stage = "enter";
    io.peerAddress = id;
    io.refs.set(id, w.fingerprint);
    io.lastEnter = io.clock();
    let selectedEnter: string;
    if (w.isAlternate && !(io.view()?.isIdle === true)) {
      selectedEnter = io.ui.keys.alternate;
    } else {
      selectedEnter = io.ui.keys.submit;
    }
    io.put(`\x1b[200~${text}\x1b[201~${selectedEnter}`);
    return;
  }
  w.type = undefined;
  w.stage = "draft";
  io.put(`\x1b[200~${text}\x1b[201~`);
}
function enterDelay(io: TerminalKeyboard): number {
  return Math.ceil(io.lastEnter + ENTER_GUARD_MS - io.clock());
}
function readyForEnter(io: TerminalKeyboard, w: Write): boolean {
  const gap = enterDelay(io);
  if (gap > 0) {
    if (!(w.wake !== undefined)) {
      w.wake = setTimeout(() => {
        w.wake = undefined;
        if (io.write === w) {
          io.redraw();
        }
      }, gap);
    }
    return false;
  }
  return true;
}
function advanceInput(io: TerminalKeyboard, v: View): boolean {
  const w = io.write;
  if (w?.type && !v.draft && io.same(v)) {
    w.type();
    return true;
  }
  if (w?.stage === "draft" && v.draft && digest(v.draft) === w.fingerprint && io.same(v)) {
    if (readyForEnter(io, w)) {
      io.enter(w, w.isAlternate && !v.isIdle);
    }
    return true;
  }
  if (!v.draft && io.same(v)) {
    for (const [i, id] of Array.from(io.refs.keys()).entries()) {
      io.witnessed.set(id, required(v.prefixes[i]));
    }
  }
  if (w?.stage === "enter" && !v.draft && io.same(v)) {
    io.release(w);
    io.observe({ kind: "pendingInput", id: w.id, count: v.rows.length });
  }
  return false;
}
function observePending(io: TerminalKeyboard, v: View): void {
  const ids = Array.from(io.refs.keys());
  const visible = ids.slice(ids.length - v.rows.length);
  if (
    !v.draft &&
    io.action?.kind !== "clear" &&
    io.action?.kind !== "recall" &&
    io.visibleCount !== v.rows.length &&
    v.rows.length <= ids.length &&
    io.same(v, visible)
  ) {
    io.observe({
      kind: "pendingRows",
      id: visible[0] ?? io.action?.id ?? ids[0] ?? "terminal",
      previous: io.visibleCount,
      members: visible,
    });
    io.visibleCount = v.rows.length;
    if (v.rows.length === 0 && io.action?.isIssued === true && io.action.kind === "promote") {
      io.action.hasDeparted = true;
      io.confirmPromotion();
    }
  }
}

export { advanceInput, enterDelay, observePending, sendInput };
