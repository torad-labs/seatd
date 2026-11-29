import { builtInProfileOf } from "./configured-profile.policy.ts";
import type { PaneDialog } from "./harness.types.ts";

/** How many of the frame's last content lines a dialog is looked for in (Fleet `PaneGate.kt`). */
const PANE_DIALOG_LINES = 8;

/** The frame's rows without the empty ones a tall grid leaves under its content. */
function contentRows(frame: string): string[] {
  const rows = frame.split("\n");
  while (rows.length > 0 && rows.at(-1)?.trim() === "") {
    rows.pop();
  }
  return rows;
}

/**
 * The Fleet gate, ported from Fleet's `PaneGate.kt`: a selector (a caret on one numbered option beside
 * the option list), a trust dialog or a plan dialog. Enter would answer any of them instead of
 * submitting, so each holds a paste while it shows.
 */
export const FLEET_PANE_DIALOGS: readonly PaneDialog[] = builtInProfileOf("claude").heldPasteDialogs;

/** Whether the last lines of the frame's content show one of the dialogs, every pattern of it matching there. */
export function isDialogShowing(frame: string, dialogs: readonly PaneDialog[]): boolean {
  if (dialogs.length === 0) {
    return false;
  }
  const tail = contentRows(frame).slice(-PANE_DIALOG_LINES).join("\n");
  return dialogs.some((dialog) => dialog.length > 0 && dialog.every((pattern) => pattern.test(tail)));
}
