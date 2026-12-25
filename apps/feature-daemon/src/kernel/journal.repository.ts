import type { EpisodeId } from "./episode-id.ts";
import type { SeatName } from "./seat-name.ts";

declare const journalSeqBrand: unique symbol;

/**
 * Every record kind this build journals. The legacy names are kept, so a reader of the old journal
 * ports by mapping names (08-repositories-and-storage.md, "Journal record kinds"). A database a
 * build with claims wrote also holds that extension's kinds, which nothing reads now
 * (17-evaluation-layer.md section 6.5).
 */
export type JournalKind =
  | "seatd_daemon_started"
  | "seatd_daemon_graceful_shutdown"
  | "episode_terminated"
  | "episode_truncation_cause"
  | "spawn_rejected_provider"
  | "spawn_rejected_capacity"
  | "episode_labels_stamped"
  | "attach_token_minted"
  | "attach_write"
  | "submit_refused_shell_seat"
  /** A running seat was renamed (33-session-names.md section 5): `{ from, to }`, keyed by its launched name. */
  | "seat_renamed"
  /**
   * A seat recorded its own Done (docs/architecture.md, "A seat's own Done"): `{ workId, resultBytes }`, the result's
   * length in UTF-8 bytes.
   */
  | "seat_done"
  /** A seat's Done was refused, which changed nothing: `{ reason }`, the slugged reason the caller was told. */
  | "seat_done_refused";

/** A JSON value, as the `body` column stores it. */
export type JsonValue =
  | string
  | number
  | boolean
  | null
  | readonly JsonValue[]
  | { readonly [key: string]: JsonValue };

/** The record's own fields, stored as JSON. A kind with no fields has an empty body. */
export interface JournalBody {
  readonly [key: string]: JsonValue;
}

/** A record's position in the journal. Later records have larger numbers. */
export type JournalSeq = number & { readonly [journalSeqBrand]: "JournalSeq" };

/** A record to append. The repository stamps the time and assigns the sequence. */
export interface JournalEntry {
  readonly kind: JournalKind;
  readonly seat: SeatName | undefined;
  readonly episode: EpisodeId | undefined;
  readonly body: JournalBody;
}

/**
 * A record as read back. Its kind is whatever kind the build that wrote it journaled, this build's or an
 * extension's, so it is read as a string and never asserted into JournalKind.
 */
export interface StoredJournalEntry extends Omit<JournalEntry, "kind"> {
  readonly kind: string;
  readonly seq: JournalSeq;
  /** Wall time in ms when it was appended. */
  readonly at: number;
}

/**
 * The lifecycle journal, written by seats, access and the server's attribution. Synchronous: a prepared
 * insert in WAL mode costs microseconds and never runs on the output path.
 */
export interface JournalRepository {
  append(entry: JournalEntry): JournalSeq;
  /** Up to `limit` records with a sequence above `seq`, oldest first. */
  since(seq: JournalSeq, limit: number): readonly StoredJournalEntry[];
  /**
   * Deletes up to `limit` of the records appended at `overBy` or before, oldest first, and answers how many. The
   * newest record always stays, so the sequences given after it are still larger than any given before.
   */
  prune(overBy: number, limit: number): number;
}
