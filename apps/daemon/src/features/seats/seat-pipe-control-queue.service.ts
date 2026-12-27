import type { Clock } from "#kernel/clock.port.ts";
import type { SeatName } from "#kernel/seat-name.ts";
import type {
  EnqueueControlOptions,
  PipeControlQueue,
  QueuedControl,
  QueueState,
} from "./seat-pipe-control-queue.types.ts";
import { controlSpecOf } from "./seat-pipe-control-spec.policy.ts";
import type {
  PipeControlCapabilityName,
  PipeControlCommandOut,
  PipeControlOutcomeIn,
} from "./seat-pipe-input.types.ts";

function transportFailure(id: string, reason: string): PipeControlOutcomeIn {
  return { id, ok: false, reason, errorKind: "transport" };
}

/** A command the launcher took and never answered: it may have acted on it all the same. */
function uncertainFailure(id: string, reason: string): PipeControlOutcomeIn {
  return { id, ok: false, reason: `${reason}; it may still take effect`, errorKind: "uncertain" };
}

function removeQueued(state: QueueState, seat: SeatName, id: string): QueuedControl | undefined {
  const list = state.queued.get(seat);
  if (list === undefined) {
    return undefined;
  }
  const index = list.findIndex((entry) => entry.command.id === id);
  if (index === -1) {
    return undefined;
  }
  const [removed] = list.splice(index, 1);
  if (list.length === 0) {
    state.queued.delete(seat);
  }
  return removed;
}

/** A connected caller can cancel right up to handoff. Internal commands retain their own take deadline. */
function waitForTake(
  state: QueueState,
  options: EnqueueControlOptions,
  stop: (reason: string) => void,
): () => void {
  const { cancelled, takeWindowMs } = options;
  if (cancelled === undefined) {
    const timer = state.clock.setTimer(takeWindowMs, () =>
      stop(`the seat's launcher did not pick up control command within ${takeWindowMs} ms`),
    );
    return (): void => state.clock.clearTimer(timer);
  }
  const cancel = (): void => stop("the connection ended before the launcher took the command");
  cancelled.addEventListener("abort", cancel, { once: true });
  return (): void => cancelled.removeEventListener("abort", cancel);
}

function enqueueControl(
  state: QueueState,
  seat: SeatName,
  options: EnqueueControlOptions,
): Promise<PipeControlOutcomeIn> {
  const { resultWindowMs } = controlSpecOf(options.command.kind);
  state.lastId += 1;
  const id = `ctrl-${state.generation}-${state.lastId}`;
  const command: PipeControlCommandOut = { ...options.command, id };
  return new Promise((settle) => {
    if (options.cancelled?.aborted === true) {
      settle(transportFailure(id, "the connection ended before the launcher took the command"));
      return;
    }
    // A tool id can survive a disconnect. An unaddressed answer belongs only to a poll
    // we can hand it to synchronously, with no older command ahead of it.
    if (
      command.kind === "answerQuestion" &&
      command.toolUseId === undefined &&
      (!options.isPollHeld || state.queued.has(seat))
    ) {
      settle({
        id,
        ok: false,
        errorKind: "not-pending",
        reason: `There is no open poll for that question. Answer in Desktop or use seatd answer ${seat} --tool-use <id> with your answer.`,
      });
      return;
    }
    const stopWaiting = waitForTake(state, options, (reason) => {
      const removed = removeQueued(state, seat, id);
      removed?.settle(transportFailure(id, reason));
    });
    const list = state.queued.get(seat) ?? [];
    list.push({
      token: options.token,
      command,
      resultWindowMs,
      stopWaiting,
      settle,
      ...(options.isCurrent !== undefined && { isCurrent: options.isCurrent }),
    });
    state.queued.set(seat, list);
    options.onWake();
  });
}

function startInFlight(state: QueueState, seat: SeatName, entry: QueuedControl): PipeControlCommandOut {
  const { id } = entry.command;
  const resultTimer = state.clock.setTimer(entry.resultWindowMs, () => {
    const pending = state.inFlight.get(id);
    if (pending !== undefined) {
      state.inFlight.delete(id);
      pending.settle(
        uncertainFailure(
          id,
          `the seat's launcher did not finish control command within ${entry.resultWindowMs} ms`,
        ),
      );
    }
  });
  state.inFlight.set(id, { seat, token: entry.token, timer: resultTimer, settle: entry.settle });
  return entry.command;
}

/**
 * Why the asking launcher cannot take a queued command, if it cannot. What it can do is read here, on its ask, and not
 * when the command is queued: a launcher that just restarted says it only then.
 */
