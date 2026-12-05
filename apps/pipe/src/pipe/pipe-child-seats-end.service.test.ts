import { expect, test } from "bun:test";
import { err as errOf, ok, type Result } from "@seatd/protocol/protocol-result";
import type { SeatRow } from "@seatd/protocol/verb-results-roster";
import { makeRow, parseEmittedFrames, stopTaskLine } from "./_pipe-child-seat-fixtures.ts";
import { createChildSeatWatcher } from "./pipe-child-seats.service.ts";
import { createStdoutRelay } from "./pipe-stdout-relay.service.ts";

/*
 * How a Desktop child task ends is read from the roster and from what Desktop's Stop is known to have done. A
 * terminal status is claimed only for a confirmed Stop delivery or an exit the roster reports; a seat that is
 * merely gone, or exited without a code or signal, is removed from the task list without one.
 */

const LONG_POLL_MS = 60_000;
const EPISODE = "seat_61";
const TASK = `seatd:episode:${EPISODE}`;
const decoder = new TextDecoder();

const live = makeRow({ seat: "worker", id: EPISODE, requester: "seat:parent" });
const exitedWith = (overrides: Partial<SeatRow>): SeatRow => ({ ...live, hasExited: true, ...overrides });

interface Scene {
  readonly rows: { current: readonly SeatRow[] };
  readonly watcher: ReturnType<typeof createChildSeatWatcher>;
  stop(): Promise<void>;
  frames(): readonly Record<string, unknown>[];
}

function scene(delivery: Result<void, string> = errOf("unexpected Stop request")): Scene {
  const rows: { current: readonly SeatRow[] } = { current: [live] };
  const emitted: string[] = [];
  const answered = Promise.withResolvers<void>();
  const stdout = createStdoutRelay(
    (bytes: Uint8Array): void => {
      const frame = decoder.decode(bytes);
      emitted.push(frame);
      if (frame.includes("control_response")) {
        answered.resolve();
      }
    },
    { initialSessionId: "session" },
  );
  const watcher = createChildSeatWatcher({
    source: {
      parentSeat: "parent",
      isDone: false,
      client: () => ({
        listSeats: () => Promise.resolve(rows.current),
        killEpisode: () => Promise.resolve(delivery),
      }),
    },
    stdout,
    pollMs: LONG_POLL_MS,
  });
  return {
    rows,
    watcher,
    stop: (): Promise<void> => {
      watcher.tryInterceptControl(stopTaskLine("stop", TASK));
      return answered.promise;
    },
    frames: () => parseEmittedFrames(emitted),
  };
}

function notifications(frames: readonly Record<string, unknown>[]): readonly Record<string, unknown>[] {
  return frames.filter((frame) => frame.subtype === "task_notification" && frame.task_id === TASK);
}

test("one failed Stop delivery, then the seat leaves the roster, claims no terminal status", async () => {
  const afterwards = [
    { name: "row gone", after: [] },
    { name: "exit without code or signal", after: [exitedWith({})] },
  ];
  for (const { name, after } of afterwards) {
    const watched = scene(errOf("the scope stop was not delivered"));
    try {
      await watched.watcher.pollOnce();
      await watched.stop();
      watched.rows.current = after;
      await watched.watcher.pollOnce();
      const frames = watched.frames();
      expect({ name, notifications: notifications(frames) }).toEqual({ name, notifications: [] });
      expect(frames.filter((frame) => frame.type === "control_response")).toMatchObject([
        { response: { subtype: "error" } },
      ]);
      expect(frames.findLast((frame) => frame.task_id === TASK)).toMatchObject({
        subtype: "task_progress",
        summary: "Seat no longer listed as running; its exit status was not reported",
      });
      expect(frames.findLast((frame) => frame.subtype === "background_tasks_changed")?.tasks).toEqual([]);
    } finally {
      watched.watcher.stop();
    }
  }
});

test("a confirmed Stop delivery reports stopped, said no more strongly than delivery and removal", async () => {
  const watched = scene(ok(undefined));
  try {
    await watched.watcher.pollOnce();
    await watched.stop();
    watched.rows.current = [exitedWith({ exitCode: 0 })];
    await watched.watcher.pollOnce();
    expect(notifications(watched.frames())).toMatchObject([
      { status: "stopped", summary: "Stop delivered from Desktop; the seat has ended" },
    ]);
  } finally {
    watched.watcher.stop();
  }
});

test("without a Stop, only the roster's own exit evidence gives a terminal status", async () => {
  const cases = [
    { name: "exit 0", after: [exitedWith({ exitCode: 0 })], ended: ["completed"] },
    { name: "exit 3", after: [exitedWith({ exitCode: 3 })], ended: ["failed"] },
    { name: "signal 15", after: [exitedWith({ signal: 15 })], ended: ["stopped"] },
    { name: "no code or signal", after: [exitedWith({})], ended: [] },
    { name: "row gone", after: [], ended: [] },
  ];
  for (const { name, after, ended: expected } of cases) {
    const watched = scene();
    try {
      await watched.watcher.pollOnce();
      watched.rows.current = after;
      await watched.watcher.pollOnce();
      const ended = notifications(watched.frames()).map((frame) => frame.status);
      expect({ name, ended }).toEqual({ name, ended: expected });
      expect(
        watched.frames().findLast((frame) => frame.subtype === "background_tasks_changed")?.tasks,
      ).toEqual([]);
    } finally {
      watched.watcher.stop();
    }
  }
});
