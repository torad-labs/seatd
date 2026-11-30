import {
  type EncodedFrame,
  encodeExited,
  encodeRefused,
  encodeStopping,
  encodeSuperseded,
  encodeWelcome,
} from "@seatd/holder-protocol/holder-encoders";
import {
  createHolderFrameDecoder,
  type HolderFrameDecoder,
  type RawFrame,
} from "@seatd/holder-protocol/holder-frames";
import type { HelloMessage } from "@seatd/holder-protocol/holder-messages.types";
import { TERMINAL_WAIT_CAPABILITY } from "@seatd/holder-protocol/holder-protocol";
import { readControllerFrame } from "@seatd/holder-protocol/holder-readers";
import type { TerminalExit } from "#features/terminals/terminal.types.ts";
import type { TimerId } from "#kernel/clock.port.ts";
import { dispatchControllerFrame } from "./controller-dispatch.service.ts";
import { dataFrames, handOverFrames } from "./hand-over.policy.ts";
import { helloRefusal } from "./hello.policy.ts";
import type { HolderServer, HolderServerDeps } from "./holder-server.port.ts";
import { createOutboundQueue, type OutboundQueue } from "./outbound-queue.service.ts";
import type { ConnectionHooks, Transport } from "./socket-listener.port.ts";

/*
 * The holder's side of its socket (doc 20 section 4). It serves one controller at a time: a connection's first frame
 * must be `hello`, a newer controller supersedes the older, and the one in control is handed every held terminal
 * with its replay, then `heldEnd`, then every live frame in the order things happened. The holder never waits on
 * its controller: one that lets more than 64 MiB wait unsent is dropped, and rebuilds from the replays.
 */

/** Unsent bytes past which the controller is dropped: 64 MiB. */
const MAX_UNSENT_BYTES = 67_108_864;
/** How long a connection may stay before its `hello`. */
const HELLO_DEADLINE_MS = 5000;
/** Most unauthenticated greeting connections allowed concurrently before excess ones are dropped. */
const MAX_UNAUTHENTICATED_CONNECTIONS = 16;

type Phase = "greeting" | "controlling" | "closing";

interface Connection {
  readonly serial: number;
  readonly transport: Transport;
  readonly queue: OutboundQueue;
  readonly decoder: HolderFrameDecoder;
  phase: Phase;
  helloTimer: TimerId | undefined;
  canObserveWait: boolean;
}

interface ServerState {
  readonly deps: HolderServerDeps;
  readonly connections: Set<Connection>;
  controller: Connection | undefined;
  /** When the holder's stop sends SIGKILL, on the monotonic clock, once it is stopping. */
  killAt: number | undefined;
  isClosed: boolean;
  serial: number;
}

/** An encoded frame's bytes, or nothing, logged, when it would not fit a frame. */
function _bytesOf(state: ServerState, frame: EncodedFrame): Uint8Array | undefined {
  if (frame.ok) {
    return frame.value;
  }
  state.deps.logger.error("a frame was too large to send", { byteLength: frame.error.byteLength });
  return undefined;
}

function* _bytesOfEach(state: ServerState, frames: Iterable<EncodedFrame>): Generator<Uint8Array, undefined> {
  for (const frame of frames) {
    const bytes = _bytesOf(state, frame);
    if (bytes !== undefined) {
      yield bytes;
    }
  }
  return undefined;
}

function _send(state: ServerState, connection: Connection, frame: EncodedFrame): void {
  const bytes = _bytesOf(state, frame);
  if (bytes !== undefined) {
    connection.queue.send(bytes);
  }
}

function _stopHelloTimer(state: ServerState, connection: Connection): void {
  if (connection.helloTimer !== undefined) {
    state.deps.clock.clearTimer(connection.helloTimer);
    connection.helloTimer = undefined;
  }
}

/** The connection takes no more frames, and if it was the controller, the holder has none. */
function _retire(state: ServerState, connection: Connection): void {
  connection.phase = "closing";
  _stopHelloTimer(state, connection);
  if (state.controller === connection) {
    state.controller = undefined;
    state.deps.table.observe(undefined);
  }
}

function _drop(state: ServerState, connection: Connection, reason: string): void {
  state.deps.logger.warn("a connection was dropped", { connection: connection.serial, reason });
  _retire(state, connection);
  connection.queue.clear();
  connection.transport.destroy();
}

/** Sends a live frame to the controller, and drops it when too much waits unsent. */
function _sendLive(state: ServerState, connection: Connection, frames: readonly EncodedFrame[]): void {
  if (state.controller !== connection || connection.phase !== "controlling" || state.isClosed) {
    return;
  }
  for (const frame of frames) {
    _send(state, connection, frame);
  }
  if (connection.queue.unsentBytes() > MAX_UNSENT_BYTES) {
    _drop(state, connection, "the controller let more than 64 MiB wait unsent");
  }
}

function _supersede(state: ServerState): void {
  const older = state.controller;
  if (older === undefined) {
    return;
  }
  _retire(state, older);
  older.queue.clear();
  _send(state, older, encodeSuperseded());
  older.queue.finish();
}

/** `nowMs` is the monotonic clock's reading, which has fractions of a millisecond: the frame carries whole ones. */
function _announceStopping(state: ServerState, connection: Connection, nowMs: number): void {
  if (state.killAt !== undefined) {
    const deadlineMs = Math.max(0, Math.round(state.killAt - nowMs));
    _send(state, connection, encodeStopping({ deadlineMs }));
  }
}

