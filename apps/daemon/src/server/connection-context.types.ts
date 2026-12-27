import type { FrameDecoder } from "@seatd/protocol/frame-codec";
import type { JsonObject } from "@seatd/protocol/json-value.types";
import type { WireFailure } from "@seatd/protocol/protocol-result";
import type { SubscribeEventsFilter } from "@seatd/protocol/subscribe-events-filter";
import type { ScopedSeatEvent, SeatEvent } from "#features/events/event.types.ts";
import type { EventSubscription } from "#features/events/events.service.ts";
import type { ScopedSeatObserver, SeatObserver } from "#features/events/seat-observer.port.ts";
import type { Clock, TimerId } from "#kernel/clock.port.ts";
import type { GridSize } from "#kernel/grid-size.ts";
import type { Logger } from "#kernel/logger.port.ts";
import type { Principal } from "#kernel/principal.ts";
import type { CallerRealm } from "#kernel/realm.types.ts";
import type { ReplyHandover } from "#kernel/reply-handover.ts";
import type { SeatName } from "#kernel/seat-name.ts";
import type { ConnectionInput, ConnectionState } from "./connection.types.ts";
import type { Dispatcher } from "./dispatch.service.ts";
import type { FeaturePorts } from "./feature-ports.port.ts";
import type { Transport } from "./socket-listener.port.ts";

interface StreamCounters {
  subscription: EventSubscription | undefined;
  /** Releases the viewport watch or raw terminal delegation when this observer goes away. */
  disposeObserver: (() => void) | undefined;
  queuedBytes: number;
  queuedFrames: number;
  shouldReportDrain: boolean;
  shouldResyncPaint: boolean;
  /**
   * The stream overflowed its caps, so it takes no output until its queue drains, the rule the
   * events service keeps for the live path. The stream keeps it too, because a replay it held
   * overflows where the events service cannot see it. A subscriber also drops its hash-change
   * notifications meanwhile, as the legacy's paused subscriber sends nothing at all.
   */
  isDroppingOutput: boolean;
  isGone: boolean;
  /**
   * The events service delivers retained history synchronously inside `subscribe`, so until the
   * ack has entered the outbound FIFO the stream holds what it is given in `held`.
   */
  isHolding: boolean;
}

/**
 * What the daemon server holds across connections: the unauthenticated slots, the live
 * token-to-connection bindings behind `bindSession`, and the shared inbound budget whose tail
 * only authenticated peers may spend. The connection never touches another connection except
 * through `destroyPrincipals`, which the kill verb answers with.
 */
export interface ConnectionHost {
  unauthenticatedCount(): number;
  acquireUnauthenticatedSlot(): void;
  releaseUnauthenticatedSlot(): void;
  /**
   * Binds this connection to its token. A host, gym or orchestrator token takes any number of
   * concurrent bindings (docs/cli-reference.md section 6); a seat or attach token takes exactly
   * one, and a second presentation answers `false`. The host owns that rule, never the caller.
   */
  bindSession(binding: {
    readonly token: string;
    readonly principal: Principal;
    readonly control: ConnectionControl;
  }): boolean;
  /** Drops this one connection's binding and no other connection's on the same token. */
  unbindSession(token: string, control: ConnectionControl): void;
  chargeInbound(byteLength: number, isAuthenticated: boolean): boolean;
  releaseInbound(byteLength: number): void;
  destroyPrincipals(principals: readonly Principal[]): void;
}

/** Another seat's kill revokes this connection's token, so the host destroys it from outside. */
export interface ConnectionControl {
  destroy(): void;
}

export interface ServerConnectionDeps {
  readonly features: FeaturePorts;
  readonly dispatcher: Dispatcher;
  readonly clock: Clock;
  readonly host: ConnectionHost;
  readonly transport: Transport;
  readonly logger: Logger;
}

export type SeatStreamFlavor =
  | { readonly kind: "raw"; readonly shouldRestoreInputModes?: boolean }
  /** A detailed subscriber hears the exit's end, pid and labels, and a retained exit after its ack. */
  | { readonly kind: "subscriber"; readonly isExitDetailed: boolean; readonly shouldWatchActivity?: boolean }
  // The crop is per connection, never per seat: a resize retargets only the streams on the
  // socket that asked (`SocketServer.kt:1160-1217`), so the field is reassigned on retarget.
  | {
      readonly kind: "viewport";
      viewport: GridSize;
      paintDigest: number | undefined;
      readonly shouldRestoreInputModes?: boolean;
      /** Last focus state queued for this viewer, initially unknown even when the desired state is off. */
      isFocusReporting?: boolean;
    };

/** Group-scoped or daemon-wide push subscriber (`subscribe-events`). */
export interface ScopedStreamFlavor {
  readonly kind: "scopedSubscriber";
  readonly scope: "all" | "group";
  readonly group: string | undefined;
  /** What the subscriber narrowed its stream to; it only ever leaves out what the scope would carry. */
  readonly filter: SubscribeEventsFilter | undefined;
}

