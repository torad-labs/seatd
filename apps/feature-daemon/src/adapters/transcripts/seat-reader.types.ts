import type { ModelRecordRules, TranscriptLayout } from "#features/harnesses/harness.types.ts";
import type { SessionBinding } from "#features/sessions/session-binding.repository.ts";
import type { ActivityRecord, ActivityRecordRules } from "#kernel/activity-record.ts";
import type { Clock } from "#kernel/clock.port.ts";
import type { Logger } from "#kernel/logger.port.ts";
import type { TranscriptModelOutput } from "#kernel/model-output.ts";
import type { SeatName } from "#kernel/seat-name.ts";
import type { ProcessObservation, ProcessOwner } from "./process-observation.types.ts";
import type { SeatProcess } from "./transcript-locator.adapter.ts";
import type { KnownSeatProcess, TranscriptAdapterDeps } from "./transcript-seats.types.ts";

/*
 * What the daemon and its seat reader say to each other over the reader's IPC channel (10-hot-path-and-performance.md,
 * Reading the seats). The reader is a child process of the daemon that does every read of what a seat is doing, so
 * none of them runs on the daemon's main loop.
 */

/** One seat's row in the seat table, as the daemon's transcript lookup reads it. */
interface SeatTableRow {
  readonly declaration: ReturnType<TranscriptAdapterDeps["getDeclaration"]>;
  readonly launchEnv: Readonly<Record<string, string>> | undefined;
  readonly process: SeatProcess | undefined;
  readonly binding: SessionBinding | undefined;
}

/**
 * The daemon's seats as its transcript lookup sees them at one moment: the declaration, launch environment, process
 * and session binding of each seat asked about and each one known running (`KnownSeatProcess.isRunning`), every seat
 * process it knows, and the transcript layout of every provider any of them names. The reader's own lookup reads them
 * from here, so it finds each seat's transcript as the daemon's would: it reads the asked seat's row, and the binding of
 * each seat known running that may hold the same session. Any other seat has no row, only its processes: one that has
 * exited, or one whose launch the process log does not follow, as a pipe seat's or an isolated one's.
 */
interface SeatTable {
  readonly seats: Readonly<Record<string, SeatTableRow>>;
  readonly seatProcesses: readonly KnownSeatProcess[];
  /** By provider; null for a provider whose transcripts the daemon does not read. */
  readonly layouts: Readonly<Record<string, TranscriptLayout | null>>;
}

/** What a transcript order asks of one seat's transcript. */
interface TranscriptAsk {
  /** The seat profile's rules for its transcript's lifecycle records. */
  readonly turn?: ActivityRecordRules | undefined;
  /** The seat profile's rules for the record its live process keeps. */
  readonly record?: ActivityRecordRules | undefined;
  /** Whether the newest assistant text is read too. */
  readonly hasAssistant: boolean;
  /** The seat profile's rules for its model's output, when that is read too. */
  readonly model?: TranscriptModelAsk | undefined;
}

/** The rules a transcript's model output is read by: where a record keeps its time, and `status.transcript.model`. */
interface TranscriptModelAsk {
  readonly timestamp: string;
  readonly model: ModelRecordRules;
}

/** What one seat's transcript says. */
interface TranscriptEvidence {
  readonly turn: ActivityRecord | undefined;
  readonly program: ActivityRecord | undefined;
  /** Undefined when it was not asked, or the transcript holds none in reach. */
  readonly assistant: string | undefined;
  /** Undefined when it was not asked, or the transcript cannot be read. */
  readonly model?: TranscriptModelOutput | undefined;
}

/** One read the reader is asked for: one seat's processes, or one seat's transcript. */
type SeatOrder =
  | {
      readonly kind: "processes";
      readonly seat: SeatName;
      readonly owner: ProcessOwner;
      readonly isFresh: boolean;
    }
  | { readonly kind: "transcript"; readonly seat: SeatName; readonly ask: TranscriptAsk };

