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
 * One signal on its way to the waits it woke, or to the one wait that took it while kept. It is theirs once any of
 * their replies is delivered. When every one is returned it goes back to its channel, and `answered` hears how many
 * were delivered once all are settled.
 */
interface Round {
  readonly name: string;
  outstanding: number;
  delivered: number;
  answered(delivered: number): void;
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

/** No caller waits to hear how a signal passed back or taken while kept was delivered. */
function unheard(): void {
  // The signaler already had its answer, or there was none.
}

/** The handover of one wait's share of a round: settled once, and the last to settle ends the round. */
function handoverOf(state: ChannelState, round: Round): ReplyHandover {
  let isSettled = false;
  function settle(isDelivered: boolean): void {
    if (isSettled) {
      throw new Error(`a signal on ${round.name} was handed over and settled twice`);
    }
    isSettled = true;
    round.outstanding -= 1;
    if (isDelivered) {
      round.delivered += 1;
    }
    if (round.outstanding > 0) {
      return;
    }
    if (round.delivered === 0) {
      wake(state, round.name, unheard);
    }
    round.answered(round.delivered);
  }
  return { delivered: (): void => settle(true), returned: (): void => settle(false) };
}

/**
 * Hands the channel's signal to every wait on it, or keeps it when none waits. `answered` hears how many waits it
 * was delivered to, once each has been delivered or returned; one returned by every wait comes back here.
 */
function wake(state: ChannelState, name: string, answered: (delivered: number) => void): void {
  const channel = channelOf(state, name);
  const woken = [...channel.waiters];
  if (woken.length === 0) {
    keep(state, name, channel);
    answered(0);
    return;
  }
  const round: Round = { name, outstanding: woken.length, delivered: 0, answered };
  for (const waiter of woken) {
    waiter.settle({ isSignaled: true, handover: handoverOf(state, round) });
  }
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
    const round: Round = { name, outstanding: 1, delivered: 0, answered: unheard };
    return Promise.resolve({ isSignaled: true, handover: handoverOf(state, round) });
  }
  return park(state, { name, channel, ...bounds });
}

function signalOn(state: ChannelState, name: string): Promise<number> {
  const { promise, resolve } = Promise.withResolvers<number>();
  wake(state, name, resolve);
  return promise;
}

/**
 * Named channels a caller waits on until another signals them, as `tmux wait-for` and `wait-for -S` work: a
 * signal wakes every wait on its channel, and a signal no one waits for is kept, once, for the next wait. A woken
 * wait holds the signal by a handover until its reply reaches its caller; a signal every woken wait returned is
 * passed on as if none had waited.
 */
export interface ChannelService {
  /**
   * Ends signaled, with the signal's handover, when the channel is signaled or holds a kept signal; unsignaled
   * when `timeoutMs` passes or `lifetime` aborts first. A wait whose lifetime has ended is gone at once: it holds
   * no timer and takes no signal.
   */
  wait(channel: string, bounds: WaitBounds): Promise<WaitEnd>;
  /**
   * Wakes every wait on the channel and answers, once each has delivered or returned the signal, how many it was
   * delivered to; 0 means the signal is kept for, or passed on to, the next wait.
   */
  signal(channel: string): Promise<number>;
}

export function createChannelService(deps: { readonly clock: Clock }): ChannelService {
  const state: ChannelState = { clock: deps.clock, channels: new Map(), keptSignalNames: new Set() };
  return {
    wait: (channel: string, bounds: WaitBounds): Promise<WaitEnd> => waitOn(state, channel, bounds),
    signal: (channel: string): Promise<number> => signalOn(state, channel),
  };
}