/** A subscriber's silence watch (stream-silence.service.ts). */
export interface SilenceWatch {
  readonly silentForMs: number;
  timer: TimerId | undefined;
  /** When the silence the subscriber was last told of began; undefined while it has not been told of one. */
  silentSince: number | undefined;
  /** A `silent` is waiting on its evidence; the watch neither rearms nor sends another meanwhile. */
  isAnnouncing: boolean;
  /** Ends the screen revision watch that, while the seat is silent, says when it draws again. */
  unwatch: (() => void) | undefined;
}

/** A per-seat stream is its own `SeatObserver`: the events service delivers to it and reports its drain through it. */
export interface SeatStream extends StreamCounters, SeatObserver {
  readonly streamKind: "seat";
  /** The seat the stream reads, by the name its process was launched under. */
  readonly seat: SeatName;
  /** The name its frames carry: the one the caller opened it by (docs/architecture.md section 5). */
  readonly label: SeatName;
  readonly flavor: SeatStreamFlavor;
  readonly decoder: TextDecoder;
  readonly held: SeatEvent[];
  /** Present on a subscriber that asked to hear when the seat goes silent (`silent-for`). */
  silence?: SilenceWatch | undefined;
}

/** A group-scoped or daemon-wide push stream is its own `ScopedSeatObserver`. */
export interface ScopedStream extends StreamCounters, ScopedSeatObserver {
  readonly streamKind: "scoped";
  readonly flavor: ScopedStreamFlavor;
  readonly held: ScopedSeatEvent[];
}

export type ActiveStream = SeatStream | ScopedStream;

export interface OutboundEntry {
  readonly bytes: Uint8Array;
  offset: number;
  readonly owner: ActiveStream | undefined;
  /**
   * The handover a reply's frame carries, held by this entry until it settles it: delivered once the frame is
   * written whole, returned when the connection is released with the frame still queued. Taken when settled.
   */
  handover?: ReplyHandover | undefined;
  /**
   * Set on the scoped exit and diverged notices a stream receives past its caps. They still count toward the
   * connection's outbound total, but a stalled stream never drops them wholly unsent when later overflow drops
   * its own output: the subscriber keeps hearing that the seat ended or that its view diverged.
   */
  readonly uncounted?: true | undefined;
}

export type PendingEntry =
  | { readonly kind: "malformed"; readonly reason: string }
  | {
      readonly kind: "verb";
      readonly verb: string;
      /** The registered verb the frame names, once the guard admitted it. */
      readonly verbName: string | undefined;
      readonly args: JsonObject | undefined;
      readonly failure: WireFailure | undefined;
    };

export type VerbEntry = Extract<PendingEntry, { readonly kind: "verb" }>;

/** The three timers a connection runs: the auth deadline, the idle lease and the incomplete-frame deadline. */
export interface ConnectionTimers {
  auth: TimerId | undefined;
  idle: TimerId | undefined;
  incomplete: TimerId | undefined;
}

export type TimerName = keyof ConnectionTimers;

/**
 * How the files that act on a connection reach the machine and the drain without importing the
 * files that hold them: the machine's effects run those files, so a direct import would be a cycle.
 */
export interface ConnectionSteering {
  feed(input: ConnectionInput): void;
  drainEdges(): void;
}

/**
 * Everything one live socket holds (06-state-machines.md section 5). The machine decides, the
 * services beside this file run, and every one of them reads and writes this one record.
 */
export interface ConnectionContext extends ServerConnectionDeps {
  launcherSerial?: number;
  launcherKey?: string;
  launcherChallenge?: string | undefined;
  readonly control: ConnectionControl;
  readonly steer: ConnectionSteering;
  readonly decoder: FrameDecoder;
  readonly timers: ConnectionTimers;
  readonly pending: PendingEntry[];
  refusedForBacklog: number;
  readonly outbound: OutboundEntry[];
  readonly streams: ActiveStream[];
  /**
   * Aborted when the connection is released or closed as idle, which ends the waiting extension call it
   * runs (docs/agent-integration.md, Waiting verbs). Its signal goes with each verb to the dispatch.
   */
  readonly lifetime: AbortController;
  state: ConnectionState;
  isEnded: boolean;
  hasReleased: boolean;
  isDestroyed: boolean;
  principal: Principal | undefined;
  realm?: CallerRealm | undefined;
  boundToken: string | undefined;
  isPumping: boolean;
  activeEntry: VerbEntry | undefined;
  outboundBytes: number;
  /** Synchronous state/reply commits hold every flush until their whole outbound batch is queued. */
  outboundBatchDepth: number;
  isFlushing: boolean;
  isDrainingEdges: boolean;
  pendingStream: ActiveStream | undefined;
  chargedBytes: number;
}
