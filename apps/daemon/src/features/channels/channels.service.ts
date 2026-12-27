import type { Clock } from "#kernel/clock.port.ts";
import type { ReplyHandover } from "#kernel/reply-handover.ts";

/**
 * How a wait ended: unsignaled, or signaled with the signal handed over to it. The signal stays the wait's only once
 * the reply that carries it is delivered; returned, it goes back to the channel.
 */
type WaitEnd =
  | { readonly isSignaled: false }
  | { readonly isSignaled: true; readonly handover: ReplyHandover };

/** One wait on a channel: how it ends, signaled or not, releasing its deadline and its caller's lifetime. */
interface Waiter {
  settle(end: WaitEnd): void;
}

/**
 * One signal handed to the waits it woke, or to the one wait that took it while kept. It is theirs once any of their
 * replies is delivered. When every one of them is returned it goes back to its channel, so a signal is never lost to
 * a reply no one received, and never handed on twice.
 */
interface HandedSignal {
  readonly name: string;
  outstanding: number;
  isDelivered: boolean;
}

/** How long a wait may last: its deadline, and the lifetime of the caller it answers, which ends it sooner. */
interface WaitBounds {
  readonly timeoutMs: number;
  readonly lifetime: AbortSignal;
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

/** Keeps a signal no wait took, once, for the next wait on its channel. */
function keep(state: ChannelState, name: string, channel: Channel): void {
  if (!channel.isSignalKept) {
    channel.isSignalKept = true;
    state.keptSignalNames.add(name);
    trimKeptSignals(state);
  }
}

/**
 * One wait's share of a handed signal. It settles once: the first call says how it went and answers true, and any
 * later call changes nothing and answers false. The last share to settle sends a signal no one received back.
 */
function handoverOf(state: ChannelState, handed: HandedSignal): ReplyHandover {
  let isSettled = false;
  function settle(isDelivered: boolean): boolean {
    if (isSettled) {
      return false;
    }
    isSettled = true;
    handed.outstanding -= 1;
    if (isDelivered) {
      handed.isDelivered = true;
    }
    if (handed.outstanding === 0 && !handed.isDelivered) {
      wake(state, handed.name);
    }
    return true;
  }
  return { delivered: (): boolean => settle(true), returned: (): boolean => settle(false) };
}

/** Hands the channel's signal to every wait on it and answers how many it woke, or keeps it when none waits. */
function wake(state: ChannelState, name: string): number {
  const channel = channelOf(state, name);
  const woken = [...channel.waiters];
  if (woken.length === 0) {
    keep(state, name, channel);
    return 0;
  }
  const handed: HandedSignal = { name, outstanding: woken.length, isDelivered: false };
  for (const waiter of woken) {
    waiter.settle({ isSignaled: true, handover: handoverOf(state, handed) });
  }
  return woken.length;
}

/**
 * Parks one wait until a signal, its deadline or the end of its caller's lifetime. Whichever comes first settles
 * it and releases the other two, so a wait whose caller has gone holds no timer and is never counted as woken.
 */
function park(
  state: ChannelState,
  request: { readonly name: string; readonly channel: Channel } & WaitBounds,
): Promise<WaitEnd> {
  const { name, channel, timeoutMs, lifetime } = request;
  const { promise, resolve } = Promise.withResolvers<WaitEnd>();
  const waiter: Waiter = { settle };
  const timer = state.clock.setTimer(timeoutMs, unsignaled);
  function settle(end: WaitEnd): void {
    state.clock.clearTimer(timer);
    lifetime.removeEventListener("abort", unsignaled);
    channel.waiters.delete(waiter);
    forgetIfEmpty(state, name, channel);
    resolve(end);
  }
  function unsignaled(): void {
    settle({ isSignaled: false });
  }
  channel.waiters.add(waiter);
  lifetime.addEventListener("abort", unsignaled, { once: true });
  return promise;
}

function waitOn(state: ChannelState, name: string, bounds: WaitBounds): Promise<WaitEnd> {
  if (bounds.lifetime.aborted) {
    // The caller has gone: no one hears this wait, so it takes no kept signal and parks nothing.
    return Promise.resolve({ isSignaled: false });
  }
  const channel = channelOf(state, name);
  if (channel.isSignalKept) {
    state.keptSignalNames.delete(name);
    channel.isSignalKept = false;
    forgetIfEmpty(state, name, channel);
    const handed: HandedSignal = { name, outstanding: 1, isDelivered: false };
    return Promise.resolve({ isSignaled: true, handover: handoverOf(state, handed) });
  }
  return park(state, { name, channel, ...bounds });
}

/**
 * Named channels a caller waits on until another signals them, as `tmux wait-for` and `wait-for -S` work: a
 * signal wakes every wait on its channel, and a signal no one waits for is kept, once, for the next wait. A woken
 * wait holds the signal by a handover until its reply is written to its caller; a signal every woken wait returned
 * is handed on as if none had waited.
 */
export interface ChannelService {
  /**
   * Ends signaled, with the signal's handover, when the channel is signaled or holds a kept signal; unsignaled
   * when `timeoutMs` passes or `lifetime` aborts first. A wait whose lifetime has ended is gone at once: it holds
   * no timer and takes no signal.
   */
  wait(channel: string, bounds: WaitBounds): Promise<WaitEnd>;
  /**
   * Wakes every wait on the channel and answers at once how many it woke; 0 keeps the signal for the next wait. A
   * signal every woken wait returns comes back to the channel later, without the signaler.
   */
  signal(channel: string): number;
}

export function createChannelService(deps: { readonly clock: Clock }): ChannelService {
  const state: ChannelState = { clock: deps.clock, channels: new Map(), keptSignalNames: new Set() };
  return {
    wait: (channel: string, bounds: WaitBounds): Promise<WaitEnd> => waitOn(state, channel, bounds),
    signal: (channel: string): number => wake(state, channel),
  };
}
