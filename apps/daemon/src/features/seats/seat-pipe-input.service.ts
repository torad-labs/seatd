import { samePipeTarget } from "#kernel/pipe-target.ts";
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
import { handOver, offer, type PendingLine, settlePending } from "./seat-pipe-line.service.ts";
import { createNextAsk, type NextAsk } from "./seat-pipe-next-ask.service.ts";
import { type RecipientLanes, recipientOf } from "./seat-pipe-recipient.service.ts";
import {
  discardedAs,
  isForAnother,
  PROCESS_ENDED,
  PROGRAM_REPLACED,
  unwrittenOf,
} from "./seat-pipe-unwritten.policy.ts";

// See docs/architecture.md: a line remains offered until the launcher acknowledges it, but only in its original scope.
const PIPE_HOLD_MS = 4000;
const PIPE_RECONNECT_SLACK_MS = 2000;
const PIPE_GONE_AFTER_MS: number = PIPE_HOLD_MS + PIPE_RECONNECT_SLACK_MS;
interface Lanes {
  readonly deps: PipeInputsDeps;
  readonly pending: Map<SeatName, PendingLine>;
  readonly waiters: AskWaiters;
  readonly controls: PipeControlQueue;
  readonly nextAsk: NextAsk;
  readonly readers: Map<SeatName, Set<() => void>>;
  readonly recipients: RecipientLanes;
  readonly generation: string;
  lastId: number;
}
function offerControl(
  lanes: Lanes,
  seat: SeatName,
  options: { readonly command: PipeControlCommandDraft; readonly connectionLost: AbortSignal | undefined },
): Promise<PipeControlOutcomeIn> {
  const { command, connectionLost } = options;
  const running = lanes.deps.runningOf(seat);
  if (running === undefined) {
    return Promise.resolve({
      id: "",
      ok: false,
      reason: `pipe seat ${seat} runs no process to take a control command`,
      errorKind: "transport",
    });
  }
  const askedIn = lanes.waiters.snapshot(seat, running.token);
  return lanes.controls.enqueue(seat, {
    token: running.token,
    command,
    isPollHeld: lanes.waiters.tokenOf(seat) === running.token,
    ...(connectionLost !== undefined && {
      cancelled: AbortSignal.any([connectionLost, lanes.deps.quiesced]),
      isCurrent: (): boolean => {
        const owner = lanes.deps.runningOf(seat);
        const now = lanes.waiters.snapshot(seat, running.token);
        return (
          owner?.token === running.token &&
          owner.session === running.session &&
          now.generation === askedIn.generation &&
          (askedIn.target === undefined || samePipeTarget(askedIn.target, now.target))
        );
      },
    }),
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
function handleAck(lanes: Lanes, seat: SeatName, ask: PipeAsk): boolean {
  const pending = lanes.pending.get(seat);
  if (pending !== undefined && pending.token !== ask.token) {
    settlePending(lanes, seat, discardedAs(pending, PROCESS_ENDED));
  }
  const active = lanes.pending.get(seat);
  if (ask.unwritten !== undefined) {
    if (active?.isHanded === true && ask.unwritten === active.id) {
      settlePending(lanes, seat, unwrittenOf(active, ask));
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
  if (isForAnother(waitingLine, ask)) {
    settlePending(lanes, seat, discardedAs(waitingLine, PROGRAM_REPLACED));
    return undefined;
  }
  return { next: handOver(lanes, seat, waitingLine) };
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
  for (const ready of lanes.readers.get(seat) ?? []) {
    lanes.deps.clock.defer(ready);
  }
  const isAnsweredAtOnce = handleAck(lanes, seat, ask) || ask.connectionLost?.aborted === true;
  if (isAnsweredAtOnce || lanes.deps.quiesced.aborted) {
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
    settlePending(lanes, seat, discardedAs(pending, PROCESS_ENDED));
  }
  lanes.waiters.end(seat, token);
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
  const pending = new Map<SeatName, PendingLine>();
  const waiters = createAskWaiters(deps.clock);
  const hasLine = (seat: SeatName): boolean => pending.has(seat);
  return {
    deps,
    pending,
    waiters,
    recipients: { runningOf: deps.runningOf, waiters, hasLine, goneAfterMs: PIPE_GONE_AFTER_MS },
    controls: createPipeControlQueue(deps.clock, deps.generation),
    readers: new Map(),
    nextAsk: createNextAsk(deps.quiesced),
    generation: deps.generation,
    lastId: 0,
  };
}
/** Link the first poll to the original seat before accepting any command. */
async function untilAsking(
  lanes: Lanes,
  seat: SeatName,
  options: { readonly connectionLost: AbortSignal | undefined },
): Promise<boolean> {
  const { deps } = lanes;
  const { connectionLost } = options;
  const owner = deps.runningOf(seat);
  if (owner === undefined || deps.quiesced.aborted || connectionLost?.aborted === true) {
    return false;
  }
  const asked = isReady(lanes, seat) || (await lanes.nextAsk.until(seat, connectionLost));
  const current = deps.runningOf(seat);
  return asked && current?.token === owner.token && current.session === owner.session;
}

function createPipeInputs(deps: PipeInputsDeps): PipeInputs {
  const lanes = createLanes(deps);
  const nudged = withChildNudges(
    { waiters: lanes.waiters, runningOf: deps.runningOf, controls: lanes.controls },
    {
      watchAsk: watchAsks(lanes),
      offer: (seat: SeatName, line: string, sent: SentLineOptions): Promise<PipeOffer> =>
        offer(lanes, seat, line, sent),
      refusalOf: (seat: SeatName, sent: SentLineOptions): PipeNotTaken | undefined => {
        const recipient = recipientOf(lanes.recipients, seat, sent);
        if (recipient.ok) {
          return undefined;
        }
        return recipient.error;
      },
      offerControl: (
        seat: SeatName,
        command: PipeControlCommandDraft,
        options?: { readonly connectionLost: AbortSignal | undefined },
      ): Promise<PipeControlOutcomeIn> =>
        offerControl(lanes, seat, { command, connectionLost: options?.connectionLost }),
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
      quiesced: deps.quiesced,
      untilAsking: (seat: SeatName, connectionLost?: AbortSignal): Promise<boolean> =>
        untilAsking(lanes, seat, { connectionLost }),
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

function watchAsks(lanes: Lanes): PipeInputs["watchAsk"] {
  return (seat: SeatName, ready: () => void): (() => void) => {
    const readers = lanes.readers.get(seat) ?? new Set<() => void>();
    lanes.readers.set(seat, readers);
    readers.add(ready);
    return (): void => {
      readers.delete(ready);
      if (readers.size === 0) {
        lanes.readers.delete(seat);
      }
    };
  };
}

export type { PipeInputs } from "./seat-pipe-input.types.ts";
export { createPipeInputs, PIPE_GONE_AFTER_MS, PIPE_HOLD_MS };
