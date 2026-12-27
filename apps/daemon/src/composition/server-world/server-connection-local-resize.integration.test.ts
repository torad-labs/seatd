import { expect, test } from "bun:test";
import type { JsonValue } from "@seatd/protocol/json-value.types";
import { inSession } from "../../../../cli/src/session/_attach-fixture.ts";
import { until } from "../../../../cli/src/session/_fake-terminal.ts";
import {
  bytesOfWrite,
  type RecordedResize,
  type StandInDaemon,
} from "../../../../cli/src/session/_stand-in-daemon.ts";
import { CANONICAL_TARGET, mouseAt, NativeResizeReceiver } from "./_local-resize-cli.ts";

const ORIGINAL = { cols: 80, rows: 24 };
const NARROW = { cols: 40, rows: 24 };
const WIDER = { cols: 60, rows: 24 };
const ACCEPTED: JsonValue = { ok: true, result: {} };
const REFUSED: JsonValue = { ok: false, error: "UNKNOWN_SEAT", reason: "resize refused" };
const SEAT = "agent-1";
const OVERLAPPING_RESIZE_COUNT = 3;
const RETRIED_RESIZE_COUNT = 4;
const OVERSIZED = { cols: 600, rows: 250 };
const CLAMPED = { cols: 500, rows: 200 };
const LARGE_CANONICAL = { cols: 800, rows: 400 };

function inputOf(daemon: StandInDaemon): string {
  return daemon.writes.map((write) => new TextDecoder().decode(bytesOfWrite(write))).join("");
}

test(
  "a native terminal larger than the viewport tier cannot turn clicks outside its painted rectangle into canonical targets",
  inSession(async (attach) => {
    const canonicalEdge = { col: OVERSIZED.cols, row: OVERSIZED.rows };
    using receiver = new NativeResizeReceiver({
      canonical: LARGE_CANONICAL,
      physical: OVERSIZED,
      cursor: canonicalEdge,
    });
    const attached = await attach({ tty: receiver.tty });
    expect(attached.daemon.resizes[0]).toMatchObject(CLAMPED);
    expect(receiver.paint(CLAMPED).viewportInput).toEqual({ col: 100, row: 50, mouseEncoding: "sgr" });
    receiver.queuePaint(attached, CLAMPED);
    await receiver.painted();
    receiver.tty.type(
      `${mouseAt({ col: CLAMPED.cols + 1, row: 1 })}x${mouseAt({ col: 1, row: CLAMPED.rows + 1 })}y${mouseAt({ col: 0, row: 1 })}z${mouseAt({ col: CLAMPED.cols, row: CLAMPED.rows })}`,
    );
    const expected = `xyz${mouseAt(canonicalEdge)}`;
    await until(
      () => inputOf(attached.daemon).endsWith(mouseAt(canonicalEdge)),
      "the painted rectangle's valid edge click",
    );
    expect(inputOf(attached.daemon)).toBe(expected);
    attached.daemon.exit();
    await attached.ending;
  }),
);

