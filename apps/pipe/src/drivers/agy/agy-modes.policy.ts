import { agyModes } from "../../acp/agy-mode-names.policy.ts";
import type { View } from "./agy-editor.policy.ts";
import type { TerminalProfile } from "./agy-terminal-profile.policy.ts";

/** Where AGY is among its modes, in the order its mode key goes through them. AGY names no mode in its first one. */
function modeAt(ui: TerminalProfile, view: View | undefined): number {
  const cycle = ui.labels.cycle.split(",");
  return cycle.indexOf(view?.mode ?? cycle[0] ?? "");
}

/** Desktop's name for the mode AGY shows. One that Desktop has no name for asks about everything. */
function modeShown(ui: TerminalProfile, view: View | undefined): string {
  const shown = ui.labels.cycle.split(",")[modeAt(ui, view)];
  for (const [desktop, agy] of agyModes) {
    if (agy === shown) {
      return desktop;
    }
  }
  return "default";
}

/** How often AGY's mode key is pressed to go from the mode it shows to `mode`; none when there is no such way. */
function pressesTo(mode: string, ui: TerminalProfile, view: View): number | undefined {
  const cycle = ui.labels.cycle.split(",");
  const from = modeAt(ui, view);
  const to = cycle.indexOf(agyModes.get(mode) ?? "");
  if (from < 0 || to < 0) {
    return undefined;
  }
  return (to - from + cycle.length) % cycle.length;
}

export { modeShown, pressesTo };
