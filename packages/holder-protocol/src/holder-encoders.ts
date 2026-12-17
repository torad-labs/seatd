import { buildIdentityWire } from "@seatd/protocol/build-identity";
import type { JsonObject, JsonValue } from "@seatd/protocol/json-value.types";
import type { Result } from "@seatd/protocol/protocol-result";
import { encodeRawFrame, type FrameTooLarge } from "./holder-frames.ts";
import type {
  BytesFields,
  CheckpointFields,
  ControllerMessage,
  ExitedFields,
  HelloFields,
  HolderExit,
  HolderMessage,
  ObserveWaitFields,
  RefusedFields,
  ResizeFields,
  SignalFields,
  SpawnedFields,
  SpawnFailedFields,
  SpawnFields,
  StopAnsweredFields,
  StopExactFields,
  StoppingFields,
  TerminalFields,
  TerminalRef,
  WaitObservedFields,
  WelcomeFields,
  WelcomeHeard,
} from "./holder-messages.types.ts";
import { HOLDER_FRAME_KIND, MAX_TERMINAL_ID, TERMINAL_ID_BYTES } from "./holder-protocol.ts";

/*
 * One encoder per frame kind, and one per direction over its union. Each answers the whole frame, or
 * `oversized` when it would pass 4 MiB, so nothing is ever written that a reader refuses. A terminal id outside
 * 1..MAX_TERMINAL_ID is a bug in the caller, and throws.
 */

const textEncoder = new TextEncoder();
const NO_FIELDS: JsonObject = Object.freeze({});

function jsonFrame(kind: number, payload: JsonObject): EncodedFrame {
  return encodeRawFrame({ kind, payload: textEncoder.encode(JSON.stringify(payload)) });
}

function bytesFrame(kind: number, fields: BytesFields): EncodedFrame {
  const { id, bytes } = fields;
  if (!Number.isInteger(id) || id < 1 || id > MAX_TERMINAL_ID) {
    throw new RangeError(`a terminal id is an integer from 1 to ${MAX_TERMINAL_ID} (got ${id})`);
  }
  const payload = new Uint8Array(TERMINAL_ID_BYTES + bytes.byteLength);
  new DataView(payload.buffer).setUint32(0, id, false);
  payload.set(bytes, TERMINAL_ID_BYTES);
  return encodeRawFrame({ kind, payload });
}

function exitJson(exit: HolderExit): JsonObject {
  return { code: exit.code ?? null, signal: exit.signal ?? null };
}

/** A `welcome` as it was heard, with no build when the holder that sent it named none, as an older one does. */
function welcomeFrameOf(fields: WelcomeHeard): EncodedFrame {
  const { protocol, capabilities, holder, replayBytes, build } = fields;
  const { pid, instance, startedAt } = holder;
  const payload: Record<string, JsonValue> = {
    protocol,
    capabilities,
    holder: { pid, instance, startedAt },
    replayBytes,
  };
  if (build !== undefined) {
    payload.build = buildIdentityWire(build);
  }
  return jsonFrame(HOLDER_FRAME_KIND.welcome, payload);
}

/** One encoded frame, or `oversized` when it would pass 4 MiB. */
export type EncodedFrame = Result<Uint8Array, FrameTooLarge>;

export function encodeHello(fields: HelloFields): EncodedFrame {
  const { protocol, token, capabilities } = fields;
  return jsonFrame(HOLDER_FRAME_KIND.hello, { protocol, token, capabilities });
}

export function encodeSpawn(fields: SpawnFields): EncodedFrame {
  const { request, argv, cwd, env, cols, rows, terminalName, tag } = fields;
  return jsonFrame(HOLDER_FRAME_KIND.spawn, { request, argv, cwd, env, cols, rows, terminalName, tag });
}

export function encodeWrite(fields: BytesFields): EncodedFrame {
  return bytesFrame(HOLDER_FRAME_KIND.write, fields);
}

export function encodeResize(fields: ResizeFields): EncodedFrame {
  const { id, cols, rows } = fields;
  return jsonFrame(HOLDER_FRAME_KIND.resize, { id, cols, rows });
}

export function encodeSignal(fields: SignalFields): EncodedFrame {
  const { id, signal } = fields;
  return jsonFrame(HOLDER_FRAME_KIND.signal, { id, signal });
}

export function encodeCheckpoint(fields: CheckpointFields): EncodedFrame {
  const { id, offset, cols, rows, screen } = fields;
  return jsonFrame(HOLDER_FRAME_KIND.checkpoint, { id, offset, cols, rows, screen: screen.toBase64() });
}

export function encodeRelease(fields: TerminalRef): EncodedFrame {
  return jsonFrame(HOLDER_FRAME_KIND.release, { id: fields.id });
}

export function encodeDetach(): EncodedFrame {
  return jsonFrame(HOLDER_FRAME_KIND.detach, NO_FIELDS);
}

/** The holder's `welcome`, which always names its build. */
export function encodeWelcome(fields: WelcomeFields): EncodedFrame {
  return welcomeFrameOf(fields);
}

export function encodeRefused(fields: RefusedFields): EncodedFrame {
  return jsonFrame(HOLDER_FRAME_KIND.refused, { reason: fields.reason });
}