test(
  "native local reflow invalidates immediately, and an older undrained paint cannot restore its mouse coordinates",
  inSession(async (attach) => {
    using receiver = new NativeResizeReceiver();
    const resize = Promise.withResolvers<JsonValue>();
    const attached = await attach({
      tty: receiver.tty,
      daemon: {
        answerResize: (grid: RecordedResize): JsonValue | Promise<JsonValue> => {
          if (grid.cols === NARROW.cols) {
            return resize.promise;
          }
          return ACCEPTED;
        },
      },
    });
    receiver.queuePaint(attached, ORIGINAL);
    await receiver.painted();
    expect(receiver.target()).toEqual(CANONICAL_TARGET);
    const before = receiver.tty.written.length;
    receiver.tty.delayOutput();
    receiver.queuePaint(attached, ORIGINAL);
    await until(() => receiver.tty.written.length > before, "the older paint awaiting receipt");
    receiver.resize(NARROW);
    const displaced = receiver.target();
    expect(displaced).toEqual({ col: 21, row: 2 });
    receiver.tty.type(`${mouseAt(displaced ?? CANONICAL_TARGET)}x`);
    await until(() => inputOf(attached.daemon) === "x", "ordinary keys during local resize latency");
    await until(() => attached.daemon.resizes.length === 2, "the delayed native resize");
    resize.resolve(ACCEPTED);
    receiver.tty.completeOutput();
    await receiver.painted();
    await attached.client.readScreen(SEAT);
    receiver.tty.type(`${mouseAt({ col: 21, row: 2 })}y`);
    await until(() => inputOf(attached.daemon) === "xy", "keys after the older paint completed");
    receiver.tty.delayOutput();
    receiver.queuePaint(attached, NARROW);
    await until(() => receiver.tty.written.length > before + 2, "the new paint awaiting receipt");
    receiver.tty.type(`${mouseAt({ col: 21, row: 1 })}z`);
    await until(() => inputOf(attached.daemon) === "xyz", "keys during the new paint receipt delay");
    receiver.tty.completeOutput();
    await receiver.painted();
    expect(receiver.target()).toEqual({ col: 21, row: 1 });
    receiver.tty.type(mouseAt(receiver.target() ?? CANONICAL_TARGET));
    await until(
      () => inputOf(attached.daemon).endsWith(mouseAt(CANONICAL_TARGET)),
      "the completed native target",
    );
    expect(inputOf(attached.daemon)).toBe(`xyz${mouseAt(CANONICAL_TARGET)}`);
    attached.daemon.exit();
    expect(await attached.ending).toEqual({ cause: "seat-exited" });
  }),
);

test(
  "overlapping native resizes and a refused latest grid stay invalid until a successful retry's paint drains",
  inSession(async (attach) => {
    using receiver = new NativeResizeReceiver();
    const narrow = Promise.withResolvers<JsonValue>();
    const wider = Promise.withResolvers<JsonValue>();
    let widerAttempts = 0;
    const attached = await attach({
      tty: receiver.tty,
      daemon: {
        answerResize: (grid: RecordedResize): JsonValue | Promise<JsonValue> => {
          if (grid.cols === NARROW.cols) {
            return narrow.promise;
          }
          if (grid.cols === WIDER.cols) {
            widerAttempts += 1;
            if (widerAttempts === 1) {
              return wider.promise;
            }
          }
          return ACCEPTED;
        },
      },
    });
    receiver.queuePaint(attached, ORIGINAL);
    await receiver.painted();
    receiver.resize(NARROW);
    await until(() => attached.daemon.resizes.length === 2, "the intermediate resize");
    receiver.resize(WIDER);
    await until(() => attached.daemon.resizes.length === OVERLAPPING_RESIZE_COUNT, "the latest resize");
    narrow.resolve(ACCEPTED);
    wider.resolve(REFUSED);
    await attached.client.readScreen(SEAT);
    receiver.queuePaint(attached, NARROW);
    await receiver.painted();
    receiver.tty.type(`${mouseAt({ col: 21, row: 1 })}live`);
    await until(() => inputOf(attached.daemon) === "live", "keys after the refused latest resize");
    expect(receiver.tty.notices.join(" ")).toContain("resize refused");
    receiver.resize(WIDER);
    await until(() => attached.daemon.resizes.length === RETRIED_RESIZE_COUNT, "the successful resize retry");
    await attached.client.readScreen(SEAT);
    receiver.queuePaint(attached, WIDER);
    await receiver.painted();
    expect(receiver.target()).toEqual({ col: 41, row: 1 });
    receiver.tty.type(mouseAt(receiver.target() ?? CANONICAL_TARGET));
    await until(
      () => inputOf(attached.daemon).endsWith(mouseAt(CANONICAL_TARGET)),
      "the retried native target",
    );
    expect(inputOf(attached.daemon)).toBe(`live${mouseAt(CANONICAL_TARGET)}`);
    attached.daemon.exit();
    await attached.ending;
  }),
);
