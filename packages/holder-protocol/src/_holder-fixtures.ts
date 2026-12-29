import type { Result } from "@seatd/protocol/protocol-result";
import {
  type EncodedFrame,
  encodeCheckpoint,
  encodeData,
  encodeDetach,
  encodeExited,
  encodeHeldEnd,
  encodeHello,
  encodeObserveWait,
  encodeOutputGap,
  encodeRefused,
  encodeRelease,
  encodeReplayData,
  encodeReplayEnd,
  encodeReplayResize,
  encodeResize,
  encodeSignal,
  encodeSpawn,
  encodeSpawned,
  encodeSpawnFailed,
  encodeStopAnswered,
  encodeStopExact,
  encodeStopping,
  encodeSuperseded,
  encodeTerminal,
  encodeWaitObserved,
  encodeWelcome,
  encodeWrite,
} from "./holder-encoders.ts";
import { createHolderFrameDecoder, type RawFrame } from "./holder-frames.ts";
import type { ControllerMessage, HolderMessage } from "./holder-messages.types.ts";
import { FRAME_KIND_BYTES, FRAME_LENGTH_BYTES, HOLDER_FRAME_KIND } from "./holder-protocol.ts";

/*
 * One message of every kind, for the package's tests. The tag stands for whatever the feature daemon writes, and
 * the data frame carries every byte value, so a byte-carrying frame is shown to be raw and never UTF-8 text.
 */

const textEncoder = new TextEncoder();

/** Every byte value once, 0 to 255: invalid as UTF-8, so only a raw frame carries it intact. */
const EVERY_BYTE = Uint8Array.from({ length: 256 }, (_unused: unknown, index: number) => index);

const SEAT_TAG = { seat: "builder-a", episode: 12, scope: "seatd-builder-a.scope", flags: [true, null] };

/** A message and the bytes of its frame. */
interface FrameFixture<Message> {
  readonly message: Message;
  readonly wire: Uint8Array;
}

function fixtureOf<Message extends ControllerMessage | HolderMessage>(
  message: Message,
  encode: (message: Message) => EncodedFrame,
): FrameFixture<Message> {
  return { message, wire: wireOf(encode(message)) };
}

const OLDER_HOLDER_FIELDS = {
  protocol: 1,
  capabilities: [],
  holder: { pid: 4243, instance: "holder-instance-two", startedAt: 1_760_900_000_001 },
  replayBytes: 1_048_576,
};

/** From a holder built before welcomes named a build, so no encoder here writes it. */
const OLDER_HOLDER_WELCOME: FrameFixture<HolderMessage> = {
  message: { kind: "welcome", ...OLDER_HOLDER_FIELDS, build: undefined },
  wire: handFrame(HOLDER_FRAME_KIND.welcome, JSON.stringify(OLDER_HOLDER_FIELDS)),
};

export const CONTROLLER_FIXTURES: readonly FrameFixture<ControllerMessage>[] = [
  fixtureOf({ kind: "hello", protocol: 1, token: "holder-token-for-tests", capabilities: [] }, encodeHello),
  fixtureOf(
    {
      kind: "spawn",
      request: 7,
      argv: ["/bin/sh", "-c", "printf hi"],
      cwd: "/tmp",
      env: Object.fromEntries([
        ["PATH", "/usr/bin:/bin"],
        ["TERM", "xterm-256color"],
      ]),
      cols: 120,
      rows: 40,
      terminalName: "xterm-256color",
      tag: SEAT_TAG,
    },
    encodeSpawn,
  ),
  fixtureOf({ kind: "write", id: 3, bytes: textEncoder.encode("ls\r") }, encodeWrite),
  fixtureOf({ kind: "resize", id: 3, cols: 100, rows: 30 }, encodeResize),
  fixtureOf({ kind: "signal", id: 3, signal: "SIGINT" }, encodeSignal),
  fixtureOf(
    {
      kind: "checkpoint",
      id: 3,
      offset: 4096,
      cols: 100,
      rows: 30,
      screen: textEncoder.encode("a redrawn screen"),
    },
    encodeCheckpoint,
  ),
  fixtureOf({ kind: "release", id: 3 }, encodeRelease),
  fixtureOf({ kind: "detach" }, encodeDetach),
  fixtureOf(
    {
      kind: "observeWait",
      request: 12,
      id: 3,
      pid: 5150,
      startIdentity: "12345",
      holderInstance: "holder-instance-one",
    },
    encodeObserveWait,
  ),
  fixtureOf({ kind: "stopExact", request: 13, id: 3 }, encodeStopExact),
];

