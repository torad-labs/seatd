import { describe, expect, test } from "bun:test";
import {
  CANONICAL,
  createHarness,
  decoder,
  encoder,
  SYNC_DEADLINE_MS,
  seatNamed,
} from "./_screen-harness.ts";
import type { ScreenReplayStep } from "./screen.types.ts";

/*
 * A checkpoint redraws a seat's screen, and a screen rebuilt from the checkpoint and the output after
 * it is the seat's own screen again (20-terminal-holder.md section 5).
 */

/** Every control sequence here starts with the control sequence introducer. */
const CSI = "\u001b[";
const seat = seatNamed("builder-a");
const CAPTURE_TEST_LINES = 4;
const rebuilt = seatNamed("builder-b");

function output(text: string): ScreenReplayStep {
  return { kind: "output", bytes: encoder.encode(text) };
}

describe("replaying retained state", () => {
  test("holder checkpoints preserve input modes across a daemon screen rebuild", () => {
    const harness = createHarness(seat);
    harness.screens.open(seat, CANONICAL);
    harness.feed(`${CSI}?1;1002;1004;1006;2004h\u001b=${CSI}20h`);
    const checkpoint = harness.screens.checkpoint(seat);
    if (checkpoint === undefined) {
      throw new Error("missing checkpoint");
    }
    harness.screens.restore(rebuilt, {
      size: checkpoint.size,
      steps: [{ kind: "output", bytes: checkpoint.screen }],
    });
    expect(harness.screens.inputModes(rebuilt)).toBe(harness.screens.inputModes(seat));
    expect(harness.sentReplies).toHaveLength(0);
  });

  test("the checkpoint retains plain scrollback across a daemon screen rebuild", () => {
    const harness = createHarness(seat);
    harness.screens.open(seat, { cols: 8, rows: 2 });
    harness.feed("one\r\ntwo\r\nthree\r\nfour");
    const before = harness.screens.capture(seat, CAPTURE_TEST_LINES);
    const checkpoint = harness.screens.checkpoint(seat);
    if (checkpoint === undefined) {
      throw new Error("missing checkpoint");
    }
    harness.screens.restore(rebuilt, {
      size: checkpoint.size,
      steps: [{ kind: "output", bytes: checkpoint.screen }],
    });
    expect(harness.screens.capture(rebuilt, CAPTURE_TEST_LINES)).toEqual(before);
  });

  test("a restored unfinished synchronized update flushes when its deadline expires", () => {
    const harness = createHarness(seat);
    harness.screens.restore(seat, {
      size: CANONICAL,
      steps: [output(`${CSI}?2026h`), output(`held${CSI}6n`)],
    });
    expect(harness.frameOf()).not.toContain("held");
    harness.clock.advance(SYNC_DEADLINE_MS);
    harness.clock.runDeferred();
    expect(harness.frameOf()).toContain("held");
    expect(harness.sentReplies).toHaveLength(1);
    expect(harness.outputs).toHaveLength(0);
  });
});

describe("a checkpoint of a seat's screen", () => {
  test("a screen rebuilt from the checkpoint and the output after it hashes as the seat's own", () => {
    const harness = createHarness(seat);
    harness.screens.open(seat, CANONICAL);
    harness.feed(`first line\r\nsecond${CSI}1;3Hx`);
    const drawing = harness.screens.checkpoint(seat);
    if (drawing === undefined) {
      throw new Error("the open screen gave no checkpoint");
    }
    harness.feed(`${CSI}3;1Hafter the checkpoint`);
    harness.screens.resize(seat, { cols: 30, rows: 5 });
    harness.feed("\r\nresized");

    harness.screens.restore(rebuilt, {
      size: drawing.size,
      steps: [
        { kind: "output", bytes: drawing.screen },
        output(`${CSI}3;1Hafter the checkpoint`),
        { kind: "resize", size: { cols: 30, rows: 5 } },
        output("\r\nresized"),
      ],
    });

    expect(harness.frameOf(rebuilt)).toBe(harness.frameOf(seat));
    expect(harness.hashOf(rebuilt)).toBe(harness.hashOf(seat));
  });

  test("it draws the alternate screen, bracketed paste and a hidden cursor where they stand", () => {
    const harness = createHarness(seat);
    harness.screens.open(seat, CANONICAL);
    harness.feed(`${CSI}?1049h${CSI}?2004h${CSI}?25lmenu${CSI}2;4H`);

    const drawing = harness.screens.checkpoint(seat);

    expect(decoder.decode(drawing?.screen)).toBe(
      `${CSI}?1049h${CSI}?2004h${CSI}1;1H${CSI}0m${CSI}39m${CSI}49mmenu${CSI}0m${CSI}2;4H${CSI}?25l${harness.screens.inputModes(seat)}`,
    );
  });
});

