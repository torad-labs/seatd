import { describe, expect, test } from "bun:test";
import { createManualClock } from "@seatd/host/manual-clock.memory";
import { createRioScreenEngineFactory } from "#adapters/rio-screen/rio-screen.adapter.ts";
import { builtInProfileOf } from "#features/harnesses/configured-profile.policy.ts";
import { inputComposerOf } from "#features/harnesses/input-composer.policy.ts";
import { classifyScreen } from "#features/harnesses/screen-state.policy.ts";
import {
  limits,
  PASTE_END,
  PASTE_START,
  type Rig,
  START_MS,
  seat,
  settle,
} from "#features/submit/_submit-world.ts";
import { INPUT_UNAVAILABLE, isInputEmpty, readInputLine } from "#features/submit/input-line.policy.ts";
import { createScreenObserverMemory } from "#features/submit/screen-observer.memory.ts";
import { createSeatKeyboardMemory } from "#features/submit/seat-keyboard.memory.ts";
import { createSubmitService } from "#features/submit/submit.service.ts";
import { createSeatInputGate } from "#kernel/seat-input-gate.ts";

/** The Codex CLI 0.169.0 captures of November 16, 2026, and the 100 by 36 screen they were drawn on. */
const CORPUS = new URL("../../../../fixtures/screen-state/codex-0.169.0/", import.meta.url);
const CAPTURE_COLS = 100;
/** Wide enough for the campaign seat's status row on one row, as its screen drew it. */
const SEAT_COLS = 160;
const ROWS = 36;
const DIM = "\u001b[2m";
const BOLD = "\u001b[1m";
const RESET = "\u001b[0m";
const PLACEHOLDER = "Ask Codex to do anything";
/** The status rows under an idle Codex composer, as a campaign seat drew them on November 18, 2026. */
const STATUS_ROWS: readonly string[] = [
  "  GPT-6.2-Astra high · ~/Documents/dev/projects/campaign · Optimize campaign coordination · Main [default]",
  "  ← for agents · ? for shortcuts",
];

const ROW_BREAKS = /\s*\n\s*/u;

const factory = createRioScreenEngineFactory({ libraryPath: undefined, scrollback: 0 });

const profile = builtInProfileOf("codex");

/** What submit reads off `text`, drawn on a fresh screen, for a seat running the shipped Codex profile. */
function readCodex(text: string, cols = SEAT_COLS): string {
  using screen = factory.create({ cols, rows: ROWS });
  screen.feed(new TextEncoder().encode(text.replaceAll("\n", "\r\n")));
  return readInputLine(screen.frame(), {
    box: profile.inputBox,
    composer: inputComposerOf(profile),
    readCells: () => screen.cells(),
  });
}

function capture(name: string): Promise<string> {
  return Bun.file(new URL(name, CORPUS)).text();
}

/** The composer row as Codex draws it: a bold prompt, then the dim placeholder or the typed text. */
function composerRow(typed: string): string {
  if (typed.length === 0) {
    return `${BOLD}›${RESET} ${DIM}${PLACEHOLDER}${RESET}`;
  }
  return `${BOLD}›${RESET} ${typed}`;
}

describe("reading a Codex composer through the shipped profile's screen-state rules", () => {
  test("style distinguishes captured empty composers from typed text, even a typed placeholder", async () => {
    for (const state of ["initial", "completed", "working"]) {
      expect(readCodex(await capture(`${state}.ansi`), CAPTURE_COLS), state).toBe("");
      expect(isInputEmpty(readCodex(await capture(`${state}.txt`), CAPTURE_COLS)), state).toBe(false);
    }
    expect(readCodex(await capture("typed.ansi"), CAPTURE_COLS)).toContain("SYNTHETIC_UNSUBMITTED");
    expect(isInputEmpty(readCodex(await capture("typed-placeholder.ansi"), CAPTURE_COLS))).toBe(false);
  });

  test("a placeholder under a capitalized status reads empty only when dim", () => {
    for (const input of ["", PLACEHOLDER]) {
      const frame = ["› earlier ask", "", "• The last answer.", "", composerRow(input), "", ...STATUS_ROWS];
      expect(readCodex(frame.join("\n")), input || "dim").toBe(input);
    }
    // Codex 0.170.0 on a daemon's own screen: the row is erased, and the placeholder drawn from its third column.
    const erased = `${BOLD}›${RESET}\u001b[K\u001b[3G${DIM}${PLACEHOLDER}${RESET}`;
    expect(readCodex(["• Done.", "", erased, "", ...STATUS_ROWS].join("\n"))).toBe("");
  });
});