function untakenReason(
  state: QueueState,
  seat: SeatName,
  taking: { readonly entry: QueuedControl; readonly token: string },
): string | undefined {
  const { entry, token } = taking;
  if (entry.token !== token || entry.isCurrent?.() === false) {
    return "the seat's session ended before taking the command";
  }
  const { capability } = controlSpecOf(entry.command.kind);
  if (!hasCapability(state, seat, { token, capability })) {
    return `pipe seat ${seat} launcher does not advertise ${capability}`;
  }
  return undefined;
}

function hasCapability(
  state: QueueState,
  seat: SeatName,
  options: { readonly token: string; readonly capability: PipeControlCapabilityName },
): boolean {
  const recorded = state.capabilities.get(seat);
  return recorded?.token === options.token && recorded.capabilities.has(options.capability);
}

function takeNextControl(
  state: QueueState,
  seat: SeatName,
  token: string,
): PipeControlCommandOut | undefined {
  const list = state.queued.get(seat);
  if (list === undefined) {
    return undefined;
  }
  while (list.length > 0) {
    const next = list.shift();
    if (next === undefined) {
      break;
    }
    next.stopWaiting();
    if (next.command.kind === "answerQuestion" && next.isCurrent?.() === false) {
      next.settle({
        id: next.command.id,
        ok: false,
        errorKind: "not-pending",
        reason: `The original question may have changed. Answer in Desktop or use seatd answer ${seat} --tool-use <id> with your answer.`,
      });
    } else {
      const refusal = untakenReason(state, seat, { entry: next, token });
      if (refusal === undefined) {
        if (list.length === 0) {
          state.queued.delete(seat);
        }
        return startInFlight(state, seat, next);
      }
      next.settle(transportFailure(next.command.id, refusal));
    }
  }
  state.queued.delete(seat);
  return undefined;
}

function matchesToken(entryToken: string, token: string | undefined): boolean {
  return token === undefined || entryToken === token;
}

function clearQueuedControls(state: QueueState, seat: SeatName, token?: string): void {
  const list = state.queued.get(seat);
  if (list === undefined) {
    return;
  }
  const kept: QueuedControl[] = [];
  for (const entry of list) {
    if (matchesToken(entry.token, token)) {
      entry.stopWaiting();
      entry.settle(transportFailure(entry.command.id, "the seat's process ended"));
    } else {
      kept.push(entry);
    }
  }
  if (kept.length === 0) {
    state.queued.delete(seat);
  } else {
    state.queued.set(seat, kept);
  }
}

function clearSeatControls(state: QueueState, seat: SeatName, token?: string): void {
  const recorded = state.capabilities.get(seat);
  if (recorded !== undefined && matchesToken(recorded.token, token)) {
    state.capabilities.delete(seat);
  }
  clearQueuedControls(state, seat, token);
  for (const [id, entry] of [...state.inFlight.entries()]) {
    if (entry.seat === seat && matchesToken(entry.token, token)) {
      state.inFlight.delete(id);
      state.clock.clearTimer(entry.timer);
      entry.settle(uncertainFailure(id, "the seat's process ended before it answered the control command"));
    }
  }
}

function createPipeControlQueue(
  clock: Pick<Clock, "setTimer" | "clearTimer">,
  generation: string,
): PipeControlQueue {
  const state: QueueState = {
    clock,
    generation,
    capabilities: new Map(),
    queued: new Map(),
    inFlight: new Map(),
    lastId: 0,
  };
  return {
    recordCapabilities: (
      seat: SeatName,
      options: {
        readonly token: string;
        readonly capabilities: readonly PipeControlCapabilityName[] | undefined;
      },
    ): void => {
      if (options.capabilities !== undefined) {
        state.capabilities.set(seat, { token: options.token, capabilities: new Set(options.capabilities) });
        return;
      }
      const existing = state.capabilities.get(seat);
      if (existing !== undefined && existing.token !== options.token) {
        state.capabilities.delete(seat);
      }
    },
    hasCapability: (
      seat: SeatName,
      options: { readonly token: string; readonly capability: PipeControlCapabilityName },
    ): boolean => hasCapability(state, seat, options),
    enqueue: (seat: SeatName, options: EnqueueControlOptions): Promise<PipeControlOutcomeIn> =>
      enqueueControl(state, seat, options),
    takeNext: (seat: SeatName, token: string): PipeControlCommandOut | undefined =>
      takeNextControl(state, seat, token),
    settleOutcome: (
      seat: SeatName,
      options: { readonly token: string; readonly outcome: PipeControlOutcomeIn },
    ): void => {
      const pending = state.inFlight.get(options.outcome.id);
      if (pending === undefined || pending.seat !== seat || pending.token !== options.token) {
        return;
      }
      state.inFlight.delete(options.outcome.id);
      state.clock.clearTimer(pending.timer);
      pending.settle(options.outcome);
    },
    clearSeat: (seat: SeatName, token?: string): void => clearSeatControls(state, seat, token),
  };
}

export type { PipeControlQueue } from "./seat-pipe-control-queue.types.ts";
export { createPipeControlQueue };
