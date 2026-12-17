import type { ProcessSignals } from "@seatd/host/process-signals.port";
import type { Clock, TimerId } from "#kernel/clock.port.ts";
import type { GridSize } from "#kernel/grid-size.ts";
import type { InputRefusal } from "#kernel/input-refusal.ts";
import type { Logger } from "#kernel/logger.port.ts";
import { err } from "#kernel/result.ts";
import type { HolderProcess, HolderReading } from "./holder-process.types.ts";
import type { SeatExit, SeatSignal } from "./seat.types.ts";
import type { HoldingListener } from "./seat-holding.port.ts";
import type { WriteOutcome } from "./seat-input.types.ts";
import type { SeatProcess, WriteOrigin } from "./seat-launcher.port.ts";
import type { HolderConnection, TerminalHolder } from "./terminal-holder.port.ts";

/*
 * The terminals this daemon drives in the terminal holder, one entry each (20-terminal-holder.md section 6):
 * the seat process each one is, what it read and how it ended, and the holding they all share.
 */

/** How a process the holder lost ends: nobody saw its exit, so it has no code and no signal. */
const UNSEEN_EXIT: SeatExit = Object.freeze({ code: undefined, signal: undefined });
/** The most signals one terminal keeps for its reconnect while the holder is away. */
const MAX_PENDING_SIGNALS = 64;

type ChunkListener = (chunk: Uint8Array) => void;

/** The time since the connection dropped, and the terminals whose dropped writes were already logged. */
interface Outage {
  readonly since: number;
  readonly loggedWrites: Set<number>;
  hasEndedSeats: boolean;
  /** What the host has said of the holder's process during this outage, each logged once. */
  readonly loggedReadings: Set<HolderReading>;
}

interface HoldingState {
  link: Link | undefined;
  connection: HolderConnection | undefined;
  instance: string | undefined;
  /** The connected holder's process, as this daemon named it when the holder answered. */
  holderProcess: HolderProcess | undefined;
  readonly entries: Map<number, Entry>;
  readonly byProcess: Map<SeatProcess, Entry>;
  /** Terminals this daemon let go while the connection was down, released once it is back. */
  readonly released: Set<number>;
  /** Terminals intentionally left untouched on the holder (unreadable tags), never released on reconnect. */
  readonly left: Set<number>;
  /** Spawns sent and not yet answered here. */
  pendingSpawns: number;
  /**
   * Output and exits for terminals no entry holds yet, kept while a spawn is pending: the holder may say
   * what a new terminal read before the spawn's answer reaches the code that makes its entry.
   */
  readonly unclaimed: Map<number, Unclaimed>;
  /**
   * Terminals the holder listed on a reconnect that no entry holds, while a spawn was pending: one may be that
   * spawn's own terminal, so they are released only once no spawn is pending and none claimed them.
   */
  readonly untracked: Set<number>;
  outage: Outage | undefined;
  retry: TimerId | undefined;
  isConnecting: boolean;
  isDetached: boolean;
  listener: HoldingListener | undefined;
}

function deliver(entry: Entry, chunk: Uint8Array): void {
  if (entry.offset !== undefined) {
    entry.offset += chunk.byteLength;
  }
  entry.listener?.(chunk);
}

function dropWrite(holding: Holding, entry: Entry): void {
  const { outage } = holding.state;
  if (outage === undefined || outage.loggedWrites.has(entry.id)) {
    return;
  }
  outage.loggedWrites.add(entry.id);
  holding.deps.logger.warn("a write to a seat was refused: the terminal holder is unreachable", {
    terminal: entry.id,
    pid: entry.process.pid,
  });
}

/** Why a write of `byteLength` bytes would be refused now; nothing is sent or logged. */
function inputRefusalNow(holding: Holding, byteLength: number): InputRefusal | undefined {
  const { connection, isDetached } = holding.state;
  if (isDetached) {
    return "holderDetached";
  }
  if (connection === undefined) {
    return "holderUnreachable";
  }
  return connection.inputRefusal?.(byteLength);
}

/**
 * Bytes for the terminal, taken in order by the live connection or refused. With the holder away (or let go of)
 * nothing is sent, now or at the reconnect, and the caller is told so: it is never told the terminal has them.
 */
function writeThrough(holding: Holding, entry: Entry, bytes: Uint8Array): WriteOutcome {
  const { connection, isDetached } = holding.state;
  if (isDetached) {
    return err("holderDetached");
  }
  if (connection === undefined) {
    dropWrite(holding, entry);
    return err("holderUnreachable");
  }
  return connection.write(entry.id, bytes);
}

function resizeOrQueue(holding: Holding, entry: Entry, size: GridSize): void {
  const { connection, isDetached } = holding.state;
  if (isDetached || entry.hasExited) {
    return;
  }
  if (connection === undefined) {
    entry.pendingResize = { cols: size.cols, rows: size.rows };
    return;
  }
  entry.pendingResize = undefined;
  connection.resize(entry.id, size);
}

function signalOrQueue(holding: Holding, entry: Entry, signal: SeatSignal): void {
  const { connection, isDetached } = holding.state;
  if (isDetached || entry.hasExited) {
    return;
  }
  if (connection === undefined) {
    queueSignal(entry.pendingSignals, signal);
    return;
  }
  connection.signal(entry.id, signal);
}

/**
 * Keeps a signal for the reconnect. The same signal twice in a row asks nothing more of the process, and a holder
 * that stays away keeps only the latest MAX_PENDING_SIGNALS, so a long outage never replays an unbounded burst.
 */