export function encodeSuperseded(): EncodedFrame {
  return jsonFrame(HOLDER_FRAME_KIND.superseded, NO_FIELDS);
}

export function encodeTerminal(fields: TerminalFields): EncodedFrame {
  const { id, pid, cols, rows, tag, spawnedAt, offset, exit, replay } = fields;
  const payload: Record<string, JsonValue> = { id, pid, cols, rows, tag, spawnedAt, offset };
  if (exit !== undefined) {
    payload.exit = exitJson(exit);
  }
  payload.replay = { cols: replay.cols, rows: replay.rows, isTruncated: replay.isTruncated };
  return jsonFrame(HOLDER_FRAME_KIND.terminal, payload);
}

export function encodeReplayData(fields: BytesFields): EncodedFrame {
  return bytesFrame(HOLDER_FRAME_KIND.replayData, fields);
}

export function encodeReplayResize(fields: ResizeFields): EncodedFrame {
  const { id, cols, rows } = fields;
  return jsonFrame(HOLDER_FRAME_KIND.replayResize, { id, cols, rows });
}

export function encodeReplayEnd(fields: TerminalRef): EncodedFrame {
  return jsonFrame(HOLDER_FRAME_KIND.replayEnd, { id: fields.id });
}

export function encodeHeldEnd(): EncodedFrame {
  return jsonFrame(HOLDER_FRAME_KIND.heldEnd, NO_FIELDS);
}

export function encodeSpawned(fields: SpawnedFields): EncodedFrame {
  const { request, id, pid } = fields;
  return jsonFrame(HOLDER_FRAME_KIND.spawned, { request, id, pid });
}

export function encodeSpawnFailed(fields: SpawnFailedFields): EncodedFrame {
  const { request, reason } = fields;
  return jsonFrame(HOLDER_FRAME_KIND.spawnFailed, { request, reason });
}

export function encodeData(fields: BytesFields): EncodedFrame {
  return bytesFrame(HOLDER_FRAME_KIND.data, fields);
}

export function encodeExited(fields: ExitedFields): EncodedFrame {
  return jsonFrame(HOLDER_FRAME_KIND.exited, { id: fields.id, ...exitJson(fields) });
}

export function encodeStopping(fields: StoppingFields): EncodedFrame {
  return jsonFrame(HOLDER_FRAME_KIND.stopping, { deadlineMs: fields.deadlineMs });
}

export function encodeObserveWait(fields: ObserveWaitFields): EncodedFrame {
  return jsonFrame(HOLDER_FRAME_KIND.observeWait, { ...fields });
}

export function encodeWaitObserved(fields: WaitObservedFields): EncodedFrame {
  return jsonFrame(HOLDER_FRAME_KIND.waitObserved, { ...fields });
}

export function encodeStopExact(fields: StopExactFields): EncodedFrame {
  const { request, id } = fields;
  return jsonFrame(HOLDER_FRAME_KIND.stopExact, { request, id });
}

export function encodeStopAnswered(fields: StopAnsweredFields): EncodedFrame {
  const { request, id, isDelivered } = fields;
  return jsonFrame(HOLDER_FRAME_KIND.stopAnswered, { request, id, delivered: isDelivered });
}

/** Any message a controller sends, by its kind. */
export function encodeControllerMessage(message: ControllerMessage): EncodedFrame {
  switch (message.kind) {
    case "hello":
      return encodeHello(message);
    case "spawn":
      return encodeSpawn(message);
    case "observeWait":
      return encodeObserveWait(message);
    case "stopExact":
      return encodeStopExact(message);
    case "write":
      return encodeWrite(message);
    case "resize":
      return encodeResize(message);
    case "signal":
      return encodeSignal(message);
    case "checkpoint":
      return encodeCheckpoint(message);
    case "release":
      return encodeRelease(message);
    case "detach":
      return encodeDetach();
    default: {
      const unreachable: never = message;
      throw new Error(`a controller message this build does not know: ${JSON.stringify(unreachable)}`);
    }
  }
}

/** Any message the holder sends, by its kind. */
export function encodeHolderMessage(message: HolderMessage): EncodedFrame {
  switch (message.kind) {
    case "welcome":
      return welcomeFrameOf(message);
    case "refused":
      return encodeRefused(message);
    case "superseded":
      return encodeSuperseded();
    case "terminal":
      return encodeTerminal(message);
    case "replayData":
      return encodeReplayData(message);
    case "replayResize":
      return encodeReplayResize(message);
    case "replayEnd":
      return encodeReplayEnd(message);
    case "heldEnd":
      return encodeHeldEnd();
    case "spawned":
      return encodeSpawned(message);
    case "spawnFailed":
      return encodeSpawnFailed(message);
    case "data":
      return encodeData(message);
    case "exited":
      return encodeExited(message);
    case "outputGap":
      return jsonFrame(HOLDER_FRAME_KIND.outputGap, { id: message.id });
    case "stopping":
      return encodeStopping(message);
    case "waitObserved":
      return encodeWaitObserved(message);
    case "stopAnswered":
      return encodeStopAnswered(message);
    default: {
      const unreachable: never = message;
      throw new Error(`a holder message this build does not know: ${JSON.stringify(unreachable)}`);
    }
  }
}
