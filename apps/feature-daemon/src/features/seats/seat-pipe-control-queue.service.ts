import type { Clock, TimerId } from "#kernel/clock.port.ts";
import type { SeatName } from "#kernel/seat-name.ts";
import type {
  PipeControlCapabilityName,
  PipeControlCommandDraft,
  PipeControlCommandOut,
  PipeControlOutcomeIn,
} from "./seat-pipe-input.types.ts";

/*
 * Per-seat control command queue, in-flight outcome tracking, and advertised control capabilities for
 * `seat-pipe-input.service.ts`. Keeps control traffic isolated from user-turn lines while sharing the same
 * `pipeInput` poll channel.
 */

const DESKTOP_CONTROL_WINDOW_MS = 20_000;
const PIPE_CONTROL_WINDOW_MS = 35_000;
const QUESTION_CONTROL_WINDOW_MS = 10_000;

interface CapabilityRecord {
  readonly token: string;
  readonly capabilities: ReadonlySet<PipeControlCapabilityName>;
}

interface QueuedControl {
  readonly token: string;
  readonly command: PipeControlCommandOut;
  readonly resultWindowMs: number;
  readonly timer: TimerId;
  settle(outcome: PipeControlOutcomeIn): void;
}

interface InFlightControl {
  readonly seat: SeatName;
  readonly token: string;
  readonly timer: TimerId;
  settle(outcome: PipeControlOutcomeIn): void;
}

interface EnqueueControlOptions {
  readonly token: string;
  readonly command: PipeControlCommandDraft;
  readonly takeWindowMs: number;
  onWake?(): void;
}

interface PipeControlQueue {
  recordCapabilities(
    seat: SeatName,
    options: {
      readonly token: string;
      readonly capabilities: readonly PipeControlCapabilityName[] | undefined;
    },
  ): void;
  hasCapability(
    seat: SeatName,
    options: { readonly token: string; readonly capability: PipeControlCapabilityName },
  ): boolean;
  enqueue(seat: SeatName, options: EnqueueControlOptions): Promise<PipeControlOutcomeIn>;
  takeNext(seat: SeatName, token: string): PipeControlCommandOut | undefined;
  settleOutcome(
    seat: SeatName,
    options: { readonly token: string; readonly outcome: PipeControlOutcomeIn },
  ): void;
  clearSeat(seat: SeatName, token?: string): void;
}

interface QueueState {
  readonly clock: Pick<Clock, "setTimer" | "clearTimer">;
  readonly generation: string;
  readonly capabilities: Map<SeatName, CapabilityRecord>;
  readonly queued: Map<SeatName, QueuedControl[]>;
  readonly inFlight: Map<string, InFlightControl>;
  lastId: number;
}

function controlSpecOf(kind: PipeControlCommandDraft["kind"]): {
  readonly capability: PipeControlCapabilityName;
  readonly resultWindowMs: number;
} {
  if (kind === "desktopSetModel") {
    return { capability: "desktop-set-model", resultWindowMs: DESKTOP_CONTROL_WINDOW_MS };
  }
  if (kind === "pipeSetModel") {
    return { capability: "pipe-set-model", resultWindowMs: PIPE_CONTROL_WINDOW_MS };
  }
  if (kind === "desktopSetEffort") {
    return { capability: "desktop-set-effort", resultWindowMs: DESKTOP_CONTROL_WINDOW_MS };
  }
  if (kind === "pipeSetEffort") {
    return { capability: "pipe-set-effort", resultWindowMs: PIPE_CONTROL_WINDOW_MS };
  }
  if (kind === "stopTask") {
    return { capability: "stop-task", resultWindowMs: PIPE_CONTROL_WINDOW_MS };
  }
  return { capability: "answer-question", resultWindowMs: QUESTION_CONTROL_WINDOW_MS };
}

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

function enqueueControl(
  state: QueueState,
  seat: SeatName,
  options: EnqueueControlOptions,
): Promise<PipeControlOutcomeIn> {
  const spec = controlSpecOf(options.command.kind);
  const recorded = state.capabilities.get(seat);
  if (!(recorded?.token === options.token && recorded.capabilities.has(spec.capability))) {
    // As a launcher that cannot be reached: one just restarted says what it can do only once it can.
    return Promise.resolve(
      transportFailure("", `pipe seat ${seat} launcher does not advertise ${spec.capability}`),
    );
  }
  state.lastId += 1;
  const id = `ctrl-${state.generation}-${state.lastId}`;
  const command: PipeControlCommandOut = { ...options.command, id };
  return new Promise((settle) => {
    const timer = state.clock.setTimer(options.takeWindowMs, () => {
      const removed = removeQueued(state, seat, id);
      if (removed !== undefined) {
        removed.settle(
          transportFailure(
            id,
            `the seat's launcher did not pick up control command within ${options.takeWindowMs} ms`,
          ),
        );
      }
    });
    const list = state.queued.get(seat) ?? [];
    list.push({ token: options.token, command, resultWindowMs: spec.resultWindowMs, timer, settle });
    state.queued.set(seat, list);
    options.onWake?.();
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
    state.clock.clearTimer(next.timer);
    if (next.token === token) {
      if (list.length === 0) {
        state.queued.delete(seat);
      }
      return startInFlight(state, seat, next);
    }
    next.settle(transportFailure(next.command.id, "the seat's session ended before taking the command"));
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
      state.clock.clearTimer(entry.timer);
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
    ): boolean => {
      const recorded = state.capabilities.get(seat);
      return recorded?.token === options.token && recorded.capabilities.has(options.capability);
    },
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

export type { PipeControlQueue };
export { createPipeControlQueue };