function queueSignal(pending: SeatSignal[], signal: SeatSignal): void {
  if (pending.at(-1) === signal) {
    return;
  }
  pending.push(signal);
  if (pending.length > MAX_PENDING_SIGNALS) {
    pending.shift();
  }
}

/** What the holder said about a terminal before the spawn that started it was answered here. */
export interface Unclaimed {
  readonly chunks: Uint8Array[];
  hasGap?: boolean;
  exit: SeatExit | undefined;
}

/** One terminal this daemon drives. */
export interface Entry {
  readonly id: number;
  readonly process: SeatProcess;
  /** The bytes the terminal had read when the last chunk reached the listener, so a checkpoint's offset. */
  offset: number | undefined;
  gapListener?(): void;
  listener: ChunkListener | undefined;
  /** Chunks that came before the listener did, in order. */
  readonly waiting: Uint8Array[];
  /** Latest resize requested while the holder was transiently disconnected, replayed on reconnect. */
  pendingResize: GridSize | undefined;
  /**
   * Signals requested while the holder was transiently disconnected, replayed in order on reconnect: no two alike in
   * a row, and at most the latest MAX_PENDING_SIGNALS.
   */
  readonly pendingSignals: SeatSignal[];
  readonly exit: PromiseWithResolvers<SeatExit>;
  hasExited: boolean;
}

/**
 * One connection's events, from the moment it is asked for. What it says before the connection is
 * answered waits until the terminals it names are known, and once a later link replaces it, what it
 * says is not heard.
 */
export interface Link {
  isBound: boolean;
  readonly early: (() => void)[];
}

export interface Holding {
  readonly deps: HeldTerminalsDeps;
  readonly state: HoldingState;
}

export function receive(entry: Entry, chunk: Uint8Array): void {
  if (entry.listener === undefined) {
    entry.waiting.push(chunk);
    return;
  }
  deliver(entry, chunk);
}

export function finish(entry: Entry, exit: SeatExit): void {
  if (entry.hasExited) {
    return;
  }
  entry.hasExited = true;
  entry.pendingResize = undefined;
  entry.pendingSignals.length = 0;
  entry.exit.resolve(exit);
}

export function forget(holding: Holding, entry: Entry): void {
  holding.state.entries.delete(entry.id);
  holding.state.byProcess.delete(entry.process);
}

export function release(holding: Holding, entry: Entry): void {
  forget(holding, entry);
  const { connection, isDetached } = holding.state;
  if (isDetached) {
    return;
  }
  if (connection === undefined) {
    holding.state.released.add(entry.id);
    return;
  }
  connection.release(entry.id);
}

export function createEntry(
  holding: Holding,
  terminal: { readonly id: number; readonly pid: number },
): Entry {
  const exit = Promise.withResolvers<SeatExit>();
  const entry: Entry = {
    id: terminal.id,
    offset: 0,
    listener: undefined,
    waiting: [],
    pendingResize: undefined,
    pendingSignals: [],
    exit,
    hasExited: false,
    process: {
      holderInstance: holding.state.instance,
      holderTerminalId: terminal.id,
      pid: terminal.pid,
      exited: exit.promise,
      write: (bytes: Uint8Array, _origin: WriteOrigin): WriteOutcome => writeThrough(holding, entry, bytes),
      inputRefusal: (byteLength: number): InputRefusal | undefined => inputRefusalNow(holding, byteLength),
      resize: (size: GridSize): void => resizeOrQueue(holding, entry, size),
      stopExact: (): Promise<boolean> => {
        if (entry.hasExited || holding.state.entries.get(entry.id) !== entry) {
          return Promise.resolve(false);
        }
        return holding.state.connection?.stopExact?.(entry.id) ?? Promise.resolve(false);
      },
      signal: (signal: SeatSignal): void => signalOrQueue(holding, entry, signal),
      onOutputGap: (listener: () => void): void => {
        entry.gapListener = listener;
        if (entry.offset === undefined) {
          listener();
        }
      },
      onData: (listener: ChunkListener): void => {
        if (entry.listener !== undefined) {
          throw new Error("a seat process takes exactly one data listener");
        }
        entry.listener = listener;
        for (const chunk of entry.waiting.splice(0)) {
          deliver(entry, chunk);
        }
      },
      [Symbol.dispose]: (): void => release(holding, entry),
    },
  };
  holding.state.entries.set(entry.id, entry);
  holding.state.byProcess.set(entry.process, entry);
  return entry;
}

/** Ends a process the holder lost: the seat service stamps why first, then its exit comes. */
export function endLost(holding: Holding, entry: Entry): void {
  if (entry.hasExited) {
    return;
  }
  holding.state.listener?.ending(entry.process);
  finish(entry, UNSEEN_EXIT);
}

export function endEveryProcess(holding: Holding): void {
  for (const entry of [...holding.state.entries.values()]) {
    endLost(holding, entry);
  }
}

export function clearRetry(holding: Holding): void {
  const { retry } = holding.state;
  if (retry !== undefined) {
    holding.deps.clock.clearTimer(retry);
    holding.state.retry = undefined;
  }
}

/** How long a lost connection is retried before every seat ends, and how often it is tried meanwhile and after. */
export interface HoldingLimits {
  readonly reconnectWindowMs: number;
  readonly retryMs: number;
  readonly backgroundRetryMs: number;
}

export interface HeldTerminalsDeps {
  readonly holder: TerminalHolder;
  readonly clock: Clock;
  readonly logger: Logger;
  readonly limits: HoldingLimits;
  /**
   * The life of the holder's pid, read when the holder answers and again past the reconnect window: seats end only
   * once the host says no process has the pid, so every holding must be given it.
   */
  readonly processes: Pick<ProcessSignals, "lifeOf">;
}
