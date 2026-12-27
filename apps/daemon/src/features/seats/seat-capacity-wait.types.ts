/*
 * A caller waiting for a seat slot (`waitCapacity`): what it asks, what it is answered, and what the seat service
 * holds for it while it waits.
 */

/** The admission test's count as a waiter is answered, and how many other callers were waiting then. */
export interface CapacityReading {
  readonly occupied: number;
  readonly survivors: number;
  readonly maxSeats: number;
  readonly isSurvivorSetKnown: boolean;
  readonly waiters: number;
}

/**
 * `available`: a spawn would be admitted now. `full`: the deadline came first, or a deadline of 0 only looked.
 * `hasWaited` says whether the caller was held, or waited to its deadline for the host's answer. `dropped`: the
 * caller's connection closed, and no one hears it.
 * `quiesced`: the daemon quiesced for its restart, which takes no spawn, so the caller asks the next daemon.
 */
export type CapacityWaitOutcome =
  | {
      readonly kind: "available" | "full";
      readonly reading: CapacityReading;
      readonly hasWaited: boolean;
    }
  | { readonly kind: "dropped" }
  | { readonly kind: "quiesced" };

export interface CapacityWaitRequest {
  /** How long the caller waits at most, from its arrival; 0 only looks. */
  readonly timeoutMs: number;
  /** Aborts when the caller's connection closes, which lets the caller go. */
  readonly connectionLost?: AbortSignal | undefined;
}

/** One caller held for a slot. Answering it lets go of everything held for it, and a second answer does nothing. */
export interface CapacityWaiter {
  answer(outcome: CapacityWaitOutcome): void;
  /**
   * Asks the host now, for every held caller, what a spawn refused at this moment would ask first: a slot a seat freed
   * can be one the last survivor scan, taken while that seat ran, still counts against the ceiling.
   */
  askAgain(): void;
}
