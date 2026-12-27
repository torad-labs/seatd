import { type EncodedFrame, encodeObserveWait } from "@seatd/holder-protocol/holder-encoders";
import type { ObserveWaitFields, WaitObservedMessage } from "@seatd/holder-protocol/holder-messages.types";
import type { TerminalWaitObservation, TerminalWaitRequest } from "#features/seats/terminal-wait.port.ts";
import type { Clock, TimerId } from "#kernel/clock.port.ts";

const TTL_MS = 200;
const MAX_PENDING = 256;
interface Options {
  readonly holderInstance: string;
  readonly isSupported: boolean;
  /** Request age and reply deadlines read this clock, so a test drives them by hand. */
  readonly clock: Clock;
  send(frame: EncodedFrame): void;
}
interface Pending {
  readonly fields: ObserveWaitFields;
  readonly cpuTicks: number;
  readonly key: string;
  readonly started: number;
  readonly requestedAt: number;
  readonly promise: Promise<TerminalWaitObservation>;
  readonly timer: TimerId;
  answer(observation: TerminalWaitObservation): void;
}
interface State {
  readonly options: Options;
  readonly pending: Map<number, Pending>;
  readonly cache: Map<
    string,
    { readonly id: number; readonly until: number; readonly value: TerminalWaitObservation }
  >;
  nextRequest: number;
  isClosed: boolean;
}

function unknown(state: State, reason: string): TerminalWaitObservation {
  return { sampledAt: state.options.clock.now(), cpuTicks: null, hasTerminalInputWait: false, reason };
}
function finish(state: State, waiting: Pending, value: TerminalWaitObservation): void {
  state.pending.delete(waiting.fields.request);
  state.options.clock.clearTimer(waiting.timer);
  waiting.answer(value);
}
function begin(state: State, request: TerminalWaitRequest, key: string): Promise<TerminalWaitObservation> {
  state.nextRequest += 1;
  const fields: ObserveWaitFields = {
    request: state.nextRequest,
    id: request.id,
    pid: request.pid,
    startIdentity: request.startIdentity,
    holderInstance: state.options.holderInstance,
  };
  const answer = Promise.withResolvers<TerminalWaitObservation>();
  const { clock } = state.options;
  const waiting: Pending = {
    fields,
    cpuTicks: request.cpuTicks,
    key,
    started: clock.monotonicMs(),
    requestedAt: clock.now(),
    promise: answer.promise,
    answer: answer.resolve,
    timer: clock.setTimer(TTL_MS, () =>
      finish(state, waiting, unknown(state, "The holder evidence reply missed its deadline.")),
    ),
  };
  state.pending.set(state.nextRequest, waiting);
  state.options.send(encodeObserveWait(fields));
  return answer.promise;
}
function read(state: State, request: TerminalWaitRequest): Promise<TerminalWaitObservation> {
  if (state.isClosed || !state.options.isSupported) {
    return Promise.resolve(
      unknown(state, "The connected holder has no terminal-wait-v1 evidence capability."),
    );
  }
  const now = state.options.clock.monotonicMs();
  for (const [key, saved] of state.cache) {
    if (saved.until <= now) {
      state.cache.delete(key);
    }
  }
  const key = `${request.id}:${request.pid}:${request.startIdentity}:${request.cpuTicks}`;
  const saved = state.cache.get(key);
  if (saved !== undefined) {
    return Promise.resolve(saved.value);
  }
  const same = [...state.pending.values()].find((waiting: Pending) => waiting.key === key);
  if (same !== undefined) {
    return same.promise;
  }
  if (
    state.pending.size >= MAX_PENDING ||
    state.cache.size >= MAX_PENDING ||
    state.nextRequest >= Number.MAX_SAFE_INTEGER
  ) {
    return Promise.resolve(unknown(state, "The holder evidence request budget is exhausted."));
  }
  return begin(state, request, key);
}
function invalidate(state: State, id: number): void {
  for (const [key, saved] of state.cache) {
    if (saved.id === id) {
      state.cache.delete(key);
    }
  }
  for (const waiting of state.pending.values()) {
    if (waiting.fields.id === id) {
      finish(
        state,
        waiting,
        unknown(state, "Terminal activity changed before the holder evidence was consumed."),
      );
    }
  }
}
function receive(state: State, message: WaitObservedMessage): void {
  const waiting = state.pending.get(message.request);
  if (waiting === undefined) {
    return;
  }
  const { fields } = waiting;
  if (
    fields.id !== message.id ||
    fields.pid !== message.pid ||
    fields.startIdentity !== message.startIdentity ||
    fields.holderInstance !== message.holderInstance ||
    state.options.clock.monotonicMs() - waiting.started >= TTL_MS ||
    message.sampledAt < waiting.requestedAt ||
    message.sampledAt > state.options.clock.now() ||
    (message.hasTerminalInputWait && message.cpuTicks !== waiting.cpuTicks)
  ) {
    finish(
      state,
      waiting,
      unknown(state, "The holder evidence correlation, identity, CPU counter or freshness did not match."),
    );
    return;
  }
  const value: TerminalWaitObservation = {
    sampledAt: message.sampledAt,
    cpuTicks: message.cpuTicks,
    hasTerminalInputWait: message.hasTerminalInputWait,
    reason: message.reason,
  };
  state.cache.set(waiting.key, { id: message.id, until: waiting.started + TTL_MS, value });
  finish(state, waiting, value);
}

export interface HolderWaits {
  read(request: TerminalWaitRequest): Promise<TerminalWaitObservation>;
  receive(message: WaitObservedMessage): void;
  invalidate(id: number): void;
  close(): void;
}
/**
 * Correlation and monotonic request age are connection-local, on the session's clock. Activity invalidates pending
 * and cached evidence.
 */
export function createHolderWaits(options: Options): HolderWaits {
  const state: State = { options, pending: new Map(), cache: new Map(), nextRequest: 0, isClosed: false };
  return {
    read: (request: TerminalWaitRequest) => read(state, request),
    invalidate: (id: number): void => invalidate(state, id),
    receive: (message: WaitObservedMessage): void => receive(state, message),
    close: (): void => {
      state.isClosed = true;
      state.cache.clear();
      for (const waiting of state.pending.values()) {
        finish(state, waiting, unknown(state, "The holder connection ended during observation."));
      }
    },
  };
}
