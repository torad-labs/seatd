import type { InputRefusal, SeatInputRefused } from "#kernel/input-refusal.ts";
import type { Result } from "#kernel/result.ts";
import type { SeatGone } from "#kernel/seat-name.ts";

/*
 * What a terminal answers a write with: it took the bytes, or it did not and says why (docs/architecture.md).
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

/**
 * What pressure cost one generation of a seat, counted from its start (`seat-pressure.service.ts`): the input its
 * terminal refused, by reason, and how often the terminal holder dropped output it never delivered. A new generation
 * starts from nothing, and so does every generation a restarted daemon takes over: the counts live in this daemon.
 */
interface SeatPressureCounts {
  readonly inputRefused: Map<InputRefusal, number>;
  outputGaps: number;
}

/** The pressure on a seat's generation now, and what it cost since the generation began. */
interface SeatPressure {
  /** Why a keystroke written now would be refused; undefined when it would be taken, or the seat is not live. */
  readonly inputBlocked: InputRefusal | undefined;
  /** Caller input refused since the generation began, by reason, each reason in the order it first happened. */
  readonly inputRefused: ReadonlyMap<InputRefusal, number>;
  /**
   * How often output never reached this daemon: the holder dropped unread output, or the replay a takeover found was
   * cut.
   */
  readonly outputGaps: number;
}

export type { SeatPressure, SeatPressureCounts, SeatWriteFailure, WriteOptions, WriteOutcome };
