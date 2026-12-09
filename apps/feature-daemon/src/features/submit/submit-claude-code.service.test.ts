import { describe, expect, test } from "bun:test";
import type { InputBox } from "#kernel/input-box.ts";
import { createManualClock } from "#kernel/manual-clock.memory.ts";
import { createSeatInputGate } from "#kernel/seat-input-gate.ts";
import type { SeatName } from "#kernel/seat-name.ts";
import { ENTER, limits, PASTE_END, PASTE_START, type Rig, START_MS, seat, settle } from "./_submit-world.ts";
import { readInputLine } from "./input-line.policy.ts";
import { createScreenObserverMemory } from "./screen-observer.memory.ts";
import { createSeatKeyboardMemory } from "./seat-keyboard.memory.ts";
import { createSubmitService } from "./submit.service.ts";
import type { InputCells } from "./submit.types.ts";

const BOX_WIDTH = 80;
/** The most rows the box draws: Claude Code 2.1.323 at 80 columns, measured November 13, 2026. */
const BOX_ROWS = 7;
const RULE = "─".repeat(BOX_WIDTH);
const BANNER: readonly string[] = [
  "",
  " ▐▛███▛█ Claude Code v2.1.302",
  "▝▜██████▀ Opus 5.5 with high effort · Claude Max",
  " ▝▝ ▝▝ ~/projects/seatd",
];
const STATUS_ROWS: readonly string[] = [
  " ⚠ Transcript saving is off — inherited CLAUDE_CODE_CHILD_SESSION marker · r…",
  " ⏵⏵ bypass permissions on (shift+tab to cycle)",
];

/**
 * A message of 708 characters with no part said twice: more than the box shows at once, and under the
 * length Claude Code folds a paste at.
 */
const LONG_TEXT = `host: ${Array.from({ length: 89 }, (_, at) => `word-${at + 1}`).join(" ")}`;

/** A message of 756 characters that says one line fifty times, so any end of it stands earlier in it too. */
const TIMES_SAID = 50;
const LINES_ALIKE = `host: ${"keep this line ".repeat(TIMES_SAID)}`;

const PLACEHOLDER_ROW = '❯ Try "edit <filepath> to..."';
/** The box a Claude Code seat's profile describes, which the root hands the reader. */
const CLAUDE_CODE_BOX: InputBox = {
  ruleGlyph: "─",
  rulePattern: /^─{3,}(?: .+ ─+)?$/u,
  scrolledRule: /^─{3,} ↑ \d+ more ─+(?: .+ ─+)?$/u,
  prompt: "❯",
  indent: 2,
  placeholder: /^Try ".*"$/u,
};

function drawnRow(text: string, index: number): string {
  if (index === 0) {
    return `❯ ${text}`;
  }
  return ` ${text}`;
}

/** The text's rows, word-wrapped to the box's width. */
function wrappedRows(buffer: string): string[] {
  const rows: string[] = [];
  let row = "";
  for (const word of buffer.split(" ")) {
    if (row.length > 0 && row.length + 1 + word.length > BOX_WIDTH - 2) {
      rows.push(row);
      row = word;
    } else if (row.length === 0) {
      row = word;
    } else {
      row = `${row} ${word}`;
    }
  }
  rows.push(row);
  return rows;
}

/**
 * The box as Claude Code draws it, its top rule and its rows: word-wrapped under the prompt, its
 * placeholder when empty. Text longer than the box holds is drawn scrolled to its end, where the cursor
 * is, and only its last rows show. Claude Code 2.1.323 draws the prompt on the first of them. 2.1.326
 * draws them all indented, under a top rule that counts the rows above them (seen November 16, 2026).
 */
function drawnBox(buffer: string, isScrollCounted: boolean): string[] {
  if (buffer.length === 0) {
    return [RULE, PLACEHOLDER_ROW];
  }
  const rows = wrappedRows(buffer);
  const hidden = rows.length - BOX_ROWS;
  if (isScrollCounted && hidden > 0) {
    const label = `─── ↑ ${hidden} more `;
    return [
      `${label}${"─".repeat(BOX_WIDTH - label.length)}`,
      ...rows.slice(-BOX_ROWS).map((shown) => `  ${shown}`),
    ];
  }
  return [RULE, ...rows.slice(-BOX_ROWS).map(drawnRow)];
}

/**
 * The frame's cells: every glyph at normal intensity, but the empty box's placeholder after the prompt,
 * which Claude Code draws dim. What is typed into the box is never drawn dim.
 */
function cellsOf(rows: readonly string[], isBoxEmpty: boolean): InputCells {
  return rows.map((row) => {
    const isPlaceholder = isBoxEmpty && row === PLACEHOLDER_ROW;
    return Array.from(row, (chars, col) => ({
      chars,
      style: { isDim: isPlaceholder && col >= 2, isInverse: false },
    }));
  });
}

