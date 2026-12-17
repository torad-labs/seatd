import { readBuildIdentity } from "@seatd/protocol/build-identity";
import { err, ok, type Result } from "@seatd/protocol/protocol-result";
import type { RawFrame } from "./holder-frames.ts";
import type { BytesFields, ControllerMessage, HolderExit, HolderMessage } from "./holder-messages.types.ts";
import {
  type HolderFrameKindName,
  holderFrameKindName,
  MAX_TERMINAL_ID,
  TERMINAL_ID_BYTES,
} from "./holder-protocol.ts";
import { observeWaitFields, waitObservedFields } from "./holder-wait-fields.ts";
import {
  anyJson,
  base64Bytes,
  count,
  exitOf,
  extent,
  type FieldScope,
  failureOf,
  flag,
  integer,
  nested,
  openObject,
  optionalNested,
  refuse,
  signalName,
  terminalId,
  text,
  textRecord,
  texts,
} from "./json-fields.ts";

/*
 * The readers: one frame in, one message out. A kind the reader does not know, or one only the other end sends,
 * reads as undefined and is passed over, and a field a message does not know is ignored (doc 19's rule for
 * change). A frame of a known kind that breaks its shape is a failure the caller logs. Bad input never throws.
 */

type KindReaders<M extends { readonly kind: string }> = {
  readonly [K in M["kind"]]: (frame: RawFrame) => Result<Extract<M, { readonly kind: K }>, string>;
};

/** Reads a control frame's JSON object through `build`, which may read placeholders that a failure discards. */
function _jsonMessage<M>(frame: RawFrame, build: (scope: FieldScope) => M): Result<M, string> {
  const opened = openObject(frame.payload);
  if (!opened.ok) {
    return opened;
  }
  const message = build(opened.value);
  const failure = failureOf(opened.value);
  if (failure !== undefined) {
    return err(failure);
  }
  return ok(message);
}

/** A byte-carrying frame's terminal id and bytes. The bytes are a view of the frame's own payload. */
function _bytesFields(frame: RawFrame): Result<BytesFields, string> {
  const { payload } = frame;
  if (payload.byteLength < TERMINAL_ID_BYTES) {
    return err(`the payload starts with a ${TERMINAL_ID_BYTES}-byte terminal id`);
  }
  const id = new DataView(payload.buffer, payload.byteOffset, payload.byteLength).getUint32(0, false);
  if (id === 0) {
    return err(`the terminal id is from 1 to ${MAX_TERMINAL_ID}`);
  }
  return ok({ id, bytes: payload.subarray(TERMINAL_ID_BYTES) });
}

function _bytesMessage<K extends string>(
  frame: RawFrame,
  kind: K,
): Result<BytesFields & { readonly kind: K }, string> {
  const fields = _bytesFields(frame);
  if (!fields.ok) {
    return fields;
  }
  return ok({ kind, ...fields.value });
}

function _spawnMessage(scope: FieldScope): Extract<ControllerMessage, { readonly kind: "spawn" }> {
  const argv = texts(scope, "argv");
  if (argv.length === 0) {
    refuse(scope, "argv names the program to start, and is empty");
  }
  return {
    kind: "spawn",
    request: count(scope, "request"),
    argv,
    cwd: text(scope, "cwd"),
    env: textRecord(scope, "env"),
    cols: extent(scope, "cols"),
    rows: extent(scope, "rows"),
    terminalName: text(scope, "terminalName"),
    tag: anyJson(scope, "tag"),
  };
}

