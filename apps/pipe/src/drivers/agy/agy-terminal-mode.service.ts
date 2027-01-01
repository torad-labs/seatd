import { agyModes } from "../../acp/agy-mode-names.policy.ts";
import type { Command } from "../../stream/operation.types.ts";
import { nativeMode } from "./agy-modes.policy.ts";
import type { TerminalKeyboard } from "./agy-terminal-keyboard.types.ts";
import { pressKey } from "./agy-terminal-write.service.ts";

/**
 * AGY goes through its modes with one key. It is typed as often as the mode asked for is away from the one AGY shows,
 * all in one write, so that AGY runs in none of those between. AGY loses a press that follows another at once, and
 * takes it with a key of no effect before it. Which mode AGY is then in is what its screen says.
 */
function chooseMode(
  io: TerminalKeyboard,
  command: Extract<Command, { kind: "selectMode" }>,
): "launch_only" | "local" | "unavailable" {
  const { id, mode } = command;
  const { keys, labels } = io.ui;
  const cycle = labels.cycle.split(",");
  const view = io.view();
  const shown = cycle.indexOf(nativeMode(io.ui, view));
  if (view === undefined || shown < 0) {
    return "unavailable";
  }
  const asked = cycle.indexOf(agyModes.get(mode) ?? "");
  if (asked < 0) {
    return "launch_only";
  }
  const presses = (asked - shown + cycle.length) % cycle.length;
  if (presses > 0) {
    pressKey(io, id, Array.from({ length: presses }, () => keys.mode).join(keys.between));
  }
  io.observe({ kind: "ack", id, facts: { mode, source: "native_key" } });
  return "local";
}

export { chooseMode };