/**
 * A seat drawing Claude Code's screen: its banner, the turns sent so far, the input box between its rules,
 * and the status rows under it. The box starts empty unless the seat is given a draft; a paste lands in it, and
 * Enter sends it up into the turns above, unless the seat is made to ignore Enter. A seat made to cut its pastes
 * takes only that many characters of each.
 */
function claudeRig(
  options: {
    readonly draft?: string;
    readonly isEnterIgnored?: boolean;
    readonly pasteCutAt?: number;
    readonly isScrollCounted?: boolean;
  } = {},
): Rig {
  const clock = createManualClock({ startMs: START_MS });
  const keyboard = createSeatKeyboardMemory();
  const screen = createScreenObserverMemory();
  let buffer = options.draft ?? "";
  const turns: string[] = [];
  const draw = (): void => {
    const frame = [
      ...BANNER,
      ...turns.map((turn) => `> ${turn}`),
      ...drawnBox(buffer, options.isScrollCounted === true),
      RULE,
      ...STATUS_ROWS,
    ];
    screen.show(
      seat,
      readInputLine(`${frame.join("\n")}\n`, {
        readCells: () => cellsOf(frame, buffer.length === 0),
        box: CLAUDE_CODE_BOX,
      }),
    );
  };
  keyboard.addSeat(seat);
  draw();
  keyboard.onKeys((_target: SeatName, keys: string): void => {
    if (keys === ENTER) {
      if (options.isEnterIgnored === true) {
        return;
      }
      turns.push(buffer);
      buffer = "";
    } else if (keys.startsWith(PASTE_START)) {
      buffer += keys.slice(PASTE_START.length, -PASTE_END.length).slice(0, options.pasteCutAt);
    }
    draw();
  });
  const seatInput = createSeatInputGate();
  const service = createSubmitService({ keyboard, screen, clock, limits, seatInput });
  return { clock, keyboard, screen, seatInput, service };
}

describe("submit into a Claude Code screen", () => {
  test("an empty box reads empty through the banner and status rows, so the paste goes in and is submitted", async () => {
    const { clock, keyboard, service } = claudeRig();

    const result = await settle(clock, service.submit(seat, "host: hello"));

    expect<unknown>(result.ok && result.value.outcome).toEqual({ kind: "submitted", attempts: 1 });
    expect(keyboard.sent(seat)).toEqual([`${PASTE_START}host: hello${PASTE_END}`, ENTER]);
  });

  test("a message longer than one row is seen echoed across the rows it wraps onto", async () => {
    const { clock, keyboard, service } = claudeRig();
    const text =
      "host: refactor the screen model so the hash is computed natively and only when rows change, then rerun parity";

    const result = await settle(clock, service.submit(seat, text));

    expect<unknown>(result.ok && result.value.outcome).toEqual({ kind: "submitted", attempts: 1 });
    expect(keyboard.sent(seat)).toEqual([`${PASTE_START}${text}${PASTE_END}`, ENTER]);
  });

  test("text typed in the placeholder's shape is seen echoed and gets its Enter", async () => {
    const { clock, keyboard, service } = claudeRig();
    const text = 'Try "another command"';

    const result = await settle(clock, service.submit(seat, text));

    expect<unknown>(result.ok && result.value.outcome).toEqual({ kind: "submitted", attempts: 1 });
    expect(keyboard.sent(seat)).toEqual([`${PASTE_START}${text}${PASTE_END}`, ENTER]);
  });

  test("text typed in the placeholder's shape that Enter never sent is not taken for an emptied box and gets only one Enter", async () => {
    const { clock, keyboard, service } = claudeRig({ isEnterIgnored: true });
    const text = 'Try "another command"';

    const result = await settle(clock, service.submit(seat, text));

    expect<unknown>(result.ok && result.value.outcome).toEqual({
      kind: "inputNeverCleared",
      attempts: 1,
    });
    expect(keyboard.sent(seat)).toEqual([`${PASTE_START}${text}${PASTE_END}`, ENTER]);
  });
});

