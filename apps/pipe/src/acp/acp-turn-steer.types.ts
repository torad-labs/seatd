import type { JsonRecord } from "./acp.types.ts";
import type { PeerDelivery } from "./acp-peer.types.ts";

/*
 * Shapes for steering a running `agy` turn from Desktop's queue: a queued user message, the chain of
 * prompts one Desktop turn has sent, the foreground tool calls a steered message is shown after, and
 * the moment the turn's reply is given while background work still holds the prompt open.
 */

/** Who queued a user message: absent or `human` for a typed turn, `peer` for a peer message, or another kind. */
interface QueuedOrigin {
  readonly kind: string;
  /** The schedule a wake-up is of, by which a stopped schedule's waiting wake-ups are withdrawn. */
  readonly taskId?: string | undefined;
}

interface QueuedUserAction {
  readonly kind: "user";
  readonly line: JsonRecord;
  readonly uuid: string;
  readonly isQueued: boolean;
  readonly isProvisional?: true;
  /** Set once Desktop has been shown this message (a steer given back), so it is never shown twice. */
  readonly isReplayed?: boolean | undefined;
  readonly origin?: QueuedOrigin | undefined;
  readonly peerDelivery?: PeerDelivery | undefined;
  /** A peer's enqueue record as it is written, queued during a turn; it rejects when it could not be written. */
  readonly enqueued?: Promise<void> | undefined;
  /**
   * Set on a peer message whose `dequeue` the bridge wrote before giving it to `agy`, which is the only kind a
   * conversation opened after a crash can owe. A read of one of those is worth marking; of anything else, not.
   */
  readonly isTaken?: boolean | undefined;
  /** Its place among the messages steered into `agy`, by which the ones given back go back in order. */
  readonly steerOrder?: number | undefined;
  /**
   * Set on a message sent now while its hooks or a mode change still held it, or while the runner had taken another
   * message for `agy`: the work it stops, the person's message whose turn was running or about to start (none for
   * work `agy` began itself). It stops that work once its hooks let it go, or, when `isAtStart`, as that work's turn
   * starts, whatever still holds it. A later turn is not stopped.
   */
  readonly stopsFor?:
    | { readonly work: QueuedUserAction | undefined; readonly isAtStart?: boolean | undefined }
    | undefined;
  /**
   * Set on a message `agy` was given and had not read when its turn was stopped or `agy` exited: it is given
   * again as the next turn, at once, and shown at `agy`'s read.
   */
  readonly isGivenAgain?: true | undefined;
  /**
   * Set on a message `agy` let go of unread again after it was given back, past a failure, when the person is not
   * shown it (`settleUnread`): it is not given a third time (`givenBack`), and its answer is an error result saying
   * so, in place of the stopped one (`isAnsweredAsStopped`).
   */
  readonly notRunReason?: string | undefined;
}

export type { QueuedOrigin, QueuedUserAction };
