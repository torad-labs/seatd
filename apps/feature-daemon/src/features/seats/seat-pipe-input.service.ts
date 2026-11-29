import type { TimerId } from "#kernel/clock.port.ts";
import { type PipeTarget, samePipeTarget } from "#kernel/pipe-target.ts";
import { err, ok, type Result } from "#kernel/result.ts";
import type { SeatName } from "#kernel/seat-name.ts";
import type {
  PipeAsk,
  PipeInputs,
  PipeInputsDeps,
  PipeLineOut,
  PipeOffer,
  SentLineOptions,
} from "./seat-pipe-input.types.ts";

// See 32-pipe-seats.md: a line remains offered until the launcher acknowledges it, but only in its original scope.
const PIPE_TAKE_WINDOW_MS = 3000;
const PIPE_WRITE_WINDOW_MS = 4000;
// Keep a held ask and an in-flight write under the daemon's five-second quiesce deadline.
const PIPE_HOLD_MS = 4000;
const PIPE_RECONNECT_SLACK_MS = 2000;
const PIPE_GONE_AFTER_MS: number = PIPE_HOLD_MS + PIPE_RECONNECT_SLACK_MS;

/** Ids are short: the daemon's start in base 36. */
const ID_RADIX = 36;

interface Pending extends PipeLineOut {
  /** The token of the process the line was offered to: a later process of the seat's name never gets it. */
  readonly token: string;
  readonly target: PipeTarget | undefined;
  /** Whether an ask was answered with it, so a word that it was written can be about it. */
  isHanded: boolean;
  timer: TimerId;
  settle(outcome: PipeOffer): void;
}

interface Asking {
  readonly timer: TimerId;
  answer(next: PipeLineOut | undefined): void;
}

interface Asked {
  readonly at: number;
  readonly token: string;
  readonly target: PipeTarget | undefined;
}

interface Lanes {
  readonly deps: PipeInputsDeps;
  readonly pending: Map<SeatName, Pending>;
  readonly asking: Map<SeatName, Asking>;
  /** When each seat's launcher last asked, on the monotonic clock, and the token it asked by. */
  readonly askedAt: Map<SeatName, Asked>;
  /** This daemon's start, so no line id of a daemon before it, said again by a launcher, names one of its own. */
  readonly generation: string;
  lastId: number;
}

function settlePending(lanes: Lanes, seat: SeatName, outcome: PipeOffer): void {
  const pending = lanes.pending.get(seat);
  if (pending === undefined) {
    return;
  }
  lanes.pending.delete(seat);
  lanes.deps.clock.clearTimer(pending.timer);
  pending.settle(outcome);
}

/** The line goes to an ask; the first hand-over gives the launcher `PIPE_WRITE_WINDOW_MS` to say it wrote it. */
function handOver(lanes: Lanes, seat: SeatName, pending: Pending): PipeLineOut {
  const { clock } = lanes.deps;
  if (!pending.isHanded) {
    pending.isHanded = true;
    clock.clearTimer(pending.timer);
    pending.timer = clock.setTimer(PIPE_WRITE_WINDOW_MS, () => {
      settlePending(lanes, seat, { kind: "takenUnconfirmed" });
    });
  }
  return {
    id: pending.id,
    line: pending.line,
    ...(pending.isPinned === true && { isPinned: true }),
  };
}

function notTaken(reason: string): Promise<PipeOffer> {
  return Promise.resolve({ kind: "notTaken", reason });
}

/** Why the seat's launcher cannot take a line now, or undefined when it can. */
function refusalOf(
  lanes: Lanes,
  seat: SeatName,
  input: { readonly sentAt: number; readonly token: string; readonly startedAt: number },
): string | undefined {
  if (input.startedAt >= input.sentAt) {
    return "the turn was sent before the seat's session started, so it is not that session's";
  }
  if (lanes.pending.has(seat)) {
    return "another line for the seat waits for its launcher";
  }
  const asked = lanes.askedAt.get(seat);
  if (asked?.token !== input.token) {
    return "the seat's launcher has never asked for input, so it carries none";
  }
  if (!lanes.asking.has(seat) && lanes.deps.clock.monotonicMs() - asked.at > PIPE_GONE_AFTER_MS) {
    return `the seat's launcher has not asked for input in ${PIPE_GONE_AFTER_MS} ms, so it carries none`;
  }
  return undefined;
}

function offer(lanes: Lanes, seat: SeatName, line: string, sent: SentLineOptions): Promise<PipeOffer> {
  const running = lanes.deps.runningOf(seat);
  if (running === undefined) {
    return notTaken("the seat runs no process");
  }
  const refusal = refusalOf(lanes, seat, { sentAt: sent.at, ...running });
  if (refusal !== undefined) {
    return notTaken(refusal);
  }
  const isPinned = sent.target !== undefined;
  if (isPinned && !samePipeTarget(lanes.askedAt.get(seat)?.target, sent.target)) {
    return notTaken("the original pipe program was replaced");
  }
  return new Promise((settle) => {
    const timer = lanes.deps.clock.setTimer(PIPE_TAKE_WINDOW_MS, () => {
      settlePending(lanes, seat, {
        kind: "notTaken",
        reason: `the seat's launcher did not ask for input within ${PIPE_TAKE_WINDOW_MS} ms, so it carries none`,
      });
    });
    lanes.lastId += 1;
    const id = `${lanes.generation}-${lanes.lastId}`;
    const pending: Pending = {
      id,
      line,
      token: running.token,
      target: sent.target,
      ...(isPinned && { isPinned: true }),
      isHanded: false,
      timer,
      settle,
    };
    lanes.pending.set(seat, pending);
    const asking = lanes.asking.get(seat);
    if (asking !== undefined) {
      lanes.asking.delete(seat);
      lanes.deps.clock.clearTimer(asking.timer);
      asking.answer(handOver(lanes, seat, pending));
    }
  });
}