function _terminalMessage(scope: FieldScope): Extract<HolderMessage, { readonly kind: "terminal" }> {
  const replay = nested(scope, "replay");
  const exitScope = optionalNested(scope, "exit");
  let exit: HolderExit | undefined;
  if (exitScope !== undefined) {
    exit = exitOf(exitScope);
  }
  return {
    kind: "terminal",
    id: terminalId(scope),
    pid: count(scope, "pid"),
    cols: extent(scope, "cols"),
    rows: extent(scope, "rows"),
    tag: anyJson(scope, "tag"),
    spawnedAt: count(scope, "spawnedAt"),
    offset: count(scope, "offset"),
    exit,
    replay: {
      cols: extent(replay, "cols"),
      rows: extent(replay, "rows"),
      isTruncated: flag(replay, "isTruncated"),
    },
  };
}

function _welcomeMessage(scope: FieldScope): Extract<HolderMessage, { readonly kind: "welcome" }> {
  const holder = nested(scope, "holder");
  return {
    kind: "welcome",
    protocol: integer(scope, "protocol"),
    capabilities: texts(scope, "capabilities"),
    holder: {
      pid: count(holder, "pid"),
      instance: text(holder, "instance"),
      startedAt: count(holder, "startedAt"),
    },
    replayBytes: count(scope, "replayBytes"),
    build: readBuildIdentity(scope.fields.build),
  };
}

const CONTROLLER_READERS: KindReaders<ControllerMessage> = Object.freeze({
  hello: (frame: RawFrame) =>
    _jsonMessage(frame, (scope: FieldScope) => ({
      kind: "hello" as const,
      protocol: integer(scope, "protocol"),
      token: text(scope, "token"),
      capabilities: texts(scope, "capabilities"),
    })),
  spawn: (frame: RawFrame) => _jsonMessage(frame, _spawnMessage),
  observeWait: (frame: RawFrame) => _jsonMessage(frame, observeWaitFields),
  stopExact: (frame: RawFrame) =>
    _jsonMessage(frame, (scope: FieldScope) => ({
      kind: "stopExact" as const,
      request: count(scope, "request"),
      id: terminalId(scope),
    })),
  write: (frame: RawFrame) => _bytesMessage(frame, "write"),
  resize: (frame: RawFrame) =>
    _jsonMessage(frame, (scope: FieldScope) => ({
      kind: "resize" as const,
      id: terminalId(scope),
      cols: extent(scope, "cols"),
      rows: extent(scope, "rows"),
    })),
  signal: (frame: RawFrame) =>
    _jsonMessage(frame, (scope: FieldScope) => ({
      kind: "signal" as const,
      id: terminalId(scope),
      signal: signalName(scope, "signal"),
    })),
  checkpoint: (frame: RawFrame) =>
    _jsonMessage(frame, (scope: FieldScope) => ({
      kind: "checkpoint" as const,
      id: terminalId(scope),
      offset: count(scope, "offset"),
      cols: extent(scope, "cols"),
      rows: extent(scope, "rows"),
      screen: base64Bytes(scope, "screen"),
    })),
  release: (frame: RawFrame) =>
    _jsonMessage(frame, (scope: FieldScope) => ({ kind: "release" as const, id: terminalId(scope) })),
  detach: (frame: RawFrame) => _jsonMessage(frame, () => ({ kind: "detach" as const })),
});

