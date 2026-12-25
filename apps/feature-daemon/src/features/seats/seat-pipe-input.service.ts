import type { TimerId } from "#kernel/clock.port.ts";
import { type PipeTarget, samePipeTarget } from "#kernel/pipe-target.ts";
import { err, ok, type Result } from "#kernel/result.ts";
import type { SeatName } from "#kernel/seat-name.ts";
import { type AskWaiters, createAskWaiters, EMPTY_INPUT } from "./seat-pipe-ask.service.ts";
import { withBegunMessages } from "./seat-pipe-begun.service.ts";
import { withChildNudges } from "./seat-pipe-child-nudges.service.ts";
import { createPipeControlQueue, type PipeControlQueue } from "./seat-pipe-control-queue.service.ts";
import type {
  PipeAsk,
  PipeControlCapabilityName,
  PipeControlCommandDraft,
  PipeControlOutcomeIn,
  PipeInputs,
  PipeInputsDeps,
  PipeLineOut,
  PipeNotTaken,
  PipeOffer,
  PipeTakeResult,
  SentLineOptions,
} from "./seat-pipe-input.types.ts";
import { createInputTargets, PIPE_FIRST_TARGET_WAIT_MS } from "./seat-pipe-input-targets.service.ts";
import { createNextAsk, type NextAsk } from "./seat-pipe-next-ask.service.ts";
import { type RecipientLanes, recipientOf } from "./seat-pipe-recipient.service.ts";

// See 32-pipe-seats.md: a line remains offered until the launcher acknowledges it, but only in its original scope.
const PIPE_TAKE_WINDOW_MS = 3000;
const PIPE_WRITE_WINDOW_MS = 4000;
const PIPE_HOLD_MS = 4000;
const PIPE_RECONNECT_SLACK_MS = 2000;
const PIPE_GONE_AFTER_MS: number = PIPE_HOLD_MS + PIPE_RECONNECT_SLACK_MS;
interface Pending extends PipeLineOut {
  readonly token: string;
  readonly target: PipeTarget | undefined;
  isHanded: boolean;
  timer: TimerId;
  settle(outcome: PipeOffer): void;
}

interface Lanes {
  readonly deps: PipeInputsDeps;
  readonly pending: Map<SeatName, Pending>;
  readonly waiters: AskWaiters;
  readonly controls: PipeControlQueue;
  readonly nextAsk: NextAsk;
  readonly recipients: RecipientLanes;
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
function handOver(lanes: Lanes, seat: SeatName, pending: Pending): PipeLineOut {
  const { clock } = lanes.deps;
  if (!pending.isHanded) {
    pending.isHanded = true;
    clock.clearTimer(pending.timer);
    pending.timer = clock.setTimer(PIPE_WRITE_WINDOW_MS, () => {
      settlePending(lanes, seat, { kind: "takenUnconfirmed" });
    });
  }
  return { id: pending.id, line: pending.line, ...(pending.isPinned === true && { isPinned: true }) };
}
function offer(lanes: Lanes, seat: SeatName, line: string, sent: SentLineOptions): Promise<PipeOffer> {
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
    const pending: Pending = {
      id: `${lanes.generation}-${lanes.lastId}`,
      line,
      token: recipient.value.token,
      target: sent.target,
      ...(sent.target !== undefined && { isPinned: true }),
      isHanded: false,
      timer,
      settle,
    };
    lanes.pending.set(seat, pending);
    if (lanes.waiters.has(seat)) {
      lanes.waiters.wake(seat, { next: handOver(lanes, seat, pending) });
    }
  });
}
function offerControl(
  lanes: Lanes,
  seat: SeatName,
  command: PipeControlCommandDraft,
): Promise<PipeControlOutcomeIn> {
  const running = lanes.deps.runningOf(seat);
  if (running === undefined) {
    return Promise.resolve({
      id: "",
      ok: false,
      reason: `pipe seat ${seat} runs no process to take a control command`,
      errorKind: "transport",
    });
  }
  return lanes.controls.enqueue(seat, {
    token: running.token,
    command,
    takeWindowMs: PIPE_FIRST_TARGET_WAIT_MS,
    onWake: (): void => {
      if (lanes.waiters.tokenOf(seat) !== running.token) {
        return;
      }
      const nextControl = lanes.controls.takeNext(seat, running.token);
      if (nextControl !== undefined) {
        lanes.waiters.wake(seat, { next: undefined, control: nextControl });
      }
    },
  });
}
function discardPending(lanes: Lanes, seat: SeatName, pending: Pending, reason: string): void {
  if (pending.isHanded) {
    settlePending(lanes, seat, { kind: "takenUnconfirmed" });
  } else {
    settlePending(lanes, seat, { kind: "notTaken", reason });
  }
}

