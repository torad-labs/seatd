import { createSystemClock } from "#adapters/system-clock/system-clock.adapter.ts";
import type { ProcessReads } from "#adapters/transcripts/process-activity.adapter.ts";
import type {
  ProcessObservation,
  ProcessObserver,
  ProcessOwner,
} from "#adapters/transcripts/process-observation.types.ts";
import { createSeatReader } from "#adapters/transcripts/seat-reader.adapter.ts";
import type {
  ReaderHandlers,
  ReaderProcess,
  SeatReader,
  SeatReaderContainment,
  SeatTable,
  SeatTableRow,
} from "#adapters/transcripts/seat-reader.types.ts";
import { launchSeatReader } from "#adapters/transcripts/seat-reader-launch.adapter.ts";
import type { TranscriptAdapterDeps } from "#adapters/transcripts/transcript-seats.types.ts";
import type { TranscriptLayout } from "#features/harnesses/harness.types.ts";
import type { Logger } from "#kernel/logger.port.ts";
import type { SeatName } from "#kernel/seat-name.ts";
import { deferStep } from "./disposal-steps.ts";
import { seatReaderLaunch } from "./own-build.ts";

/*
 * The daemon's seat reader and the seat table it finds transcripts by (10-hot-path-and-performance.md, Reading the
 * seats). The table is read through the very deps the daemon's own transcript lookup is built over, so the reader's
 * lookup finds each seat's transcript where the daemon's would.
 */

/** The seats the table has a row for: each one asked about, and each one the process log knows is running. */
type SeatsOfTable = () => Iterable<SeatName>;

function rowOf(deps: TranscriptAdapterDeps, seat: SeatName): SeatTableRow {
  return {
    declaration: deps.getDeclaration(seat),
    launchEnv: deps.getLaunchEnv?.(seat),
    process: deps.getProcess?.(seat),
    binding: deps.sessionBindings?.get(seat),
  };
}

function setOwnProperty<Value>(target: Record<string, Value>, key: string, value: Value): void {
  Object.defineProperty(target, key, {
    value,
    enumerable: true,
    writable: true,
    configurable: true,
  });
}

/** The seat table as the lookup's deps read it now. A provider no profile describes has a null layout. */
function seatTableOf(deps: TranscriptAdapterDeps, seats: SeatsOfTable): SeatTable {
  const rows: Record<string, SeatTableRow> = {};
  Object.setPrototypeOf(rows, null);
  for (const seat of new Set(seats())) {
    setOwnProperty(rows, seat, rowOf(deps, seat));
  }
  const seatProcesses = deps.listSeatProcesses?.() ?? [];
  const providers = new Set<string>();
  for (const row of Object.values(rows)) {
    if (row.declaration !== undefined) {
      providers.add(row.declaration.provider);
    }
  }
  for (const known of seatProcesses) {
    if (known.place?.provider !== undefined) {
      providers.add(known.place.provider);
    }
  }
  const layouts: Record<string, TranscriptLayout | null> = {};
  Object.setPrototypeOf(layouts, null);
  for (const provider of providers) {
    setOwnProperty(layouts, provider, deps.layoutOf(provider) ?? null);
  }
  return { seats: rows, seatProcesses, layouts };
}

/** The daemon's seat reader, ended when the daemon closes. */
function buildSeatReader(
  deps: {
    readonly logger: Logger;
    readonly transcripts: TranscriptAdapterDeps;
    /** The seat table the reader is told with each batch that reads a transcript, for the seats the batch asks about. */
    tableOf(asked: readonly SeatName[]): SeatTable;
    /** The service manager's variables, which the reader does not inherit. */
    readonly managerVariables: readonly string[];
    /** Containment membership mode matching the daemon's own membership. */
    readonly containment?: SeatReaderContainment | undefined;
  },
  stack: AsyncDisposableStack,
): SeatReader {
  const { transcripts } = deps;
  const launch = seatReaderLaunch(deps.managerVariables);
  const reader = createSeatReader({
    start: (handlers: ReaderHandlers): ReaderProcess => launchSeatReader(launch, handlers),
    // The system's own clock, never the daemon's: the readers keep the real time their reads take, whatever clock
    // the daemon's records are stamped by.
    clock: createSystemClock(),
    homeDir: transcripts.homeDir,
    containment: deps.containment,
    logger: deps.logger,
    tableOf: deps.tableOf,
    recordRunningSession: (
      seat: SeatName,
      sessionId: string,
      process: { readonly pid: number; readonly startedAtMs: number },
    ): void => {
      transcripts.recordRunningSession?.(seat, sessionId, process);
    },
  });
  deferStep(stack, "the seat reader", () => reader.close());
  return reader;
}

/**
 * Where the fleet reads a seat's processes, as the root decided: the seat reader, which builds the host's own reads
 * for itself, or the observer a caller gave in their place, asked here.
 */
function processReadsOf(observer: ProcessObserver | undefined, reader: SeatReader): ProcessReads {
  if (observer === undefined) {
    return reader;
  }
  return {
    processes: (
      _seat: SeatName,
      request: { readonly owner: ProcessOwner; readonly isFresh: boolean },
    ): Promise<ProcessObservation> =>
      Promise.resolve(observer.observe(request.owner, { isFresh: request.isFresh })),
  };
}

export { buildSeatReader, processReadsOf, seatTableOf };
