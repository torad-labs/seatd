import { MAX_INBOUND_BUFFER_BYTES, RESERVED_INBOUND_BUFFER_BYTES } from "@seatd/protocol/limits";
import type { VerbsInFlight } from "#features/daemon/daemon.types.ts";
import type { DaemonServer, ListenFailure } from "#features/daemon/daemon-server.port.ts";
import { type AbsolutePath, parseAbsolutePath } from "#kernel/absolute-path.ts";
import type { Clock } from "#kernel/clock.port.ts";
import type { Logger } from "#kernel/logger.port.ts";
import type { Principal } from "#kernel/principal.ts";
import { formatPrincipal, hasHostRights } from "#kernel/principal.ts";
import { err, ok, type Result } from "#kernel/result.ts";
import { createDispatcher, type Dispatcher } from "./dispatch.service.ts";
import type { FeaturePorts } from "./feature-ports.port.ts";
import {
  type ConnectionControl,
  type ConnectionHost,
  createServerConnection,
} from "./server-connection.service.ts";
import type {
  ConnectionHooks,
  RunningListener,
  ServerConnectionHandler,
  SocketListener,
  Transport,
} from "./socket-listener.port.ts";

interface LiveSession {
  readonly key: string;
  readonly control: ConnectionControl;
}

interface SessionBinding {
  readonly token: string;
  readonly principal: Principal;
  readonly control: ConnectionControl;
}

/** What the server holds while it runs. */
interface ServerState {
  // Every live binding by the token it presented. A host, role or seat token holds many; an attach
  // token holds at most one (docs/cli-reference.md section 6).
  readonly sessions: Map<string, Set<LiveSession>>;
  readonly liveControls: Set<ConnectionControl>;
  unauthenticatedSlots: number;
  inboundTotal: number;
  running: RunningListener | undefined;
  isClosed: boolean;
}

interface ConnectionHandlerDeps {
  readonly features: FeaturePorts;
  readonly dispatcher: Dispatcher;
  readonly clock: Clock;
  readonly logger: Logger;
  readonly host: ConnectionHost;
}

function bindSession(state: ServerState, binding: SessionBinding): boolean {
  const bound = state.sessions.get(binding.token);
  if (bound !== undefined && bound.size > 0 && !hasHostRights(binding.principal)) {
    return false;
  }
  const live: LiveSession = { key: formatPrincipal(binding.principal), control: binding.control };
  if (bound === undefined) {
    state.sessions.set(binding.token, new Set([live]));
  } else {
    bound.add(live);
  }
  return true;
}

function unbindSession(state: ServerState, token: string, control: ConnectionControl): void {
  const bound = state.sessions.get(token);
  if (bound === undefined) {
    return;
  }
  for (const live of bound) {
    if (live.control === control) {
      bound.delete(live);
    }
  }
  if (bound.size === 0) {
    state.sessions.delete(token);
  }
}

/** The inbound budget's tail is reserved for authenticated peers. */
function inboundCeiling(isAuthenticated: boolean): number {
  if (isAuthenticated) {
    return MAX_INBOUND_BUFFER_BYTES;
  }
  return MAX_INBOUND_BUFFER_BYTES - RESERVED_INBOUND_BUFFER_BYTES;
}

function chargeInbound(state: ServerState, byteLength: number, isAuthenticated: boolean): boolean {
  if (state.inboundTotal + byteLength > inboundCeiling(isAuthenticated)) {
    return false;
  }
  state.inboundTotal += byteLength;
  return true;
}

function destroyPrincipals(state: ServerState, principals: readonly Principal[]): void {
  const doomed = new Set(principals.map((principal) => formatPrincipal(principal)));
  // Snapshot first: destroying a connection unbinds it, which edits the sets walked here.
  const controls: ConnectionControl[] = [];
  for (const bound of state.sessions.values()) {
    for (const live of bound) {
      if (doomed.has(live.key)) {
        controls.push(live.control);
      }
    }
  }
  for (const control of controls) {
    control.destroy();
  }
}

function createConnectionHost(state: ServerState): ConnectionHost {
  return {
    unauthenticatedCount(): number {
      return state.unauthenticatedSlots;
    },
    acquireUnauthenticatedSlot(): void {
      state.unauthenticatedSlots += 1;
    },
    releaseUnauthenticatedSlot(): void {
      state.unauthenticatedSlots -= 1;
    },
    bindSession(binding: SessionBinding): boolean {
      return bindSession(state, binding);
    },
    unbindSession(token: string, control: ConnectionControl): void {
      unbindSession(state, token, control);
    },
    chargeInbound(byteLength: number, isAuthenticated: boolean): boolean {
      return chargeInbound(state, byteLength, isAuthenticated);
    },
    releaseInbound(byteLength: number): void {
      state.inboundTotal -= byteLength;
    },
    destroyPrincipals(principals: readonly Principal[]): void {
      destroyPrincipals(state, principals);
    },
  };
}

