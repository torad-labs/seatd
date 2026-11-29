import type { SeatLaunchSection } from "@seatd/protocol/seat-launch";
import { argvText, requesterText, startedText } from "../views/launch-view.policy.ts";

/*
 * The note a raw attach draws in the empty bottom of a quiet seat's screen: what it runs, where, who started it and
 * since when. An attach to a seat running a headless `claude --print` review (November 18, 2026) showed
 * only two startup warnings and a cursor, with nothing to say what ran there or why. The Kotlin attach reserved a
 * banner row for the same reason (`attach/Cli.kt`, "otherwise there is no way for me to recognize it", July 25).
 *
 * The note is the client's alone: it never enters the seat's screen model, which `readScreen`, status and every
 * other consumer read as the program's own output. It is drawn only in rows the seat's screen holds blank, keeping
 * one blank row above it, inside a cursor save and restore, which brings back the program's cursor and pen. Before
 * the seat's next byte reaches the terminal the same rows are erased, so the terminal holds what the seat's screen
 * does again before the program draws on it.
 *
 * The client knows neither the program's cursor nor its pen, so it has no way back to them but the terminal's one
 * saved-cursor slot, ESC 7 and ESC 8. That slot holds something of the program's only once the seat's bytes saved
 * the cursor during this attach (ESC 7, CSI s, CSI ? 1048 h or 1049 h), since an attach starts on a terminal the
 * program never wrote and every byte of the program's passes through the client. From then on the note is not drawn,
 * so a restore of the program's own lands where it saved (`TerminalBoundary.hasSavedCursor`).
 */

const ESC = "\u001b";
const CSI = `${ESC}[`;
const SAVE_CURSOR = `${ESC}7`;
const RESTORE_CURSOR = `${ESC}8`;
const PEN_DEFAULT = `${CSI}0m`;
const PEN_DIM = `${CSI}2m`;
const ERASE_LINE = `${CSI}2K`;
const ELLIPSIS = "…";
const FIRST_PRINTABLE = 0x20;
const DELETE = 0x7f;
const C1_LAST = 0x9f;

/** The blank rows kept between what the seat drew and the note, so the note never reads as the program's. */
const GAP_ROWS = 1;

/** A character that would act on the terminal rather than show: C0, DEL and C1. */
function isControl(character: string): boolean {
  const code = character.charCodeAt(0);
  return code < FIRST_PRINTABLE || (code >= DELETE && code <= C1_LAST);
}

/** A control shown as `?`, so nothing in a path or an argument can act on the terminal. */
function shown(character: string): string {
  if (isControl(character)) {
    return "?";
  }
  return character;
}

/** `text` with every control shown as `?`, then cut to `cells` terminal columns, an ellipsis marking the cut. */
function fitted(text: string, cells: number): string {
  const characters = [...text].map(shown);
  const whole = characters.join("");
  if (Bun.stringWidth(whole) <= cells) {
    return whole;
  }
  let kept = "";
  for (const character of characters) {
    if (Bun.stringWidth(`${kept}${character}${ELLIPSIS}`) > cells) {
      break;
    }
    kept += character;
  }
  return `${kept}${ELLIPSIS}`;
}

function rowAddress(row: number): string {
  return `${CSI}${row};1H`;
}

/** Where the note goes: its first row, one-based as the terminal counts, and the columns it may take. */
export interface NotePlacement {
  readonly firstRow: number;
  readonly cols: number;
}

/** The note's lines: the seat, what it runs, and where, who started it and since when. */
export function noteLines(seat: string, input: { launch: SeatLaunchSection; now: number }): string[] {
  const { launch, now } = input;
  return [
    `seatd · ${seat}`,
    `  runs ${argvText(launch)}`,
    `  in ${launch.workDir} · started by ${requesterText(launch.requester)} · ${startedText(launch.startedAt, now)}`,
  ];
}

/**
 * Where `lines` fit in the seat's screen as `frame` holds it (rows right-trimmed, joined by `\n`): its bottom rows,
 * when they and one more above are blank. Undefined when they are not, or when the seat's grid is taller than the
 * terminal, whose rows would then not be the grid's.
 */
export function notePlacement(input: {
  readonly frame: string;
  readonly terminal: { readonly cols: number; readonly rows: number };
  readonly lines: number;
}): NotePlacement | undefined {
  const rows = input.frame.split("\n");
  if (rows.at(-1) === "") {
    rows.pop();
  }
  if (rows.length === 0 || rows.length > input.terminal.rows || input.terminal.cols < 2) {
    return undefined;
  }
  let blank = 0;
  for (let index = rows.length - 1; index >= 0 && (rows[index] ?? "").trim() === ""; index -= 1) {
    blank += 1;
  }
  if (blank < input.lines + GAP_ROWS) {
    return undefined;
  }
  return { firstRow: rows.length - input.lines + 1, cols: input.terminal.cols };
}

/** The bytes that draw the note at its place, dim, and put the program's cursor and pen back. */
export function noteDrawing(lines: readonly string[], placement: NotePlacement): string {
  const rows = lines.map(
    (line, index) =>
      `${rowAddress(placement.firstRow + index)}${PEN_DEFAULT}${ERASE_LINE}${PEN_DIM}${fitted(line, placement.cols - 1)}`,
  );
  return `${SAVE_CURSOR}${rows.join("")}${RESTORE_CURSOR}`;
}

/** The bytes that blank the note's rows again, as the seat's screen holds them, and put the cursor and pen back. */
export function noteErasure(lineCount: number, placement: NotePlacement): string {
  let rows = "";
  for (let index = 0; index < lineCount; index += 1) {
    rows += `${rowAddress(placement.firstRow + index)}${PEN_DEFAULT}${ERASE_LINE}`;
  }
  return `${SAVE_CURSOR}${rows}${RESTORE_CURSOR}`;
}
