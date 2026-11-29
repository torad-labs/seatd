import { applyInputMode } from "./memory-input-modes.memory.ts";
import type { ScreenState } from "./memory-screen-grid.memory.ts";
import { clearAll, eraseToLineEnd, moveTo, newline, write } from "./memory-screen-grid.memory.ts";
import { BELL_CODE, ESCAPE_CODE, readControlParameters, scanEscape } from "./screen-escape-scan.policy.ts";

const TAB_WIDTH = 8;
const BACKSPACE = 0x08;
const TAB = 0x09;
const LINE_FEED = 0x0a;
const CARRIAGE_RETURN = 0x0d;
const FIRST_PRINTABLE = 0x20;
const DELETE = 0x7f;

const BEGIN_SYNC = "\u001b[?2026h";
const END_SYNC = "\u001b[?2026l";

const DSR_CURSOR_POSITION = 6;
const ERASE_ALL = 2;
const MODE_CURSOR_VISIBLE = 25;
const MODE_SYNCHRONIZED_UPDATE = 2026;
const MODE_BRACKETED_PASTE = 2004;
const MODE_ALTERNATE_SCREEN = 1049;
const MODE_NEW_LINE = 20;

function applyMode(state: ScreenState, mode: number, isSet: boolean): void {
  applyInputMode(state.inputModes, { mode, isSet });
  if (mode === MODE_SYNCHRONIZED_UPDATE) {
    // The rest of this chunk is parsed regardless; the feed holds the chunks after it.
    state.isSyncBegun = isSet;
    return;
  }
  if (mode === MODE_CURSOR_VISIBLE) {
    state.modes.isCursorVisible = isSet;
  }
  if (mode === MODE_BRACKETED_PASTE) {
    state.modes.isBracketedPaste = isSet;
  }
  if (mode === MODE_ALTERNATE_SCREEN) {
    state.modes.isAlternateScreen = isSet;
    clearAll(state);
    moveTo(state, { col: 0, row: 0 });
  }
}

/** The row a CSI `H` or `f` names: its first parameter counted from one, with 0 meaning the first row. */
function targetRow(first: number): number {
  if (first === 0) {
    return 0;
  }
  return first - 1;
}

function reportCursorPosition(state: ScreenState, first: number): void {
  if (first === DSR_CURSOR_POSITION) {
    state.replies.push(`\u001b[${state.cursor.row + 1};${state.cursor.col + 1}R`);
  }
}

/** One CSI sequence, already split into its parameter text and its final byte. */
function applyControl(state: ScreenState, parameters: string, final: string): void {
  const { isPrivate, numbers } = readControlParameters(parameters);
  const first = numbers[0] ?? 0;
  if (isPrivate && (final === "h" || final === "l")) {
    for (const mode of numbers) {
      applyMode(state, mode, final === "h");
    }
    return;
  }
  if (!isPrivate && first === MODE_NEW_LINE && (final === "h" || final === "l")) {
    state.inputModes.isNewLine = final === "h";
    return;
  }
  const { cursor } = state;
  const distance = Math.max(first, 1);
  switch (final) {
    case "H":
    case "f":
      moveTo(state, { col: (numbers[1] ?? 1) - 1, row: targetRow(first) });
      return;
    case "A":
      moveTo(state, { col: cursor.col, row: cursor.row - distance });
      return;
    case "B":
      moveTo(state, { col: cursor.col, row: cursor.row + distance });
      return;
    case "C":
      moveTo(state, { col: cursor.col + distance, row: cursor.row });
      return;
    case "D":
      moveTo(state, { col: cursor.col - distance, row: cursor.row });
      return;
    case "J":
      if (first === ERASE_ALL) {
        clearAll(state);
      }
      return;
    case "K":
      eraseToLineEnd(state);
      return;
    case "n":
      reportCursorPosition(state, first);
      return;
    default:
      return;
  }
}

/** Applies one escape sequence starting at `start` and returns the index after it, or undefined when the text ends inside it. */
function consumeEscape(state: ScreenState, text: string, start: number): number | undefined {
  const scan = scanEscape(text, start);
  if (scan.kind === "incomplete") {
    return undefined;
  }
  if (scan.kind === "control") {
    applyControl(state, scan.parameters, scan.final);
  } else if (text[start + 1] === "=" || text[start + 1] === ">") {
    state.inputModes.isApplicationKeypad = text[start + 1] === "=";
  }
  return scan.next;
}

/** One character that is not the start of an escape sequence: a control, or something to print. */
function applyCharacter(state: ScreenState, point: number, character: string): void {
  if (point === CARRIAGE_RETURN) {
    state.cursor = { col: 0, row: state.cursor.row };
  } else if (point === LINE_FEED) {
    newline(state);
  } else if (point === BACKSPACE) {
    state.cursor = { col: Math.max(state.cursor.col - 1, 0), row: state.cursor.row };
  } else if (point === TAB) {
    moveTo(state, {
      col: Math.min(state.cursor.col + TAB_WIDTH - (state.cursor.col % TAB_WIDTH), state.cols - 1),
      row: state.cursor.row,
    });
  } else if (point >= FIRST_PRINTABLE && point !== DELETE && point !== BELL_CODE) {
    write(state, character);
  }
}

/** Parses text into the grid, carrying a sequence the text ends inside into the next feed. */
export function parse(state: ScreenState, fed: string): void {
  if (fed.startsWith("\u0018")) {
    state.pendingEscape = "";
  }
  const text = state.pendingEscape + fed;
  state.pendingEscape = "";
  let index = 0;
  while (index < text.length) {
    const point = text.codePointAt(index) ?? 0;
    if (point === ESCAPE_CODE) {
      const next = consumeEscape(state, text, index);
      if (next === undefined) {
        state.pendingEscape = text.slice(index);
        return;
      }
      index = next;
    } else {
      const character = String.fromCodePoint(point);
      index += character.length;
      applyCharacter(state, point, character);
    }
  }
}

/**
 * After held text grows: a chunk that ends the update releases it, as rio-vt does. Everything up
 * to the first begin after the last end is parsed; a begin there stays held with what follows it.
 */
export function releaseEndedUpdate(state: ScreenState): void {
  const { held } = state;
  if (held === undefined) {
    return;
  }
  const end = held.lastIndexOf(END_SYNC);
  if (end === -1) {
    return;
  }
  const restart = held.indexOf(BEGIN_SYNC, end + END_SYNC.length);
  if (restart === -1) {
    state.held = undefined;
    parse(state, held);
    state.isSyncBegun = false;
    return;
  }
  state.held = held.slice(restart);
  parse(state, held.slice(0, restart));
}
