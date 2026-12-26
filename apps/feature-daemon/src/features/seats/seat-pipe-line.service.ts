import type { Clock, TimerId } from "#kernel/clock.port.ts";
import type { PipeTarget } from "#kernel/pipe-target.ts";
import type { SeatName } from "#kernel/seat-name.ts";
import type { AskWaiters } from "./seat-pipe-ask.service.ts";
import type { PipeLineOut, PipeOffer } from "./seat-pipe-input.types.ts";

/* The line offered to a pipe seat's launcher, from the offer until the launcher has said what became of it. */

/** How long a launcher that was handed a line may take to say what became of it. */
const PIPE_WRITE_WINDOW_MS = 4000;

/**
 * How long a launcher that is replacing its program may take to say how that ended. A replacement is at its longest when every limit of the
 * launcher's passes and the program before is started again: 5 s for that one to end, twice 10 s to free its scope and
 * 20 s for a program to reach it, and 2 s for each of the two reports. The launcher says it is replacing only once the
 * person has answered what it asks first, so none of this counts the time a question stands.
 */
const PIPE_REPLACE_WINDOW_MS = 69_000;

interface PendingLine extends PipeLineOut {
  readonly token: string;
  readonly target: PipeTarget | undefined;
  isHanded: boolean;
  timer: TimerId;
  settle(outcome: PipeOffer): void;
}

/** The lines offered to launchers, one at most for each seat, and what is known of the launchers. */
interface PendingLines {
  readonly deps: { readonly clock: Pick<Clock, "monotonicMs" | "setTimer" | "clearTimer"> };
  readonly pending: Map<SeatName, PendingLine>;
  readonly waiters: Pick<AskWaiters, "isTargetPending">;
}

function settlePending(lines: PendingLines, seat: SeatName, outcome: PipeOffer): void {
  const pending = lines.pending.get(seat);
  if (pending === undefined) {
    return;
  }
  lines.pending.delete(seat);
  lines.deps.clock.clearTimer(pending.timer);
  pending.settle(outcome);
}

/**
 * A launcher that is replacing its program says what became of the line once that is over, so it is waited for until
 * `until`. A line it says nothing of by then may have gone in, so it is never answered as not taken.
 */
function awaitWritten(
  lines: PendingLines,
  seat: SeatName,
  options: { readonly pending: PendingLine; readonly until: number },
): void {
  const { pending, until } = options;
  const { clock } = lines.deps;
  pending.timer = clock.setTimer(PIPE_WRITE_WINDOW_MS, () => {
    if (clock.monotonicMs() < until && lines.waiters.isTargetPending(seat, pending.token)) {
      awaitWritten(lines, seat, options);
    } else {
      settlePending(lines, seat, { kind: "takenUnconfirmed" });
    }
  });
}

/** The line as the launcher is given it. The first time starts the wait for its word. */
function handOver(lines: PendingLines, seat: SeatName, pending: PendingLine): PipeLineOut {
  if (!pending.isHanded) {
    const { clock } = lines.deps;
    pending.isHanded = true;
    clock.clearTimer(pending.timer);
    const until = clock.monotonicMs() + PIPE_WRITE_WINDOW_MS + PIPE_REPLACE_WINDOW_MS;
    awaitWritten(lines, seat, { pending, until });
  }
  return { id: pending.id, line: pending.line, ...(pending.isPinned === true && { isPinned: true }) };
}

export type { PendingLine };
export { handOver, PIPE_REPLACE_WINDOW_MS, PIPE_WRITE_WINDOW_MS, settlePending };
