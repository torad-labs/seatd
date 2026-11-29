import type { HarnessProfile } from "#features/harnesses/harness.types.ts";
import { isDialogShowing } from "#features/harnesses/pane-dialog.policy.ts";
import type { TurnActivity, TurnBox } from "#features/messaging/turn-entry.port.ts";
import type { ScreenService } from "#features/screen/screen.service.ts";
import { isInputEmpty, readInputLine, showsInputBox } from "#features/submit/input-line.policy.ts";
import type { InputCells } from "#features/submit/submit.types.ts";
import type { EntryView } from "#features/submit/turn-entry.types.ts";
import type { TurnPieceRule } from "#features/submit/turn-pieces.policy.ts";
import type { InputBox } from "#kernel/input-box.ts";
import type { SeatName } from "#kernel/seat-name.ts";
import { visibleBoxRows } from "#kernel/visible-box-rows.ts";

/*
 * What the turn entry reads from a seat's screen, in one place: the frame around the box (a dialog, no box, or the
 * box), the box's text, whether the program is working, and the rule a message is cut by on this screen. Everything
 * is judged on the frame, never on session files, which lag (amendments of November 21).
 */

/** One seat's frame, its profile and its grid, read together. */
interface TurnFrame {
  readonly frame: string;
  readonly profile: HarnessProfile;
  readonly box: InputBox;
  readonly rows: number;
  readonly columns: number;
}

type Screens = Pick<ScreenService, "readCells" | "readFrame" | "sizeOf">;

/** The seat's frame with the profile that names its box, or undefined: the seat is gone or its profile has no box. */
function frameOf(
  screens: Screens,
  seat: SeatName,
  profile: HarnessProfile | undefined,
): TurnFrame | undefined {
  const read = screens.readFrame(seat);
  const size = screens.sizeOf(seat);
  if (!read.ok || size === undefined || profile?.inputBox === undefined) {
    return undefined;
  }
  return { frame: read.value.frame, profile, box: profile.inputBox, rows: size.rows, columns: size.cols };
}

/** A dialog has focus, no box is drawn, or the box is drawn and nothing covers it. */
function viewOf(turn: TurnFrame): EntryView {
  if (isDialogShowing(turn.frame, turn.profile.heldPasteDialogs)) {
    return "dialog";
  }
  if (showsInputBox(turn.frame, turn.box)) {
    return "clear";
  }
  return "boxHidden";
}

function matches(frame: string, patterns: readonly RegExp[]): boolean {
  return patterns.some((pattern) => {
    pattern.lastIndex = 0;
    return pattern.test(frame);
  });
}

/** Whether the program's working line shows on the frame now: the screen at this moment, never the lagging activity. */
function isWorking(turn: TurnFrame): boolean {
  return matches(turn.frame, turn.profile.status?.working ?? []);
}

/** What the program is doing, from the frame: a dialog is waiting, the working line is working, else idle. */
function activityOf(turn: TurnFrame): Exclude<TurnActivity, "unknown"> {
  if (viewOf(turn) === "dialog") {
    return "waiting";
  }
  if (isWorking(turn)) {
    return "working";
  }
  return "idle";
}

/** The box's text on the frame, read as the closed loop reads it, with the cells the frame's own. */
function boxTextOf(screens: Screens, seat: SeatName, turn: TurnFrame): string {
  const readCells = (): InputCells => {
    const cells = screens.readCells(seat);
    if (cells.ok) {
      return cells.value;
    }
    return [];
  };
  return readInputLine(turn.frame, { readCells, box: turn.box, composer: undefined });
}

/** Whether the box scrolled past the start of its text, so what it shows is only the end. */
function isScrolled(turn: TurnFrame): boolean {
  const { scrolledRule } = turn.box;
  if (scrolledRule === undefined) {
    return false;
  }
  return turn.frame.split("\n").some((row) => scrolledRule.test(row.trimEnd()));
}

/** What the box shows: nothing, text (partial when it scrolled), or no box drawn. */
function boxOf(screens: Screens, seat: SeatName, turn: TurnFrame): TurnBox {
  if (!showsInputBox(turn.frame, turn.box)) {
    return { kind: "unknown" };
  }
  const text = boxTextOf(screens, seat, turn);
  if (isInputEmpty(text)) {
    return { kind: "empty" };
  }
  return { kind: "text", text, isPartial: isScrolled(turn) };
}

/** What a text's pieces are cut by on this screen: the fold rule, the rows the program keeps, what the box can show. */
function ruleOf(turn: TurnFrame): TurnPieceRule | undefined {
  const fold = turn.box.pasteFold;
  if (fold === undefined) {
    return undefined;
  }
  let maxNewlines = Math.min(fold.maxNewlines, Math.max(0, turn.rows - fold.reservedRows));
  let { maxChars } = fold;
  if (turn.box.visibleRows !== undefined) {
    const visible = visibleBoxRows(turn.box.visibleRows, turn.rows);
    const width = Math.max(1, turn.columns - turn.box.indent);
    // A piece must fit the rows the box shows, wrapping included: each of its lines may waste part of a row.
    maxNewlines = Math.min(maxNewlines, Math.max(0, visible - 2));
    maxChars = Math.min(maxChars, Math.max(1, visible - (maxNewlines + 1)) * width);
  }
  return { maxChars, maxNewlines };
}

/** What a text with a newline needs of the screen when it cannot be cut, for the refusal's detail. */
function rowsNeededOf(box: InputBox): number {
  return (box.pasteFold?.reservedRows ?? 0) + 1;
}

export type { TurnFrame };
export { activityOf, boxOf, frameOf, isScrolled, isWorking, matches, rowsNeededOf, ruleOf, viewOf };
