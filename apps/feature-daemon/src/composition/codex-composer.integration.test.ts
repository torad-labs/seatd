import { describe, expect, test } from "bun:test";
import { createRioScreenEngineFactory } from "#adapters/rio-screen/rio-screen.adapter.ts";
import type { HarnessProfile } from "#features/harnesses/harness.types.ts";
import { inputComposerOf } from "#features/harnesses/input-composer.policy.ts";
import { classifyScreen } from "#features/harnesses/screen-state.policy.ts";
import {
  ENTER,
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
import { createManualClock } from "#kernel/manual-clock.memory.ts";
import { createSeatInputGate } from "#kernel/seat-input-gate.ts";
import type { SeatName } from "#kernel/seat-name.ts";
import { harnessCatalogFrom } from "./harness-profile-config.ts";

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

function codexProfile(): HarnessProfile {
  const catalog = harnessCatalogFrom("[]");
  if (!catalog.ok) {
    throw new Error(catalog.error);
  }
  const profile = catalog.value.profileOf("codex");
  if (profile === undefined) {
    throw new Error("the shipped catalog has no codex profile");
  }
  return profile;
}

const profile = codexProfile();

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
  test("a captured empty composer reads empty under the transcript, the turn and the status rows", async () => {
    for (const name of ["initial.ansi", "completed.ansi", "working.ansi"]) {
      expect(readCodex(await capture(name), CAPTURE_COLS)).toBe("");
    }
  });

  test("captured typed text, the placeholder's words typed among them, is input", async () => {
    expect(readCodex(await capture("typed.ansi"), CAPTURE_COLS)).toContain("SYNTHETIC_UNSUBMITTED");
    expect(isInputEmpty(readCodex(await capture("typed-placeholder.ansi"), CAPTURE_COLS))).toBe(false);
  });

  test("a capture whose styling is lost is never read empty", async () => {
    for (const name of ["initial.txt", "completed.txt", "working.txt"]) {
      expect(isInputEmpty(readCodex(await capture(name), CAPTURE_COLS))).toBe(false);
    }
  });

  test("an idle seat's composer reads empty under a status row that opens in capitals", () => {
    const frame = ["› earlier ask", "", "• The last answer.", "", composerRow(""), "", ...STATUS_ROWS].join(
      "\n",
    );
    expect(readCodex(frame)).toBe("");
  });

  test("an empty composer reads empty when the gap after its prompt was erased, not written", () => {
    // Codex 0.170.0 on a daemon's own screen: the row is erased, and the placeholder drawn from its third column.
    const erased = `${BOLD}›${RESET}\u001b[K\u001b[3G${DIM}${PLACEHOLDER}${RESET}`;
    expect(readCodex(["• Done.", "", erased, "", ...STATUS_ROWS].join("\n"))).toBe("");
  });

  test("text typed into the composer is read alone, without the rows around it", () => {
    const frame = ["› earlier ask", "", composerRow("host: hello"), "", ...STATUS_ROWS].join("\n");
    expect(readCodex(frame)).toBe("host: hello");
  });

  test("the placeholder's words drawn at normal intensity are typed text", () => {
    const frame = [composerRow(PLACEHOLDER), "", ...STATUS_ROWS].join("\n");
    expect(readCodex(frame)).toBe(PLACEHOLDER);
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
  test("an empty composer whose shortcuts row is cut off is no prompt and never reads empty", async () => {
    const initial = await capture("initial.ansi");
    expect(classifyScreen(initial, profile.screenState)).toBe("prompt");
    const truncated = withoutShortcutsRow(initial);
    expect(classifyScreen(truncated, profile.screenState)).toBe("unknown");
    expect(readCodex(truncated, CAPTURE_COLS)).toBe(INPUT_UNAVAILABLE);
    expect(readCodex([composerRow(""), "", STATUS_ROWS[0] ?? ""].join("\n"))).toBe(INPUT_UNAVAILABLE);
  });

  test("typed text, which hides the shortcuts row, is read only where its composer ends the frame", () => {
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
  test("typed text is read above the row a busy Codex, or one with warnings, keeps under it", () => {
    for (const row of ["  tab to queue message", `${" ".repeat(CAPTURE_COLS)}⚠ 6 warnings · f2 to view`]) {
      expect(readCodex([composerRow("host: hello"), "", STATUS_ROWS[0] ?? "", row].join("\n"))).toBe(
        "host: hello",
      );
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

/**
 * A seat drawing Codex's screen: the turns sent so far, the composer under them, and the status rows.
 * The composer starts empty unless the seat is given a draft; a paste lands in it, and Enter sends it up
 * into the turns, unless the seat is made to ignore Enter or drop pastes. Every frame is drawn on the real screen engine and read
 * through the shipped profile.
 */
function codexRig(
  options: {
    readonly draft?: string;
    readonly isEnterIgnored?: boolean;
    readonly isPasteDropped?: boolean;
  } = {},
): Rig {
  const clock = createManualClock({ startMs: START_MS });
  const keyboard = createSeatKeyboardMemory();
  const screen = createScreenObserverMemory();
  let buffer = options.draft ?? "";
  const turns: string[] = ["host: hello"];
  const draw = (): void => {
    const history = turns.flatMap((turn) => [`› ${turn}`, "", "• Done.", ""]);
    screen.show(seat, readCodex([...history, composerRow(buffer), "", ...STATUS_ROWS].join("\n")));
  };
  keyboard.addSeat(seat);
  draw();
  keyboard.onKeys((_target: SeatName, keys: string): void => {
    if (keys === ENTER && options.isEnterIgnored !== true) {
      turns.push(buffer);
      buffer = "";
    } else if (keys.startsWith(PASTE_START) && options.isPasteDropped !== true) {
      buffer += keys.slice(PASTE_START.length, -PASTE_END.length);
    }
    draw();
  });
  const seatInput = createSeatInputGate();
  const service = createSubmitService({ keyboard, screen, clock, limits, seatInput });
  return { clock, keyboard, screen, seatInput, service };
}

describe("submit into a Codex screen", () => {
  test("a draft in the composer is left whole: nothing is typed and the composer still shows it", async () => {
    const draft = "half a thought about the campaign";
    const { clock, keyboard, screen, service } = codexRig({ draft });
    const before = screen.readInputLine(seat);

    const result = await settle(clock, service.submit(seat, "host: run the campaign"));

    expect<unknown>(result.ok && result.value.outcome).toEqual({ kind: "inputNotEmpty", attempts: 0 });
    expect(keyboard.sent(seat)).toEqual([]);
    expect(screen.readInputLine(seat)).toEqual(before);
    expect(before.ok && before.value).toContain(draft);
  });

  test("an idle composer reads cleared, so the paste goes in, is seen and is submitted", async () => {
    const { clock, keyboard, service } = codexRig();

    const result = await settle(clock, service.submit(seat, "host: run the campaign"));

    expect<unknown>(result.ok && result.value.outcome).toEqual({ kind: "submitted", attempts: 1 });
    expect(keyboard.sent(seat)).toEqual([`${PASTE_START}host: run the campaign${PASTE_END}`, ENTER]);
  });

  test("a paste the composer never shows gets no Enter, though the same text stands in the transcript", async () => {
    const { clock, keyboard, service } = codexRig({ isPasteDropped: true });

    const result = await settle(clock, service.submit(seat, "host: hello"));

    expect<unknown>(result.ok && result.value.outcome).toEqual({ kind: "pasteNotEchoed", attempts: 0 });
    expect(keyboard.sent(seat)).toEqual([`${PASTE_START}host: hello${PASTE_END}`]);
  });

  test("a composer that keeps the text after Enter is never counted submitted", async () => {
    const { clock, service } = codexRig({ isEnterIgnored: true });

    const result = await settle(clock, service.submit(seat, "host: run the campaign"));

    expect<unknown>(result.ok && result.value.outcome).toEqual({
      kind: "inputNeverCleared",
      attempts: 1,
    });
  });
});