/** One ask waits per seat: a newer one, as from a launcher that reconnected, answers the older with none. */
function waitForLine(
  lanes: Lanes,
  seat: SeatName,
  lost: AbortSignal | undefined,
): Promise<Result<PipeLineOut | undefined, string>> {
  const earlier = lanes.asking.get(seat);
  if (earlier !== undefined) {
    lanes.asking.delete(seat);
    lanes.deps.clock.clearTimer(earlier.timer);
    earlier.answer(undefined);
  }
  return new Promise((resolve) => {
    let timer: TimerId | undefined;
    const onLost = (): void => {
      if (timer !== undefined && lanes.asking.get(seat)?.timer === timer) {
        lanes.asking.delete(seat);
        lanes.deps.clock.clearTimer(timer);
        answer(undefined);
      }
    };
    // Every way the ask ends goes through here, so its watch on the connection never outlives it.
    const answer = (next: PipeLineOut | undefined): void => {
      lost?.removeEventListener("abort", onLost);
      resolve(ok(next));
    };
    timer = lanes.deps.clock.setTimer(PIPE_HOLD_MS, () => {
      if (lanes.asking.get(seat)?.timer === timer) {
        lanes.asking.delete(seat);
        // The ask lasted until now, so the launcher counts as asking until now.
        const asked = lanes.askedAt.get(seat);
        if (asked !== undefined) {
          lanes.askedAt.set(seat, { ...asked, at: lanes.deps.clock.monotonicMs() });
        }
        answer(undefined);
      }
    });
    // A connection that closed takes its ask with it, so no line goes to an ask that cannot reach the launcher.
    lost?.addEventListener("abort", onLost, { once: true });
    lanes.asking.set(seat, { timer, answer });
  });
}

/** A handed line may have reached the old child; no replacement gets another copy. */
function discardPending(lanes: Lanes, seat: SeatName, pending: Pending, reason: string): void {
  if (pending.isHanded) {
    settlePending(lanes, seat, { kind: "takenUnconfirmed" });
  } else {
    settlePending(lanes, seat, { kind: "notTaken", reason });
  }
}

function targetOfAsk(ask: PipeAsk): PipeTarget | undefined {
  const { childId, cancelScope } = ask;
  if (childId === undefined && cancelScope === undefined) {
    return undefined;
  }
  return { childId, cancelScope };
}

function take(lanes: Lanes, seat: SeatName, ask: PipeAsk): Promise<Result<PipeLineOut | undefined, string>> {
  if (lanes.deps.runningOf(seat)?.token !== ask.token) {
    return Promise.resolve(err(`no process of pipe seat ${seat} runs under that token`));
  }
  lanes.askedAt.set(seat, {
    at: lanes.deps.clock.monotonicMs(),
    token: ask.token,
    target: targetOfAsk(ask),
  });
  const stale = lanes.pending.get(seat);
  if (stale !== undefined && stale.token !== ask.token) {
    discardPending(lanes, seat, stale, "the seat's session ended before its launcher took the line");
  }
  const pending = lanes.pending.get(seat);
  // A word that a line went unwritten is the launcher's last: it asks for nothing more, so it is handed nothing.
  if (ask.unwritten !== undefined) {
    if (pending?.isHanded === true && ask.unwritten === pending.id) {
      settlePending(lanes, seat, {
        kind: "notTaken",
        reason: "the program's input closed before the line went in",
      });
    }
    return Promise.resolve(ok(undefined));
  }
  if (pending?.isHanded === true && ask.written === pending.id) {
    settlePending(lanes, seat, { kind: "written" });
  } else if (pending !== undefined && ask.connectionLost?.aborted !== true) {
    if (pending.isPinned !== true || samePipeTarget(pending.target, ask)) {
      return Promise.resolve(ok(handOver(lanes, seat, pending)));
    }
    discardPending(lanes, seat, pending, "the original pipe program was replaced");
  }
  if (ask.connectionLost?.aborted === true) {
    return Promise.resolve(ok(undefined));
  }
  return waitForLine(lanes, seat, ask.connectionLost);
}

function isReady(lanes: Lanes, seat: SeatName): boolean {
  const running = lanes.deps.runningOf(seat);
  if (running === undefined) {
    return false;
  }
  const asked = lanes.askedAt.get(seat);
  if (asked?.token !== running.token) {
    return false;
  }
  return lanes.asking.has(seat) || lanes.deps.clock.monotonicMs() - asked.at <= PIPE_GONE_AFTER_MS;
}

function createPipeInputs(deps: PipeInputsDeps): PipeInputs {
  const lanes: Lanes = {
    deps,
    pending: new Map(),
    asking: new Map(),
    askedAt: new Map(),
    generation: deps.clock.now().toString(ID_RADIX),
    lastId: 0,
  };
  return {
    offer: (seat: SeatName, line: string, sent: SentLineOptions) => offer(lanes, seat, line, sent),
    target: (seat: SeatName): PipeTarget | undefined => {
      const asked = lanes.askedAt.get(seat);
      if (asked?.token === lanes.deps.runningOf(seat)?.token) {
        return asked?.target;
      }
      return undefined;
    },
    take: (seat: SeatName, ask: PipeAsk) => take(lanes, seat, ask),
    isReady: (seat: SeatName): boolean => isReady(lanes, seat),
  };
}

export type { PipeInputs } from "./seat-pipe-input.types.ts";
export { createPipeInputs, PIPE_GONE_AFTER_MS, PIPE_HOLD_MS, PIPE_TAKE_WINDOW_MS, PIPE_WRITE_WINDOW_MS };
