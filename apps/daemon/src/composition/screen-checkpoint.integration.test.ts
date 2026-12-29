// Integration test: a screen rebuilt from a checkpoint, then fed what follows it, is the screen that kept parsing.
// It loads the real libseatd_screen.so through bun:ffi, so build it first with `bun scripts/build-native.ts`.
import { describe, expect, test } from "bun:test";
import { createMemoryLogger } from "@seatd/host/logger.memory";
import { createManualClock } from "@seatd/host/manual-clock.memory";
import { createRioScreenEngineFactory } from "#adapters/rio-screen/rio-screen.adapter.ts";
import { createScreenService, type ScreenService } from "#features/screen/screen.service.ts";
import type { SnapshotRow } from "#features/screen/screen.types.ts";
import type { GridSize } from "#kernel/grid-size.ts";
import { parseSeatName, type SeatName } from "#kernel/seat-name.ts";

/*
 * Every case parses a script twice: straight through, and cut at a byte, where the screen is checkpointed, rebuilt
 * from that checkpoint in a new engine, and fed the rest. The two must show the same text and the same cells, the
 * same cursor and modes, and must go on matching after more output that acts on what the cut hid: a delayed wrap, a
 * saved cursor, the primary screen under the alternate one, the rest of an escape or of a character.
 */

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const CSI = "\u001b[";
const ESC = "\u001b";
const BEL = "\u0007";
const SMALL: GridSize = { cols: 8, rows: 3 };
const LONGER_THAN_KEPT = 5000;
const CHUNKS_AFTER_ESCAPE = 64;
const CHUNK_BYTES = 1024;

function seatNamed(raw: string): SeatName {
  const parsed = parseSeatName(raw);
  if (!parsed.ok) {
    throw new Error(`bad seat name in test: ${raw}`);
  }
  return parsed.value;
}

const live = seatNamed("live");
const rebuilt = seatNamed("rebuilt");

function createScreens(): ScreenService {
  return createScreenService({
    engines: createRioScreenEngineFactory({ libraryPath: undefined, scrollback: undefined }),
    events: { output: (): void => undefined, hashChanged: (): void => undefined },
    replies: { send: (): void => undefined },
    clock: createManualClock(),
    logger: createMemoryLogger(),
  });
}

/** What a reader of the screen can tell apart, and what the next bytes act on. */
interface Shown {
  readonly frame: string;
  /** A cell never written and one written a space look alike on any display, so they compare alike. */
  readonly cells: readonly (readonly { chars: string; width: number }[])[];
  readonly styles: readonly (readonly string[])[];
  readonly capture: string;
  readonly inputModes: string | undefined;
  /** The checkpoint of the screen says its cursor, modes, pens, saved cursor and wrap in one comparable string. */
  readonly checkpoint: string | undefined;
}

function textOf(chars: string): string {
  if (chars === "") {
    return " ";
  }
  return chars;
}

function looksOf(rows: readonly SnapshotRow[]): Pick<Shown, "cells" | "styles"> {
  return {
    cells: rows.map((row) => row.map((cell) => ({ chars: textOf(cell.chars), width: cell.width }))),
    styles: rows.map((row) => row.map((cell) => JSON.stringify(cell.style))),
  };
}

function checkpointText(screens: ScreenService, seat: SeatName): string | undefined {
  const drawing = screens.checkpoint(seat);
  if (drawing === undefined) {
    return undefined;
  }
  return decoder.decode(drawing.screen);
}

function shown(screens: ScreenService, seat: SeatName): Shown {
  const frame = screens.readFrame(seat);
  const cells = screens.readCells(seat);
  const captured = screens.capture(seat);
  if (!(frame.ok && cells.ok && captured.ok)) {
    throw new Error("the screen is gone");
  }
  return {
    frame: frame.value.frame,
    ...looksOf(cells.value),
    capture: captured.value.text,
    inputModes: screens.inputModes(seat),
    checkpoint: checkpointText(screens, seat),
  };
}

interface Cut {
  readonly size: GridSize;
  readonly script: string;
  readonly cut: number;
  readonly after: string;
}

/**
 * The screen kept parsing the script, and a screen rebuilt at byte `cut` from a checkpoint, fed the rest. Both then
 * take `after`. Undefined when the screen gave no checkpoint at the cut.
 */
function bothAt(setup: Cut): { readonly live: Shown; readonly rebuilt: Shown } | undefined {
  const screens = createScreens();
  const bytes = encoder.encode(setup.script);
  const rest = bytes.slice(setup.cut);
  const after = encoder.encode(setup.after);
  screens.open(live, setup.size);
  try {
    screens.feed(live, bytes.slice(0, setup.cut));
    const drawing = screens.checkpoint(live);
    screens.feed(live, rest);
    screens.feed(live, after);
    if (drawing === undefined) {
      return undefined;
    }
    screens.restore(rebuilt, {
      size: drawing.size,
      steps: [
        { kind: "output", bytes: drawing.screen },
        { kind: "output", bytes: rest },
        { kind: "output", bytes: after },
      ],
    });
    return { live: shown(screens, live), rebuilt: shown(screens, rebuilt) };
  } finally {
    screens.close(live);
    screens.close(rebuilt);
  }
}

