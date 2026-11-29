import type { InputBox } from "#kernel/input-box.ts";
import { createManualClock, type ManualClock } from "#kernel/manual-clock.memory.ts";
import { err, ok, type Result } from "#kernel/result.ts";
import type { SeatName } from "#kernel/seat-name.ts";
import { limits, PASTE_END, PASTE_START, START_MS, seat } from "./_submit-world.ts";
import { readInputLine } from "./input-line.policy.ts";
import { createScreenObserverMemory, type ScreenObserverMemory } from "./screen-observer.memory.ts";
import { createSeatKeyboardMemory, type SeatKeyboardMemory } from "./seat-keyboard.memory.ts";
import type { InputCells, SeatGone } from "./submit.types.ts";
import { createTurnEntryService, type TurnEntryService } from "./turn-entry.service.ts";
import type { EntryView } from "./turn-entry.types.ts";
import type { TurnScreen } from "./turn-screen.port.ts";

const BOX_WIDTH = 100;
/** The most rows the box shows; more are scrolled, under a top rule that counts the rows above. */
const BOX_ROWS = 7;
const RULE = "─".repeat(BOX_WIDTH);
const PLACEHOLDER_ROW = '❯ Try "edit <filepath> to..."';
const PROMPT_WIDTH = 2;
const DEL = "\u007f";
const ENTER = "\r";
/** Claude Code's fold rule (PromptInput.tsx): more than 800 code units, or more than 2 newlines. */
const FOLD_CHARS = 800;
const FOLD_NEWLINES = 2;

/** The shipped Claude profile's inputBox, as the catalog reads it (default-profiles.json). */
const CLAUDE_BOX: InputBox = {
  ruleGlyph: "─",
  rulePattern: /^(?:─{3,}(?: .+ ─+)?|─{0,2} \S.* ─+)$/u,
  scrolledRule: /^─{3,} ↑ \d+ more ─+(?: .+ ─+)?$/u,
  prompt: "❯",
  indent: 2,
  placeholder: /^Try ".*"$/u,
  placeholderStyle: "pattern",
  suggestion: /[\s\S]/u,
};

function wrapped(line: string): string[] {
  const rows: string[] = [];
  for (let at = 0; at < line.length; at += BOX_WIDTH - PROMPT_WIDTH) {
    rows.push(line.slice(at, at + BOX_WIDTH - PROMPT_WIDTH));
  }
  if (rows.length === 0) {
    rows.push("");
  }
  return rows;
}

/** The box as Claude Code 2.1.326 draws it: the prompt on the first row, scrolled to its end when it is long. */
function drawnBox(buffer: string): string[] {
  if (buffer.length === 0) {
    return [RULE, PLACEHOLDER_ROW, RULE];
  }
  const rows = buffer.split("\n").flatMap(wrapped);
  const hidden = rows.length - BOX_ROWS;
  if (hidden > 0) {
    const label = `─── ↑ ${hidden} more `;
    const shown = rows.slice(-BOX_ROWS).map((row) => `  ${row}`);
    return [`${label}${"─".repeat(BOX_WIDTH - label.length)}`, ...shown, RULE];
  }
  return [RULE, ...rows.map(drawnRow), RULE];
}

function drawnRow(row: string, index: number): string {
  if (index === 0) {
    return `❯ ${row}`;
  }
  return `  ${row}`;
}

function cellsOf(rows: readonly string[]): InputCells {
  return rows.map((row) =>
    Array.from(row, (chars) => ({ chars, style: { isDim: false, isInverse: false } })),
  );
}

function newlinesIn(text: string): number {
  return text.split("\n").length - 1;
}

/** What a paste puts in the box: the text, or Claude Code's marker for a paste past its fold rule. */
function pastedAs(
  text: string,
  options: { readonly pasteId: number; readonly foldNewlines: number },
): string {
  if (text.length > FOLD_CHARS || newlinesIn(text) > options.foldNewlines) {
    return `[Pasted text #${options.pasteId} +${newlinesIn(text)} lines]`;
  }
  return text;
}

