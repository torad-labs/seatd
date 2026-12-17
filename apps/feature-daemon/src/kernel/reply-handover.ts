/**
 * What a reply carries that is the caller's only once the reply reaches it: a channel's signal, handed to the wait
 * it woke. Whoever holds the reply holds this, and settles it exactly once: `delivered` when the reply's frame was
 * written whole to the caller's socket, `returned` when it never will be, because the connection was lost before
 * the write or the write failed. A returned signal goes back to its channel, as if the wait had never been woken.
 *
 * One case is beyond this: a frame written whole into the socket of a client that dies before reading it counts as
 * delivered. Wire protocol 1 has no acknowledgment from the client, so the daemon cannot tell that client from one
 * that read its reply and then closed, as `seatd wait-for` does.
 */
export interface ReplyHandover {
  delivered(): void;
  returned(): void;
}

/** A reply whose result carries a handover: the connection writing it settles the handover by how the write went. */
export interface HandedReply<Result> {
  readonly kind: "handedReply";
  readonly result: Result;
  readonly handover: ReplyHandover;
}