describe("a checkpoint at the screen's edges", () => {
  test("a full last row keeps its last cell", () => {
    const harness = createHarness(seat);
    harness.screens.open(seat, { cols: 4, rows: 2 });
    harness.feed(`${CSI}2;1Habcd`);
    const drawing = harness.screens.checkpoint(seat);
    if (drawing === undefined) {
      throw new Error("the open screen gave no checkpoint");
    }

    harness.screens.restore(rebuilt, {
      size: drawing.size,
      steps: [{ kind: "output", bytes: drawing.screen }],
    });

    expect(harness.frameOf(rebuilt)).toBe("\nabcd\n");
  });

  test("a screen holding a synchronized update gives no checkpoint, since what it holds is not drawn yet", () => {
    const harness = createHarness(seat);
    harness.screens.open(seat, CANONICAL);
    harness.feed(`${CSI}?2026hheld`);

    expect(harness.screens.checkpoint(seat)).toBeUndefined();
  });
});

describe("a screen rebuilt from a replay", () => {
  test("drops the replies to the queries inside it and publishes none of it as output", () => {
    const harness = createHarness(seat);

    harness.screens.restore(seat, { size: CANONICAL, steps: [output(`where am i${CSI}6n`)] });
    harness.clock.runDeferred();

    expect(harness.frameOf()).toBe("where am i\n\n\n\n");
    expect(harness.outputs).toEqual([]);
    expect(harness.sentReplies).toEqual([]);
    expect(harness.hashes).toEqual([{ seat, hash: harness.hashOf() }]);
  });

  test("an open screen rebuilt in place keeps its watchers, which hear the new revision", () => {
    const harness = createHarness(seat);
    harness.screens.open(seat, CANONICAL);
    harness.feed("stale");
    harness.clock.runDeferred();
    const revisions: number[] = [];
    harness.screens.watchRevision(seat, (revision) => revisions.push(revision));

    harness.screens.restore(seat, { size: CANONICAL, steps: [output("fresh")] });
    harness.clock.runDeferred();

    expect(harness.frameOf()).toBe("fresh\n\n\n\n");
    expect(revisions).toEqual([2]);
  });

  test("a replay whose step throws falls back to a clean screen at replay.size without throwing", () => {
    const harness = createHarness(seat);
    const badChunk = new Proxy(encoder.encode("bad"), {
      get: (): never => {
        throw new Error("corrupt replay bytes");
      },
    });

    expect(() =>
      harness.screens.restore(seat, {
        size: { cols: 12, rows: 3 },
        steps: [{ kind: "output", bytes: badChunk }],
      }),
    ).not.toThrow();

    expect(harness.screens.sizeOf(seat)).toEqual({ cols: 12, rows: 3 });
    harness.feed("after");
    expect(harness.frameOf()).toContain("after");
  });
});

describe("a replay that fails after it resized", () => {
  test("a replay that resized and then throws falls back to a clean screen at its last resize's size", () => {
    const harness = createHarness(seat);
    const badChunk = new Proxy(encoder.encode("bad"), {
      get: (): never => {
        throw new Error("corrupt replay bytes");
      },
    });

    harness.screens.restore(seat, {
      size: { cols: 12, rows: 3 },
      steps: [
        { kind: "resize", size: { cols: 20, rows: 5 } },
        { kind: "resize", size: { cols: 16, rows: 4 } },
        { kind: "output", bytes: badChunk },
      ],
    });

    expect(harness.screens.sizeOf(seat)).toEqual({ cols: 16, rows: 4 });
  });
});
