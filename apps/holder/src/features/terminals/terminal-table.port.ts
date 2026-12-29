import type { Clock } from "@seatd/host/clock.port";
import type { Logger } from "@seatd/host/logger.port";
import type { ProcessFacts } from "@seatd/host/process-facts.port";
import type { ProcessStart } from "@seatd/host/process-start";
import type { Result } from "#kernel/result.ts";
import type {
  CheckpointOrder,
  GridSize,
  SpawnedTerminal,
  SpawnOrder,
  TerminalObserver,
  TerminalRefusal,
  TerminalSignal,
  TerminalSnapshot,
} from "./terminal.types.ts";
import type { TerminalLauncher } from "./terminal-launcher.port.ts";
import type { TerminalWaitObservation } from "./terminal-wait.port.ts";

export interface TerminalTableDeps {
  readonly launcher: TerminalLauncher;
  readonly facts?: ProcessFacts;
  readonly clock: Clock;
  readonly logger: Logger;
  /** `SEATD_HOLDER_REPLAY_BYTES`. */
  readonly replayBytes: number;
}

export interface TerminalTable {
  /** The one observer, replaced by the next call. Terminals read while none observes go to their replays only. */
  observe(observer: TerminalObserver | undefined): void;
  spawn(
    order: SpawnOrder,
    options?: { canLaunch(): boolean },
  ): Promise<Result<SpawnedTerminal, TerminalRefusal>>;
  observeInput(
    id: number,
    options: { readonly pid: number; readonly startIdentity: string },
  ): Promise<TerminalWaitObservation>;
  write(id: number, bytes: Uint8Array): Result<void, TerminalRefusal>;
  resize(id: number, size: GridSize): Result<void, TerminalRefusal>;
  /** Never sent to a process that has ended, since its pid may be another process's by now. */
  signal(id: number, signal: TerminalSignal): Result<void, TerminalRefusal>;
  /**
   * Kills the exact process terminal `id` holds, never by its pid. Ok only when the launcher saw that process end by
   * this kill; refused when no such terminal is held, its process has ended, the launcher cannot kill by handle, the
   * kill failed, or no end was seen. A kill that throws or rejects is a refusal, never an escape.
   */
  stopExact(id: number): Promise<Result<void, TerminalRefusal>>;
  checkpoint(id: number, order: CheckpointOrder): Result<void, TerminalRefusal>;
  /** Closes the terminal if it is open and forgets it. Its exit, if it comes later, is not reported. */
  release(id: number): Result<void, TerminalRefusal>;
  /** Includes released processes until exit. A missing start cannot clear a matching pid. */
  liveStarts(): ReadonlyMap<number, ProcessStart | undefined>;
  /** Every terminal a controller is handed, by id. */
  snapshot(): readonly TerminalSnapshot[];
  /** Stops spawning and closes every terminal, which hangs each process up. */
  closeAll(): void;
  /** Sends SIGKILL to every process still running. */
  killRemaining(): void;
  /** Settles once no process the table started is running. */
  allExited(): Promise<void>;
}
