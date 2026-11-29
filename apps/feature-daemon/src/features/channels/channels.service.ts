import type { Clock, TimerId } from "#kernel/clock.port.ts";

/** One wait on a channel: how it ends, and the deadline that ends it unsignaled. */
interface Waiter {
  settle(isSignaled: boolean): void;
  readonly timer: TimerId;
}

/** A channel's waits, and whether a signal came while none waited. */
interface Channel {
  readonly waiters: Set<Waiter>;
  isSignalKept: boolean;
}

/** The most signals with no waiter the daemon keeps at once. Past it, the oldest kept signal is forgotten. */
const MAX_KEPT_SIGNALS = 1024;

/** The daemon's named channels, as tmux's `wait-for` keeps them: in memory, for this daemon's life. */
interface ChannelState {
  readonly clock: Clock;
  readonly channels: Map<string, Channel>;
  readonly keptSignalNames: Set<string>;
}

function channelOf(state: ChannelState, name: string): Channel {
  const known = state.channels.get(name);
  if (known !== undefined) {
    return known;
  }
  const made: Channel = { waiters: new Set(), isSignalKept: false };
  state.channels.set(name, made);
  return made;
}

/** A channel with no waits and no kept signal holds nothing, so it is forgotten. */
function forgetIfEmpty(state: ChannelState, name: string, channel: Channel): void {
  if (channel.waiters.size === 0 && !channel.isSignalKept) {
    state.channels.delete(name);
  }
}

/** Forgets oldest kept signals past the cap. A channel with waits is never chosen. */
function trimKeptSignals(state: ChannelState): void {
  while (state.keptSignalNames.size > MAX_KEPT_SIGNALS) {
    let hasEvicted = false;
    for (const name of state.keptSignalNames) {
      const channel = state.channels.get(name);
      if (channel === undefined || channel.waiters.size === 0) {
        state.keptSignalNames.delete(name);
        if (channel !== undefined) {
          channel.isSignalKept = false;
          forgetIfEmpty(state, name, channel);
        }
        hasEvicted = true;
        break;
      }
    }
    if (!hasEvicted) {
      return;
    }
  }
}

function waitOn(state: ChannelState, name: string, timeoutMs: number): Promise<boolean> {
  const channel = channelOf(state, name);
  if (channel.isSignalKept) {
    state.keptSignalNames.delete(name);
    channel.isSignalKept = false;
    forgetIfEmpty(state, name, channel);
    return Promise.resolve(true);
  }
  const { promise, resolve } = Promise.withResolvers<boolean>();
  const waiter: Waiter = {
    settle: resolve,
    timer: state.clock.setTimer(timeoutMs, (): void => {
      channel.waiters.delete(waiter);
      forgetIfEmpty(state, name, channel);
      resolve(false);
    }),
  };
  channel.waiters.add(waiter);
  return promise;
}

function signalOn(state: ChannelState, name: string): number {
  const channel = channelOf(state, name);
  const woken = [...channel.waiters];
  if (woken.length === 0) {
    if (!channel.isSignalKept) {
      channel.isSignalKept = true;
      state.keptSignalNames.add(name);
      trimKeptSignals(state);
    }
    return 0;
  }
  channel.waiters.clear();
  for (const waiter of woken) {
    state.clock.clearTimer(waiter.timer);
    waiter.settle(true);
  }
  forgetIfEmpty(state, name, channel);
  return woken.length;
}

/**
 * Named channels a caller waits on until another signals them, as `tmux wait-for` and `wait-for -S` work: a
 * signal wakes every wait on its channel, and a signal no one waits for is kept, once, for the next wait.
 */
export interface ChannelService {
  /** Resolves true when the channel is signaled, false when `timeoutMs` passes first. */
  wait(channel: string, timeoutMs: number): Promise<boolean>;
  /** Wakes every wait on the channel and answers how many; 0 keeps the signal for the next wait. */
  signal(channel: string): number;
}

export function createChannelService(deps: { readonly clock: Clock }): ChannelService {
  const state: ChannelState = { clock: deps.clock, channels: new Map(), keptSignalNames: new Set() };
  return {
    wait: (channel: string, timeoutMs: number): Promise<boolean> => waitOn(state, channel, timeoutMs),
    signal: (channel: string): number => signalOn(state, channel),
  };
}
