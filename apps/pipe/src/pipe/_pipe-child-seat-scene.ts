import type { Result } from "@seatd/protocol/protocol-result";
import type { ObservedExit } from "@seatd/protocol/verb-kill-episode";
import type { SeatRow } from "@seatd/protocol/verb-results-roster";
import { makeRow, parseEmittedFrames, stopTaskLine } from "./_pipe-child-seat-fixtures.ts";
import { isPlainRecord } from "./pipe-child-seats.policy.ts";
import { type ChildSeatClient, createChildSeatWatcher } from "./pipe-child-seats.service.ts";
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
  /** The launcher's line to the daemon: whether it is up, and whether it is gone for good. */
  readonly line: { isUp: boolean; isDone: boolean };
  readonly watcher: ReturnType<typeof createChildSeatWatcher>;
  /** Asks to stop the task, and resolves once Desktop has its answer. The daemon's own comes with `answer`. */
  stop(): Promise<void>;
  /** The daemon answers the Stop. */
  answer(delivery: Delivery): void;
  frames(): readonly Record<string, unknown>[];
}

function scene(delivery?: Delivery): Scene {
  const rows: { current: readonly SeatRow[] } = { current: [live] };
  const line: Scene["line"] = { isUp: true, isDone: false };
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
      get isDone(): boolean {
        return line.isDone;
      },
      client: (): ChildSeatClient | undefined => {
        if (!line.isUp) {
          return undefined;
        }
        return {
          listSeats: () => Promise.resolve(rows.current),
          killEpisode: () => daemon.promise,
        };
      },
    },
    stdout,
    pollMs: LONG_POLL_MS,
  });
  return {
    rows,
    line,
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

/** What Desktop was told of its Stop: one word for each answer. */
function answersOf(frames: readonly Record<string, unknown>[]): readonly unknown[] {
  return frames.flatMap(({ type, response }) => {
    if (type === "control_response" && isPlainRecord(response)) {
      return [response.subtype];
    }
    return [];
  });
}

function drawerOf(frames: readonly Record<string, unknown>[]): unknown {
  return frames.findLast((frame) => frame.subtype === "background_tasks_changed")?.tasks;
}

const UNREPORTED = "Seat no longer listed as running; its exit status was not reported";

export type { Delivery, Scene };
export { answersOf, drawerOf, ENDED_BY_SIGKILL, exitedWith, notifications, scene, TASK, UNREPORTED };