interface Script {
  readonly size: GridSize;
  readonly script: string;
  readonly after: string;
}

interface Divergence {
  readonly cut: number;
  readonly live: Shown | undefined;
  readonly rebuilt: Shown | undefined;
}

/** Where a script cut at each byte gives no checkpoint, or a rebuilt screen that differs from the one that kept parsing. */
function divergences(script: Script): Divergence[] {
  const found: Divergence[] = [];
  const { length } = encoder.encode(script.script);
  for (let cut = 0; cut <= length; cut += 1) {
    const both = bothAt({ ...script, cut });
    if (both === undefined) {
      found.push({ cut, live: undefined, rebuilt: undefined });
    } else if (JSON.stringify(both.live) !== JSON.stringify(both.rebuilt)) {
      found.push({ cut, ...both });
    }
  }
  return found;
}

test("a checkpoint at any byte preserves partial characters, escape sequences and pending wraps", () => {
  for (const [script, after] of [
    ["hello world\r\nsecond", "tail"],
    ["hello \u{1F30E}!", "\u{1F30E}x"],
    ["ab漢字cd", "e漢"],
    [`abcd${CSI}2JX${CSI}1;31mred${CSI}0m`, "yz"],
    [`abcd${CSI}2;3H${CSI}K!`, "yz"],
    [`a${ESC}]0;a title${ESC}\\b${ESC}]2;t${BEL}c`, "yz"],
    ["12345678Z", "ab"],
    [`${CSI}1;7H漢Y`, "ab"],
    [`${CSI}31m12345678${CSI}0m`, `${CSI}Kab`],
  ] as const) {
    expect(divergences({ size: SMALL, script, after }), JSON.stringify(script)).toEqual([]);
  }
});

test("subsequent output acts on the same buffers, saved cursor and modes after a cut at any byte", () => {
  for (const [script, after] of [
    [`shell\r\n$ ${CSI}?1049hmenu${CSI}2;2Hitem${CSI}?1049l`, "back"],
    [`shell${CSI}?1049hmenu`, `${CSI}?1049lback`],
    [`abc${ESC}7def${ESC}8X`, `${ESC}8Y`],
    [`${CSI}1;31mabc${ESC}7${CSI}0m${CSI}3;1Hdef`, `${ESC}8Y`],
    [`${CSI}2;3r${CSI}?6h${CSI}1;1Hab`, "\r\n\r\n\r\nzz"],
    [`${CSI}?7l12345678`, "xyz"],
    [`abc${CSI}1;1H${CSI}4hXY`, "Z"],
    [
      `one\r\ntwo\r\nthree\r\n${CSI}1;32mgreen${CSI}?25l${CSI}?2004h${ESC}7four\r\nfive`,
      `${ESC}8${CSI}1;1HZ\r\nq!${ESC}8k`,
    ],
  ] as const) {
    expect(divergences({ size: SMALL, script, after }), JSON.stringify(script)).toEqual([]);
  }
});

describe("a checkpoint that cannot say the parser's state is not drawn", () => {
  test("a screen inside a DCS string gives none, and one between sequences gives one again", () => {
    const screens = createScreens();
    screens.open(live, SMALL);
    screens.feed(live, encoder.encode(`ok${ESC}P1$r`));
    expect(screens.checkpoint(live)).toBeUndefined();
    screens.feed(live, encoder.encode(`${ESC}\\`));
    expect(screens.checkpoint(live)).toBeDefined();
    screens.close(live);
  });

  test("a screen with the line-drawing character set selected, or a custom tab stop, gives none", () => {
    const screens = createScreens();
    screens.open(live, SMALL);
    screens.feed(live, encoder.encode(`${ESC}(0`));
    expect(screens.checkpoint(live)).toBeUndefined();
    screens.feed(live, encoder.encode(`${ESC}(B`));
    expect(screens.checkpoint(live)).toBeDefined();
    screens.feed(live, encoder.encode(`${CSI}1;3H${ESC}H`));
    expect(screens.checkpoint(live)).toBeUndefined();
    screens.close(live);
  });

  test("an oversized unfinished escape keeps suppressing checkpoints until its terminator", () => {
    const screens = createScreens();
    screens.open(live, SMALL);
    screens.feed(live, encoder.encode(`${ESC}]0;${"t".repeat(LONGER_THAN_KEPT)}`));
    expect(screens.checkpoint(live)).toBeUndefined();
    for (let chunk = 0; chunk < CHUNKS_AFTER_ESCAPE; chunk += 1) {
      screens.feed(live, encoder.encode("x".repeat(CHUNK_BYTES)));
      expect(screens.checkpoint(live), `chunk ${chunk}`).toBeUndefined();
    }
    screens.feed(live, encoder.encode(BEL));
    expect(screens.checkpoint(live)).toBeDefined();
    screens.close(live);
  });
});
