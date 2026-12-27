import type { SeatName } from "#kernel/seat-name.ts";

/** One seat as the inbox decides whether it gets a socket (docs/harness-profiles.md, which seats get one). */
interface InboxRun {
  readonly seat: SeatName;
  readonly run: number;
}

interface InboxSeat {
  /** The name the seat was launched under, which stays its key. */
  readonly key: SeatName;
  /** The start of the seat’s open episode. */
  readonly run: number;
  /** The launched name and a live rename's alias. */
  readonly names: readonly string[];
  /**
   * Live, and either its profile has an input box and it is neither a pipe nor a shell seat, or it is a pipe seat
   * whose program's profile names a pipe inbox (docs/harness-profiles.md section 14).
   */
  readonly canTakeTurns: boolean;
  /** A pipe seat: its messages go into its program's input as lines, never typed. */
  readonly isPipe: boolean;
}

/**
 * The seats now, every registered live seat with whether it takes turns. One
 * listed that no longer takes turns has lost its input box to a profile reload. The composition root fills this
 * from the seat service, the live harness catalog and the seat names.
 */
interface InboxSeats {
  list(): readonly InboxSeat[];
  runOf?(seat: SeatName): number | undefined;
  /** Whether the seat's live run recorded its Done and is ending (`seat-done`). */
  isClosing?(seat: SeatName): boolean;
  /** The seat's inbox accepted a new message: the latest input to its live run, which then has no current work. */
  inputAccepted?(seat: SeatName): void;
  /** Whether a pipe run absent from the live table still has its process. */
  isPipeRunAlive?(run: InboxRun): Promise<boolean>;
}

export type { InboxRun, InboxSeat, InboxSeats };
