import type { Result } from "@seatd/protocol/protocol-result";
import type { DoneResult } from "@seatd/protocol/verb-done";
import type { SeatResult } from "@seatd/protocol/verb-seat-result";
import type { ClientFailure } from "./client-failure.ts";

/** A seat's final result, and the work it answers when its run has a current work id. */
export interface DoneRequest {
  readonly result: string;
  readonly workId?: string | undefined;
}

/** One run of a seat: the asked `seat_<episode>`, or the seat's current or latest run. */
export interface ResultRequest {
  readonly seat: string;
  readonly episode?: string | undefined;
}

/** A seat's own Done and the reading of a run's end, behind `seat-done`; refused `daemon-too-old` without it. */
export interface SeatDoneClientVerbs {
  /**
   * Ends the caller's own run with its final result. Only a connection made with a seat's own token can: the daemon
   * records the result for that token's run, answers the receipt, and stops the run once this connection closes.
   * A refusal records and closes nothing.
   */
  done(request: DoneRequest): Promise<Result<DoneResult, ClientFailure>>;
  /** How one run of a seat ended: `running`, `done`, `exited` or `unknown`. It consumes nothing. */
  result(request: ResultRequest): Promise<Result<SeatResult, ClientFailure>>;
}
