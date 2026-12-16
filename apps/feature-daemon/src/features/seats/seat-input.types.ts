import type { Result } from "#kernel/result.ts";
import type { SeatName } from "#kernel/seat-name.ts";
import type { SeatGone } from "./seat.types.ts";

/*
 * What a terminal answers a write with: it took the bytes, or it did not and says why (20-terminal-holder.md).
 */

/**
 * Why a terminal did not take bytes written for it. Every reason but `holderLost` is known before anything was sent,
 * so the caller may try again: `holderUnreachable` (no connection to the terminal holder just now), `holderBacklogged`
 * (the holder is not reading and the input already queued for it is at its limit), `holderDetached` (this daemon's
 * connection to the holder is ending or ended), `terminalClosed` (the terminal is closed or its process ended),
 * `tooLarge` (more than one frame holds). `holderLost` is not known: the connection failed while the bytes were being
 * handed over, so some, all or none may have reached the terminal, and the caller must not send them blindly again.
 */
type InputRefusal =
  | "holderUnreachable"
  | "holderBacklogged"
  | "holderDetached"
  | "holderLost"
  | "terminalClosed"
  | "tooLarge";

/**
 * What a process answers a write with: the terminal took the bytes in order, or it did not. A refusal other than
 * `holderLost` means none were sent, now or later, and the caller may try again. `holderLost` is different: the
 * connection failed while the bytes were being handed over, so whether any arrived is unknown, and nothing sends
 * them again. A caller that sees it reads the terminal before it writes more.
 */
type WriteOutcome = Result<void, InputRefusal>;

/**
 * The seat is live but its terminal did not take the bytes, and nothing will send them later: none were sent, or, for
 * `holderLost`, it is not known.
 */
interface SeatInputRefused {
  readonly kind: "inputRefused";
  readonly seat: SeatName;
  readonly reason: InputRefusal;
}

/** Why bytes written for a seat were not taken. */
type SeatWriteFailure = SeatGone | SeatInputRefused;

/** What a caller may ask of a write to a seat. */
interface WriteOptions {
  /**
   * Runs after preflight, before queueing or typing. Records admission, not eventual delivery.
   * A throw refuses the write, with none sent.
   */
  beforeTyping?(): void;
}

export type { InputRefusal, SeatInputRefused, SeatWriteFailure, WriteOptions, WriteOutcome };
