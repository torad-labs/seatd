// Integration test: a screen rebuilt from a checkpoint, then fed what follows it, is the screen that kept parsing.
// It loads the real libseatd_screen.so through bun:ffi, so build it first with `bun scripts/build-native.ts`.
import { describe, expect, test } from "bun:test";
import { createRioScreenEngineFactory } from "#adapters/rio-screen/rio-screen.adapter.ts";
import { createScreenService, type ScreenService } from "#features/screen/screen.service.ts";
import type { SnapshotRow } from "#features/screen/screen.types.ts";
import type { GridSize } from "#kernel/grid-size.ts";
import { createMemoryLogger } from "#kernel/logger.memory.ts";
import { createManualClock } from "#kernel/manual-clock.memory.ts";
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

describe("a checkpoint cut at every byte of a script rebuilds the screen that kept parsing", () => {
  test("ordinary text", () => {
    expect(divergences({ size: SMALL, script: "hello world\r\nsecond", after: "tail" })).toEqual([]);
  });

  test("a UTF-8 character split between chunks, and a wide one", () => {
    expect(divergences({ size: SMALL, script: "hello \u{1F30E}!", after: "\u{1F30E}x" })).toEqual([]);
    expect(divergences({ size: SMALL, script: "ab漢字cd", after: "e漢" })).toEqual([]);
  });

  test("an escape sequence split anywhere", () => {
    expect(divergences({ size: SMALL, script: `abcd${CSI}2JX${CSI}1;31mred${CSI}0m`, after: "yz" })).toEqual(
      [],
    );
    expect(divergences({ size: SMALL, script: `abcd${CSI}2;3H${CSI}K!`, after: "yz" })).toEqual([]);
    expect(
      divergences({ size: SMALL, script: `a${ESC}]0;a title${ESC}\\b${ESC}]2;t${BEL}c`, after: "yz" }),
    ).toEqual([]);
  });

  test("text that ends exactly at the right margin, then wraps", () => {
    expect(divergences({ size: SMALL, script: "12345678Z", after: "ab" })).toEqual([]);
    expect(divergences({ size: SMALL, script: `${CSI}1;7H漢Y`, after: "ab" })).toEqual([]);
    expect(divergences({ size: SMALL, script: `${CSI}31m12345678${CSI}0m`, after: `${CSI}Kab` })).toEqual([]);
  });

  test("the alternate screen over the primary one, and back", () => {
    expect(
      divergences({
        size: SMALL,
        script: `shell\r\n$ ${CSI}?1049hmenu${CSI}2;2Hitem${CSI}?1049l`,
        after: "back",
      }),
    ).toEqual([]);
    expect(divergences({ size: SMALL, script: `shell${CSI}?1049hmenu`, after: `${CSI}?1049lback` })).toEqual(
      [],
    );
  });
});

describe("a checkpoint cut at every byte of a script keeps what the next bytes act on", () => {
  test("a cursor saved by ESC 7, and restored later", () => {
    expect(divergences({ size: SMALL, script: `abc${ESC}7def${ESC}8X`, after: `${ESC}8Y` })).toEqual([]);
    expect(
      divergences({
        size: SMALL,
        script: `${CSI}1;31mabc${ESC}7${CSI}0m${CSI}3;1Hdef`,
        after: `${ESC}8Y`,
      }),
    ).toEqual([]);
  });

  test("the scroll region, origin mode, insert mode and autowrap off", () => {
    expect(
      divergences({ size: SMALL, script: `${CSI}2;3r${CSI}?6h${CSI}1;1Hab`, after: "\r\n\r\n\r\nzz" }),
    ).toEqual([]);
    expect(divergences({ size: SMALL, script: `${CSI}?7l12345678`, after: "xyz" })).toEqual([]);
    expect(divergences({ size: SMALL, script: `abc${CSI}1;1H${CSI}4hXY`, after: "Z" })).toEqual([]);
  });

  test("a mixed script with the pen, a hidden cursor, bracketed paste and scrollback", () => {
    expect(
      divergences({
        size: SMALL,
        script: `one\r\ntwo\r\nthree\r\n${CSI}1;32mgreen${CSI}?25l${CSI}?2004h${ESC}7four\r\nfive`,
        after: `${ESC}8${CSI}1;1HZ\r\nq!${ESC}8k`,
      }),
    ).toEqual([]);
  });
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

  test("an escape sequence longer than the engine keeps gives none, and its end brings one back", () => {
    const screens = createScreens();
    screens.open(live, SMALL);
    screens.feed(live, encoder.encode(`${ESC}]0;${"t".repeat(LONGER_THAN_KEPT)}`));
    expect(screens.checkpoint(live)).toBeUndefined();
    screens.feed(live, encoder.encode(BEL));
    expect(screens.checkpoint(live)).toBeDefined();
    screens.close(live);
  });

  test("what is carried for an unfinished escape stays bounded however much more output follows it", () => {
    const screens = createScreens();
    screens.open(live, SMALL);
    screens.feed(live, encoder.encode(`${ESC}]0;`));
    const checkpoints: boolean[] = [];
    for (let chunk = 0; chunk < CHUNKS_AFTER_ESCAPE; chunk += 1) {
      screens.feed(live, encoder.encode("x".repeat(CHUNK_BYTES)));
      checkpoints.push(screens.checkpoint(live) !== undefined);
    }
    expect(checkpoints.slice(-1)).toEqual([false]);
    screens.close(live);
  });
});
