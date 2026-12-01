import { FrameDecoder } from "@seatd/protocol/frame-codec";
import {
  AUTH_DEADLINE_MS,
  AUTHENTICATED_IDLE_TIMEOUT_MS,
  MAX_FRAMES_PER_CHUNK,
  MAX_UNAUTHENTICATED_CONNECTIONS,
} from "@seatd/protocol/limits";
import { transitionConnection } from "./connection.machine.ts";
import type { ConnectionInput, ConnectionLimits } from "./connection.types.ts";
import type {
  ConnectionContext,
  ConnectionControl,
  ServerConnectionDeps,
} from "./connection-context.types.ts";
import { runEffects } from "./connection-effects.service.ts";
import { receiveChunk } from "./inbound-frames.service.ts";
import { flush } from "./outbound-queue.service.ts";
import type { ConnectionHooks } from "./socket-listener.port.ts";
import { drainEdges } from "./stream-delivery.service.ts";

const MACHINE_LIMITS: ConnectionLimits = {
  maxUnauthenticatedConnections: MAX_UNAUTHENTICATED_CONNECTIONS,
  authDeadlineMs: AUTH_DEADLINE_MS,
  idleTimeoutMs: AUTHENTICATED_IDLE_TIMEOUT_MS,
};

/** Feeds the machine one input, takes its new state, and runs the effects it asked for. */
function feed(ctx: ConnectionContext, input: ConnectionInput): void {
  const { state, effects } = transitionConnection(ctx.state, input);
  ctx.state = state;
  if (state.kind === "closing" || state.kind === "closed") {
    ctx.isEnded = true;
  }
  runEffects(ctx, effects);
}

function contextOf(deps: ServerConnectionDeps): ConnectionContext {
  const ctx: ConnectionContext = {
    features: deps.features,
    dispatcher: deps.dispatcher,
    clock: deps.clock,
    host: deps.host,
    transport: deps.transport,
    logger: deps.logger,
    control: {
      destroy(): void {
        feed(ctx, { kind: "tokenRevoked" });
      },
    },
    steer: {
      feed(input: ConnectionInput): void {
        feed(ctx, input);
      },
      drainEdges(): void {
        drainEdges(ctx);
      },
    },
    decoder: new FrameDecoder({ maxFramesPerPush: MAX_FRAMES_PER_CHUNK }),
    timers: { auth: undefined, idle: undefined, incomplete: undefined },
    pending: [],
    refusedForBacklog: 0,
    outbound: [],
    streams: [],
    ownedEpisodes: [],
    lifetime: new AbortController(),
    state: { kind: "accepting" },
    isEnded: false,
    hasReleased: false,
    isDestroyed: false,
    principal: undefined,
    boundToken: undefined,
    isPumping: false,
    activeEntry: undefined,
    outboundBytes: 0,
    outboundBatchDepth: 0,
    isFlushing: false,
    isDrainingEdges: false,
    pendingStream: undefined,
    chargedBytes: 0,
  };
  return ctx;
}

export interface OpenedConnection {
  readonly hooks: ConnectionHooks;
  readonly control: ConnectionControl;
}

export type {
  ConnectionControl,
  ConnectionHost,
  ServerConnectionDeps,
} from "./connection-context.types.ts";

/**
 * One live socket (06-state-machines.md section 5): the machine decides, this service runs. The
 * token frame comes first and skips the guard, every later frame passes it, verbs run one at a
 * time in arrival order so replies stay ordered, and each stream owns a `SeatObserver` whose
 * queue is one tagged FIFO shared with the replies. A decoder-malformed frame and a client
 * reply both answer `MALFORMED`, the port's text, in their turn in the queue.
 *
 * The adapter calls `closed` after any end or destroy, refused orLimit or peer-driven alike, and
 * that call releases everything. The service clears its timers on destroy, so a peer that never
 * closes cannot fire them twice.
 */
export function createServerConnection(deps: ServerConnectionDeps): OpenedConnection {
  const ctx = contextOf(deps);
  feed(ctx, {
    kind: "accepted",
    unauthenticatedConnections: ctx.host.unauthenticatedCount(),
    limits: MACHINE_LIMITS,
  });
  const hooks: ConnectionHooks = {
    received(chunk: Uint8Array): void {
      receiveChunk(ctx, chunk);
    },
    drained(): void {
      if (!ctx.hasReleased) {
        flush(ctx);
      }
    },
    closed(): void {
      feed(ctx, { kind: "socketClosed" });
    },
  };
  return { hooks, control: ctx.control };
}
