import type { SeatName } from "#kernel/seat-name.ts";

/** Newest transcript for one seat (docs/cli-reference.md §8). */
export interface TranscriptSource {
  readonly path: string;
}

/**
 * Messaging feature -> transcript files (docs/cli-reference.md §8).
 * Implements the Fleet normalization + distinct-turn rules (docs/cli-reference.md §4.4).
 */
export interface TranscriptPort {
  /**
   * False only when the seat's provider is known to keep no transcript this port reads: its harness
   * profile names none (docs/cli-reference.md §4.4, docs/harness-profiles.md). A transcript that does not
   * exist yet, or a provider that is not known yet, is not "none": the file can still appear, so `locate`
   * answering undefined says nothing about this.
   */
  keepsTranscript(seat: SeatName): boolean;
  /**
   * The seat's current transcript, or the exact native peer session when sessionId is present. A supplied
   * native session never falls through to unrelated seat discovery.
   */
  locate(seat: SeatName, sessionId?: string): TranscriptSource | undefined;
  /**
   * Current byte size; enqueue records it as the baseline. Undefined while no file is there; a file that is
   * there but cannot be sized throws, so an unreadable transcript is never mistaken for one not written yet.
   */
  size(path: string): number | undefined;
  /**
   * Occurrences of the normalized stamped text in [fromByte, toByte). A file that cannot be opened or read
   * throws: an unreadable transcript is never counted as one holding zero matches (docs/cli-reference.md §4.4).
   */
  countMatches(
    path: string,
    options: {
      readonly fromByte: number;
      readonly toByte: number;
      readonly normalized: string;
      /** Native only: match a verified peer origin frame id, not user text or a receiver-local delivery id. */
      readonly nativeMessageId?: string | undefined;
    },
  ): number;
  /**
   * The normalization `countMatches` matches with: every run of whitespace collapsed to one space, trimmed. The
   * messaging service stores a message's match text through it, so the text it counts and the turns it reads
   * are normalized by one function (docs/cli-reference.md §4.3).
   */
  normalize(text: string): string;
}
