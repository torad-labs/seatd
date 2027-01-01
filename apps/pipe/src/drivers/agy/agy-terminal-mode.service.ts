import { agyModes } from "../../acp/agy-mode-names.policy.ts";
import type { Command } from "../../stream/operation.types.ts";
import type { View } from "./agy-editor.policy.ts";
import { modeShown, nativeMode } from "./agy-modes.policy.ts";
import type { TerminalKeyboard, Write } from "./agy-terminal-keyboard.types.ts";

/*
 * AGY goes through its modes with one key, and which modes those are is AGY's to say: it offers its automatic one only
 * once it knows the account has it. So the key is pressed once, and again each time AGY shows a mode that is not the
 * one asked for. The keyboard is in use until then, so what is typed next is taken in the mode asked for.
 */

function chooseMode(
  io: TerminalKeyboard,
  command: Extract<Command, { kind: "selectMode" }>,
): "launch_only" | "local" | "transferring" | "unavailable" {
  const { id, mode } = command;
  const view = io.view();
  if (view === undefined) {
    return "unavailable";
  }
  const target = agyModes.get(mode);
  if (target === undefined || !io.ui.labels.cycle.split(",").includes(target)) {
    return "launch_only";
  }
  const shown = nativeMode(io.ui, view);
  if (shown === target) {
    reached(io, id, view);
    return "local";
  }
  const signal = Promise.withResolvers<void>();
  const w: Write = {
    id,
    target,
    start: shown,
    pressedAt: shown,
    fingerprint: "",
    length: 0,
    stage: "mode",
    isAlternate: false,
    done: signal.promise,
    release: signal.resolve,
  };
  io.write = w;
  press(io, w, shown);
  return "transferring";
}

function press(io: TerminalKeyboard, w: Write, shown: string): void {
  w.pressedAt = shown;
  clearTimeout(w.wake);
  // A press AGY shows nothing of leaves the keyboard to what is typed next.
  w.wake = setTimeout(() => leave(io, w, "uncertain"), io.ui.pressWaitMs);
  io.put(io.ui.keys.mode);
}
function leave(io: TerminalKeyboard, w: Write, reason: "uncertain" | "unsupported"): void {
  if (io.write === w) {
    io.release(w);
    io.observe({ kind: "unavailable", id: w.id, reason });
  }
}
function reached(io: TerminalKeyboard, id: string, view: View): void {
  io.observe({ kind: "ack", id, facts: { mode: modeShown(io.ui, view), source: "native_key" } });
}

/** AGY drew its editor. A mode it has not shown since the last press is either the one asked for or one to go past. */
function nextMode(io: TerminalKeyboard, view: View): void {
  const w = io.write;
  if (w?.stage !== "mode") {
    return;
  }
  const shown = nativeMode(io.ui, view);
  if (shown === w.pressedAt) {
    return;
  }
  if (shown === w.target) {
    io.release(w);
    reached(io, w.id, view);
  } else if (shown === w.start) {
    // Once round: AGY has no such mode now.
    leave(io, w, "unsupported");
  } else {
    press(io, w, shown);
  }
}

export { chooseMode, nextMode };