export const HOLDER_FIXTURES: readonly FrameFixture<HolderMessage>[] = [
  fixtureOf(
    {
      kind: "welcome",
      protocol: 1,
      capabilities: [],
      holder: { pid: 4242, instance: "holder-instance-one", startedAt: 1_760_900_000_000 },
      replayBytes: 1_048_576,
      build: {
        kind: "built",
        version: "0.2.0",
        commit: "a054e54",
        dirty: true,
        bun: "1.4.5",
        id: "one",
      },
    },
    encodeWelcome,
  ),
  OLDER_HOLDER_WELCOME,
  fixtureOf({ kind: "refused", reason: "the token does not match holder.token" }, encodeRefused),
  fixtureOf({ kind: "superseded" }, encodeSuperseded),
  fixtureOf(
    {
      kind: "terminal",
      id: 3,
      pid: 5150,
      cols: 100,
      rows: 30,
      tag: SEAT_TAG,
      spawnedAt: 1_760_900_000_500,
      offset: 8192,
      exit: { code: undefined, signal: "SIGHUP" },
      replay: { cols: 80, rows: 24, isTruncated: true },
    },
    encodeTerminal,
  ),
  fixtureOf(
    { kind: "replayData", id: 3, bytes: textEncoder.encode("the replay, in order\r\n") },
    encodeReplayData,
  ),
  fixtureOf({ kind: "replayResize", id: 3, cols: 100, rows: 30 }, encodeReplayResize),
  fixtureOf({ kind: "replayEnd", id: 3 }, encodeReplayEnd),
  fixtureOf({ kind: "heldEnd" }, encodeHeldEnd),
  fixtureOf({ kind: "spawned", request: 7, id: 3, pid: 5150 }, encodeSpawned),
  fixtureOf(
    { kind: "spawnFailed", request: 8, reason: "no such file or directory: /nope" },
    encodeSpawnFailed,
  ),
  fixtureOf({ kind: "data", id: 0xff_ff_ff_ff, bytes: EVERY_BYTE }, encodeData),
  fixtureOf({ kind: "exited", id: 3, code: 0, signal: undefined }, encodeExited),
  fixtureOf({ kind: "outputGap", id: 3 }, encodeOutputGap),
  fixtureOf({ kind: "stopping", deadlineMs: 10_000 }, encodeStopping),
  fixtureOf(
    {
      kind: "waitObserved",
      request: 12,
      id: 3,
      pid: 5150,
      startIdentity: "12345",
      holderInstance: "holder-instance-one",
      sampledAt: 1_760_900_000_500,
      cpuTicks: 42,
      hasTerminalInputWait: true,
      reason: "The holder confirmed its owned PTY input wait.",
    },
    encodeWaitObserved,
  ),
  fixtureOf({ kind: "stopAnswered", request: 13, id: 3, isDelivered: true }, encodeStopAnswered),
];

/** Bytes laid end to end. */
export function concatBytes(chunks: readonly Uint8Array[]): Uint8Array {
  const total = chunks.reduce((sum: number, chunk: Uint8Array) => sum + chunk.byteLength, 0);
  const joined = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    joined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return joined;
}

/** A frame built by hand: a 4-byte big-endian length, the kind byte, and the payload. */
export function handFrame(kind: number, payload: Uint8Array | string): Uint8Array {
  let body = payload;
  if (typeof body === "string") {
    body = textEncoder.encode(body);
  }
  const frame = new Uint8Array(FRAME_LENGTH_BYTES + FRAME_KIND_BYTES + body.byteLength);
  new DataView(frame.buffer).setUint32(0, FRAME_KIND_BYTES + body.byteLength, false);
  frame[FRAME_LENGTH_BYTES] = kind;
  frame.set(body, FRAME_LENGTH_BYTES + FRAME_KIND_BYTES);
  return frame;
}

/** The one frame `bytes` hold. */
export function onlyFrame(bytes: Uint8Array): RawFrame {
  const pushed = createHolderFrameDecoder().push(bytes);
  const [frame] = pushed.frames;
  if (frame === undefined || pushed.frames.length !== 1 || pushed.failure !== undefined) {
    throw new Error("the bytes are not exactly one frame");
  }
  return frame;
}

/** An encoded message's bytes. */
export function wireOf(encoded: Result<Uint8Array, unknown>): Uint8Array {
  if (!encoded.ok) {
    throw new Error("the fixture does not fit a frame");
  }
  return encoded.value;
}
