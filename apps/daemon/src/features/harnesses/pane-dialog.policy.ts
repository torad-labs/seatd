import { isInputUnfocused } from "#kernel/input-focus.ts";
import type { HarnessProfile, PaneDialog } from "./harness.types.ts";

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

/** Whether the last lines of the frame's content show one of the dialogs, every pattern of it matching there. */
export function isDialogShowing(frame: string, dialogs: readonly PaneDialog[]): boolean {
  const tail = contentRows(frame).slice(-PANE_DIALOG_LINES).join("\n");
  return dialogs.some((dialog) => dialog.every((pattern) => pattern.test(tail)));
}

/** Whether the profile's working line shows on the frame now. */
export function isWorkingShown(frame: string, profile: Pick<HarnessProfile, "status">): boolean {
  return profile.status?.working.some((pattern) => pattern.test(frame)) === true;
}

/**
 * Whether a dialog holds a paste on this frame: the keyboard is not in the box, or a held-paste dialog shows and the
 * working line does not. A program does not draw its working line while it asks a question, so with that line showing,
 * a dialog's words near the bottom are printed text.
 */
export function isDialogHolding(
  frame: string,
  profile: Pick<HarnessProfile, "heldPasteDialogs" | "inputBox" | "status">,
): boolean {
  if (isInputUnfocused(frame, profile.inputBox)) {
    return true;
  }
  if (isWorkingShown(frame, profile)) {
    return false;
  }
  return isDialogShowing(frame, profile.heldPasteDialogs);
}
