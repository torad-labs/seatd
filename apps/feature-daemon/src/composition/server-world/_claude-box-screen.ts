/* What the Claude-like program draws for its state (see _claude-box-program.ts). */

const ESCAPE_CODE = 0x1b;
const ESCAPE = String.fromCharCode(ESCAPE_CODE);
const HOME_CLEAR = `${ESCAPE}[H${ESCAPE}[2J`;
const MIN_ROWS = 3;
const ROWS_DIVISOR = 2;
const FOOTER_ROWS = 5;
const PROMPT = "❯ ";
const INDENT = "  ";
const WORKING_LINE = "✻ Thinking… (3s)";
const DIALOG = ["Do you want to proceed?", "❯ 1. Yes", "  2. No"];

/** What the screen shows of the program: its size, its box's text, whether a turn runs and whether a dialog is open. */
interface ScreenState {
  readonly columns: number;
  readonly rows: number;
  readonly buffer: string;
  readonly isWorking: boolean;
  readonly isDialogShown: boolean;
  /** The program has just started: a banner and no box. */
  readonly isStarting: boolean;
  /** The session's name, which Claude Code draws at the right end of the box's top rule. */
  readonly sessionName?: string | undefined;
}

function wrapped(text: string, width: number): string[] {
  const rows: string[] = [];
  for (const line of text.split("\n")) {
    for (let at = 0; at === 0 || at < line.length; at += width) {
      rows.push(line.slice(at, at + width));
    }
  }
  return rows;
}

function visibleRowsOf(rows: number): number {
  return Math.max(MIN_ROWS, Math.floor(rows / ROWS_DIVISOR) - FOOTER_ROWS);
}

/** The box's top rule: `start`, then the rule, ending in the session's name when it has one. */
function topRuleOf(start: string, columns: number, sessionName: string | undefined): string {
  let end = "";
  if (sessionName !== undefined) {
    end = ` ${sessionName} ─`;
  }
  return `${start}${"─".repeat(Math.max(0, columns - start.length - end.length))}${end}`;
}

/** The screen as Claude Code draws it for the program's state. */
function screenOf(program: ScreenState): string[] {
  const { columns, rows } = program;
  const rule = "─".repeat(columns);
  const header = [" ▐▛███▜▌ Claude Code v2.1.330", ""];
  if (program.isStarting) {
    return [...header, "starting..."];
  }
  if (program.isDialogShown) {
    return [...header, ...DIALOG];
  }
  const width = columns - INDENT.length;
  const all = wrapped(program.buffer, width);
  const visible = visibleRowsOf(rows);
  const shown = all.slice(-visible);
  let top = topRuleOf("", columns, program.sessionName);
  if (all.length > visible) {
    top = topRuleOf(`─── ↑ ${all.length - visible} more `, columns, program.sessionName);
  }
  let inside = [`${PROMPT}Try "edit <filepath> to..."`];
  if (program.buffer !== "") {
    inside = shown.map((row, index) => {
      if (index === 0 && all.length <= visible) {
        return `${PROMPT}${row}`;
      }
      return `${INDENT}${row}`;
    });
  }
  const working: string[] = [];
  if (program.isWorking) {
    working.push(WORKING_LINE);
  }
  return [...header, ...working, top, ...inside, rule, " ⏸ plan mode on"];
}

/** The bytes that clear the terminal and draw `rows` from its top. */
function frameBytes(rows: readonly string[]): Uint8Array {
  return new TextEncoder().encode(`${HOME_CLEAR}${rows.join("\r\n")}`);
}

export { frameBytes, screenOf };