function _takeControl(state: ServerState, connection: Connection): void {
  const { deps } = state;
  _supersede(state);
  state.controller = connection;
  connection.phase = "controlling";
  // The snapshot and the observer change hands in one turn, so the live frames start where the replays end.
  const held = deps.table.snapshot();
  deps.table.observe({
    chunkRead: (id: number, chunk: Uint8Array): void => _sendLive(state, connection, dataFrames(id, chunk)),
    exited: (id: number, exit: TerminalExit): void =>
      _sendLive(state, connection, [encodeExited({ id, code: exit.code, signal: exit.signal })]),
  });
  _send(
    state,
    connection,
    encodeWelcome({
      protocol: deps.protocol,
      capabilities: deps.capabilities,
      holder: deps.identity,
      replayBytes: deps.replayBytes,
    }),
  );
  connection.queue.sendLazily(_bytesOfEach(state, handOverFrames(held)));
  _announceStopping(state, connection, deps.clock.monotonicMs());
  deps.logger.info("a controller took the terminals over", {
    connection: connection.serial,
    terminals: held.length,
  });
}

function _greet(state: ServerState, connection: Connection, frame: RawFrame): void {
  const read = readControllerFrame(frame);
  if (!read.ok || read.value?.kind !== "hello") {
    _drop(state, connection, "its first frame was not hello");
    return;
  }
  _stopHelloTimer(state, connection);
  const hello: HelloMessage = read.value;
  connection.canObserveWait =
    hello.capabilities.includes(TERMINAL_WAIT_CAPABILITY) &&
    state.deps.capabilities.includes(TERMINAL_WAIT_CAPABILITY);
  const refusal = helloRefusal({ token: state.deps.token, protocol: state.deps.protocol }, hello);
  if (refusal !== undefined) {
    state.deps.logger.warn("a controller was refused", { connection: connection.serial, reason: refusal });
    _retire(state, connection);
    _send(state, connection, encodeRefused({ reason: refusal }));
    connection.queue.finish();
    return;
  }
  _takeControl(state, connection);
}

function _frameArrived(state: ServerState, connection: Connection, frame: RawFrame): void {
  if (connection.phase === "greeting") {
    _greet(state, connection, frame);
  } else if (connection.phase === "controlling") {
    dispatchControllerFrame(
      {
        table: state.deps.table,
        isController: (): boolean =>
          state.controller === connection && connection.phase === "controlling" && !state.isClosed,
        holderInstance: state.deps.identity.instance,
        canObserveWait: connection.canObserveWait,
        logger: state.deps.logger,
        answer: (answer: EncodedFrame): void => _sendLive(state, connection, [answer]),
        detach: (): void => {
          state.deps.logger.info("the controller detached", { connection: connection.serial });
          _retire(state, connection);
          connection.queue.finish();
        },
      },
      frame,
    );
  }
}

/** Read through a call, so a check after a frame sees what handling the frame did to the phase. */
function _isOpen(connection: Connection): boolean {
  return connection.phase !== "closing";
}

function _received(state: ServerState, connection: Connection, chunk: Uint8Array): void {
  if (!_isOpen(connection)) {
    return;
  }
  const pushed = connection.decoder.push(chunk);
  for (const frame of pushed.frames) {
    if (_isOpen(connection)) {
      _frameArrived(state, connection, frame);
    }
  }
  if (pushed.failure !== undefined && _isOpen(connection)) {
    _drop(state, connection, `its frames could not be read: ${pushed.failure.kind}`);
  }
}

function _opened(state: ServerState, transport: Transport): ConnectionHooks {
  state.serial += 1;
  const { serial } = state;
  const connection: Connection = {
    serial,
    transport,
    queue: createOutboundQueue(transport, (error) => state.deps.logger.warn("write", { serial, error })),
    decoder: createHolderFrameDecoder(),
    phase: "greeting",
    helloTimer: undefined,
    canObserveWait: false,
  };
  const greetings = [...state.connections].filter((existing) => existing.phase === "greeting").length;
  if (state.isClosed) {
    _drop(state, connection, "the holder is closing its socket");
  } else if (greetings >= MAX_UNAUTHENTICATED_CONNECTIONS) {
    _drop(state, connection, "too many unauthenticated connections");
  } else {
    state.connections.add(connection);
    connection.helloTimer = state.deps.clock.setTimer(HELLO_DEADLINE_MS, (): void =>
      _drop(state, connection, "it sent no hello in time"),
    );
  }
  return {
    received: (chunk: Uint8Array): void => _received(state, connection, chunk),
    drained: (): void => connection.queue.drained(),
    closed: (): void => {
      _retire(state, connection);
      state.connections.delete(connection);
    },
  };
}

export type { HolderServer, HolderServerDeps } from "./holder-server.port.ts";

export function createHolderServer(deps: HolderServerDeps): HolderServer {
  const state: ServerState = {
    deps,
    connections: new Set(),
    controller: undefined,
    killAt: undefined,
    isClosed: false,
    serial: 0,
  };
  return {
    opened: (transport: Transport): ConnectionHooks => _opened(state, transport),
    announceStopping: (deadlineMs: number): void => {
      const nowMs = deps.clock.monotonicMs();
      state.killAt = nowMs + deadlineMs;
      if (state.controller !== undefined) {
        _announceStopping(state, state.controller, nowMs);
      }
    },
    flushed: async (): Promise<void> => {
      await state.controller?.queue.whenEmpty();
    },
    close: (): void => {
      state.isClosed = true;
      for (const connection of state.connections) {
        _retire(state, connection);
        connection.queue.finish();
      }
    },
  };
}
