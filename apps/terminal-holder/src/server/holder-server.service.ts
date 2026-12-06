import {
  type EncodedFrame,
  encodeExited,
  encodeRefused,
  encodeStopping,
  encodeSuperseded,
  encodeWelcome,
} from "@seatd/holder-protocol/holder-encoders";
import type { RawFrame } from "@seatd/holder-protocol/holder-frames";
import type { HelloMessage } from "@seatd/holder-protocol/holder-messages.types";
import {
  EXACT_STOP_CAPABILITY,
  FRAME_KIND_BYTES,
  FRAME_LENGTH_BYTES,
  TERMINAL_ID_BYTES,
  TERMINAL_WAIT_CAPABILITY,
} from "@seatd/holder-protocol/holder-protocol";
import { readControllerFrame } from "@seatd/holder-protocol/holder-readers";
import type { TerminalExit } from "#features/terminals/terminal.types.ts";
import { dispatchControllerFrame } from "./controller-dispatch.service.ts";
import { handOverFrames } from "./hand-over.policy.ts";
import { helloRefusal, isNegotiated } from "./hello.policy.ts";
import {
  createHolderConnection,
  encodeFrames,
  type HolderConnection,
  sendEncodedFrame,
  sendLiveChunks,
} from "./holder-connection-io.service.ts";
import type { HolderServer, HolderServerDeps } from "./holder-server.port.ts";
import {
  DEFAULT_MAX_TERMINAL_UNSENT_BYTES,
  DEFAULT_ROUND_ROBIN_QUANTUM_BYTES,
} from "./live-output-queues.service.ts";
import type { ConnectionHooks, Transport } from "./socket-listener.port.ts";

/*
 * The holder's side of its socket (doc 20 section 4): one controller at a time, lazy hand-over before live
 * frames, high-priority control queue, and per-terminal bounded live queues drained in fair round-robin turns.
 */

const MAX_CONTROL_UNSENT_BYTES = 67_108_864;
/** The most unread output a terminal that ends keeps ahead of its `exited`; more than this is a flood's, dropped. */
const MAX_EXIT_TAIL_BYTES = 65_536;
const DATA_FRAME_OVERHEAD_BYTES: number = FRAME_LENGTH_BYTES + FRAME_KIND_BYTES + TERMINAL_ID_BYTES;
const HELLO_DEADLINE_MS = 5000;
const MAX_UNAUTHENTICATED_CONNECTIONS = 16;

interface ServerState {
  readonly deps: HolderServerDeps;
  readonly maxTerminalUnsentBytes: number;
  readonly roundRobinQuantumBytes: number;
  readonly livePayloadMaxBytes: number;
  readonly connections: Set<HolderConnection>;
  controller: HolderConnection | undefined;
  killAt: number | undefined;
  isClosed: boolean;
  serial: number;
}

function _isActiveController(state: ServerState, connection: HolderConnection): boolean {
  return state.controller === connection && connection.phase === "controlling" && !state.isClosed;
}

function _stopHelloTimer(state: ServerState, connection: HolderConnection): void {
  if (connection.helloTimer !== undefined) {
    state.deps.clock.clearTimer(connection.helloTimer);
    connection.helloTimer = undefined;
  }
}

function _retire(state: ServerState, connection: HolderConnection): void {
  connection.phase = "closing";
  _stopHelloTimer(state, connection);
  if (state.controller === connection) {
    state.controller = undefined;
    state.deps.table.observe(undefined);
  }
}

function _drop(state: ServerState, connection: HolderConnection, reason: string): void {
  state.deps.logger.warn("a connection was dropped", { connection: connection.serial, reason });
  _retire(state, connection);
  connection.queue.closed();
  connection.transport.destroy();
}

function _sendControl(state: ServerState, connection: HolderConnection, frame: EncodedFrame): void {
  if (!_isActiveController(state, connection)) {
    return;
  }
  sendEncodedFrame(connection, frame);
  if (connection.queue.controlUnsentBytes() > MAX_CONTROL_UNSENT_BYTES) {
    _drop(state, connection, "the controller let more than 64 MiB of control frames wait unsent");
  }
}

function _sendLiveData(
  state: ServerState,
  connection: HolderConnection,
  id: number,
  chunk: Uint8Array,
): void {
  if (_isActiveController(state, connection)) {
    sendLiveChunks(connection, { id, chunk, maxPayloadBytes: state.livePayloadMaxBytes });
  }
}

function _sendExited(state: ServerState, connection: HolderConnection, id: number, exit: TerminalExit): void {
  if (!_isActiveController(state, connection)) {
    return;
  }
  // The output it wrote before it ended goes ahead of `exited`, unless it is flooding or past a small tail.
  connection.queue.endTerminal(id, MAX_EXIT_TAIL_BYTES);
  _sendControl(state, connection, encodeExited({ id, code: exit.code, signal: exit.signal }));
}

