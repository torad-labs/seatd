import type { Clock, TimerId } from "#kernel/clock.port.ts";
import type { PipeTarget } from "#kernel/pipe-target.ts";
import type { SeatName } from "#kernel/seat-name.ts";
import type { AskWaiters } from "./seat-pipe-ask.service.ts";
import type { PipeLineOut, PipeOffer, SentLineOptions } from "./seat-pipe-input.types.ts";
import { type RecipientLanes, recipientOf } from "./seat-pipe-recipient.service.ts";

/* The line offered to a pipe seat's launcher, from the offer until the launcher has said what became of it. */

/** The launcher can pick up an offered line until its pickup window ends. */
const PIPE_TAKE_WINDOW_MS = 3000;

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

interface OfferLanes extends PendingLines {
  readonly waiters: AskWaiters;
  readonly recipients: RecipientLanes;
  readonly generation: string;
  lastId: number;
}

function offer(lanes: OfferLanes, seat: SeatName, line: string, sent: SentLineOptions): Promise<PipeOffer> {
  const recipient = recipientOf(lanes.recipients, seat, sent);
  if (!recipient.ok) {
    return Promise.resolve(recipient.error);
  }
  return new Promise((settle) => {
    const timer = lanes.deps.clock.setTimer(PIPE_TAKE_WINDOW_MS, () => {
      settlePending(lanes, seat, {
        kind: "notTaken",
        reason: `the seat's launcher did not ask for input within ${PIPE_TAKE_WINDOW_MS} ms, so it carries none`,
        wait: "launcher-not-asking",
      });
    });
    lanes.lastId += 1;
    const cancel = (): void => {
      if (lanes.pending.get(seat) === pending && !pending.isHanded) {
        settlePending(lanes, seat, {
          kind: "notTaken",
          reason: "the submit connection ended before handoff",
        });
      }
    };
    const pending: PendingLine = {
      id: `${lanes.generation}-${lanes.lastId}`,
      line,
      token: recipient.value.token,
      target: sent.target,
      ...(sent.target !== undefined && { isPinned: true }),
      isHanded: false,
      timer,
      settle: (outcome: PipeOffer): void => {
        sent.signal?.removeEventListener("abort", cancel);
        settle(outcome);
      },
    };
    lanes.pending.set(seat, pending);
    if (sent.signal?.aborted === true) {
      cancel();
      return;
    }
    sent.signal?.addEventListener("abort", cancel, { once: true });
    if (lanes.waiters.has(seat)) {
      lanes.waiters.wake(seat, { next: handOver(lanes, seat, pending) });
    }
  });
}

export type { PendingLine };
export { handOver, offer, PIPE_REPLACE_WINDOW_MS, PIPE_TAKE_WINDOW_MS, PIPE_WRITE_WINDOW_MS, settlePending };
