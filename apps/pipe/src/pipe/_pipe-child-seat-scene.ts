import type { Result } from "@seatd/protocol/protocol-result";
import type { ObservedExit } from "@seatd/protocol/verb-kill-episode";
import type { SeatRow } from "@seatd/protocol/verb-results-roster";
import { makeRow, parseEmittedFrames, stopTaskLine } from "./_pipe-child-seat-fixtures.ts";
import { createChildSeatWatcher } from "./pipe-child-seats.service.ts";
import { createStdoutRelay } from "./pipe-stdout-relay.service.ts";

/*
 * One child task in a watcher, for the tests of how it ends: its roster and the daemon's answer to a Stop are the
 * test's to drive, and the frames Desktop would see are the test's to read.
 */

const LONG_POLL_MS = 60_000;
const EPISODE = "seat_61";
const TASK = `seatd:episode:${EPISODE}`;
const decoder = new TextDecoder();

const live = makeRow({ seat: "worker", id: EPISODE, requester: "seat:parent" });
const exitedWith = (overrides: Partial<SeatRow>): SeatRow => ({ ...live, hasExited: true, ...overrides });

type Delivery = Result<ObservedExit | undefined, string>;

const ENDED_BY_SIGKILL: ObservedExit = { exitCode: undefined, signal: 9 };

interface Scene {
  readonly rows: { current: readonly SeatRow[] };
  readonly watcher: ReturnType<typeof createChildSeatWatcher>;
  /** Asks to stop the task, and resolves once Desktop has its answer. The daemon's own comes with `answer`. */
  stop(): Promise<void>;
  /** The daemon answers the Stop. */
  answer(delivery: Delivery): void;
  frames(): readonly Record<string, unknown>[];
}

function scene(delivery?: Delivery): Scene {
  const rows: { current: readonly SeatRow[] } = { current: [live] };
  const emitted: string[] = [];
  const answered = Promise.withResolvers<void>();
  const daemon = Promise.withResolvers<Delivery>();
  if (delivery !== undefined) {
    daemon.resolve(delivery);
  }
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
        killEpisode: () => daemon.promise,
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
    answer: (answer: Delivery): void => daemon.resolve(answer),
    frames: () => parseEmittedFrames(emitted),
  };
}

function notifications(frames: readonly Record<string, unknown>[]): readonly Record<string, unknown>[] {
  return frames.filter((frame) => frame.subtype === "task_notification" && frame.task_id === TASK);
}

function drawerOf(frames: readonly Record<string, unknown>[]): unknown {
  return frames.findLast((frame) => frame.subtype === "background_tasks_changed")?.tasks;
}

const UNREPORTED = "Seat no longer listed as running; its exit status was not reported";

export type { Delivery, Scene };
export { drawerOf, ENDED_BY_SIGKILL, exitedWith, notifications, scene, TASK, UNREPORTED };
