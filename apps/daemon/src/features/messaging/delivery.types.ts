import type { EpisodeId } from "#kernel/episode-id.ts";
import type { SeatName } from "#kernel/seat-name.ts";

/** A known failure kind stored on a failed row (never the wire reader's `"unknown"` fallback). */
export type StoredFailureKind =
  | "draft-in-input"
  | "draft-in-composer"
  | "screen-holds-text"
  | "input-hidden"
  | "input-not-shown"
  | "launcher-not-asking";

/**
 * What a row that was not sent yet waits for, as `deliveryStatus` names it. A modal (`HoldReason`) or a draft in the
 * input ends when a person acts, and the rest when the program or its launcher does; nothing was typed meanwhile.
 */
export type WaitReason =
  | HoldReason
  | "draft-in-input"
  | "draft-in-composer"
  | "screen-holds-text"
  | "input-not-shown"
  | "launcher-busy"
  | "launcher-not-asking"
  | "seat-reconnecting"
  | "terminal-unreachable";

/** Wall ms from the daemon's Clock. */
export type WallMs = number;

/** The six outbox states. Unverifiable never replays; a queried late native receipt may confirm it. */
export type DeliveryStateKind = "queued" | "actuating" | "actuated" | "confirmed" | "unverifiable" | "failed";

export interface DeliveryState {
  readonly kind: DeliveryStateKind;
  /** Only failed carries a reason. */
  readonly reason?: string;
}

/** Inputs the pure machine handles (docs/cli-reference.md §4.2 table). */
export type DeliveryEvent =
  | { readonly kind: "actuationStarted" }
  | { readonly kind: "actuationOk" }
  | { readonly kind: "actuationUncertain" }
  /** The turn found the input could not take the message now, and nothing was typed or written: it waits again. */
  | { readonly kind: "actuationDeferred" }
  | { readonly kind: "actuationRefused"; readonly reason: string }
  /**
   * The message's body is too short to tell its turn from another's in a transcript (docs/cli-reference.md §4.4),
   * so the closed loop's own answer decides: confirmed when it saw the text submitted, unverifiable when it did not.
   */
  | { readonly kind: "tooShort"; readonly isSubmitSeen: boolean }
  | { readonly kind: "providerNotConfirmable" }
  | { readonly kind: "transcriptMatch" }
  /** Positive late native receipt may resolve uncertainty, never replay it. */
  | { readonly kind: "lateNativeTranscriptMatch" }
  | { readonly kind: "confirmExpired" }
  | { readonly kind: "seatGone" };

export interface DeliveryEffect {
  readonly kind: "rejected";
  readonly event: DeliveryEvent["kind"];
  readonly state: DeliveryStateKind;
}

export interface DeliveryTransition {
  readonly state: DeliveryState;
  readonly effects: readonly DeliveryEffect[];
}

