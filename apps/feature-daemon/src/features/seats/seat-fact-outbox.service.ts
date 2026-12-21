import type { GridSize } from "#kernel/grid-size.ts";
import type { Logger } from "#kernel/logger.port.ts";
import type { SeatName } from "#kernel/seat-name.ts";
import type { SeatRecord } from "./seat.types.ts";
import type { CommittedSeatFact, SeatFact, SeatFacts, SeatScreenChange } from "./seat-facts.port.ts";
import type { SeatScreens } from "./seat-screens.port.ts";
import type { TerminalReplay } from "./terminal-holder.port.ts";

/**
 * The seat service's one way out for what it has committed. A seat operation runs `within` the outbox; the facts it
 * commits wait there, numbered in commit order, until the outermost operation has returned or thrown, and only then
 * reach the readers. So no reader runs inside a transition, none sees a record half-way through its effects, and a
 * reader that calls the seat service back starts an operation of its own, whose facts follow the ones before them.
 */
export interface SeatFactOutbox {
  within<T>(operation: () => T): T;
  /** Numbers and holds a committed fact; a change that names none (`undefined`) is no fact. */
  committed(fact: CommittedSeatFact | undefined): void;
  /** Commits the fact a committed record change is, if it names one (`recordFactOf`). */
  changed(before: SeatRecord, after: SeatRecord): void;
}

export function createSeatFactOutbox(readers: SeatFacts, logger: Logger): SeatFactOutbox {
  const waiting: SeatFact[] = [];
  let revision = 0;
  let depth = 0;
  let isFlushing = false;
  function flush(): void {
    if (isFlushing) {
      return;
    }
    isFlushing = true;
    try {
      for (let fact = waiting.shift(); fact !== undefined; fact = waiting.shift()) {
        try {
          readers.published(fact);
        } catch (error) {
          logger.error("a seat fact reader threw", {
            seat: fact.seat,
            kind: fact.kind,
            error: String(error),
          });
        }
      }
    } finally {
      isFlushing = false;
    }
  }
  function committed(fact: CommittedSeatFact | undefined): void {
    if (fact === undefined) {
      return;
    }
    revision += 1;
    waiting.push({ ...fact, revision });
    if (depth === 0) {
      flush();
    }
  }
  return {
    within<T>(operation: () => T): T {
      depth += 1;
      try {
        return operation();
      } finally {
        depth -= 1;
        if (depth === 0) {
          flush();
        }
      }
    },
    committed,
    changed: (before: SeatRecord, after: SeatRecord): void => {
      committed(recordFactOf(before, after));
    },
  };
}

/**
 * The fact a committed record change is, if it names one: the seat entered another phase, or its live program was
 * replaced under the same episode. A change of neither (a stop retried, a stamp noted) is bookkeeping, not a fact.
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
  if (before.pid !== pid) {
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