/** Which containment membership the seat reader uses on Linux: systemd cgroups or session placement variables. */
type SeatReaderContainment = "cgroup" | "session";

/** The daemon to the reader. */
type ReaderRequest =
  /** Sent once, first: where transcripts are kept and how containment membership is read. */
  | { readonly kind: "start"; readonly homeDir: string; readonly containment?: SeatReaderContainment }
  /** Orders the reader answers one by one, in order; the table comes with any batch that has a transcript order. */
  | { readonly kind: "read"; readonly table: SeatTable | undefined; readonly orders: readonly SeatOrder[] };

/** The reader to the daemon. */
type ReaderAnswer =
  /** The reader took its start, and answers orders from now on. */
  | { readonly kind: "ready" }
  /** The answer to the oldest order not yet answered, and how long the reader spent on it by its own clock. */
  | { readonly kind: "processes"; readonly observation: ProcessObservation; readonly tookMs: number }
  | { readonly kind: "transcript"; readonly evidence: TranscriptEvidence; readonly tookMs: number }
  | { readonly kind: "failed"; readonly reason: string; readonly tookMs: number }
  /** Not an answer: the reader's lookup found the session a seat's process runs, for the daemon to record. */
  | {
      readonly kind: "runningSession";
      readonly seat: SeatName;
      readonly sessionId: string;
      readonly process: { readonly pid: number; readonly startedAtMs: number };
    };

/** What a started reader's channel and end are handed to. */
interface ReaderHandlers {
  onAnswer(answer: ReaderAnswer): void;
  onExit(): void;
}

/** One running seat reader as the daemon holds it: a channel to send it requests, and an end the daemon can force. */
interface ReaderProcess {
  send(request: ReaderRequest): void;
  kill(signal: "SIGKILL"): void;
  readonly exitCode: number | null;
  readonly signalCode: number | string | null;
  readonly exited: Promise<unknown>;
}

/** What the daemon's seat reader is built with (seat-reader.adapter.ts). */
interface SeatReaderDeps {
  /**
   * Starts a reader, the daemon's own build with the reader's flag (seat-reader-launch.adapter.ts), which answers
   * through the handlers. The process is an edge: a test gives its own.
   */
  start(handlers: ReaderHandlers): ReaderProcess;
  /** The time the daemon's side keeps: how long an order has been on a reader, and when to look again. */
  readonly clock: Clock;
  readonly homeDir: string;
  /** Containment membership mode the reader should match; absent uses the host platform's default. */
  readonly containment?: SeatReaderContainment | undefined;
  readonly logger: Logger;
  /**
   * The daemon's seats as its transcript lookup sees them now, taken for each batch that reads a transcript, with a
   * row for each seat in `asked`, whose transcripts the batch reads.
   */
  tableOf(asked: readonly SeatName[]): SeatTable;
  /** Told the session a seat's process runs, found by the reader's lookup, for the daemon to record. */
  recordRunningSession(
    seat: SeatName,
    sessionId: string,
    process: { readonly pid: number; readonly startedAtMs: number },
  ): void;
}

/** The daemon's seat reader: each read answers undefined when the reader cannot make it now. */
interface SeatReader {
  /** The seat's processes. */
  processes(
    seat: SeatName,
    request: { readonly owner: ProcessOwner; readonly isFresh: boolean },
  ): Promise<ProcessObservation | undefined>;
  /** What the seat's transcript says. */
  transcript(seat: SeatName, ask: TranscriptAsk): Promise<TranscriptEvidence | undefined>;
  close(): Promise<void>;
}

export type {
  ReaderAnswer,
  ReaderHandlers,
  ReaderProcess,
  ReaderRequest,
  SeatOrder,
  SeatReader,
  SeatReaderContainment,
  SeatReaderDeps,
  SeatTable,
  SeatTableRow,
  TranscriptAsk,
  TranscriptEvidence,
  TranscriptModelAsk,
};
