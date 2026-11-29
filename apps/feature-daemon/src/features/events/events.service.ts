import { err, ok, type Result } from "#kernel/result.ts";
import type { SeatName } from "#kernel/seat-name.ts";
import type {
  EventLimits,
  ObserverCapReached,
  ReplayRing,
  SeatEvent,
  SeatExitNotice,
} from "./event.types.ts";
import { retain } from "./replay-ring.policy.ts";
import type { SeatObserver } from "./seat-observer.port.ts";

interface Registration {
  /** This observer's queued output was dropped and it has been told once. It receives no output
   *  until `observerDrained` reports its queue drained; every other event still reaches it. */
  isDiverged: boolean;
}

interface Channel extends ReplayRing {
  /** Insertion-ordered, so every observer sees events in the order the legacy delivers them. */
  readonly registrations: Map<SeatObserver, Registration>;
  hasExited: boolean;
}

interface EventState {
  readonly limits: EventLimits;
  readonly channels: Map<SeatName, Channel>;
  /**
   * Exited seats, oldest first, whose terminal event is still kept for a late observer: a raw attach
   * admitted while the seat was alive whose subscription lands after the exit. At most one entry per
   * seat: a name leaves retention when a spawn under it launches its process (`started`), or, without that
   * notice, when it goes live again with output or a hash change, because its old terminal belongs
   * to the predecessor's episode. A second exit for the same episode never pushes twice. This is the
   * port's stand-in for the legacy's `(seat, episodeLabel)` terminal key
   * (`events/SeatEventBus.kt:159-169`).
   */
  readonly retainedExits: SeatName[];
}

function removeRetention(state: EventState, seat: SeatName): void {
  const at = state.retainedExits.indexOf(seat);
  if (at !== -1) {
    state.retainedExits.splice(at, 1);
  }
}

/**
 * Keeps the retained terminals bounded: a fleet that spawns seat names forever would otherwise
 * grow one channel per name (`events/SeatEventBus.kt:131-141`). A name that is live again, or that
 * still has observers, keeps its channel; its place in the queue is given up all the same.
 */
function forgetOldestExits(state: EventState): void {
  while (state.retainedExits.length > state.limits.maxRetainedExits) {
    const oldest = state.retainedExits.shift();
    if (oldest === undefined) {
      return;
    }
    const channel = state.channels.get(oldest);
    if (channel?.hasExited === true && channel.registrations.size === 0) {
      state.channels.delete(oldest);
    }
  }
}

/** The channel's exit is the latest generation's and still within the retention bound. */
function isExitRetained(state: EventState, seat: SeatName, channel: Channel): boolean {
  return channel.hasExited && state.retainedExits.includes(seat);
}

function channelFor(state: EventState, seat: SeatName): Channel {
  const known = state.channels.get(seat);
  if (known !== undefined) {
    return known;
  }
  const created: Channel = {
    registrations: new Map(),
    ring: [],
    ringBytes: 0,
    hasExited: false,
  };
  state.channels.set(seat, created);
  return created;
}

/**
 * A seat name reused after its predecessor exited is a new episode, and must never replay the
 * predecessor's screen or its exit (`events/SeatEventBus.kt:225-235`, removeBus). The observers
 * stay registered: they subscribed to the name, and the name is live again.
 */
function startEpisode(state: EventState, seat: SeatName, channel: Channel): void {
  removeRetention(state, seat);
  channel.ring = [];
  channel.ringBytes = 0;
  channel.hasExited = false;
}

function deliverOne(observer: SeatObserver, target: Registration, event: SeatEvent): void {
  // Every observer receives the output notification, attach and subscriber alike: the legacy
  // forwards each event's kind through the payload-free `eventFrame` on the subscribe lane
  // (`server/SocketServer.kt:1229-1244`, shape at `:472-475`). The server layer picks the
  // payload-free wire shape there; this service delivers the event itself.
  if (event.kind === "output" && target.isDiverged) {
    // Output stays off until the observer's queue drains (`observerDrained`), as the legacy
    // clears `outputDiverged` only in `flushAttachOutput` after a full drain
    // (`server/SocketServer.kt:1364`). A hash change or an exit it accepts in the meantime says
    // nothing about its queue: a raw attach queues nothing for a hash change.
    return;
  }
  if (observer.deliver(event) === "overflow") {
    if (target.isDiverged) {
      return;
    }
    target.isDiverged = true;
    observer.deliver({ kind: "diverged", seat: event.seat });
  }
}

function publish(channel: Channel, event: SeatEvent): void {
  for (const [observer, target] of channel.registrations) {
    deliverOne(observer, target, event);
  }
}

