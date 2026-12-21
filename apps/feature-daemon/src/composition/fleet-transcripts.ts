import type {
  SeatReader,
  SeatReaderContainment,
  SeatTable,
} from "#adapters/transcripts/seat-reader.types.ts";
import { createTranscriptAdapter } from "#adapters/transcripts/transcript.adapter.ts";
import type { SeatProcess } from "#adapters/transcripts/transcript-locator.adapter.ts";
import type {
  BoundSessionChoice,
  TranscriptAdapterDeps,
} from "#adapters/transcripts/transcript-seats.types.ts";
import type { DeclarationRead } from "#features/declarations/declaration.types.ts";
import type { DeclarationsService } from "#features/declarations/declarations.service.ts";
import type { TranscriptLayout } from "#features/harnesses/harness.types.ts";
import type { Logger } from "#kernel/logger.port.ts";
import type { SeatName } from "#kernel/seat-name.ts";
import type { RootBase } from "./daemon-base.ts";
import type { DaemonConfig } from "./daemon-config.ts";
import type { SeatsGraph } from "./daemon-seats.ts";
import { createSeatProcessReader, type TranscriptLookup } from "./fleet-bridges.ts";
import { buildSeatReader, seatTableOf } from "./seat-reading.ts";
import { createTableReads, type TableReads } from "./seat-table-reads.ts";

/*
 * The fleet's transcripts: the deps its transcript lookup is built over, the lookup messaging confirms against, and
 * the seat reader that reads status's activity and assistant text off the main loop from the same deps.
 */

/** What the fleet's transcripts are built from: the parts of the root they read. */
interface TranscriptSources {
  readonly config: Pick<DaemonConfig, "harnesses" | "seatEnv" | "managerVariables"> & {
    readonly trustSettings: Pick<DaemonConfig["trustSettings"], "homeDir">;
  };
  readonly base: Pick<RootBase, "seatProcesses" | "leaderStart" | "processObserver" | "clock" | "logger"> & {
    readonly storage: Pick<RootBase["storage"], "declarations" | "sessionBindings">;
    readonly host: { readonly membership: Pick<RootBase["host"]["membership"], "canLeave"> };
  };
  readonly seatsGraph: { readonly seats: Pick<SeatsGraph["seats"], "summary" | "executableOf" | "list"> };
  readonly transcriptHomeDir: string | undefined;
  readonly stack: AsyncDisposableStack;
}

type DeclarationRows = ReturnType<TranscriptAdapterDeps["getDeclaration"]>;
type ReadDeclaration = (seat: SeatName) => DeclarationRead | undefined;
type Recorder = (seat: SeatName, sessionId: string, process: SeatProcess) => void;

function bindingTemplateOf(declaration: DeclarationRead & { readonly ok: true }): string {
  const { harnessSessionId: _session, updatedAt: _updated, ...template } = declaration.value;
  return JSON.stringify(template);
}

/** What a stored declaration tells the transcript lookup: its provider and place, and a session it pins. */
function declarationRowOf(read: DeclarationRead | undefined): DeclarationRows {
  if (read === undefined || !read.ok) {
    return undefined;
  }
  const declaration = read.value;
  if (declaration.harnessSessionId === undefined) {
    return {
      provider: declaration.provider,
      workDir: declaration.workDir,
      bindingTemplate: bindingTemplateOf(read),
    };
  }
  return {
    provider: declaration.provider,
    workDir: declaration.workDir,
    harnessSessionId: declaration.harnessSessionId,
    bindingTemplate: bindingTemplateOf(read),
  };
}

/** A raw spawn still has immutable launch metadata, even when no resume template was declared. */
function launchedRowOf(reads: TableReads, seat: SeatName): DeclarationRows {
  const known = reads.knownProcesses().findLast((entry) => entry.seat === seat && entry.isRunning);
  const provider = known?.place?.provider;
  const workDir = known?.place?.workDir;
  if (known === undefined || provider === undefined || workDir === undefined) {
    return undefined;
  }
  const bindingTemplate = JSON.stringify(["launch", known.process.pid, known.process.startedAtMs]);
  if (known.launchedSessionId === undefined) {
    return { provider, workDir, bindingTemplate };
  }
  return { provider, workDir, bindingTemplate, harnessSessionId: known.launchedSessionId };
}

/**
 * The row of a seat the process log never saw launched: a pipe seat, whose caller starts its process
 * (32-pipe-seats.md), or a process an earlier run of the daemon started. The seat service knows its program and
 * folder, so its transcript is still found where its profile says, and its deliveries are confirmed against it.
 */
function runningRowOf(deps: TranscriptSources, reads: TableReads, seat: SeatName): DeclarationRows {
  const { seats } = deps.seatsGraph;
  const provider = seats.executableOf(seat);
  const workDir = seats.summary(seat)?.workDir;
  const process = createSeatProcessReader({ seats, episodes: reads.episodes })(seat);
  if (provider === undefined || workDir === undefined || process === undefined) {
    return undefined;
  }
  return {
    provider,
    workDir,
    bindingTemplate: JSON.stringify(["running", process.pid, process.startedAtMs]),
  };
}

/**
 * Tells the declarations service the session a seat's process runs. The lookup goes on without it,
 * and the next look that finds the session tries again.
 */
function recorderOf(declarations: DeclarationsService, logger: Logger): Recorder {
  return (seat: SeatName, sessionId: string, process: SeatProcess): void => {
    try {
      declarations.recordRunningSession(seat, sessionId, process);
    } catch (recordError) {
      logger.warn("the session a seat runs could not be recorded", { seat, error: recordError });
    }
  };
}

