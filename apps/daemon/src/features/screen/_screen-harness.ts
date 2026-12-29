import { createManualClock, type ManualClock } from "@seatd/host/manual-clock.memory";
import type { LogFields } from "#kernel/logger.port.ts";
import { parseSeatName, type SeatName } from "#kernel/seat-name.ts";
import { createScreenService, type ScreenService } from "./screen.service.ts";
import type { ScreenHash } from "./screen.types.ts";
import { createMemoryScreenEngineFactory } from "./screen-engine-factory.memory.ts";

interface RecordedOutput {
  readonly seat: SeatName;
  readonly bytes: Uint8Array;
}

interface RecordedHash {
  readonly seat: SeatName;
  readonly hash: ScreenHash;
}

interface RecordedLine {
  readonly message: string;
  readonly fields: LogFields | undefined;
}

function frameOfSeat(screens: ScreenService, target: SeatName): string {
  const reading = screens.readFrame(target);
  if (!reading.ok) {
    throw new Error("expected a frame");
  }
  return reading.value.frame;
}

function hashOfSeat(screens: ScreenService, target: SeatName): ScreenHash {
  const reading = screens.readFrame(target);
  if (!reading.ok) {
    throw new Error("expected a frame");
  }
  return reading.value.hash;
}

export interface Harness {
  readonly screens: ScreenService;
  readonly clock: ManualClock;
  readonly outputs: RecordedOutput[];
  readonly hashes: RecordedHash[];
  readonly warnings: RecordedLine[];
  readonly errors: RecordedLine[];
  readonly sentReplies: RecordedOutput[];
  /** Feeds text to the harness's seat as one PTY chunk and returns the replies the engine owed. */
  feed(text: string): Uint8Array;
  /** The frame of the harness's seat, or of `target`. */
  frameOf(target?: SeatName): string;
  /** The hash of the harness's seat, or of `target`. */
  hashOf(target?: SeatName): ScreenHash;
}

/** A screen service over the memory engine and a manual clock, recording what it publishes. `seat` is the seat `feed`, `frameOf` and `hashOf` mean by default. */
export function createHarness(seat: SeatName): Harness {
  const outputs: RecordedOutput[] = [];
  const hashes: RecordedHash[] = [];
  const warnings: RecordedLine[] = [];
  const errors: RecordedLine[] = [];
  const sentReplies: RecordedOutput[] = [];
  const clock = createManualClock();
  const screens = createScreenService({
    engines: createMemoryScreenEngineFactory(),
    events: {
      output: (heard: SeatName, bytes: Uint8Array): void => {
        outputs.push({ seat: heard, bytes });
      },
      hashChanged: (changed: SeatName, hash: ScreenHash): void => {
        hashes.push({ seat: changed, hash });
      },
    },
    replies: {
      send: (target: SeatName, bytes: Uint8Array): void => {
        sentReplies.push({ seat: target, bytes });
      },
    },
    clock,
    logger: {
      info: () => undefined,
      warn: (message: string, fields?: LogFields): void => {
        warnings.push({ message, fields });
      },
      error: (message: string, fields?: LogFields): void => {
        errors.push({ message, fields });
      },
    },
  });
  return {
    screens,
    clock,
    outputs,
    hashes,
    warnings,
    errors,
    sentReplies,
    feed: (text: string): Uint8Array => screens.feed(seat, encoder.encode(text)),
    frameOf: (target: SeatName = seat): string => frameOfSeat(screens, target),
    hashOf: (target: SeatName = seat): ScreenHash => hashOfSeat(screens, target),
  };
}

export const CANONICAL = { cols: 20, rows: 4 };
export const decoder = new TextDecoder();
export const encoder = new TextEncoder();

/** The window the memory engine reports for a buffered synchronized update, in ms. */
export const SYNC_DEADLINE_MS = 150;

export function seatNamed(raw: string): SeatName {
  const parsed = parseSeatName(raw);
  if (!parsed.ok) {
    throw new Error(`bad seat name in test: ${raw}`);
  }
  return parsed.value;
}