function publishOutput(state: EventState, seat: SeatName, chunk: Uint8Array): void {
  const channel = channelFor(state, seat);
  if (channel.hasExited) {
    startEpisode(state, seat, channel);
  }
  const event: SeatEvent = { kind: "output", seat, bytes: chunk };
  retain(state.limits, channel, { entry: { event, bytes: chunk.length } });
  publish(channel, event);
}

function publishHashChange(state: EventState, seat: SeatName, hash: number): void {
  const channel = channelFor(state, seat);
  if (channel.hasExited) {
    startEpisode(state, seat, channel);
  }
  const event: SeatEvent = { kind: "screenHashChange", seat, hash };
  retain(state.limits, channel, { entry: { event, bytes: 0 } });
  publish(channel, event);
}

function beginEpisode(state: EventState, seat: SeatName): void {
  const channel = state.channels.get(seat);
  if (channel === undefined) {
    removeRetention(state, seat);
    return;
  }
  startEpisode(state, seat, channel);
}

function publishExit(state: EventState, seat: SeatName, exit: SeatExitNotice): void {
  const channel = channelFor(state, seat);
  const event: SeatEvent = { kind: "exit", seat, exit };
  // The terminal event outlives the episode's output: an observer that subscribes after the seat
  // is gone learns that it exited, and nothing of what it printed
  // (`events/SeatEventBus.kt:214-226`, retainTerminal). It is retained before it is published,
  // as output is: an exit ends its observers' streams inside the delivery, and the last one to
  // unsubscribe must find a retained channel, never an empty one it may drop.
  channel.ring = [{ event, bytes: 0 }];
  channel.ringBytes = 0;
  if (!channel.hasExited) {
    state.retainedExits.push(seat);
  }
  channel.hasExited = true;
  publish(channel, event);
  forgetOldestExits(state);
}

/**
 * What a new observer is handed before any live event, as its request asks (`EventReplay`). The
 * retained exit goes only to a request that asks for it, and only while the seat's exit is retained.
 */
function replayTo(
  channel: Channel,
  request: SubscribeRequest,
  target: Registration,
  isRetainedExit: boolean,
): void {
  if (request.replay === "history") {
    for (const entry of channel.ring) {
      deliverOne(request.observer, target, entry.event);
    }
    return;
  }
  if (request.replay === "retainedExit" && isRetainedExit) {
    for (const entry of channel.ring) {
      if (entry.event.kind === "exit") {
        deliverOne(request.observer, target, entry.event);
      }
    }
  }
}

function releaseObserver(state: EventState, seat: SeatName, observer: SeatObserver): void {
  const live = state.channels.get(seat);
  if (live === undefined) {
    return;
  }
  live.registrations.delete(observer);
  if (live.registrations.size > 0) {
    return;
  }
  // An exited seat keeps its terminal event for a late observer, so a retained channel
  // with its ring is kept here. An evicted terminal (no longer retained) has no late
  // observer coming: drop it with its last observer so observerless channels cannot
  // accumulate past the retention limit.
  if (live.ring.length === 0) {
    state.channels.delete(seat);
  } else if (live.hasExited && !state.retainedExits.includes(seat)) {
    state.channels.delete(seat);
  }
}

function subscribeObserver(
  state: EventState,
  seat: SeatName,
  request: SubscribeRequest,
): Result<EventSubscription, ObserverCapReached> {
  const channel = channelFor(state, seat);
  if (channel.registrations.size >= state.limits.maxObserversPerSeat) {
    if (channel.registrations.size === 0 && channel.ring.length === 0) {
      state.channels.delete(seat);
    }
    return err({ kind: "observerCapReached", seat, limit: state.limits.maxObserversPerSeat });
  }
  const target: Registration = { isDiverged: false };
  replayTo(channel, request, target, isExitRetained(state, seat, channel));
  channel.registrations.set(request.observer, target);
  return ok({
    unsubscribe: (): void => {
      releaseObserver(state, seat, request.observer);
    },
  });
}

function hasRetainedExitFor(state: EventState, seat: SeatName): boolean {
  const channel = state.channels.get(seat);
  return channel !== undefined && isExitRetained(state, seat, channel);
}

function markObserverDrained(state: EventState, seat: SeatName, observer: SeatObserver): void {
  const target = state.channels.get(seat)?.registrations.get(observer);
  if (target !== undefined) {
    target.isDiverged = false;
  }
}

