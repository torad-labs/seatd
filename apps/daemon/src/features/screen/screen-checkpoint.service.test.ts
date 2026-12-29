import { describe, expect, test } from "bun:test";
import { DEFAULT_CAPTURE_LINES } from "@seatd/protocol/verb-capture";
import { seatNamed } from "#kernel/_seat-names.ts";
import type { SeatName } from "#kernel/seat-name.ts";
import {
  CANONICAL,
  createHarness,
  decoder,
  encoder,
  type Harness,
  SYNC_DEADLINE_MS,
} from "./_screen-harness.ts";
import type { ScreenReplayStep } from "./screen.types.ts";

/*
 * A checkpoint redraws a seat's screen, and a screen rebuilt from the checkpoint and the output after
 * it is the seat's own screen again.
 */

/** Every control sequence here starts with the control sequence introducer. */
const CSI = "\u001b[";
const seat = seatNamed("builder-a");
const CAPTURE_TEST_LINES = 4;
/** Turns on every input mode a checkpoint has to carry. */
const INPUT_MODES = `${CSI}?1;1002;1004;1006;2004h\u001b=${CSI}20h`;
const rebuilt = seatNamed("builder-b");

function output(text: string): ScreenReplayStep {
  return { kind: "output", bytes: encoder.encode(text) };
}

describe("replaying retained state", () => {
  test("checkpoints carry input modes, scrollback and pending parser state across a rebuild", () => {
    const cases = [
      ["input modes", CANONICAL, INPUT_MODES, "", "\n\n\n\n"],
      [
        "scrollback with input modes on",
        { cols: 8, rows: 2 },
        `one\r\ntwo\r\nthree\r\nfour${INPUT_MODES}`,
        "",
        "three\nfour\n",
      ],
      ["last cell", { cols: 4, rows: 2 }, `${CSI}2;1Habcd`, "", "\nabcd\n"],
      ["split escape", { cols: 8, rows: 2 }, `abcd${CSI}`, "2JX", "    X\n\n"],
      ["pending wrap", { cols: 4, rows: 3 }, "abcd", "Z", "abcd\nZ\n\n"],
    ] as const;
    for (const [label, size, before, after, expected] of cases) {
      const harness = createHarness(seat);
      const { screens } = harness;
      screens.open(seat, size);
      harness.feed(before);
      const captured = screens.capture(seat, CAPTURE_TEST_LINES);
      const drawing = screens.checkpoint(seat);
      if (drawing === undefined) {
        throw new Error(`missing checkpoint: ${label}`);
      }
      expect(screens.capture(seat, CAPTURE_TEST_LINES), label).toEqual(captured);
      const steps: ScreenReplayStep[] = [{ kind: "output", bytes: drawing.screen }];
      if (after !== "") {
        harness.feed(after);
        steps.push(output(after));
      }
      screens.restore(rebuilt, { size: drawing.size, steps });
      expect(harness.frameOf(), label).toBe(expected);
      expect(harness.frameOf(rebuilt), label).toBe(expected);
      expect(harness.hashOf(rebuilt), label).toBe(harness.hashOf());
      expect(screens.capture(rebuilt, CAPTURE_TEST_LINES), label).toEqual(
        screens.capture(seat, CAPTURE_TEST_LINES),
      );
      expect(screens.inputModes(rebuilt), label).toBe(screens.inputModes(seat));
      expect(harness.sentReplies, label).toEqual([]);
    }
  });

  test("a restored unfinished synchronized update flushes when its deadline expires", () => {
    const harness = createHarness(seat);
    harness.screens.restore(seat, {
      size: CANONICAL,
      steps: [output(`${CSI}?2026h`), output(`held${CSI}6n`)],
    });
    expect(harness.frameOf()).not.toContain("held");
    expect(harness.screens.checkpoint(seat)).toBeUndefined();
    harness.clock.advance(SYNC_DEADLINE_MS);
    harness.clock.runDeferred();
    expect(harness.frameOf()).toContain("held");
    expect(harness.sentReplies).toEqual([{ seat, bytes: encoder.encode(`${CSI}1;5R`) }]);
    expect(harness.screens.checkpoint(seat)).toBeDefined();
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
      `${CSI}?1049h${CSI}1;1H${CSI}0m${CSI}39m${CSI}49mmenu${CSI}0m${CSI}2;4H${CSI}?25l${harness.screens.inputModes(seat)}`,
    );
  });
});

