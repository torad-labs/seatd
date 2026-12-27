import type { WorkLabel } from "#kernel/work-label.ts";
import type { WorkLabelChange } from "./declarations-verbs.types.ts";

/** Whether a declare or a start changes the stored work label, so a start that changes only it still stores it. */
export function isWorkChanged(change: WorkLabelChange): boolean {
  return change.work !== undefined || change.shouldClearWork === true;
}

/** The label a declaration holds after the change: the one given, none when cleared, and else the stored one. */
export function workAfter(change: WorkLabelChange, stored: WorkLabel | undefined): WorkLabel | undefined {
  if (change.shouldClearWork === true) {
    return undefined;
  }
  return change.work ?? stored;
}
