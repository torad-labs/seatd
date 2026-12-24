import type { GridSize } from "#kernel/grid-size.ts";
import type { Logger } from "#kernel/logger.port.ts";
import type { SeatName } from "#kernel/seat-name.ts";
import type { SeatRecord } from "./seat.types.ts";
import type { CommittedSeatFact, SeatFact, SeatFacts, SeatScreenChange } from "./seat-facts.port.ts";
import type { SeatScreens } from "./seat-screens.port.ts";
import type { TerminalReplay } from "./terminal-holder.port.ts";

/** An open tentative operation on one seat, and the facts it holds of that seat. */
interface Holding {
  readonly seat: SeatName;
  readonly facts: CommittedSeatFact[];
}

interface OutboxState {
  readonly readers: SeatFacts;
  readonly logger: Logger;
  readonly waiting: SeatFact[];
  /** Each open tentative operation, innermost last. */
  readonly holding: Holding[];
  revision: number;
  depth: number;
  isFlushing: boolean;
}

function flush(state: OutboxState): void {
  if (state.isFlushing) {
    return;
  }
  state.isFlushing = true;
  try {
    for (let fact = state.waiting.shift(); fact !== undefined; fact = state.waiting.shift()) {
      try {
        state.readers.published(fact);
      } catch (error) {
        state.logger.error("a seat fact reader threw", {
          seat: fact.seat,
          kind: fact.kind,
          error: String(error),
        });
      }
    }
  } finally {
    state.isFlushing = false;
  }
}

/**
 * Hands each fact to the innermost tentative operation on its seat, or numbers it for the readers when none is open:
 * a fact of another seat, committed while one seat's launch is tentative, is that other seat's and stands.
 */
function keep(state: OutboxState, facts: readonly CommittedSeatFact[]): void {
  for (const fact of facts) {
    const holder = state.holding.findLast((holding) => holding.seat === fact.seat);
    if (holder === undefined) {
      state.revision += 1;
      state.waiting.push({ ...fact, revision: state.revision });
    } else {
      holder.facts.push(fact);
    }
  }
}

function committed(state: OutboxState, fact: CommittedSeatFact | undefined): void {
  if (fact === undefined) {
    return;
  }
  keep(state, [fact]);
  if (state.depth === 0) {
    flush(state);
  }
}

function enclosed<T>(state: OutboxState, operation: () => T, ended: (hasReturned: boolean) => void): T {
  state.depth += 1;
  let hasReturned = false;
  try {
    const result = operation();
    hasReturned = true;
    return result;
  } finally {
    ended(hasReturned);
    state.depth -= 1;
    if (state.depth === 0) {
      flush(state);
    }
  }
}

function tentatively<T>(state: OutboxState, seat: SeatName, operation: () => T): T {
  const held: Holding = { seat, facts: [] };
  state.holding.push(held);
  return enclosed(state, operation, (hasReturned: boolean): void => {
    state.holding.pop();
    if (hasReturned) {
      keep(state, held.facts);
    }
  });
}

/**
 * The seat service's one way out for what it has committed. A seat operation runs `within` the outbox; the facts it
 * commits wait there, numbered in commit order, until the outermost operation has returned or thrown, and only then
 * reach the readers. So no reader runs inside a transition, none sees a record half-way through its effects, and a
 * reader that calls the seat service back starts an operation of its own, whose facts follow the ones before them.
 */
export interface SeatFactOutbox {
  within<T>(operation: () => T): T;
  /**
   * Runs an operation whose facts of `seat` stand only if it returns: they are numbered and kept when it does, and
   * dropped, unnumbered, when it throws. A launch that answers failure is so never heard to have gone live or opened a
   * screen. Facts of other seats the operation commits stand either way.
   */
  tentatively<T>(seat: SeatName, operation: () => T): T;
  /** Numbers and holds a committed fact; a change that names none (`undefined`) is no fact. */
  committed(fact: CommittedSeatFact | undefined): void;
  /** Commits the fact a committed record change is, if it names one (`recordFactOf`). */
  changed(before: SeatRecord, after: SeatRecord): void;
}

export function createSeatFactOutbox(readers: SeatFacts, logger: Logger): SeatFactOutbox {
  const state: OutboxState = {
    readers,
    logger,
    waiting: [],
    holding: [],
    revision: 0,
    depth: 0,
    isFlushing: false,
  };
  return {
    within: <T>(operation: () => T): T => enclosed(state, operation, (): void => undefined),
    tentatively: <T>(seat: SeatName, operation: () => T): T => tentatively(state, seat, operation),
    committed: (fact: CommittedSeatFact | undefined): void => committed(state, fact),
    changed: (before: SeatRecord, after: SeatRecord): void => {
      committed(state, recordFactOf(before, after));
    },
  };
}

/**
 * The fact a committed record change is, if it names one: the seat entered another phase, or its live program was
 * replaced under the same episode. A change of neither (a stop retried, a stamp noted, the next program a kill has to end)
 * is bookkeeping, not a fact.
 */
export function recordFactOf(before: SeatRecord, after: SeatRecord): CommittedSeatFact | undefined {
  const { seat, episode, pid } = after;
  const from = before.state.kind;
  const phase = after.state.kind;
  if (from === "removed" || phase === "removed") {
    return undefined;
  }
  if (from !== phase) {
    return { kind: "entered", seat, episode, pid, from, phase };
  }
  if (phase === "live" && before.pid !== pid) {
    return { kind: "leaderReplaced", seat, episode, pid, previousPid: before.pid };
  }
  return undefined;
}

/** The screens the seat service drives, each change of screen committed to the outbox as a fact. */
export function screensPublishing(inner: SeatScreens, outbox: SeatFactOutbox): SeatScreens {
  const changed = (seat: SeatName, change: SeatScreenChange): void => {
    outbox.committed({ kind: "screen", seat, change });
  };
  return {
    open: (seat: SeatName, size: GridSize): void => {
      inner.open(seat, size);
      changed(seat, "opened");
    },
    feed: (seat: SeatName, chunk: Uint8Array): Uint8Array => inner.feed(seat, chunk),
    resize: (seat: SeatName, size: GridSize): void => {
      inner.resize(seat, size);
    },
    reset: (seat: SeatName): void => {
      inner.reset(seat);
      changed(seat, "reset");
    },
    markTruncated: (seat: SeatName): void => {
      inner.markTruncated(seat);
      changed(seat, "truncated");
    },
    close: (seat: SeatName): void => {
      inner.close(seat);
      changed(seat, "closed");
    },
    freeze: (seat: SeatName): void => {
      inner.freeze(seat);
      changed(seat, "frozen");
    },
    checkpoint: inner.checkpoint,
    restore: (seat: SeatName, replay: TerminalReplay): void => {
      inner.restore(seat, replay);
      changed(seat, "restored");
    },
  };
}