describe("a draft in a Claude Code box", () => {
  test("a draft of several lines is left whole: nothing is typed and the box still shows it", async () => {
    const draft = "half a thought about the parity corpus\nand a second line I was still writing";
    const { clock, keyboard, screen, service } = claudeRig({ draft });
    const before = screen.readInputLine(seat);

    const result = await settle(clock, service.submit(seat, "host: hello"));

    expect<unknown>(result.ok && result.value.outcome).toEqual({ kind: "inputNotEmpty", attempts: 0 });
    expect(keyboard.sent(seat)).toEqual([]);
    expect(screen.readInputLine(seat)).toEqual(before);
    expect(before.ok && before.value).toContain("and a second line I was still writing");
  });

  test("a one-word draft is a draft too, and is left alone", async () => {
    const { clock, keyboard, service } = claudeRig({ draft: "Yes" });

    const result = await settle(clock, service.submit(seat, "host: hello"));

    expect<unknown>(result.ok && result.value.outcome).toEqual({ kind: "inputNotEmpty", attempts: 0 });
    expect(keyboard.sent(seat)).toEqual([]);
  });
});

describe("permission dialog safety in a Claude Code screen", () => {
  test("a permission dialog hiding the box never gets a paste or Enter even when the message is 'Yes' or '1'", async () => {
    const clock = createManualClock({ startMs: START_MS });
    const keyboard = createSeatKeyboardMemory();
    const screen = createScreenObserverMemory();
    const dialogFrame = [...BANNER, RULE, " Allow Bash tool?", " ❯ 1. Yes", "   2. No"];
    keyboard.addSeat(seat);
    screen.show(
      seat,
      readInputLine(`${dialogFrame.join("\n")}\n`, {
        readCells: () => cellsOf(dialogFrame, false),
        box: CLAUDE_CODE_BOX,
      }),
    );
    const seatInput = createSeatInputGate();
    const service = createSubmitService({ keyboard, screen, clock, limits, seatInput });

    const yesResult = await settle(clock, service.submit(seat, "Yes"));
    const oneResult = await settle(clock, service.submit(seat, "1"));

    expect<unknown>(yesResult.ok && yesResult.value.outcome).toEqual({
      kind: "inputUnavailable",
      attempts: 0,
    });
    expect<unknown>(oneResult.ok && oneResult.value.outcome).toEqual({
      kind: "inputUnavailable",
      attempts: 0,
    });
    expect(keyboard.sent(seat)).toEqual([]);
  });
});

describe("submit of a message longer than a Claude Code box shows", () => {
  test("a message longer than the box shows is seen echoed by its last rows, and gets its Enter", async () => {
    const { clock, keyboard, service } = claudeRig();

    const result = await settle(clock, service.submit(seat, LONG_TEXT));

    expect<unknown>(result.ok && result.value.outcome).toEqual({ kind: "submitted", attempts: 1 });
    expect(keyboard.sent(seat)).toEqual([`${PASTE_START}${LONG_TEXT}${PASTE_END}`, ENTER]);
  });

  test("a long message of lines alike that the seat cut short gets no Enter, though its rows end the message too", async () => {
    // The seat takes 606 of its 756 characters: the seven rows it shows are an end of the whole message as well.
    const { clock, keyboard, service } = claudeRig({ pasteCutAt: 606 });

    const result = await settle(clock, service.submit(seat, LINES_ALIKE));

    expect<unknown>(result.ok && result.value.outcome).toEqual({ kind: "pasteNotEchoed", attempts: 0 });
    expect(keyboard.sent(seat)).toEqual([`${PASTE_START}${LINES_ALIKE}${PASTE_END}`]);
  });

  test("a long message the seat took only the start of is not seen echoed, so it gets no Enter", async () => {
    const { clock, keyboard, service } = claudeRig({ pasteCutAt: 600 });

    const result = await settle(clock, service.submit(seat, LONG_TEXT));

    expect<unknown>(result.ok && result.value.outcome).toEqual({ kind: "pasteNotEchoed", attempts: 0 });
    expect(keyboard.sent(seat)).toEqual([`${PASTE_START}${LONG_TEXT}${PASTE_END}`]);
  });

  test("a long message Claude Code 2.1.326 draws scrolled under a counted rule is seen echoed by its last rows, and gets its Enter", async () => {
    const { clock, keyboard, service } = claudeRig({ isScrollCounted: true });

    const result = await settle(clock, service.submit(seat, LONG_TEXT));

    expect<unknown>(result.ok && result.value.outcome).toEqual({ kind: "submitted", attempts: 1 });
    expect(keyboard.sent(seat)).toEqual([`${PASTE_START}${LONG_TEXT}${PASTE_END}`, ENTER]);
  });

  test("a long message the seat took only the start of gets no Enter when drawn scrolled under a counted rule", async () => {
    const { clock, keyboard, service } = claudeRig({ isScrollCounted: true, pasteCutAt: 600 });

    const result = await settle(clock, service.submit(seat, LONG_TEXT));

    expect<unknown>(result.ok && result.value.outcome).toEqual({ kind: "pasteNotEchoed", attempts: 0 });
    expect(keyboard.sent(seat)).toEqual([`${PASTE_START}${LONG_TEXT}${PASTE_END}`]);
  });
});
