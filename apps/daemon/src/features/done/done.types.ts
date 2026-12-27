import type { EpisodeId } from "#kernel/episode-id.ts";
import type { SeatName } from "#kernel/seat-name.ts";

/*
 * A seat's own Done (docs/architecture.md, "A seat's own Done"): the final result one run of a seat recorded, the
 * work that run was last asked for, and what the daemon decides when a seat says it is done.
 */

/** The final result one run recorded. A run records at most one, and it is never replaced. */
export interface DoneRecord {
  readonly episode: EpisodeId;
  /** The name the seat's process was launched under. */
  readonly seat: SeatName;
  readonly result: string;
  /** Wall ms when it was recorded. */
  readonly doneAt: number;
  /** The work id the Done named, which was the run's current work then; undefined when the run had none. */
  readonly workId: string | undefined;
}

/** The work a run was last asked for: the latest accepted `sendMessage` to that run that carried a work id. */
export interface RunWork {
  readonly episode: EpisodeId;
  readonly workId: string;
  /** The outbox message that carried it, whose own work id the store keeps beside the run's. */
  readonly messageId: string;
  /** Wall ms when the message carrying it was accepted. */
  readonly setAt: number;
}

/**
 * Active work cleared from a run by an input without a work id, with the run's revision right after the clear so a
 * later restore puts it back only if nothing changed the run's work since.
 */
export interface ClearedWork {
  readonly episode: EpisodeId;
  readonly work: RunWork;
  readonly revision: number;
}

/** The address and idempotency key a name-addressed message was accepted under. */
export interface WorkMessageKey {
  /** The seat as the sender named it. */
  readonly recipient: SeatName;
  readonly idempotencyKey: string;
}

/** One accepted name-addressed keyed message for a run, recorded under every name the seat answered to then. */
export interface RecordedMessageKey {
  readonly episode: EpisodeId;
  readonly recipients: readonly SeatName[];
  readonly idempotencyKey: string;
  readonly messageId: string;
}

/** A seat's live run, as the Done gate reads it at the moment the Done arrives. */
export interface DoneEpisode {
  readonly seat: SeatName;
  readonly episode: EpisodeId;
  /** A pipe seat's input belongs to the program that started it, which seatd cannot see into. */
  readonly isPipe: boolean;
  /** A disposable seat, which has no seat token and is stopped through its isolation. */
  readonly isIsolated: boolean;
}

/**
 * What waits to reach the run and has not: outbox messages still queued, ones typed whose arrival is not yet
 * confirmed, and turn-inbox messages not yet taken by the program.
 */
export interface UndeliveredWork {
  readonly queued: number;
  readonly unconfirmed: number;
  readonly turns: number;
}

/** Why a Done was refused. A refusal records nothing and closes nothing. */
export type DoneRefusal =
  | { readonly kind: "notASeat"; readonly principal: string }
  | { readonly kind: "notRunning"; readonly seat: SeatName }
  | { readonly kind: "pipeSeat"; readonly seat: SeatName }
  | { readonly kind: "isolatedSeat"; readonly seat: SeatName }
  | {
      readonly kind: "workMismatch";
      readonly current: string | undefined;
      readonly asked: string | undefined;
    }
  /** The work the Done names was the run's until a later input without a work id was accepted and cleared it. */
  | { readonly kind: "workSuperseded"; readonly cleared: string }
  | { readonly kind: "undeliveredWork"; readonly work: UndeliveredWork };

/** What a Done comes to: the receipt already recorded, a new record to make, or a refusal. */
export type DoneDecision =
  | { readonly kind: "repeat"; readonly record: DoneRecord }
  | { readonly kind: "accept"; readonly run: DoneEpisode }
  | { readonly kind: "refuse"; readonly refusal: DoneRefusal };

/** How a run ended without a Done, as the episode store stamped it. */
export interface RecordedEnd {
  readonly reason: string;
  readonly at: number;
  readonly exitCode: number | undefined;
  readonly signal: string | undefined;
}

/**
 * One run's answer to `result`. `unknown` carries why: seatd never infers an end it did not record.
 */
export type RunReading =
  | {
      readonly state: "running";
      readonly seat: SeatName;
      readonly episode: EpisodeId;
      readonly workId: string | undefined;
      readonly lastRefusal: string | undefined;
    }
  | { readonly state: "done"; readonly seat: SeatName; readonly record: DoneRecord }
  | {
      readonly state: "exited";
      readonly seat: SeatName;
      readonly episode: EpisodeId;
      readonly end: RecordedEnd;
    }
  | {
      readonly state: "unknown";
      readonly seat: SeatName;
      readonly episode: EpisodeId | undefined;
      readonly reason: string;
    };
