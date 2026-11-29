import { describe, expect, test } from "bun:test";
import type { JsonValue } from "@seatd/protocol/json-value.types";
import { inSession } from "./_attach-fixture.ts";
import { createFakeTerminal, until } from "./_fake-terminal.ts";
import type { RecordedResize, StandInDaemon } from "./_stand-in-daemon.ts";
import { WindowSizer } from "./attach-window.service.ts";
import { CANONICAL_TIER } from "./seat-size.policy.ts";

/**
 * How the seat's size follows the operator's window: the attach against the real client over a real unix
 * socket, with the daemon and the operator's terminal as the two stand-in edges (`_attach-fixture.ts`).
 */

/** The window every fake terminal starts as, so the first resize the daemon sees. */
const VIEWPORT_START: RecordedResize = { cols: 80, rows: 24, isViewport: true };
const RAW_START: RecordedResize = { cols: 80, rows: 24, isViewport: false };

/** One row short: what `--raw` sets before it sets the window's size again, to make the seat repaint. */
const RAW_ONE_ROW_SHORT: RecordedResize = { cols: 80, rows: 23, isViewport: false };

/** A window the operator drags to, past a repaint's first round trip. */
const DRAGGED_WINDOW = { cols: 120, rows: 40 };

/** The daemon refuses a resize to this many columns, and takes every other. */
const REFUSED_COLUMNS = 100;

test(
  "a late dimension query cannot send an older viewport after a newer local resize",
  inSession(async (attach) => {
    const { client, daemon, tty, ending } = await attach();
    const older = Promise.withResolvers<{ cols: number; rows: number }>();
    tty.getDimensions = (): Promise<{ cols: number; rows: number }> => older.promise;
    tty.resize({ cols: 40, rows: 24 });
    tty.getDimensions = (): Promise<{ cols: number; rows: number }> =>
      Promise.resolve({ cols: 60, rows: 24 });
    tty.resize({ cols: 60, rows: 24 });
    await until(() => daemon.resizes.length === 2, "the newest dimension query");
    older.resolve({ cols: 40, rows: 24 });
    await client.readScreen("agent-1");
    expect(daemon.resizes).toEqual([VIEWPORT_START, { cols: 60, rows: 24, isViewport: true }]);
    daemon.exit();
    await ending;
  }),
);

test(
  "a raw repaint restores the full height even before its already-fitted initial window was followed",
  inSession(async (attach) => {
    const { client, daemon, tty, ending } = await attach({ isViewport: false });
    const window = new WindowSizer({
      seat: "agent-1",
      client,
      tty,
      isViewport: false,
      tier: CANONICAL_TIER,
      initialSize: { cols: 80, rows: 24 },
      isEnded: () => false,
      invalidateViewport: () => 0,
    });
    await window.repaintByResizeWiggle();
    expect(daemon.resizes.slice(-2)).toEqual([RAW_ONE_ROW_SHORT, RAW_START]);
    daemon.exit();
    await ending;
  }),
);

function refuseNarrowWindow(resize: RecordedResize): JsonValue {
  if (resize.cols === REFUSED_COLUMNS) {
    return { ok: false, error: "UNKNOWN_SEAT", reason: "no such seat" };
  }
  return { ok: true, result: {} };
}

describe("a viewport window past the bounds", () => {
  test(
    "a viewport window past the viewport's bounds moves the crop as far as it may go, and says so once",
    inSession(async (attach) => {
      const { daemon, tty, ending, reports } = await attach({ isViewport: true });
      const expected: RecordedResize[] = [
        VIEWPORT_START,
        { cols: 500, rows: 60, isViewport: true },
        { cols: 450, rows: 200, isViewport: true },
      ];
      await until(() => daemon.resizes.length === 1, "the initial resize");
      tty.resize({ cols: 600, rows: 60 });
      await until(() => daemon.resizes.length === 2, "the first resize");
      tty.resize({ cols: 450, rows: 250 });
      await until(() => daemon.resizes.length === expected.length, "the second resize");
      expect(daemon.resizes).toEqual(expected);
      expect(reports).toEqual([
        "attach: the window is 600x60, and a viewport is 2x1 to 500x200 with at most 100,000 cells, so the seat is drawn at 500x60",
      ]);
      daemon.exit();
      expect(await ending).toEqual({ cause: "seat-exited" });
    }),
  );

  test(
    "a window narrower than a viewport may be is still a crop, at the narrowest one",
    inSession(async (attach) => {
      const tty = createFakeTerminal({ size: { cols: 1, rows: 24 } });
      const { daemon, ending, reports } = await attach({ isViewport: true, tty });
      await until(() => daemon.resizes.length === 1, "the initial resize");
      expect(daemon.resizes).toEqual([{ cols: 2, rows: 24, isViewport: true }]);
      expect(reports).toHaveLength(1);
      daemon.exit();
      expect(await ending).toEqual({ cause: "seat-exited" });
    }),
  );
});

