import type { AbsolutePath } from "#kernel/absolute-path.ts";
import type { Clock } from "#kernel/clock.port.ts";
import type { GridSize } from "#kernel/grid-size.ts";
import type { InputRefusal } from "#kernel/input-refusal.ts";
import type { Result } from "#kernel/result.ts";
import type { SeatExit, SeatSignal } from "./seat.types.ts";
import type { WriteOutcome } from "./seat-input.types.ts";
import type { ScopeLaunch, ScopeStopOutcome, SparedProcesses } from "./seat-scopes.port.ts";
import type { SeatOwner } from "./seat-tag.policy.ts";

/** Everything a launcher needs to start one seat process. The environment is already sanitized. */
export interface ProcessSpec {
  readonly executable: AbsolutePath;
  readonly args: readonly string[];
  readonly cwd: AbsolutePath;
  readonly env: Readonly<Record<string, string>>;
  readonly size: GridSize;
  /** The wrapper the scope port prepared, or undefined for an uncapped seat. */
  readonly scope: ScopeLaunch | undefined;
  /**
   * The seat the process runs. The terminal holder keeps it in the terminal's tag for the next daemon
   * (docs/architecture.md section 6.2); an in-process launcher does not read it.
   */
  readonly owner: SeatOwner;
}

/** How the process ended: its exit code, or the name of the signal that killed it. */
export type ProcessExit = SeatExit;

export interface ProcessSpawnFailure {
  readonly kind: "launchFailed";
  readonly reason: string;
  /**
   * Set where the launcher stopped waiting for an answer, so the process may start yet. Settles once the answer has come,
   * or never can, and a process it started has been killed: only then is all it may have started there to stop.
   */
  readonly lateEnd?: Promise<void> | undefined;
}

/**
 * Who wrote bytes to a seat. `caller` is input typed for it: keys, a submit, the wake turn.
 * `terminalReply` is the screen's answer to a query the program itself sent, such as a cursor-position
 * report. A real terminal takes both alike. A scripted backend plays its next turn on `caller` input
 * only, so a reply never advances a script or a recording as if someone had typed.
 */
export type WriteOrigin = "caller" | "terminalReply";

/** One running seat process. Disposing it releases the terminal; it does not signal the process. */
export interface SeatProcess extends Disposable {
  readonly holderInstance?: string | undefined;
  readonly holderTerminalId?: number;
  readonly pid: number;
  /** Says whether the terminal took the bytes in order. A refusal means none were sent, and none will be. */
  write(bytes: Uint8Array, origin: WriteOrigin): WriteOutcome;
  /**
   * Why a write of this many bytes would be refused now, or undefined when it would be taken. Sends nothing, so a
   * caller may check before it queues keys or records that it wrote them. A process that cannot say leaves it out.
   */
  inputRefusal?(byteLength: number): InputRefusal | undefined;
  resize(size: GridSize): void;
  signal(signal: SeatSignal): void;
  /**
   * Requests SIGKILL through this invocation's own handle, and answers in bounded time. False means delivery is not
   * confirmed.
   */
  stopExact?(clock: Clock): Promise<boolean>;
  /**
   * Ends the process, by its own start, and what it started (`TreeStop`): how a seat ends a process no terminal holds
   * where its scope's stop does not reach it, as once it moved to another scope. `failed` when it may still run.
   */
  stopTree?(spared: SparedProcesses): Promise<ScopeStopOutcome>;
  /** Nudges an immediate liveness check after an answered scope stop when no live reporter owns the exit. */
  checkExited?(): void;
  /**
   * Whether the seat is between two programs: its caller said it is replacing this one, so this one's end is not the
   * seat's. Absent for a process nothing replaces.
   */
  isBeingReplaced?(): boolean;
  /**
   * Whether this process's exit would be reported as it happens: false while the holder that holds it does not
   * answer. Absent for a process whose exit is always reported, as one this daemon runs itself.
   */
  isReportable?(): boolean;
  /**
   * Calls `listener` each time this process's exit is found not reportable as it happens: when the holder that holds
   * it stops answering, and at each attempt to reach that holder again that fails. Until the returned function is
   * called. Absent where `isReportable` is.
   */
  onUnreportable?(listener: () => void): () => void;
  /** The independent holder evicted unread output from this process. */
  onOutputGap?(listener: () => void): void;
  /** Exactly one listener, handed each chunk as delivered, with no copy. */
  onData(listener: (chunk: Uint8Array) => void): void;
  readonly exited: Promise<ProcessExit>;
}

/**
 * What seats needs to start a process. The answer may come in a later turn, when the terminal is held by
 * another process, so the seat stays `spawning` until it comes. An in-process launcher answers in the
 * same turn.
 */
export interface SeatLauncher {
  spawn(spec: ProcessSpec): Promise<Result<SeatProcess, ProcessSpawnFailure>>;
}