function createConnectionHandler(state: ServerState, deps: ConnectionHandlerDeps): ServerConnectionHandler {
  return {
    opened(transport: Transport): ConnectionHooks {
      const opened = createServerConnection({ ...deps, transport });
      state.liveControls.add(opened.control);
      const { hooks } = opened;
      return {
        received: (chunk: Uint8Array): void => hooks.received(chunk),
        drained: (): void => hooks.drained(),
        closed: (): void => {
          state.liveControls.delete(opened.control);
          hooks.closed();
        },
      };
    },
  };
}

async function listen(
  state: ServerState,
  listener: SocketListener,
  handler: ServerConnectionHandler,
  socketPath: AbsolutePath,
): Promise<Result<void, ListenFailure>> {
  if (state.running !== undefined) {
    return err({ reason: "already listening" });
  }
  const bound = await listener.listen({ socketPath, handler });
  if (!bound.ok) {
    const failure: ListenFailure = { reason: bound.error.reason };
    return err(failure);
  }
  state.running = bound.value;
  return ok(undefined);
}

async function close(state: ServerState, unwatchRevoked: () => void): Promise<void> {
  if (state.isClosed) {
    return;
  }
  state.isClosed = true;
  unwatchRevoked();
  const bound = state.running;
  state.running = undefined;
  if (bound !== undefined) {
    await bound.stop();
  }
  const live = [...state.liveControls];
  state.liveControls.clear();
  state.sessions.clear();
  for (const control of live) {
    control.destroy();
  }
}

export interface DaemonServerDeps {
  readonly listener: SocketListener;
  readonly features: FeaturePorts;
  readonly clock: Clock;
  readonly logger: Logger;
}

/**
 * The `DaemonServer` the daemon feature holds, over the socket-listener port and the verb
 * dispatch (05-ports.md, DaemonServer). `listen` binds the socket path and starts answering
 * connections; `refuseVerbs`, `inFlightSettled` and `closeAdmission` are the dispatch's own
 * controls; `close` stops accepting and destroys every open connection, so it resolves even
 * when a client holds its socket open (`server/SocketServer.kt:1842-1887`).
 *
 * It is also every connection's `ConnectionHost`: the unauthenticated slots, the live
 * token-to-connection bindings, and the one inbound budget shared across connections, whose
 * tail only authenticated peers may spend (`server/SocketServer.kt:92,1568`). A kill's revoked
 * principals reach their connections here and nowhere else.
 */
export function createServer(deps: DaemonServerDeps): DaemonServer {
  const { listener, features, clock, logger } = deps;
  const dispatcher = createDispatcher({ features, clock, logger });
  const state: ServerState = {
    sessions: new Map(),
    liveControls: new Set(),
    unauthenticatedSlots: 0,
    inboundTotal: 0,
    running: undefined,
    isClosed: false,
  };
  const host = createConnectionHost(state);
  const handler = createConnectionHandler(state, { features, dispatcher, clock, logger, host });

  // Every revocation and reissue path lands here, and only here: the kill's credential close, a
  // natural exit's session drop, a token reissue. The kill handler never re-reads the revocation.
  const unwatchRevoked = features.access.watchRevoked((revoked) => {
    host.destroyPrincipals(revoked);
  });

  return {
    listen: (socketPath: AbsolutePath): Promise<Result<void, ListenFailure>> =>
      listen(state, listener, handler, socketPath),
    refuseVerbs: (): void => {
      dispatcher.refuseVerbs();
    },
    inFlightSettled: (): Promise<void> => dispatcher.inFlightSettled(),
    verbsInFlight: (): VerbsInFlight => dispatcher.verbsInFlight(),
    closeAdmission: (): void => {
      dispatcher.closeAdmission();
    },
    close: (): Promise<void> => close(state, unwatchRevoked),
  };
}

/** Parses the socket path the server binds, so tests and composition share one spelling. */
export function parseSocketPath(raw: string): Result<AbsolutePath, { readonly reason: string }> {
  const parsed = parseAbsolutePath(raw);
  if (!parsed.ok) {
    return err({ reason: "socket path must be absolute" });
  }
  return ok(parsed.value);
}