/**
 * The event bus, the replay ring and the output fan-out (`events/SeatEventBus.kt`).
 *
 * It is the one place a seat's events reach their consumers. The screen feature calls `output` and
 * `hashChanged`, the seats feature calls `started` and `exited`, and a connection in `server/`
 * subscribes as a `SeatObserver`. Those three callers meet it through their own ports, which the
 * composition root satisfies with these methods (03-layers-and-boundaries.md).
 *
 * Delivery is synchronous and push: a listener runs inside the call that published, so an exit
 * reaches every observer in the same call stack as the child's exit
 * (`events/SeatEventBus.kt:1-6`). One event object is built per publication and shared by every
 * observer, so a fan-out costs one allocation plus one enqueue per observer
 * (10-hot-path-and-performance.md).
 *
 * No output backlog is counted here. The screen engine parses each chunk inside the PTY's read
 * callback, before the chunk reaches this service, so no output ever waits in seatd; the only queues
 * that can fall behind are the observers', and each observer bounds its own
 * (06-state-machines.md, section 4).
 */
export interface EventServiceDeps {
  readonly limits: EventLimits;
}

export interface EventSubscription {
  unsubscribe(): void;
}

/**
 * What a new observer is handed before any live event: the seat's retained history, which a raw
 * attach takes and which after an exit is the exit alone; only the latest generation's retained
 * exit, which a detailed subscriber takes (17-evaluation-layer.md section 4); or nothing.
 */
export type EventReplay = "history" | "retainedExit" | "none";

export interface SubscribeRequest {
  readonly observer: SeatObserver;
  readonly replay: EventReplay;
}

export interface EventService {
  /** `ScreenEvents.output`: one PTY chunk, fanned out to the observers that take output. */
  output(seat: SeatName, chunk: Uint8Array): void;
  /** `ScreenEvents.hashChanged`: the seat's frame changed, once per turn. */
  hashChanged(seat: SeatName, hash: number): void;
  /**
   * `SeatNotices.started`: a spawn under this name launched its process, so the name begins a new
   * episode. A launch that fails sends nothing, so the predecessor's retained exit stays.
   * What the previous episode left is dropped, its retained exit included, so an observer of the new
   * episode never hears the old one end. The legacy gets the same effect by tearing the bus down at
   * the exit (`events/SeatEventBus.kt:225-235`), and a raw successor subscribe never inherits the
   * predecessor's terminal (`:248-251`).
   */
  started(seat: SeatName): void;
  /** `SeatNotices.exited`: the seat's terminal event. Delivered even to an observer that is behind. */
  exited(seat: SeatName, exit: SeatExitNotice): void;
  subscribe(seat: SeatName, request: SubscribeRequest): Result<EventSubscription, ObserverCapReached>;
  /**
   * Whether the seat's latest generation exited and its exit is still retained: no spawn under its
   * name has launched since, and it is among the `maxRetainedExits` most recent exits.
   */
  hasRetainedExit(seat: SeatName): boolean;
  observerCount(seat: SeatName): number;
  /** The observers that take the seat's output: raw and viewport attaches, which show its screen. */
  viewerCount(seat: SeatName): number;
  /**
   * The observer's queue drained, so a diverged observer streams output again
   * (`server/SocketServer.kt:1343-1364`, `flushAttachOutput` clears `outputDiverged` on drain).
   * The server layer calls this when its socket drains. It is the only way out of divergence.
   */
  observerDrained(seat: SeatName, observer: SeatObserver): void;
}

export function createEventService(deps: EventServiceDeps): EventService {
  const state: EventState = { limits: deps.limits, channels: new Map(), retainedExits: [] };

  return {
    output: (seat: SeatName, chunk: Uint8Array): void => {
      publishOutput(state, seat, chunk);
    },
    hashChanged: (seat: SeatName, hash: number): void => {
      publishHashChange(state, seat, hash);
    },
    started: (seat: SeatName): void => {
      beginEpisode(state, seat);
    },
    exited: (seat: SeatName, exit: SeatExitNotice): void => {
      publishExit(state, seat, exit);
    },
    subscribe: (seat: SeatName, request: SubscribeRequest): Result<EventSubscription, ObserverCapReached> =>
      subscribeObserver(state, seat, request),
    hasRetainedExit: (seat: SeatName): boolean => hasRetainedExitFor(state, seat),
    observerCount: (seat: SeatName): number => state.channels.get(seat)?.registrations.size ?? 0,
    viewerCount: (seat: SeatName): number => {
      const observers = state.channels.get(seat)?.registrations.keys() ?? [];
      return [...observers].filter((observer: SeatObserver): boolean => observer.shouldReceiveOutput).length;
    },
    observerDrained: (seat: SeatName, observer: SeatObserver): void => {
      markObserverDrained(state, seat, observer);
    },
  };
}