function _supersede(state: ServerState): void {
  const older = state.controller;
  if (older === undefined) {
    return;
  }
  _retire(state, older);
  older.queue.clear();
  sendEncodedFrame(older, encodeSuperseded());
  older.queue.finish();
}

function _announceStopping(state: ServerState, connection: HolderConnection, nowMs: number): void {
  if (state.killAt !== undefined) {
    const deadlineMs = Math.max(0, Math.round(state.killAt - nowMs));
    sendEncodedFrame(connection, encodeStopping({ deadlineMs }));
  }
}

function _takeControl(state: ServerState, connection: HolderConnection): void {
  const { deps } = state;
  _supersede(state);
  state.controller = connection;
  connection.phase = "controlling";
  const held = deps.table.snapshot();
  deps.table.observe({
    chunkRead: (id: number, chunk: Uint8Array): void => _sendLiveData(state, connection, id, chunk),
    exited: (id: number, exit: TerminalExit): void => _sendExited(state, connection, id, exit),
  });
  sendEncodedFrame(
    connection,
    encodeWelcome({
      protocol: deps.protocol,
      capabilities: deps.capabilities,
      holder: deps.identity,
      replayBytes: deps.replayBytes,
    }),
  );
  connection.queue.sendLazily(encodeFrames(connection, handOverFrames(held)));
  _announceStopping(state, connection, deps.clock.monotonicMs());
  deps.logger.info("a controller took the terminals over", {
    connection: connection.serial,
    terminals: held.length,
  });
}

function _greet(state: ServerState, connection: HolderConnection, frame: RawFrame): void {
  const read = readControllerFrame(frame);
  if (!read.ok || read.value?.kind !== "hello") {
    _drop(state, connection, "its first frame was not hello");
    return;
  }
  _stopHelloTimer(state, connection);
  const hello: HelloMessage = read.value;
  const terms = { offered: hello.capabilities, advertised: state.deps.capabilities };
  connection.canObserveWait = isNegotiated(terms, TERMINAL_WAIT_CAPABILITY);
  connection.canStopExact = isNegotiated(terms, EXACT_STOP_CAPABILITY);
  const refusal = helloRefusal({ token: state.deps.token, protocol: state.deps.protocol }, hello);
  if (refusal !== undefined) {
    state.deps.logger.warn("a controller was refused", { connection: connection.serial, reason: refusal });
    _retire(state, connection);
    sendEncodedFrame(connection, encodeRefused({ reason: refusal }));
    connection.queue.finish();
    return;
  }
  _takeControl(state, connection);
}

function _frameArrived(state: ServerState, connection: HolderConnection, frame: RawFrame): void {
  if (connection.phase === "greeting") {
    _greet(state, connection, frame);
  } else if (connection.phase === "controlling") {
    dispatchControllerFrame(
      {
        table: state.deps.table,
        isController: (): boolean => _isActiveController(state, connection),
        holderInstance: state.deps.identity.instance,
        canObserveWait: connection.canObserveWait,
        canStopExact: connection.canStopExact,
        logger: state.deps.logger,
        answer: (answer: EncodedFrame): void => _sendControl(state, connection, answer),
        dropTerminal: (id: number): void => {
          connection.queue.dropTerminal(id);
        },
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

function _isOpen(connection: HolderConnection): boolean {
  return connection.phase !== "closing";
}

function _received(state: ServerState, connection: HolderConnection, chunk: Uint8Array): void {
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
  const connection = createHolderConnection(transport, {
    serial: state.serial,
    maxTerminalUnsentBytes: state.maxTerminalUnsentBytes,
    roundRobinQuantumBytes: state.roundRobinQuantumBytes,
    logger: state.deps.logger,
  });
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
      connection.queue.closed();
      _retire(state, connection);
      state.connections.delete(connection);
    },
  };
}

export type { HolderServer, HolderServerDeps } from "./holder-server.port.ts";

export function createHolderServer(deps: HolderServerDeps): HolderServer {
  const maxTerminalUnsentBytes = deps.maxTerminalUnsentBytes ?? DEFAULT_MAX_TERMINAL_UNSENT_BYTES;
  const roundRobinQuantumBytes = deps.roundRobinQuantumBytes ?? DEFAULT_ROUND_ROBIN_QUANTUM_BYTES;
  const livePayloadMaxBytes = Math.max(
    1,
    Math.min(maxTerminalUnsentBytes, roundRobinQuantumBytes) - DATA_FRAME_OVERHEAD_BYTES,
  );
  const state: ServerState = {
    deps,
    maxTerminalUnsentBytes,
    roundRobinQuantumBytes,
    livePayloadMaxBytes,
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
