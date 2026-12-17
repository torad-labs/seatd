import type { ProcessIdentity, Read } from "./process-facts.port.ts";

/*
 * Whether a process is still there, and the signals sent to it, asked of one life of its pid and never of the pid
 * alone: the pid and the start the host gave that life (`ProcessIdentity`), so a process the host gave the same pid
 * after it ended is never taken for it. What the system answers is read in one table (`kill-answers.ts`). The one
 * adapter is posix/process-signals.adapter.ts; nothing else in seatd signals a process by its number.
 */

/** One life of one pid: the pid, and the start the host gave it. */
export type ExactProcess = Pick<ProcessIdentity, "pid" | "start">;

/**
 * A process known by its pid alone, whose start was never read. The host can say it is gone, when it has no process
 * of the number at all, and never that it is alive: another life may have the number now.
 */
export interface PidOnly {
  readonly pid: number;
  readonly start?: undefined;
}

/**
 * Whether one life of a pid is still there: `alive`, `gone`, or `unknown` when what the host answered says neither.
 * Nothing ends, removes or signals on `unknown`.
 */
export type Presence = "alive" | "gone" | "unknown";

/**
 * What became of a signal sent to one life: `sent`, the system took it; `gone`, that life has ended and nothing was
 * sent; `refused`, the system would not deliver it, or what the host shows is not the process asked for, and nothing
 * was sent; `unknown`, the host would not say whether that life is there, and nothing was sent.
 */
export type Delivery = "sent" | "gone" | "refused" | "unknown";

/** Whether the system has a process group of a number: `known` (it may hold only exited processes), `gone`, `unknown`. */
export type GroupPresence = "known" | "gone" | "unknown";

/** A child this process started in a session of its own, whose group its pid names until it is reaped. */
export interface SessionChild {
  readonly pid: number;
  /** Set once the child has exited and been reaped: its number may be another process's from then on. */
  readonly exitCode: number | null;
  readonly signalCode: string | number | null;
}

export interface ProcessSignals {
  /**
   * The life the pid names now, read once to name the process by afterwards. A process this user may not signal is
   * `unreadable` here: it is never one this user can act on.
   */
  lifeOf(pid: number): Read<ExactProcess>;
  presenceOf(target: ExactProcess | PidOnly): Presence;
  /** Sends `signal` to that life, and to nothing else: checked against its start in the same turn as the signal. */
  signal(target: ExactProcess, signal: string): Delivery;
  /** Whether the system has a process group of this number, asked with a signal that is none. */
  groupPresenceOf(pgid: number): GroupPresence;
  /**
   * Sends `signal` to the group `member` is in, while that very life is in it: its start and its group are read in
   * one read, and the signal follows in the same turn. A member that is not in that group is `refused`.
   */
  signalGroupOf(member: ExactProcess, group: { readonly pgid: number; readonly signal: string }): Delivery;
  /** Sends `signal` to the group a child of this process leads, while the child is not yet reaped; after, `gone`. */
  signalChildGroup(child: SessionChild, signal: string): Delivery;
}
