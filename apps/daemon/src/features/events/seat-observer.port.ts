import type { DeliveryOutcome, ScopedSeatEvent, ScopedWantedKind, SeatEvent } from "./event.types.ts";

/**
 * One consumer of a seat's events. A connection in `server/` implements it, and owns the queue and
 * the socket behind it.
 *
 * `shouldReceiveOutput` separates the two kinds of consumer the legacy has: an attach observer
 * receives the output bytes, a subscriber receives only the event kinds
 * (`server/SocketServer.kt:472-498`). The events service delivers the output event to both; the
 * server layer encodes the subscriber's copy through the payload-free `eventFrame`
 * (`server/SocketServer.kt:1229-1244`, shape at `:472-475`).
 *
 * `deliver` returns `overflow` when this observer cannot hold what it was given. The observer drops
 * its own queued output at that moment, and the events service then sends it one `diverged` event
 * and stops sending it output until `observerDrained` reports its socket drained
 * (`server/SocketServer.kt:1263-1302,1343-1364`).
 */
export interface SeatObserver {
  readonly shouldReceiveOutput: boolean;
  readonly shouldWatchActivity?: boolean;
  /** Event kinds a `subscribe` caller narrowed its single-seat stream to (`subscribe-filter`); undefined for all. */
  readonly wantedEvents?: ReadonlySet<string> | undefined;
  deliver(event: SeatEvent): DeliveryOutcome;
}

/**
 * One consumer of group-scoped or daemon-wide push events (`subscribe-events`). `kinds` is what it narrowed its
 * stream to, undefined for every kind: the events service never offers it any other, so an output event costs a
 * subscriber that left output out nothing, and it is counted against its own cap. `takesAssessed` is set by one that
 * asked for the assessed state: it is also told when that changes while the seat's activity keeps its word.
 */
export interface ScopedSeatObserver {
  readonly kinds?: ReadonlySet<ScopedWantedKind> | undefined;
  readonly takesAssessed?: boolean | undefined;
  deliver(event: ScopedSeatEvent): DeliveryOutcome;
}
