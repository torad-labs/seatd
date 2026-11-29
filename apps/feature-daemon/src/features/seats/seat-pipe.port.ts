import type { SeatSignal } from "./seat.types.ts";
import type { SeatLauncher } from "./seat-launcher.port.ts";
import type { ScopeLaunch } from "./seat-scopes.port.ts";

/**
 * A pipe seat's launch (32-pipe-seats.md): its caller starts the process with its own standard input, output and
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

/**
 * What a pipe seat's process needs from the host: no terminal holds it, so its pid is all there is, bound to its
 * start so a pid the host gave another process after it ended is never taken for it.
 */
export interface PidControl {
  /**
   * When the process with the pid started, or undefined when no process has it or one this user may not signal
   * does, which is never a seat's.
   */
  startOf(pid: number): Promise<string | undefined>;
  /** Sends the signal to the process, while its pid is still the one that started then. A process gone is not an error. */
  signal(process: PidIdentity, signal: SeatSignal): Promise<void>;
}