const HOLDER_READERS: KindReaders<HolderMessage> = Object.freeze({
  welcome: (frame: RawFrame) => _jsonMessage(frame, _welcomeMessage),
  waitObserved: (frame: RawFrame) => _jsonMessage(frame, waitObservedFields),
  stopAnswered: (frame: RawFrame) =>
    _jsonMessage(frame, (scope: FieldScope) => ({
      kind: "stopAnswered" as const,
      request: count(scope, "request"),
      id: terminalId(scope),
      isDelivered: flag(scope, "delivered"),
    })),
  refused: (frame: RawFrame) =>
    _jsonMessage(frame, (scope: FieldScope) => ({ kind: "refused" as const, reason: text(scope, "reason") })),
  superseded: (frame: RawFrame) => _jsonMessage(frame, () => ({ kind: "superseded" as const })),
  terminal: (frame: RawFrame) => _jsonMessage(frame, _terminalMessage),
  replayData: (frame: RawFrame) => _bytesMessage(frame, "replayData"),
  replayResize: (frame: RawFrame) =>
    _jsonMessage(frame, (scope: FieldScope) => ({
      kind: "replayResize" as const,
      id: terminalId(scope),
      cols: extent(scope, "cols"),
      rows: extent(scope, "rows"),
    })),
  replayEnd: (frame: RawFrame) =>
    _jsonMessage(frame, (scope: FieldScope) => ({ kind: "replayEnd" as const, id: terminalId(scope) })),
  heldEnd: (frame: RawFrame) => _jsonMessage(frame, () => ({ kind: "heldEnd" as const })),
  spawned: (frame: RawFrame) =>
    _jsonMessage(frame, (scope: FieldScope) => ({
      kind: "spawned" as const,
      request: count(scope, "request"),
      id: terminalId(scope),
      pid: count(scope, "pid"),
    })),
  spawnFailed: (frame: RawFrame) =>
    _jsonMessage(frame, (scope: FieldScope) => ({
      kind: "spawnFailed" as const,
      request: count(scope, "request"),
      reason: text(scope, "reason"),
    })),
  data: (frame: RawFrame) => _bytesMessage(frame, "data"),
  exited: (frame: RawFrame) =>
    _jsonMessage(frame, (scope: FieldScope) => ({
      kind: "exited" as const,
      id: terminalId(scope),
      ...exitOf(scope),
    })),
  outputGap: (frame: RawFrame) =>
    _jsonMessage(frame, (scope: FieldScope) => ({ kind: "outputGap" as const, id: terminalId(scope) })),
  stopping: (frame: RawFrame) =>
    _jsonMessage(frame, (scope: FieldScope) => ({
      kind: "stopping" as const,
      deadlineMs: count(scope, "deadlineMs"),
    })),
});

/** A spawn's request number, when its payload is a JSON object with a readable `request`. */
function _readableRequest(frame: RawFrame): number | undefined {
  const opened = openObject(frame.payload);
  if (!opened.ok) {
    return undefined;
  }
  const request = count(opened.value, "request");
  if (failureOf(opened.value) !== undefined) {
    return undefined;
  }
  return request;
}

function _isKindOf<M extends { readonly kind: string }>(
  readers: KindReaders<M>,
  name: HolderFrameKindName,
): name is HolderFrameKindName & M["kind"] {
  return Object.hasOwn(readers, name);
}

function _readWith<M extends { readonly kind: string }>(
  readers: KindReaders<M>,
  frame: RawFrame,
): MessageRead<M> {
  const name = holderFrameKindName(frame.kind);
  if (name === undefined || !_isKindOf(readers, name)) {
    return ok(undefined);
  }
  const read: Result<M, string> = readers[name](frame);
  if (read.ok) {
    return read;
  }
  let request: number | undefined;
  if (name === "spawn") {
    request = _readableRequest(frame);
  }
  return err({ frameKind: name, reason: read.error, request });
}

/** Why a frame of a known kind could not be read. */
export interface MessageFailure {
  readonly frameKind: HolderFrameKindName;
  readonly reason: string;
  /** A spawn's request number when the frame was a spawn and the number could be read, for its `spawnFailed`. */
  readonly request: number | undefined;
}

/** A message, undefined for a frame to pass over, or why a frame of a known kind could not be read. */
export type MessageRead<M> = Result<M | undefined, MessageFailure>;

/** Reads a frame the holder received. Undefined for a kind it does not know or a kind only the holder sends. */
export function readControllerFrame(frame: RawFrame): MessageRead<ControllerMessage> {
  return _readWith(CONTROLLER_READERS, frame);
}

/** Reads a frame a controller received. Undefined for a kind it does not know or a kind only a controller sends. */
export function readHolderFrame(frame: RawFrame): MessageRead<HolderMessage> {
  return _readWith(HOLDER_READERS, frame);
}
