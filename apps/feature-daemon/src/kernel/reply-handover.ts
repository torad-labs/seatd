/**
 * What a reply carries that is the caller's only once the reply reaches it: a channel's signal, handed to the wait
 * it woke. It settles once: `delivered` when the reply's frame was written whole to the caller's socket, `returned`
 * when it never will be, because the connection was lost before the write or the write failed. The first call
 * answers true; a later one changes nothing and answers false. A returned signal goes back to its channel, as if the
 * wait had never been woken.
 *
 * One case is beyond this: a frame written whole into the socket of a client that dies before reading it counts as
 * delivered. Wire protocol 1 has no acknowledgment from the client, so the daemon cannot tell that client from one
 * that read its reply and then closed, as `seatd wait-for` does.
 */
export interface ReplyHandover {
  delivered(): boolean;
  returned(): boolean;
}

/** A handover with one owner at a time: the first claim takes it, and every later claim gets nothing. */
export interface HandoverClaim {
  claim(): ReplyHandover | undefined;
}

/**
 * A reply whose result carries a handover. The connection that writes it claims the handover with the frame it
 * queues; whoever held the reply before gives back a handover no one claimed.
 */
export interface HandedReply<Result> {
  readonly kind: "handedReply";
  readonly result: Result;
  readonly handover: HandoverClaim;
}

/** Puts a handover under one owner at a time. */
export function claimOnce(handover: ReplyHandover): HandoverClaim {
  let held: ReplyHandover | undefined = handover;
  return {
    claim: (): ReplyHandover | undefined => {
      const taken = held;
      held = undefined;
      return taken;
    },
  };
}

/** Gives back the handover of a reply no one claimed: its frame will never be written. Any other reply holds none. */
export function returnUnclaimed(reply: {
  readonly kind: string;
  readonly handover?: HandoverClaim | undefined;
}): void {
  reply.handover?.claim()?.returned();
}
