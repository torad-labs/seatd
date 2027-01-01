import { agyModes } from "../../acp/agy-mode-names.policy.ts";
import type { View } from "./agy-editor.policy.ts";
import type { TerminalProfile } from "./agy-terminal-profile.policy.ts";

/** AGY's own name for the mode it shows. It names none in its first one. */
function nativeMode(ui: TerminalProfile, view: View | undefined): string {
  return view?.mode ?? ui.labels.cycle.split(",")[0] ?? "";
}

/** Desktop's name for the mode AGY shows. One that Desktop has no name for asks about everything. */
function modeShown(ui: TerminalProfile, view: View | undefined): string {
  const shown = nativeMode(ui, view);
  for (const [desktop, agy] of agyModes) {
    if (agy === shown) {
      return desktop;
    }
  }
  return "default";
}

export { modeShown, nativeMode };