/**
 * What the transcript lookup is built over, once. Messaging confirms deliveries against the daemon's lookup, and
 * the seat reader's own lookup reads its seat table from the same deps, for status's activity and newest assistant
 * text, so a seat has exactly one idea of where its transcript is. It reads each provider's transcripts where its
 * profile says they are, and sees every seat process the log above keeps, running or exited, where each works, so a
 * rollout two would claim is answered as neither one's. A damaged declaration reads as none here: its row names no
 * pin the lookup could use.
 */
function transcriptDepsOf(
  deps: TranscriptSources,
  readDeclaration: ReadDeclaration,
  options: { readonly record: Recorder; readonly reads: TableReads },
): TranscriptAdapterDeps {
  const { config, base, seatsGraph } = deps;
  const { episodes } = options.reads;
  const openedProcessOf = createSeatProcessReader({ seats: seatsGraph.seats, episodes });
  const datedProcessOf = createSeatProcessReader({
    seats: seatsGraph.seats,
    episodes,
    leaderStart: base.leaderStart,
  });
  return {
    processObserver: base.processObserver,
    sessionBindings: base.storage.sessionBindings,
    persistBoundSession: (seat: SeatName, choice: BoundSessionChoice): void => {
      const read = base.storage.declarations.get(seat);
      if (
        read?.ok === true &&
        bindingTemplateOf(read) === choice.template &&
        read.value.harnessSessionId === choice.expectedSessionId
      ) {
        base.storage.declarations.put({
          ...read.value,
          harnessSessionId: choice.sessionId,
          updatedAt: base.clock.now(),
        });
      }
    },
    homeDir: deps.transcriptHomeDir ?? config.trustSettings.homeDir,
    layoutOf: (provider: string): TranscriptLayout | undefined =>
      (
        config.harnesses.profileOf(provider) ??
        config.harnesses.profileOfLaunch({ executable: provider, isShell: false })
      )?.transcripts,
    getDeclaration: (seat: SeatName): DeclarationRows => {
      const read = readDeclaration(seat);
      if (read !== undefined) {
        return declarationRowOf(read);
      }
      return launchedRowOf(options.reads, seat) ?? runningRowOf(deps, options.reads, seat);
    },
    getLaunchEnv: (seat: SeatName): Readonly<Record<string, string>> => {
      const actual = base.seatProcesses.environmentOf(seat);
      if (actual !== undefined) {
        return actual;
      }
      const read = readDeclaration(seat);
      if (read?.ok === true) {
        return { ...config.seatEnv, ...read.value.env };
      }
      return config.seatEnv;
    },
    getProcess: datedProcessOf,
    listSeatProcesses: () =>
      options.reads.knownProcesses().map((known) => {
        // The log knows a process by its episode's start; the lookup dates it by the kernel's where that is earlier.
        const current = openedProcessOf(known.seat);
        if (current?.pid === known.process.pid && current.startedAtMs === known.process.startedAtMs) {
          return { ...known, process: datedProcessOf(known.seat) ?? current };
        }
        return known;
      }),
    recordRunningSession: options.record,
    logger: base.logger,
  };
}

/**
 * The daemon's own lookup, each `locate` and `runningSession` answered from one read of the stores, as a seat table is
 * built (seat-table-reads.ts). One lookup reads a seat's process several times, and every seat process the log knows
 * once each, so asked of the stores one at a time it cost the name watch most of an idle daemon's samples (#112).
 * Both run in one turn of the event loop, so nothing writes the stores while they read them.
 */
function lookupOf(deps: TranscriptAdapterDeps, reads: TableReads): TranscriptLookup {
  const lookup = createTranscriptAdapter(deps);
  return {
    ...lookup,
    locate: (seat: SeatName, sessionId?: string): ReturnType<TranscriptLookup["locate"]> =>
      reads.once(() => lookup.locate(seat, sessionId)),
    runningSession: (seat: SeatName): ReturnType<TranscriptLookup["runningSession"]> =>
      reads.once(() => lookup.runningSession(seat)),
  };
}

function readerContainmentOf(canLeave: boolean): SeatReaderContainment {
  if (canLeave) {
    return "session";
  }
  return "cgroup";
}

/**
 * The deps, the daemon's own lookup over them, the seat reader, and the seat table it is sent, read from the deps with
 * one read of the stores each table (seat-table-reads.ts).
 */
function fleetTranscriptsOf(
  sources: TranscriptSources,
  options: { readonly readDeclaration: ReadDeclaration; readonly record: Recorder },
): { readonly lookup: TranscriptLookup; readonly reader: SeatReader; tableOf(): SeatTable } {
  const { base, seatsGraph } = sources;
  const reads = createTableReads(base.seatProcesses);
  const deps = transcriptDepsOf(sources, options.readDeclaration, { record: options.record, reads });
  const seats = (): SeatName[] => [
    ...seatsGraph.seats.list().map((row) => row.seat),
    ...reads.knownProcesses().map((known) => known.seat),
  ];
  const tableOf = (): SeatTable => reads.once(() => seatTableOf(deps, seats));
  const reader = buildSeatReader(
    {
      logger: base.logger,
      transcripts: deps,
      tableOf,
      managerVariables: sources.config.managerVariables,
      containment: readerContainmentOf(base.host.membership.canLeave),
    },
    sources.stack,
  );
  return { lookup: lookupOf(deps, reads), reader, tableOf };
}

export { fleetTranscriptsOf, recorderOf };
