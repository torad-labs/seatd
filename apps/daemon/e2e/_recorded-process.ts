import type { SeatSignal } from "#features/seats/seat.types.ts";
import type { WriteOutcome } from "#features/seats/seat-input.types.ts";
import type {
  ProcessSpec,
  SeatLauncher,
  SeatProcess,
  WriteOrigin,
} from "#features/seats/seat-launcher.port.ts";
import type { GridSize } from "#kernel/grid-size.ts";
import { ok } from "#kernel/result.ts";

/** The seat's list in a map of lists, made when the seat has none yet. */
function listFor<T>(lists: Map<string, T[]>, seat: string): T[] {
  const existing = lists.get(seat);
  if (existing !== undefined) {
    return existing;
  }
  const created: T[] = [];
  lists.set(seat, created);
  return created;
}

/** Where a write is recorded: input typed for the seat, or the screen's answer to the program. */
function writtenListFor(sink: RecordingSink, seat: string, origin: WriteOrigin): string[] {
  if (origin === "caller") {
    return sink.typedInto(seat);
  }
  return sink.repliesTo(seat);
}

/** The seat's name in its start's environment, which a start without one still gets. */
function seatNameOf(spec: ProcessSpec): string {
  const named: string | undefined = spec.env.TORAD_SEAT;
  return named ?? "unnamed";
}

/** The process, with a recorder around what a caller does to it: each write, resize and signal is kept, then passed on. */
function recordProcess(sink: RecordingSink, seat: string, process: SeatProcess): SeatProcess {
  const decoder = new TextDecoder();
  return {
    pid: process.pid,
    exited: process.exited,
    write: (bytes: Uint8Array, origin: WriteOrigin): WriteOutcome => {
      writtenListFor(sink, seat, origin).push(decoder.decode(bytes));
      return process.write(bytes, origin);
    },
    resize: (size: GridSize): void => {
      sink.resizesOf(seat).push({ cols: size.cols, rows: size.rows });
      process.resize(size);
    },
    signal: (signal: SeatSignal): void => {
      sink.signalsTo(seat).push(signal);
      process.signal(signal);
    },
    onData: (listener: (chunk: Uint8Array) => void): void => process.onData(listener),
    [Symbol.dispose]: (): void => process[Symbol.dispose](),
  };
}

/**
 * What the PTY edge saw, per seat: the spec of every start, the text typed into it, the screen's replies to
 * it, the signals sent to it and the sizes its terminal was set to, each in order. Each call answers the
 * seat's own list, made on first use, so a test reads it and the recorder writes to it.
 */
export interface RecordingSink {
  readonly specs: ProcessSpec[];
  /** Text a caller wrote: keys, a submit, the wake turn. A terminal's reply to the program is not typed. */
  typedInto(seat: string): string[];
  /** The screen's answers to queries in the program's own output, such as a cursor-position report. */
  repliesTo(seat: string): string[];
  signalsTo(seat: string): string[];
  resizesOf(seat: string): GridSize[];
}

export function createRecordingSink(): RecordingSink {
  const typed = new Map<string, string[]>();
  const replies = new Map<string, string[]>();
  const signals = new Map<string, string[]>();
  const resizes = new Map<string, GridSize[]>();
  return {
    specs: [],
    typedInto: (seat: string): string[] => listFor(typed, seat),
    repliesTo: (seat: string): string[] => listFor(replies, seat),
    signalsTo: (seat: string): string[] => listFor(signals, seat),
    resizesOf: (seat: string): GridSize[] => listFor(resizes, seat),
  };
}

/** The launcher, with each spec it is asked to start kept and a recorder around each process it starts. */
export function recordSpawns(inner: SeatLauncher, sink: RecordingSink): SeatLauncher {
  return {
    spawn: async (spec: ProcessSpec): ReturnType<SeatLauncher["spawn"]> => {
      const spawned = await inner.spawn(spec);
      if (!spawned.ok) {
        return spawned;
      }
      sink.specs.push(spec);
      return ok<SeatProcess>(recordProcess(sink, seatNameOf(spec), spawned.value));
    },
  };
}