describe("a window under --raw and a refused resize", () => {
  test(
    "a --raw window past the seat's grid's bounds sizes the seat as far as it may go",
    inSession(async (attach) => {
      const { daemon, tty, ending } = await attach({ isViewport: false });
      await until(() => daemon.resizes.length === 1, "the initial resize");
      tty.resize({ cols: 1200, rows: 60 });
      await until(() => daemon.resizes.length === 2, "the resize");
      expect(daemon.resizes[1]).toEqual({ cols: 1000, rows: 60, isViewport: false });
      daemon.exit();
      expect(await ending).toEqual({ cause: "seat-exited" });
    }),
  );

  test(
    "a refused resize is said once for each run of refusals, and the attach goes on",
    inSession(async (attach) => {
      const { daemon, tty, ending, reports } = await attach({ daemon: { answerResize: refuseNarrowWindow } });
      await until(() => daemon.resizes.length === 1, "the initial resize");
      for (const size of [
        { cols: 100, rows: 30 },
        { cols: 100, rows: 31 },
        { cols: 90, rows: 30 },
        { cols: 100, rows: 32 },
      ]) {
        const before = daemon.resizes.length;
        tty.resize(size);
        await until(() => daemon.resizes.length === before + 1, "the resize");
      }
      await until(() => reports.length === 2, "the refusals");
      expect(reports).toEqual([
        "attach: the daemon refused to resize the seat to 100x30: UNKNOWN_SEAT: no such seat",
        "attach: the daemon refused to resize the seat to 100x32: UNKNOWN_SEAT: no such seat",
      ]);
      daemon.exit();
      expect(await ending).toEqual({ cause: "seat-exited" });
    }),
  );
});

describe("dropped output", () => {
  test(
    "on --raw the seat is resized one row short and back, and the operator is told once",
    inSession(async (attach) => {
      const { daemon, ending, reports } = await attach({ isViewport: false });
      const afterFirstRepaint = [RAW_START, RAW_ONE_ROW_SHORT, RAW_START];
      const afterSecondRepaint = [...afterFirstRepaint, RAW_ONE_ROW_SHORT, RAW_START];
      await until(() => daemon.resizes.length === 1, "the initial resize");
      daemon.diverged();
      await until(() => daemon.resizes.length === afterFirstRepaint.length, "the first repaint");
      daemon.diverged();
      await until(() => daemon.resizes.length === afterSecondRepaint.length, "the second repaint");
      expect(daemon.resizes).toEqual(afterSecondRepaint);
      expect(reports.filter((line) => line.includes("repaint"))).toHaveLength(1);
      daemon.exit();
      expect(await ending).toEqual({ cause: "seat-exited" });
    }),
  );

  test(
    "on a viewport the daemon repaints, so the seat is not resized and nothing is said",
    inSession(async (attach) => {
      const { daemon, ending, reports } = await attach({ isViewport: true });
      await until(() => daemon.resizes.length === 1, "the initial resize");
      daemon.diverged();
      daemon.output("painted");
      daemon.exit();
      expect(await ending).toEqual({ cause: "seat-exited" });
      expect(daemon.resizes).toEqual([VIEWPORT_START]);
      expect(reports).toEqual([]);
    }),
  );
});

describe("a window resized during a repaint", () => {
  test(
    "on --raw a window resized during the repaint's first round trip is the size the seat ends at",
    inSession(async (attach) => {
      const tty = createFakeTerminal();
      let daemon: StandInDaemon | undefined;
      const attached = await attach({
        isViewport: false,
        tty,
        daemon: {
          answerResize: async (resize: RecordedResize): Promise<JsonValue> => {
            if (resize.rows === RAW_ONE_ROW_SHORT.rows) {
              tty.resize(DRAGGED_WINDOW);
              // The resize that follows the window goes out while this one is still unanswered.
              await until(
                () => daemon?.resizes.some((sent) => sent.cols === DRAGGED_WINDOW.cols) === true,
                "the window's resize",
              );
            }
            return { ok: true, result: {} };
          },
        },
      });
      ({ daemon } = attached);
      const dragged: RecordedResize = { ...DRAGGED_WINDOW, isViewport: false };
      const expected = [RAW_START, RAW_ONE_ROW_SHORT, dragged, dragged];
      await until(() => attached.daemon.resizes.length === 1, "the initial resize");
      attached.daemon.diverged();
      await until(
        () => attached.daemon.resizes.length === expected.length,
        "the repaint and the window's resize",
      );
      expect(attached.daemon.resizes).toEqual(expected);
      attached.daemon.exit();
      expect(await attached.ending).toEqual({ cause: "seat-exited" });
    }),
  );
});