/** A frame with its shortcuts row cut off, as a frame read before Codex drew its last row. */
function withoutShortcutsRow(frame: string): string {
  return frame
    .split("\n")
    .filter((row) => !row.includes("for shortcuts"))
    .join("\n");
}

describe("a Codex frame that lacks the shortcuts row", () => {
  test("without shortcuts only a typed composer at the end of the frame is available", async () => {
    const initial = await capture("initial.ansi");
    expect(classifyScreen(initial, profile.screenState)).toBe("prompt");
    const truncated = withoutShortcutsRow(initial);
    expect(classifyScreen(truncated, profile.screenState)).toBe("unknown");
    expect(readCodex(truncated, CAPTURE_COLS)).toBe(INPUT_UNAVAILABLE);
    expect(readCodex([composerRow(""), "", STATUS_ROWS[0] ?? ""].join("\n"))).toBe(INPUT_UNAVAILABLE);
    expect(readCodex([composerRow("host: hello"), "", STATUS_ROWS[0] ?? ""].join("\n"))).toBe("host: hello");
    const above = [composerRow("host: hello"), "", STATUS_ROWS[0] ?? "", "", "  Some dialog row"];
    expect(readCodex(above.join("\n"))).toBe(INPUT_UNAVAILABLE);
  });

  test("a menu or a turn in the scrollback is never taken for the composer", () => {
    const menu = ["› earlier ask", "", "• Done.", "", "› 1. Allow", "", "  enter select · esc back"];
    expect(readCodex(menu.join("\n"))).toBe(INPUT_UNAVAILABLE);
    const dialog = [
      "› earlier ask",
      "",
      "  2 files · 14 lines",
      "",
      "  Would you like to run the following command?",
      "",
      "› 1. Yes, proceed (y)",
    ];
    expect(readCodex(dialog.join("\n"))).toBe(INPUT_UNAVAILABLE);
  });
});

describe("text typed into a Codex composer", () => {
  test("recognized footer rows stay outside the typed composer", () => {
    for (const row of [
      STATUS_ROWS[1],
      "  tab to queue message",
      `${" ".repeat(CAPTURE_COLS)}⚠ 6 warnings · f2 to view`,
    ]) {
      const frame = ["› earlier ask", "", composerRow("host: hello"), "", STATUS_ROWS[0], row];
      expect(readCodex(frame.join("\n")), row).toBe("host: hello");
    }
  });

  test("text that wraps, or holds rows and blank rows of its own, is read whole and alone", () => {
    const rows = [`${BOLD}›${RESET} first row`, "  second row", "", "  after a blank row"];
    const frame = [
      "› earlier ask",
      "",
      "• Done.",
      "",
      ...rows,
      "",
      STATUS_ROWS[0] ?? "",
      "  tab to queue message",
    ];
    expect(readCodex(frame.join("\n")).split(ROW_BREAKS)).toEqual([
      "first row",
      "second row",
      "after a blank row",
    ]);
  });

  test("a long paste is recognised by the words Codex folds it into, and typed words are not", () => {
    const folded = readCodex(
      [composerRow("[Pasted Content 1234 chars]"), "", STATUS_ROWS[0] ?? ""].join("\n"),
    );
    expect(profile.screenState?.echoPattern?.test(folded)).toBe(true);
    expect(profile.screenState?.echoPattern?.test("a [Pasted Content 1234 chars]")).toBe(false);
  });
});

/** A Codex seat that drops every paste and draws its one earlier turn and its empty composer again after each key. */
function codexRig(): Rig {
  const clock = createManualClock(START_MS);
  const keyboard = createSeatKeyboardMemory();
  const screen = createScreenObserverMemory();
  const draw = (): void => {
    const rows = ["› host: hello", "", "• Done.", "", composerRow(""), "", ...STATUS_ROWS];
    screen.show(seat, readCodex(rows.join("\n")));
  };
  keyboard.addSeat(seat);
  draw();
  keyboard.onKeys(draw);
  const seatInput = createSeatInputGate();
  const service = createSubmitService({ keyboard, screen, clock, limits, seatInput });
  return { clock, keyboard, screen, seatInput, service };
}

test("a paste the composer never shows gets no Enter, though the same text stands in the transcript", async () => {
  const { clock, keyboard, service } = codexRig();

  const result = await settle(clock, service.submit(seat, "host: hello"));

  expect<unknown>(result.ok && result.value.outcome).toEqual({ kind: "pasteNotEchoed", attempts: 0 });
  expect(keyboard.sent(seat)).toEqual([`${PASTE_START}host: hello${PASTE_END}`]);
});
