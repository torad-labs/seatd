import type { EpisodeId } from "#kernel/episode-id.ts";
import type { SeatName } from "#kernel/seat-name.ts";
import type { LauncherWait } from "./submit.port.ts";

/** A completed native write still needs transcript confirmation; ambiguous writes are never replayed. */
export type MessageChannelOutcome =
  /** Bytes were written, but this protocol has no synchronous receipt: the transcript must confirm. */
  | { readonly kind: "sent" }
  | { readonly kind: "refused"; readonly reason: string; readonly retryable?: true }
  | ChannelWait
  | { readonly kind: "uncertain"; readonly reason: string };

/** No bytes were written: a pipe seat's launcher takes no line now, though it may later. */
export interface ChannelWait extends LauncherWait {
  readonly kind: "waits";
}

export interface ChannelMessage {
  readonly recipient: SeatName;
  readonly sender: string;
  readonly messageId: string;
  readonly text: string;
  /** The session the message was sent to (`StoredDelivery.recipientSession`): a pipe seat's input takes no other's. */
  readonly session: EpisodeId | undefined;
}

/** The peer session whose transcript is authoritative for this prepared native write. */
export interface NativeConfirmationTarget {
  readonly sessionId: string;
}

export type PreparedMessage =
  | { readonly kind: "deferred" }
  | { readonly kind: "refused"; readonly reason: string; readonly retryable?: true }
  | ChannelWait
  | {
      readonly kind: "ready";
      readonly target: NativeConfirmationTarget;
      send(): Promise<MessageChannelOutcome>;
    };

/** A configured native channel never falls back to terminal input when discovery or sending fails. */
export interface MessageChannel {
  supports(seat: SeatName): boolean;
  /** Resolve and reserve before durable intent. Deferred means no bytes and no intent. */
  prepare(
    message: ChannelMessage,
    outstanding: number,
    receipt?: { readonly text: string; readonly at: number },
  ): PreparedMessage;
}