/** Claude Code's `deleteTokenBefore` (utils/Cursor.ts): one Backspace takes a whole paste marker before the cursor. */
const MARKER_BEFORE_CURSOR = /(?<before>^|\s)\[Pasted text #\d+(?: \+\d+ lines)?\]$/u;

function erased(buffer: string, presses: number): string {
  let left = buffer;
  for (let press = 0; press < presses && left.length > 0; press += 1) {
    const marker = MARKER_BEFORE_CURSOR.exec(left);
    if (marker === null) {
      left = left.slice(0, -1);
    } else {
      left = left.slice(0, marker.index + (marker.groups?.before ?? "").length);
    }
  }
  return left;
}

/** The seat's screen with what a look adds: the view of the frame around the box. */
function turnScreenOf(screen: ScreenObserverMemory, view: () => EntryView): TurnScreen {
  return {
    ...screen,
    readInputLine: (target: SeatName) => screen.readInputLine(target),
    readEntryView: (target: SeatName): Result<EntryView, SeatGone> => {
      if (!screen.readHash(target).ok) {
        return err({ kind: "seatGone", seat: target });
      }
      return ok(view());
    },
  };
}

export interface ClaudeWorld {
  readonly clock: ManualClock;
  readonly keyboard: SeatKeyboardMemory;
  readonly screen: ScreenObserverMemory;
  readonly service: TurnEntryService;
  /** The turns Enter sent up from the box, in order. */
  readonly turns: readonly string[];
  /** The box's text, as the program holds it. */
  box(): string;
  /** What the frame shows around the box from now on: a dialog takes the box's place, or no box is drawn. */
  setView(view: EntryView): void;
  /** What the box read, by the reader seatd uses, at the moment each key string arrived. */
  readonly seenBeforeKeys: readonly string[];
}

/**
 * A seat drawing a Claude-like screen around the shipped Claude input box. A paste lands in the box, folded into
 * `[Pasted text #N +M lines]` past Claude Code's fold rule; each DEL erases one code unit, or a whole marker; Enter sends the box up
 * as a turn.
 */
export function claudeWorld(
  options: {
    readonly draft?: string;
    readonly foldNewlines?: number;
    /** Enter does nothing: a program busy with something that takes no turn. */
    readonly isEnterIgnored?: boolean;
    /** The program keeps a leading "!" for itself: shell mode, which the box does not show. */
    readonly hasShellMode?: boolean;
    /** Runs after the program has taken each key string, as a dialog opening because of it would. */
    afterKeys?(keys: string): void;
  } = {},
): ClaudeWorld {
  const clock = createManualClock({ startMs: START_MS });
  const keyboard = createSeatKeyboardMemory();
  const screen = createScreenObserverMemory();
  const turns: string[] = [];
  const seenBeforeKeys: string[] = [];
  let buffer = options.draft ?? "";
  let view: EntryView = "clear";
  let pastes = 0;
  const draw = (): void => {
    const frame = [" ▐▛███▜▌ Claude Code v2.1.328", "", ...drawnBox(buffer), " ⏸ plan mode on"];
    screen.show(
      seat,
      readInputLine(`${frame.join("\n")}\n`, { readCells: () => cellsOf(frame), box: CLAUDE_BOX }),
    );
  };
  keyboard.addSeat(seat);
  draw();
  keyboard.onKeys((_target: SeatName, keys: string): void => {
    const shown = screen.readInputLine(seat);
    if (shown.ok) {
      seenBeforeKeys.push(shown.value);
    }
    if (keys.startsWith(PASTE_START)) {
      pastes += 1;
      let text = keys.slice(PASTE_START.length, -PASTE_END.length);
      if (options.hasShellMode === true && buffer === "" && text.startsWith("!")) {
        text = text.slice(1);
      }
      buffer += pastedAs(text, {
        pasteId: pastes,
        foldNewlines: options.foldNewlines ?? FOLD_NEWLINES,
      });
    } else if (keys === ENTER && buffer.length > 0 && options.isEnterIgnored !== true) {
      turns.push(buffer);
      buffer = "";
    } else if (keys.startsWith(DEL)) {
      buffer = erased(buffer, keys.length);
    }
    draw();
    options.afterKeys?.(keys);
  });
  const service = createTurnEntryService({
    keyboard,
    screen: turnScreenOf(screen, () => view),
    clock,
    limits,
  });
  return {
    clock,
    keyboard,
    screen,
    service,
    turns,
    box: () => buffer,
    setView: (next: EntryView): void => {
      view = next;
    },
    seenBeforeKeys,
  };
}