describe("a screen rebuilt from a replay", () => {
  test("a silent replay drops query replies but publishes the new frame to existing watchers", () => {
    const harness = createHarness(seat);

    harness.screens.restore(seat, { size: CANONICAL, steps: [output(`where am i${CSI}6n`)] });
    harness.clock.runDeferred();

    expect(harness.frameOf()).toBe("where am i\n\n\n\n");
    expect(harness.outputs).toEqual([]);
    expect(harness.sentReplies).toEqual([]);
    expect(harness.hashes).toEqual([{ seat, hash: harness.hashOf() }]);
    const revisions: number[] = [];
    harness.screens.watchRevision(seat, (revision) => revisions.push(revision));

    harness.screens.restore(seat, { size: CANONICAL, steps: [output(`fresh${CSI}6n`)] });
    harness.clock.runDeferred();

    expect(harness.frameOf()).toBe("fresh\n\n\n\n");
    expect(revisions).toEqual([2]);
    expect(harness.sentReplies).toEqual([]);
    expect(harness.outputs).toEqual([]);
  });

  test("corrupt replays reset each seat to its own last valid size and discard partial output", () => {
    const harness = createHarness(seat);
    const badChunk = new Proxy(encoder.encode("bad"), {
      get: (): never => {
        throw new Error("corrupt replay bytes");
      },
    });

    expect(() =>
      harness.screens.restore(seat, {
        size: { cols: 12, rows: 3 },
        steps: [output("discard"), { kind: "output", bytes: badChunk }],
      }),
    ).not.toThrow();

    expect(harness.screens.sizeOf(seat)).toEqual({ cols: 12, rows: 3 });
    expect(harness.frameOf()).toBe("\n\n\n");
    harness.feed("after");

    harness.screens.restore(rebuilt, {
      size: { cols: 12, rows: 3 },
      steps: [
        { kind: "resize", size: { cols: 20, rows: 5 } },
        { kind: "resize", size: { cols: 16, rows: 4 } },
        output("discard"),
        { kind: "output", bytes: badChunk },
      ],
    });

    expect(harness.screens.sizeOf(rebuilt)).toEqual({ cols: 16, rows: 4 });
    expect(harness.frameOf(rebuilt)).toBe("\n\n\n\n");
    expect(harness.frameOf()).toBe("after\n\n\n");
    harness.screens.feed(rebuilt, encoder.encode("after too"));
    expect(harness.frameOf(rebuilt)).toBe("after too\n\n\n\n");
  });
});

function captureOf(harness: Harness, target: SeatName): ReturnType<Harness["screens"]["capture"]> {
  return harness.screens.capture(target, DEFAULT_CAPTURE_LINES);
}

describe("a screen that lost output", () => {
  test("only a gap in this run or a cut replay blocks checkpoints, until a whole replay", () => {
    const harness = createHarness(seat);
    harness.screens.markTruncated(seat);
    harness.screens.open(seat, CANONICAL);
    harness.feed("kept");
    expect(captureOf(harness, seat)).toEqual({
      ok: true,
      value: { text: "kept\n\n\n\n", isTruncated: false },
    });
    expect(harness.screens.checkpoint(seat)).toBeDefined();
    harness.screens.markTruncated(seat);

    expect(captureOf(harness, seat)).toEqual({
      ok: true,
      value: { text: "kept\n\n\n\n", isTruncated: true },
    });
    expect(harness.screens.checkpoint(seat)).toBeUndefined();

    for (const cut of [seat, rebuilt]) {
      harness.screens.restore(cut, { size: CANONICAL, steps: [output("tail")], isTruncated: true });
      expect(harness.frameOf(cut), cut).toBe("tail\n\n\n\n");
      expect(captureOf(harness, cut), cut).toMatchObject({ ok: true, value: { isTruncated: true } });
      expect(harness.screens.checkpoint(cut), cut).toBeUndefined();
    }

    harness.screens.restore(seat, { size: CANONICAL, steps: [output("whole")] });

    expect(captureOf(harness, seat)).toMatchObject({ ok: true, value: { isTruncated: false } });
    expect(harness.screens.checkpoint(seat)).toBeDefined();
  });

  test("a reset screen reads incomplete with the output that follows it, until a whole replay", () => {
    const harness = createHarness(seat);
    harness.screens.open(seat, CANONICAL);
    harness.feed("lost");
    expect(harness.screens.isIncomplete(seat)).toBe(false);

    harness.screens.reset(seat);

    expect(harness.screens.isIncomplete(seat)).toBe(true);
    harness.feed("after");
    expect(captureOf(harness, seat)).toEqual({
      ok: true,
      value: { text: "after\n\n\n\n", isTruncated: true },
    });
    expect(harness.screens.checkpoint(seat)).toBeUndefined();

    harness.screens.restore(seat, { size: CANONICAL, steps: [output("tail")], isTruncated: true });
    expect(harness.screens.isIncomplete(seat)).toBe(true);

    harness.screens.restore(seat, { size: CANONICAL, steps: [output("lost after")] });
    expect(harness.screens.isIncomplete(seat)).toBe(false);
    expect(harness.screens.checkpoint(seat)).toBeDefined();
  });
});
