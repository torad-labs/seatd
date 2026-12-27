import type { EpisodeId } from "#kernel/episode-id.ts";
import type { SeatName } from "#kernel/seat-name.ts";
import type { SeatState } from "./seat.types.ts";

type WithoutRevision<F> = F extends SeatFact ? Omit<F, "revision"> : never;

/** A phase a seat's record can stand in; `removed` is no phase but the record's end, which is its own fact. */
export type SeatPhase = Exclude<SeatState["kind"], "removed">;

/** What a change to a seat's screen was. A resize or a write is not a change of screen, so it is no fact. */
export type SeatScreenChange = "opened" | "restored" | "reset" | "truncated" | "frozen" | "closed";

/**
 * A named fact about a seat: what happened, published only after the registry holds the state it describes and the
 * transition that made it has run all its effects. A transition whose effect throws publishes the record its earlier
 * effects left in the registry; whatever moves the seat on from there publishes its own. A launch's success path is
 * tentative: its facts of the launching seat are dropped if the launch answers failure.
 *
 * `revision` orders the facts of one daemon process, one per fact, with no gaps; a reader keys a read by `seat` and
 * `episode`, never by `revision` across a daemon restart. `episode` is the generation a reader keys on; it is
 * undefined only before a seat's first episode opens (a spawn still starting, or one that never did). `pid` is the
 * leader the record names as of the fact.
 */
export type SeatFact =
  | {
      readonly kind: "entered";
      readonly revision: number;
      readonly seat: SeatName;
      readonly episode: EpisodeId | undefined;
      readonly pid: number | undefined;
      readonly from: SeatPhase;
      readonly phase: SeatPhase;
    }
  | {
      /** A live seat's program was replaced under it (docs/architecture.md section 2.1): same episode, a new leader. */
      readonly kind: "leaderReplaced";
      readonly revision: number;
      readonly seat: SeatName;
      readonly episode: EpisodeId | undefined;
      readonly pid: number | undefined;
      readonly previousPid: number | undefined;
    }
  | {
      readonly kind: "removed";
      readonly revision: number;
      readonly seat: SeatName;
      readonly episode: EpisodeId | undefined;
    }
  | {
      readonly kind: "screen";
      readonly revision: number;
      readonly seat: SeatName;
      readonly change: SeatScreenChange;
    };

/** A fact as its transition commits it, before the outbox numbers it. */
export type CommittedSeatFact = WithoutRevision<SeatFact>;

/**
 * Where the seat service publishes its facts. Every fact reaches it once, in commit order, after the outermost seat
 * operation that committed it has returned; a reader runs in no transition and cannot change one. A reader that
 * throws is logged and the facts after it still go out.
 */
export interface SeatFacts {
  published(fact: SeatFact): void;
}