/** One row of message_outbox (docs/cli-reference.md §4.1). */
export interface StoredDelivery {
  readonly messageId: string;
  readonly sender: string;
  readonly recipient: SeatName;
  /** Only an explicit seat_<episode> address pins the row. The name still keys its lane and input turn. */
  readonly recipientEpisode?: EpisodeId | undefined;
  /** Daemon-managed and caller-selected keys cannot claim one another's receipts. */
  readonly isManaged?: boolean | undefined;
  /** True when a name-addressed send was auto-pinned to a live run, keeping its key in the named namespace. */
  readonly isNamedKey?: boolean | undefined;
  /**
   * The session the message was sent to when the daemon took it (`SubmitPort.sessionOf`): its pinned episode's, or
   * the one its recipient ran or waited to have registered again. The one session its turn may reach; undefined
   * when the recipient had none.
   */
  readonly recipientSession?: EpisodeId | undefined;
  /** The stamped text `${sender}: ${collapsed}` (docs/cli-reference.md §4.3). */
  readonly text: string;
  /** Terminal: normalized stamped text or hash. Native: daemon-generated frame id, matched against peer origin metadata. */
  readonly normalizedHash: string;
  readonly idempotencyKey: string | undefined;
  /** The resolved route; undefined is reserved for rows without a route choice. */
  readonly delivery?: "terminal" | "channel" | undefined;
  /**
   * The registered Claude session selected before native intent was persisted. A receipt always reads this
   * session's transcript after a restart; rows written before native target persistence fall back to the seat.
   */
  readonly nativeSessionId?: string | undefined;
  readonly state: DeliveryStateKind;
  readonly attempts: number;
  readonly failureReason: string | undefined;
  readonly failureKind?: StoredFailureKind | undefined;
  /**
   * The transcript's byte size when the baseline was taken (docs/cli-reference.md §4.4): at enqueue, or for a row
   * that had none then, just before its paste or at the first poll that finds the file. 0 when the seat's
   * transcript path was known and nothing was written to it yet. Undefined while no transcript could be attributed
   * to the seat at all, which is an unknown baseline, never an empty one.
   */
  readonly baselineBytes: number | undefined;
  /** The message's occurrences already in the transcript when the baseline was taken; 0 while it is unknown. */
  readonly priorMatches: number;
  readonly enqueuedAt: WallMs;
  readonly updatedAt: WallMs;
  readonly screenHash: number | undefined;
  readonly actuatedAt: WallMs | undefined;
  /**
   * Driver state: the first wall ms the actuation was held for a modal (docs/cli-reference.md §4.5). It is
   * persisted, and is the proof that nothing was pasted: a
   * row turns `actuating` without it only in the intent write, the last write before the paste, inside the
   * seat's input turn. So an `actuating` row that still carries it was never submitted, and one that does not
   * may have been.
   */
  readonly heldAt?: WallMs | undefined;
  /** Driver state: what the hold waits for, persisted beside `heldAt`, so a restarted daemon still says it. */
  readonly holdReason?: HoldReason | undefined;
  /**
   * Driver state: the transcript occurrence this row confirmed on (docs/cli-reference.md §4.4, one claim per
   * outbox row, ever). Persisted, so a restart cannot hand an occurrence a confirmed row already took to a
   * later message with the same text.
   */
  readonly claim?: DeliveryClaim | undefined;
  /**
   * Why the last confirmation poll left this row `actuated` (docs/cli-reference.md §4.4). Written only when it
   * changes, kept when the deadline settles the row `unverifiable`, and cleared when the row confirms.
   */
  readonly lastCheck?: DeliveryCheck | undefined;
}

/**
 * What one confirmation poll found when it could not confirm the row (docs/cli-reference.md §4.4):
 *
 * - `transcript-missing`: there is no transcript file to read yet: none is located for the seat, or the
 *   located file is not written.
 * - `transcript-unreadable`: the file is there but could not be sized or read (its permissions, or a
 *   rotation in the middle of the read). It is never counted as zero matches.
 * - `no-new-match`: the file was read, and holds no occurrence of the message past its baseline that a
 *   confirmed row has not already taken.
 * - `claims-unreadable`: a new occurrence is there, but the outbox could not say which occurrences confirmed
 *   rows already hold, so none can be taken.
 */
export type DeliveryCheck =
  | "transcript-missing"
  | "transcript-unreadable"
  | "no-new-match"
  | "claims-unreadable";

/**
 * Why a held row is held (docs/cli-reference.md §4.5): `modal-held` when the last probe saw a modal, and
 * `modal-probe-failed` when it could not read the frame, which is not reported as a modal.
 */
export type HoldReason = "modal-held" | "modal-probe-failed";

/** One transcript occurrence of a message's normalized text: the file and which match it was (1-based). */
export interface DeliveryClaim {
  readonly path: string;
  readonly ordinal: number;
}

/** Accepted receipt — never claims delivered (docs/cli-reference.md §3.2). */
export interface SendReceipt {
  readonly messageId: string;
  readonly state: DeliveryStateKind;
}

/**
 * Why `sendMessage` refused a message: a malformed one, or a send pinned to an episode whose key a row from before
 * schema 22 holds for a worker the store cannot place, which could be this send's own earlier attempt (`messageId`).
 * Refusing it keeps a retry from being delivered twice. A recipient the daemon does not know is refused by dispatch
 * before messaging is asked (docs/cli-reference.md §3.4), since only dispatch knows the live seats.
 */
/** The work a send asks for (`seat-done`), which the root's Done gate binds to the run; the outbox ignores it. */
export interface WorkBoundSend {
  readonly workId?: string | undefined;
}

export type SendFailure =
  | { readonly kind: "malformed"; readonly reason: string }
  | { readonly kind: "keyUncertain"; readonly reason: string; readonly messageId: string }
  /** A gate in front of the outbox refused the message, which was not queued: a seat closing after its Done. */
  | { readonly kind: "refused"; readonly reason: string };