/** A line the launcher wrote nothing of: handed back with its reason, or left when its program's input closed. */
function unwrittenOf(reason: string | undefined): PipeOffer {
  if (reason === undefined) {
    return { kind: "notTaken", reason: "the program's input closed before the line went in" };
  }
  return { kind: "notTaken", reason, isHandedBack: true, wait: "launcher-busy" };
}
function handleAck(lanes: Lanes, seat: SeatName, ask: PipeAsk): boolean {
  const pending = lanes.pending.get(seat);
  if (pending !== undefined && pending.token !== ask.token) {
    discardPending(lanes, seat, pending, "the seat's session ended before its launcher took the line");
  }
  const active = lanes.pending.get(seat);
  if (ask.unwritten !== undefined) {
    if (active?.isHanded === true && ask.unwritten === active.id) {
      settlePending(lanes, seat, unwrittenOf(ask.unwrittenReason));
    }
    return true;
  }
  if (active?.isHanded === true && ask.written === active.id) {
    settlePending(lanes, seat, { kind: "written" });
  }
  return false;
}
function nextImmediateInput(lanes: Lanes, seat: SeatName, ask: PipeAsk): PipeTakeResult | undefined {
  const control = lanes.controls.takeNext(seat, ask.token);
  if (control !== undefined) {
    return { next: undefined, control };
  }
  const waitingLine = lanes.pending.get(seat);
  if (waitingLine === undefined) {
    return undefined;
  }
  if (waitingLine.isPinned !== true || samePipeTarget(waitingLine.target, ask)) {
    return { next: handOver(lanes, seat, waitingLine) };
  }
  discardPending(lanes, seat, waitingLine, "the original pipe program was replaced");
  return undefined;
}
function takeInput(lanes: Lanes, seat: SeatName, ask: PipeAsk): Promise<Result<PipeTakeResult, string>> {
  if (lanes.deps.runningOf(seat)?.token !== ask.token) {
    return Promise.resolve(err(`no process of pipe seat ${seat} runs under that token`));
  }
  lanes.controls.recordCapabilities(seat, { token: ask.token, capabilities: ask.capabilities });
  if (ask.controlResult !== undefined) {
    lanes.controls.settleOutcome(seat, { token: ask.token, outcome: ask.controlResult });
  }
  if (ask.isControlReport === true) {
    return Promise.resolve(ok(EMPTY_INPUT));
  }
  if (lanes.waiters.recordAsk(seat, ask) === "stale") {
    handleAck(lanes, seat, ask);
    return Promise.resolve(ok(EMPTY_INPUT));
  }
  lanes.nextAsk.settle(seat, true);
  if (handleAck(lanes, seat, ask) || ask.connectionLost?.aborted === true) {
    return Promise.resolve(ok(EMPTY_INPUT));
  }
  const immediate = nextImmediateInput(lanes, seat, ask);
  if (immediate !== undefined) {
    return Promise.resolve(ok(immediate));
  }
  return lanes.waiters.wait(seat, { token: ask.token, holdMs: PIPE_HOLD_MS, lost: ask.connectionLost });
}
function isReady(lanes: Lanes, seat: SeatName): boolean {
  const running = lanes.deps.runningOf(seat);
  if (running === undefined) {
    return false;
  }
  return lanes.waiters.isReady(seat, { token: running.token, goneAfterMs: PIPE_GONE_AFTER_MS });
}
function endSeat(lanes: Lanes, seat: SeatName, token: string): void {
  lanes.controls.clearSeat(seat, token);
  if ((lanes.deps.runningOf(seat)?.token ?? token) === token) {
    lanes.nextAsk.settle(seat, false);
  }
  const pending = lanes.pending.get(seat);
  if (pending !== undefined && pending.token === token) {
    discardPending(lanes, seat, pending, "the seat's process ended");
  }
  if (lanes.waiters.tokenOf(seat) === token) {
    lanes.waiters.wake(seat, EMPTY_INPUT);
  }
}
async function takeLineOnly(
  lanes: Lanes,
  seat: SeatName,
  ask: PipeAsk,
): Promise<Result<PipeLineOut | undefined, string>> {
  const taken = await takeInput(lanes, seat, ask);
  if (taken.ok) {
    return ok(taken.value.next);
  }
  return taken;
}
function createLanes(deps: PipeInputsDeps): Lanes {
  const pending = new Map<SeatName, Pending>();
  const waiters = createAskWaiters(deps.clock);
  const hasLine = (seat: SeatName): boolean => pending.has(seat);
  return {
    deps,
    pending,
    waiters,
    recipients: { runningOf: deps.runningOf, waiters, hasLine, goneAfterMs: PIPE_GONE_AFTER_MS },
    controls: createPipeControlQueue(deps.clock, deps.generation),
    nextAsk: createNextAsk(deps.clock),
    generation: deps.generation,
    lastId: 0,
  };
}
function createPipeInputs(deps: PipeInputsDeps): PipeInputs {
  const lanes = createLanes(deps);
  const nudged = withChildNudges(
    { waiters: lanes.waiters, runningOf: deps.runningOf, controls: lanes.controls },
    {
      offer: (seat: SeatName, line: string, sent: SentLineOptions): Promise<PipeOffer> =>
        offer(lanes, seat, line, sent),
      refusalOf: (seat: SeatName, sent: SentLineOptions): PipeNotTaken | undefined => {
        const recipient = recipientOf(lanes.recipients, seat, sent);
        if (recipient.ok) {
          return undefined;
        }
        return recipient.error;
      },
      offerControl: (seat: SeatName, command: PipeControlCommandDraft): Promise<PipeControlOutcomeIn> =>
        offerControl(lanes, seat, command),
      ...createInputTargets(
        deps.runningOf,
        lanes.waiters,
        () => deps.clock.monotonicMs(),
        PIPE_GONE_AFTER_MS,
      ),
      sessionOf: (seat: SeatName): SentLineOptions["session"] => lanes.deps.runningOf(seat)?.session,
      takeInput: (seat: SeatName, ask: PipeAsk): Promise<Result<PipeTakeResult, string>> =>
        takeInput(lanes, seat, ask),
      take: (seat: SeatName, ask: PipeAsk): Promise<Result<PipeLineOut | undefined, string>> =>
        takeLineOnly(lanes, seat, ask),
      isReady: (seat: SeatName): boolean => isReady(lanes, seat),
      untilAsking: async (seat: SeatName): Promise<boolean> =>
        isReady(lanes, seat) || (await lanes.nextAsk.until(seat, PIPE_FIRST_TARGET_WAIT_MS)),
      isStarting: (seat: SeatName): boolean => {
        const running = lanes.deps.runningOf(seat);
        return running !== undefined && !lanes.waiters.hasAsked(seat, running.token);
      },
      isLauncherPresent: (seat: SeatName): boolean => {
        const token = lanes.deps.runningOf(seat)?.token;
        return lanes.waiters.isPresent(seat, { token, slackMs: PIPE_RECONNECT_SLACK_MS });
      },
      hasCapability: (seat: SeatName, capability: PipeControlCapabilityName): boolean => {
        const running = lanes.deps.runningOf(seat);
        return (
          running !== undefined &&
          isReady(lanes, seat) &&
          lanes.controls.hasCapability(seat, { token: running.token, capability })
        );
      },
      onSeatEnded: (seat: SeatName, token: string): void => endSeat(lanes, seat, token),
    },
  );
  return withBegunMessages(deps.runningOf, nudged);
}

export type { PipeInputs } from "./seat-pipe-input.types.ts";
export { createPipeInputs, PIPE_GONE_AFTER_MS, PIPE_HOLD_MS, PIPE_TAKE_WINDOW_MS, PIPE_WRITE_WINDOW_MS };
