import type { SeatName } from "#kernel/seat-name.ts";
import { MIN_MATCH_LENGTH, messageBody } from "./delivery.policy.ts";
import type { StoredDelivery } from "./delivery.types.ts";
import { isCurrentRecipient, type MessagingState } from "./messaging-state.service.ts";

/** The seat's transcript as it is now: its file, its size (undefined while nothing is written) and the matches in it. */
interface TranscriptRead {
  readonly path: string;
  readonly size: number | undefined;
  readonly matches: number;
}

/** The two fields of a row that a baseline sets; none when there is no baseline to set them from. */
interface BaselineChanges {
  readonly baselineBytes?: number;
  readonly priorMatches?: number;
}

function lookAtNativeReceipt(state: MessagingState, delivery: StoredDelivery): TranscriptLook {
  const source = state.transcripts.locate(delivery.recipient, delivery.nativeSessionId);
  if (source === undefined) {
    return { kind: "unanswered", check: "transcript-missing", adopted: undefined };
  }
  const size = state.transcripts.size(source.path);
  if (size === undefined) {
    return { kind: "unanswered", check: "transcript-missing", adopted: undefined };
  }
  let fromByte = 0;
  if (
    state.baselinePaths.get(delivery.messageId) === source.path &&
    delivery.baselineBytes !== undefined &&
    delivery.baselineBytes <= size
  ) {
    fromByte = delivery.baselineBytes;
  }
  const total = state.transcripts.countMatches(source.path, {
    fromByte,
    toByte: size,
    normalized: delivery.messageId,
    nativeMessageId: delivery.messageId,
  });
  return { kind: "counted", path: source.path, total, prior: 0, adopted: undefined };
}

function baselineOf(read: TranscriptRead): Baseline {
  return { path: read.path, baselineBytes: read.size ?? 0, priorMatches: read.matches };
}

/** Undefined when no transcript can be attributed to the seat. A file that cannot be read throws. */
function readTranscript(
  state: MessagingState,
  seat: SeatName,
  normalized: string,
): TranscriptRead | undefined {
  const { transcripts } = state;
  const source = transcripts.locate(seat);
  if (source === undefined) {
    return undefined;
  }
  const size = transcripts.size(source.path);
  if (size === undefined) {
    return { path: source.path, size, matches: 0 };
  }
  const matches = transcripts.countMatches(source.path, { fromByte: 0, toByte: size, normalized });
  return { path: source.path, size, matches };
}

/**
 * The matches in the confirm-time file that were there before the message was pasted (docs/cli-reference.md
 * §4.4: `countMatches(path, 0, baseline)` on the file the poll reads, never the file the baseline was read from).
 * The baseline is the file the seat wrote just before the paste (see writeIntent), so a session started
 * between the send and the paste is already the baseline's file.
 *
 * - The confirm file is the one the baseline was read from: the count taken then is exactly that.
 * - It is another file (the seat ran `/clear` or compacted after the paste, and its agent began a new session)
 *   or the baseline's file is no longer remembered (a restart): a file shorter than the baseline cannot be the
 *   baseline's file, because a transcript only grows, so all it holds landed after the paste and none of the
 *   old file's copies count against it. A file at least that long is counted over the baseline's span.
 */
function priorMatches(
  state: MessagingState,
  delivery: StoredDelivery,
  baseline: { readonly bytes: number; readonly transcript: { readonly path: string; readonly size: number } },
): number {
  const { transcript } = baseline;
  if (state.baselinePaths.get(delivery.messageId) === transcript.path) {
    return delivery.priorMatches;
  }
  if (transcript.size < baseline.bytes) {
    return 0;
  }
  return state.transcripts.countMatches(transcript.path, {
    fromByte: 0,
    toByte: baseline.bytes,
    normalized: delivery.normalizedHash,
  });
}

/** What a transcript that was found and counted says, against the baseline the row has or takes now. */
function lookAtRead(state: MessagingState, delivery: StoredDelivery, read: TranscriptRead): TranscriptLook {
  const { baselineBytes } = delivery;
  const { path, size, matches } = read;
  if (baselineBytes === undefined) {
    const adopted = baselineOf(read);
    if (size === undefined) {
      return { kind: "unanswered", check: "transcript-missing", adopted };
    }
    return { kind: "counted", path, total: matches, prior: matches, adopted };
  }
  if (size === undefined) {
    return { kind: "unanswered", check: "transcript-missing", adopted: undefined };
  }
  const prior = priorMatches(state, delivery, { bytes: baselineBytes, transcript: { path, size } });
  return { kind: "counted", path, total: matches, prior, adopted: undefined };
}

/** A row's transcript baseline: the file it was read from, its size then, and the message's matches already in it. */
export interface Baseline {
  readonly path: string;
  readonly baselineBytes: number;
  readonly priorMatches: number;
}

/**
 * What one confirmation look at the transcript found (docs/cli-reference.md §4.4), with the baseline it took
 * when the row had none.
 */
