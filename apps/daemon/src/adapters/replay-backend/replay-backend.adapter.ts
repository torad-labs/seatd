import type { SeatExit, SeatSignal } from "#features/seats/seat.types.ts";
import type { WriteOutcome } from "#features/seats/seat-input.types.ts";
import type {
  ProcessSpawnFailure,
  ProcessSpec,
  SeatLauncher,
  SeatProcess,
  WriteOrigin,
} from "#features/seats/seat-launcher.port.ts";
import { ok, type Result } from "#kernel/result.ts";
import type { LoadedCast, RecordedMarker } from "./replay-backend.policy.ts";

const encoder = new TextEncoder();

/** What a replay seat adds to a seat process, for the fidelity policies to read. */
interface MarkerReporting {
  reachedMarkers(): readonly string[];
}

/** The seat's exit, settled once: by the recording running out or by a SIGKILL, whichever comes first. */
interface ExitLatch {
  readonly exited: Promise<SeatExit>;
  hasExited(): boolean;
  exit(value: SeatExit): void;
}

function createExitLatch(): ExitLatch {
  let hasExited = false;
  let resolveExit: (exit: SeatExit) => void = () => undefined;
  const exited = new Promise<SeatExit>((resolve) => {
    resolveExit = resolve;
  });
  return {
    exited,
    hasExited: (): boolean => hasExited,
    exit: (value: SeatExit): void => {
      if (!hasExited) {
        hasExited = true;
        resolveExit(value);
      }
    },
  };
}

/** The recording's output events, played one at a time, and the markers reached as they play. */
interface Playback {
  /** Plays the next recorded output event, and ends the seat after the last. */
  emitNext(): void;
  /** Takes the one data listener. */
  onData(next: (chunk: Uint8Array) => void): void;
  reachedMarkers(): string[];
}

function createPlayback(replay: ReplayCast, exit: (value: SeatExit) => void): Playback {
  // Only output events play (`backends/replay/ReplayBackend.kt:112`).
  const outputs = replay.cast.events.filter((event) => event.type === "o");
  let listener: ((chunk: Uint8Array) => void) | undefined;
  let cursor = 0;
  let outputEventCount = 0;
  // The kind of every sidecar marker reached so far, in the order its recorded output count was
  // passed. A kind that repeats is listed each time it is reached, so an exact replay lists the
  // sidecar's whole sequence. The legacy keeps each kind once (`ReplayBackend.kt:125`), so behavioral
  // fidelity failed every faithful replay of a recording that repeats a kind. The fidelity policies
  // in the test helpers read the list off the process through `reachedMarkersOf`.
  const reachedMarkers: string[] = [];
  return {
    emitNext: (): void => {
      const event = outputs[cursor];
      if (event === undefined) {
        exit({ code: 0, signal: undefined });
        return;
      }
      outputEventCount += 1;
      for (const marker of replay.markers) {
        if (marker.outputEventCount === outputEventCount) {
          reachedMarkers.push(marker.marker);
        }
      }
      cursor += 1;
      listener?.(encoder.encode(event.text));
      if (cursor >= outputs.length) {
        exit({ code: 0, signal: undefined });
      }
    },
    onData: (next: (chunk: Uint8Array) => void): void => {
      if (listener !== undefined) {
        throw new Error("a seat process takes exactly one data listener");
      }
      listener = next;
    },
    reachedMarkers: (): string[] => [...reachedMarkers],
  };
}

function createReplayProcess(options: { replay: ReplayCast; pid: number }): SeatProcess & MarkerReporting {
  const { replay, pid } = options;
  const latch = createExitLatch();
  const playback = createPlayback(replay, latch.exit);
  return {
    pid,
    exited: latch.exited,
    // A replay does not let the caller change what the recording shows: a write of the caller's
    // advances playback by exactly one recorded output event (`ReplayBackend.kt:149-159`). A terminal
    // reply answers a query in the recording's own output, so it plays nothing.
    write: (_bytes: Uint8Array, origin: WriteOrigin): WriteOutcome => {
      if (!latch.hasExited() && origin === "caller") {
        playback.emitNext();
      }
      return ok();
    },
    resize: (): void => undefined,
    // SIGKILL ends a replay seat, as the kernel ends any process and as the seat service's kill sends
    // it; the legacy's kill ends the seat too (`backends/replay/ReplayBackendVerbs.kt:17-22`). Any other
    // signal does nothing, as the legacy's signal verb does nothing (`ReplayBackendVerbs.kt:11-14`).
    signal: (signal: SeatSignal): void => {
      if (signal === "SIGKILL") {
        latch.exit({ code: undefined, signal });
      }
    },
    onData: playback.onData,
    reachedMarkers: playback.reachedMarkers,
    [Symbol.dispose]: (): void => undefined,
  };
}

function reportsMarkers(process: SeatProcess): process is SeatProcess & MarkerReporting {
  return "reachedMarkers" in process && typeof process.reachedMarkers === "function";
}

/** A parsed cast and its markers, ready before construction (docs/architecture.md). */
export interface ReplayCast {
  readonly cast: LoadedCast;
  readonly markers: readonly RecordedMarker[];
}

export interface ReplayBackendDeps {
  /** Chooses the cast for each spawn, for example by its provider or arguments. */
  castFor(spec: ProcessSpec): ReplayCast;
  /** Pids count up from here. A daemon signals the host by pid, so they start past the largest a kernel issues, 4194304. */
  readonly firstPid: number;
}

/** The kind of every marker a replay seat has reached so far, repeats included, for the fidelity policies. */
export function reachedMarkersOf(process: SeatProcess): readonly string[] {
  if (!reportsMarkers(process)) {
    return [];
  }
  return process.reachedMarkers();
}

/**
 * Recorded seats: an asciicast v2 cast played back through the seat launcher port
 * (docs/architecture.md). Unlike the sim backend the output is not authored — it is exactly what a
 * real recorded session produced. Playback advances one output event per write, as the legacy's
 * does; the seat exits when the recording runs out.
 */
export function createReplayBackend(deps: ReplayBackendDeps): SeatLauncher {
  let spawned = 0;
  return {
    spawn(spec: ProcessSpec): Promise<Result<SeatProcess, ProcessSpawnFailure>> {
      const pid = deps.firstPid + spawned;
      spawned += 1;
      return Promise.resolve(ok(createReplayProcess({ replay: deps.castFor(spec), pid })));
    },
  };
}
