import type { ProcessIdentity, Read } from "./process-facts.port.ts";
import type { ProcessStart } from "./process-start.ts";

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

/**
 * What the caller knows of the process whose pid is a group's number, which led the group when it began: `life`, that
 * life by its start; `child`, the caller's own child, whose number no other process can have until it is reaped and
 * any process may have after; `unread`, nothing.
 */
export type GroupLeader =
  | { readonly kind: "life"; readonly start: ProcessStart }
  | { readonly kind: "child"; readonly isReaped: boolean }
  | { readonly kind: "unread" };

/** A process group: its number, and what is known of the process that led it. */
export interface ProcessGroup {
  readonly pgid: number;
  readonly leader: GroupLeader;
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
  /** Whether the system has a process group of this number, asked with a signal that is none; 1 is `unknown`. */
  groupPresenceOf(pgid: number): GroupPresence;
  /**
   * Sends `signal` to the group, reached through any live member of it: the leader may have exited, reaped or not, and
   * its children still hold the group. `gone` when the group has no live member, or when another life holds the
   * leader's number (which no process can be given while the group still has a member); nothing is sent then. Group 1
   * is `unknown` and is sent nothing, as kill(2) takes its number for every process (`isGroupNumber`, kill-answers.ts).
   */
  signalGroup(group: ProcessGroup, signal: string): Delivery;
}
