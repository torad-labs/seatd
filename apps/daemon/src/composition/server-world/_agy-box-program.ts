/*
 * A program in a seat's terminal that behaves like agy 1.6.4's prompt box at the byte level, as measured on December 28,
 * 2026 (fixtures/agy-screens/README.md): it draws a recorded screen of agy with its own box's text in it; takes a
 * bracketed paste whole, without its trailing newlines, or folds a long one into a marker that counts it; erases one
 * character, or a whole marker, per DEL; and takes Enter as a turn, unless the text ends in a word it is completing (the
 * completion is taken) or a backslash (a newline is added). While a test shows a recorded screen as it is, every key it
 * gets is only counted.
 */

const PASTE_START = "\u001b[200~";
const PASTE_END = "\u001b[201~";
const ENTER = "\r";
const DELETE = "\u007f";
const ESCAPE = "\u001b";
const HOME_CLEAR = `${ESCAPE}[H${ESCAPE}[2J`;
const FOLD_CHARS = 1000;
const FOLD_LINES = 15;
const SCROLL_ROWS = 13;
const INDENT = "  ";
const RULE = /^─+$/u;
const MARKER_AT_END = /\[Pasted text #\d+ (?:\d+ chars|\+\d+ lines)\]$/u;
const TRAILING_NEWLINES = /\n+$/u;
const COMPLETING = /@\S+$/u;

interface AgyBox {
  input(bytes: Uint8Array): void;
  /** Every string of keys the program was given, in order. */
  received(): readonly string[];
  /** The turns it took, in order. */
  turns(): readonly string[];
  box(): string;
  /** Draws the program as it stands, once somebody reads its terminal. */
  begin(): void;
  /** A recorded screen, shown as it is until `rest`. */
  show(screen: string): void;
  /** Draws its box on a recorded screen again, with the text it holds. */
  rest(screen: string): void;
  /** The last turn it took is back in its box on `screen`, its marker opened, as agy does with a queued one at a stop. */
  moveBack(screen: string): void;
  /** The next paste opens `screen`, as a question of agy's does while a message is typed. */
  openOnPaste(screen: string): void;
}

interface Program {
  base: readonly string[];
  readonly columns: number;
  readonly rows: number;
  readonly seen: string[];
  readonly turns: string[];
  /** What the box shows, and what stands for each marker in it. */
  buffer: string;
  readonly folded: Map<string, string>;
  shown: string | undefined;
  openedByPaste: string | undefined;
}

function wrapped(text: string, width: number): string[] {
  return text.split("\n").flatMap((line) => {
    const rows: string[] = [];
    for (let at = 0; at === 0 || at < line.length; at += width) {
      rows.push(line.slice(at, at + width));
    }
    return rows;
  });
}

/** The recorded screen with the box's own text between the rules around its prompt. */
function screenOf(program: Program): string {
  const { base } = program;
  const top = base.findLastIndex((row, index) => RULE.test(row) && base[index + 1]?.startsWith(">") === true);
  const bottom = base.findIndex((row, index) => index > top + 1 && RULE.test(row));
  let rows = wrapped(program.buffer, program.columns - INDENT.length);
  if (rows.length > SCROLL_ROWS) {
    rows = [`↑ ${rows.length - SCROLL_ROWS + 1} more lines`, ...rows.slice(1 - SCROLL_ROWS)];
  }
  const inside = rows.map((row, index) => {
    if (index === 0) {
      return `> ${row}`;
    }
    return `${INDENT}${row}`;
  });
  return [...base.slice(0, top + 1), ...inside, ...base.slice(bottom)].slice(-program.rows).join("\n");
}

function draw(program: Program, emit: (chunk: Uint8Array) => void): void {
  const screen = program.shown ?? screenOf(program);
  emit(new TextEncoder().encode(`${HOME_CLEAR}${screen.trimEnd().replaceAll("\n", "\r\n")}`));
}

function paste(program: Program, raw: string): void {
  const lines = raw.split("\n").length;
  let kind: string | undefined;
  if (lines > FOLD_LINES) {
    kind = `+${lines} lines`;
  } else if (Array.from(raw).length > FOLD_CHARS) {
    kind = `${Array.from(raw).length} chars`;
  }
  const text = raw.replace(TRAILING_NEWLINES, "");
  if (kind === undefined) {
    program.buffer += text;
    return;
  }
  const marker = `[Pasted text #${program.folded.size + 1} ${kind}]`;
  program.folded.set(marker, text);
  program.buffer += marker;
}

function enter(program: Program): void {
  if (program.buffer.endsWith("\\")) {
    program.buffer = `${program.buffer.slice(0, -1)}\n`;
    return;
  }
  if (COMPLETING.test(program.buffer)) {
    program.buffer = program.buffer.replace(COMPLETING, "@completed.md ");
    return;
  }
  let turn = program.buffer;
  for (const [marker, text] of program.folded) {
    turn = turn.replace(marker, () => text);
  }
  program.turns.push(turn);
  program.buffer = "";
}

function take(program: Program, keys: string): void {
  if (keys.startsWith(PASTE_START)) {
    paste(program, keys.slice(PASTE_START.length, -PASTE_END.length));
  } else if (keys === ENTER) {
    enter(program);
  } else {
    for (const _erased of keys.split(DELETE).slice(1)) {
      const marker = MARKER_AT_END.exec(program.buffer);
      program.buffer = program.buffer.slice(0, marker?.index ?? -1);
    }
  }
}

function createAgyBox(options: {
  readonly idle: string;
  readonly columns: number;
  readonly rows: number;
  emit(chunk: Uint8Array): void;
}): AgyBox {
  const program: Program = {
    base: options.idle.trimEnd().split("\n"),
    columns: options.columns,
    rows: options.rows,
    seen: [],
    turns: [],
    buffer: "",
    folded: new Map(),
    shown: undefined,
    openedByPaste: undefined,
  };
  const redraw = (): void => draw(program, options.emit);
  const rest = (screen: string): void => {
    program.base = screen.trimEnd().split("\n");
    program.shown = undefined;
    redraw();
  };
  return {
    begin: redraw,
    input: (bytes: Uint8Array): void => {
      const keys = new TextDecoder().decode(bytes);
      program.seen.push(keys);
      if (program.shown === undefined) {
        take(program, keys);
        if (keys.startsWith(PASTE_START)) {
          program.shown = program.openedByPaste;
          program.openedByPaste = undefined;
        }
      }
      redraw();
    },
    received: (): readonly string[] => program.seen,
    turns: (): readonly string[] => program.turns,
    box: (): string => program.buffer,
    show: (screen: string): void => {
      program.shown = screen;
      redraw();
    },
    rest,
    moveBack: (screen: string): void => {
      program.buffer = program.turns.pop() ?? "";
      rest(screen);
    },
    openOnPaste: (screen: string): void => {
      program.openedByPaste = screen;
    },
  };
}

export type { AgyBox };
export { createAgyBox };