export type TranscriptLook =
  | {
      readonly kind: "counted";
      readonly path: string;
      readonly total: number;
      readonly prior: number;
      readonly adopted: Baseline | undefined;
    }
  | {
      readonly kind: "unanswered";
      readonly check: "transcript-missing" | "transcript-unreadable";
      readonly adopted: Baseline | undefined;
    };

/** The fields a row takes from a baseline, or none. */
export function baselineChanges(baseline: Baseline | undefined): BaselineChanges {
  if (baseline === undefined) {
    return {};
  }
  return { baselineBytes: baseline.baselineBytes, priorMatches: baseline.priorMatches };
}

/**
 * The baseline as of now (docs/cli-reference.md §4.4). A known path with nothing written to it is a true
 * baseline of 0: no copy of the message can be in a file that is not there. No transcript attributed to the
 * seat at all answers undefined, an unknown baseline, which a later look takes once it finds the file.
 */
export function readBaseline(
  state: MessagingState,
  target: {
    readonly seat: SeatName;
    readonly normalized: string;
    readonly isNative?: boolean;
    readonly nativeSessionId?: string | undefined;
  },
): Baseline | undefined {
  if (target.isNative === true) {
    const source = state.transcripts.locate(target.seat, target.nativeSessionId);
    if (source === undefined) {
      return undefined;
    }
    return { path: source.path, baselineBytes: state.transcripts.size(source.path) ?? 0, priorMatches: 0 };
  }
  const read = readTranscript(state, target.seat, target.normalized);
  if (read === undefined) {
    return undefined;
  }
  return baselineOf(read);
}

/**
 * True when the message's body, the text after its `${sender}: ` stamp, is under 4 characters once
 * normalized. Such a body is inside too many turns for a transcript to tell its own (docs/cli-reference.md
 * §4.4), so no transcript file is read for it at all: not at the send, not before the paste, not after it.
 * The terminal loop's answer alone settles it. Native delivery instead matches its generated frame nonce
 * against verified peer origin metadata, independent of body length or rendered text.
 */
export function isTooShortToMatch(
  state: MessagingState,
  message: {
    readonly text: string;
    readonly sender: string;
    readonly delivery?: "terminal" | "channel" | undefined;
  },
): boolean {
  if (message.delivery === "channel") {
    // A daemon-generated frame nonce, not the short body or a rewritten tag, is the native needle.
    return false;
  }
  return state.transcripts.normalize(messageBody(message.text, message.sender)).length < MIN_MATCH_LENGTH;
}

/**
 * The transcript as it is just before the paste; undefined when it cannot be found or read, and for a message
 * too short to match, which never reads one.
 */
export function baselineBeforePaste(state: MessagingState, delivery: StoredDelivery): Baseline | undefined {
  if (isTooShortToMatch(state, delivery)) {
    return undefined;
  }
  try {
    return readBaseline(state, {
      seat: delivery.recipient,
      normalized: delivery.normalizedHash,
      isNative: delivery.delivery === "channel",
      nativeSessionId: delivery.nativeSessionId,
    });
  } catch (error) {
    state.logger?.warn("transcript baseline read before paste failed", {
      seat: delivery.recipient,
      messageId: delivery.messageId,
      error,
    });
    return undefined;
  }
}

/**
 * True unless the seat's provider is known to keep no transcript. A transcript that is not written yet is not
 * that (the first message to a seat in a folder its agent has never run in is sent before the file exists),
 * and neither is a provider that cannot be read: the row polls and the deadline settles it.
 */
export function keepsTranscript(state: MessagingState, seat: SeatName): boolean {
  try {
    return state.transcripts.keepsTranscript(seat);
  } catch (error) {
    state.logger?.warn("transcript availability probe failed; assuming transcript is kept", {
      seat,
      error,
    });
    return true;
  }
}

/**
 * The confirm-time transcript's matches, and the ones that were there before the send. A transcript that
 * cannot answer says which way it failed: no file to read yet, or a file that cannot be read.
 *
 * A row with no baseline had no transcript attributed to its seat at the send, so nothing says what the file
 * held before it. The first look that finds the file takes it as it is now: its matches become the prior, and
 * only an occurrence after this look can confirm the row. Had the paste already landed by then, the row ends
 * unverifiable, which is honest; it is never confirmed by an older turn.
 */

export function lookAtTranscript(state: MessagingState, delivery: StoredDelivery): TranscriptLook {
  try {
    if (delivery.delivery === "channel") {
      return lookAtNativeReceipt(state, delivery);
    }
    // A replacement's matching words are not evidence that the addressed terminal received this message.
    if (!isCurrentRecipient(state.submit, delivery)) {
      return { kind: "unanswered", check: "transcript-missing", adopted: undefined };
    }
    const read = readTranscript(state, delivery.recipient, delivery.normalizedHash);
    if (read === undefined) {
      return { kind: "unanswered", check: "transcript-missing", adopted: undefined };
    }
    return lookAtRead(state, delivery, read);
  } catch (error) {
    state.logger?.warn("transcript confirmation read failed", {
      seat: delivery.recipient,
      messageId: delivery.messageId,
      error,
    });
    return { kind: "unanswered", check: "transcript-unreadable", adopted: undefined };
  }
}
