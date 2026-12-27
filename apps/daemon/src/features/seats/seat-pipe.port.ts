import type { SeatSignal } from "./seat.types.ts";
import type { SeatLauncher } from "./seat-launcher.port.ts";
import type { ScopeLaunch, ScopeStopOutcome, SparedProcesses } from "./seat-scopes.port.ts";

/**
 * A pipe seat's launch (docs/architecture.md): its caller starts the process with its own standard input, output and
 * error, and this launcher answers the seat machine's spawn with that process once the caller reports it. The seat
 * goes through admission, its scope, its episode and its exit as every seat does.
 */
export interface ExternalLaunch {
  readonly launcher: SeatLauncher;
  /**
   * The scope a running process already has, when its caller registers it again after a restart of this daemon
   * took its seat: nothing is prepared, and the seat runs on in it. Undefined prepares a new one.
   */
  readonly scope?: ScopeLaunch | undefined;
  /** The token the running process already carries, accepted again in place of a new one. */
  readonly token?: string | undefined;
  /**
   * Claude Desktop's id for the Code session that started the caller, `local_` and a uuid, as the caller named it on
   * this launch: the seat is listed with it, and a verb that names it reaches the seat while it runs. Undefined for a
   * caller no Desktop session started.
   */
  readonly hostSession?: string | undefined;
}

/** A process by its pid and the moment it started, which no later process given the same pid shares. */
export interface PidIdentity {
  readonly pid: number;
  /** The process's start, as the host counts it (`/proc/<pid>/stat`'s starttime). */
  readonly start: string;
}

/** A process known by its pid alone: its start could not be read. */
export interface PidOnly {
  readonly pid: number;
  readonly start?: undefined;
}

/** Whether one life of a pid is still there, or `unknown` when the host does not say. */
export type PidPresence = "alive" | "gone" | "unknown";

/**
 * What a pipe seat's process needs from the host: no terminal holds it, so its pid is all there is, bound to its
 * start so a pid the host gave another process after it ended is never taken for it.
 */
export interface PidControl {
  /**
   * When the process with the pid started, or undefined when no process has it, or one this user may not signal does, as
   * a program that became another user's.
   */
  startOf(pid: number): Promise<string | undefined>;
  /**
   * Whether that life is still there: `gone` once it has ended, `unknown` when the host will not say. A process known
   * by its pid alone, whose start was never read, is `gone` only when no process has the pid, and never `alive`.
   */
  presenceOf(process: PidIdentity | PidOnly): Promise<PidPresence>;
  /** Sends the signal to the process, while its pid is still the one that started then. A process gone is not an error. */
  signal(process: PidIdentity, signal: SeatSignal): Promise<void>;
}

/** The stop of a process and what it started, for a seat's program its scope no longer holds. */
export interface TreeStop {
  /**
   * Hangs up on the process and every process below it but the spared, and kills what is left once a scope's stop would
   * have. `gone` when the host's process table does not show that life, whose number may be another process's: nothing is
   * signalled then. `failed` when a process it found outlived the stop, as one this user may not signal does.
   */
  stopTree(root: PidIdentity, spared: SparedProcesses): Promise<ScopeStopOutcome>;
}
