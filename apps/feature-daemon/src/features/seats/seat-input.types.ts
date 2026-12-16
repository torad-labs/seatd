import type { InputRefusal, SeatInputRefused } from "#kernel/input-refusal.ts";
import type { Result } from "#kernel/result.ts";
import type { SeatGone } from "./seat.types.ts";

/*
 * What a terminal answers a write with: it took the bytes, or it did not and says why (20-terminal-holder.md).
 */

/**
 * What a process answers a write with: the terminal took the bytes in order, or it did not. A refusal other than
 * `holderLost` means none were sent, now or later, and the caller may try again. `holderLost` is different: the
 * connection failed while the bytes were being handed over, so whether any arrived is unknown, and nothing sends
 * them again. A caller that sees it reads the terminal before it writes more.
 */
type WriteOutcome = Result<void, InputRefusal>;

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

export type { SeatWriteFailure, WriteOptions, WriteOutcome };
