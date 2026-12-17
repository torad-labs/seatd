import { describe, expect, test } from "bun:test";
import type { Result } from "@seatd/protocol/protocol-result";
import { CONTROLLER_FIXTURES, concatBytes, HOLDER_FIXTURES, handFrame } from "./_holder-fixtures.ts";
import {
  encodeControllerMessage,
  encodeData,
  encodeHolderMessage,
  encodeTerminal,
  encodeWelcome,
} from "./holder-encoders.ts";
import { createHolderFrameDecoder, type RawFrame } from "./holder-frames.ts";
import type { ControllerMessage, HolderMessage } from "./holder-messages.types.ts";
import { HOLDER_FRAME_KIND, MAX_FRAME_DATA_BYTES } from "./holder-protocol.ts";
import { readControllerFrame, readHolderFrame } from "./holder-readers.ts";

/** Doc 20's table, numbered in its order. Written out, so a renumbering fails here and never ships. */
const STABLE_NUMBERS = {
  hello: 1,
  welcome: 2,
  refused: 3,
  superseded: 4,
  terminal: 5,
  replayData: 6,
  replayResize: 7,
  replayEnd: 8,
  heldEnd: 9,
  spawn: 10,
  spawned: 11,
  spawnFailed: 12,
  data: 13,
  exited: 14,
  write: 15,
  resize: 16,
  signal: 17,
  checkpoint: 18,
  release: 19,
  detach: 20,
  stopping: 21,
  observeWait: 22,
  waitObserved: 23,
  stopExact: 24,
  stopAnswered: 25,
  outputGap: 26,
};

/** Cuts, ids and lengths the tests below use. */
const CHUNK_BYTES = 5;
const INVALID_START_LENGTH = 33;
const INVALID_INSTANCE_LENGTH = 129;
const SPELLED_ID = 0x01_02_03_04;
/** Kind 0, the first number past the table, one far past it, and the last a byte holds. */
const UNKNOWN_KINDS: readonly number[] = Array.from(Uint8Array.fromHex("001b63ff"));
const SHORT_OF_AN_ID = 3;
const ZERO_ID_AND_TWO_BYTES = 6;

function byName(left: string, right: string): number {
  return left.localeCompare(right);
}

function onlyFrame(bytes: Uint8Array): RawFrame {
  const pushed = createHolderFrameDecoder().push(bytes);
  const [frame] = pushed.frames;
  if (frame === undefined || pushed.frames.length !== 1 || pushed.failure !== undefined) {
    throw new Error("the bytes are not exactly one frame");
  }
  return frame;
}

function wireOf(encoded: Result<Uint8Array, unknown>): Uint8Array {
  if (!encoded.ok) {
    throw new Error("the fixture does not fit a frame");
  }
  return encoded.value;
}

describe("every holder frame kind round-trips", () => {
  test("each kind has the number doc 20's table gives it, and no two share one", () => {
    const numbers: Readonly<Record<string, number>> = HOLDER_FRAME_KIND;
    expect(numbers).toEqual(STABLE_NUMBERS);
  });

  test("the fixtures hold every kind in the table, each in the direction that sends it", () => {
    // A kind can have more than one fixture: a welcome from a holder older than build identities is one too.
    const kinds: string[] = [
      ...new Set([...CONTROLLER_FIXTURES, ...HOLDER_FIXTURES].map((message) => message.kind)),
    ].sort(byName);
    expect(kinds).toEqual(Object.keys(STABLE_NUMBERS).sort(byName));
  });

  test.each(CONTROLLER_FIXTURES)(
    "a controller's $kind frame reads back as written",
    (message: ControllerMessage) => {
      const frame = onlyFrame(wireOf(encodeControllerMessage(message)));
      expect(frame.kind).toBe(HOLDER_FRAME_KIND[message.kind]);
      expect(readControllerFrame(frame)).toEqual({ ok: true, value: message });
    },
  );

  test.each(HOLDER_FIXTURES)("the holder's $kind frame reads back as written", (message: HolderMessage) => {
    const frame = onlyFrame(wireOf(encodeHolderMessage(message)));
    expect(frame.kind).toBe(HOLDER_FRAME_KIND[message.kind]);
    expect(readHolderFrame(frame)).toEqual({ ok: true, value: message });
  });

  test("every kind round-trips through one stream, in order, however the stream is cut", () => {
    const stream = concatBytes(HOLDER_FIXTURES.map((message) => wireOf(encodeHolderMessage(message))));
    const decoder = createHolderFrameDecoder();
    const frames: RawFrame[] = [];
    for (let start = 0; start < stream.byteLength; start += CHUNK_BYTES) {
      frames.push(...decoder.push(stream.subarray(start, start + CHUNK_BYTES)).frames);
    }
    expect(frames.map((frame) => readHolderFrame(frame))).toEqual(
      HOLDER_FIXTURES.map((message) => ({ ok: true, value: message })),
    );
  });
});

describe("holder frames built by their own encoders", () => {
  test("a running terminal's frame leaves its exit out, and reads back with none", () => {
    const running = {
      id: 3,
      pid: 9,
      cols: 80,
      rows: 24,
      tag: null,
      spawnedAt: 1,
      offset: 0,
      exit: undefined,
      replay: { cols: 80, rows: 24, isTruncated: false },
    };
    const frame = onlyFrame(wireOf(encodeTerminal(running)));
    expect(new TextDecoder().decode(frame.payload)).not.toContain("exit");
    expect(readHolderFrame(frame)).toEqual({ ok: true, value: { kind: "terminal", ...running } });
  });

  test("a data frame carries its terminal id as 4 big-endian bytes, then the bytes raw", () => {
    const frame = onlyFrame(wireOf(encodeData({ id: SPELLED_ID, bytes: Uint8Array.fromHex("ff00") })));
    expect(frame.payload.toHex()).toBe("01020304ff00");
  });

  test("a data frame of the most bytes a frame carries is written, and one byte more is refused", () => {
    expect(encodeData({ id: 1, bytes: new Uint8Array(MAX_FRAME_DATA_BYTES) }).ok).toBe(true);
    expect(encodeData({ id: 1, bytes: new Uint8Array(MAX_FRAME_DATA_BYTES + 1) }).ok).toBe(false);
  });
});

describe("what a reader reads past", () => {
  test.each(UNKNOWN_KINDS)(
    "a frame of kind %d, which the table does not hold, reads as nothing",
    (kind: number) => {
      const frame = onlyFrame(handFrame(kind, '{"id":1}'));
      expect(readControllerFrame(frame)).toEqual({ ok: true, value: undefined });
      expect(readHolderFrame(frame)).toEqual({ ok: true, value: undefined });
    },
  );

  test("a frame only the other end sends reads as nothing", () => {
    const heldEnd = onlyFrame(wireOf(encodeHolderMessage({ kind: "heldEnd" })));
    expect(readControllerFrame(heldEnd)).toEqual({ ok: true, value: undefined });
    const detach = onlyFrame(wireOf(encodeControllerMessage({ kind: "detach" })));
    expect(readHolderFrame(detach)).toEqual({ ok: true, value: undefined });
  });

  test("a field a message does not know is ignored, nested ones included", () => {
    const resize = '{"id":3,"cols":100,"rows":30,"later":{"x":[1]}}';
    expect(readControllerFrame(onlyFrame(handFrame(STABLE_NUMBERS.resize, resize)))).toEqual({
      ok: true,
      value: { kind: "resize", id: 3, cols: 100, rows: 30 },
    });
    const welcome = wireOf(
      encodeWelcome({
        protocol: 1,
        capabilities: [],
        holder: { pid: 1, instance: "a", startedAt: 2 },
        replayBytes: 3,
        build: { kind: "source", bun: "1.4.5" },
      }),
    );
    const widened = new TextDecoder()
      .decode(onlyFrame(welcome).payload)
      .replace('"pid":1', '"pid":1,"host":"h"');
    expect(readHolderFrame(onlyFrame(handFrame(STABLE_NUMBERS.welcome, widened))).ok).toBe(true);
  });

  test("a welcome whose build this reader cannot read is still a welcome, from a holder of an unknown build", () => {
    const later =
      '{"protocol":1,"capabilities":[],"holder":{"pid":1,"instance":"a","startedAt":2},"replayBytes":3,';
    for (const build of ['"build":{"kind":"signed","digest":"ab"}}', '"build":"0.9.0"}']) {
      expect(readHolderFrame(onlyFrame(handFrame(STABLE_NUMBERS.welcome, `${later}${build}`)))).toEqual({
        ok: true,
        value: {
          kind: "welcome",
          protocol: 1,
          capabilities: [],
          holder: { pid: 1, instance: "a", startedAt: 2 },
          replayBytes: 3,
          build: undefined,
        },
      });
    }
  });
});

describe("what a reader refuses", () => {
  test.each([
    ["resize", STABLE_NUMBERS.resize, '{"id":3,"cols":0,"rows":30}', "cols"],
    ["signal", STABLE_NUMBERS.signal, '{"id":3,"signal":"SIGSEGV"}', "signal"],
    [
      "checkpoint",
      STABLE_NUMBERS.checkpoint,
      '{"id":3,"offset":1,"cols":1,"rows":1,"screen":"!!"}',
      "screen",
    ],
    ["release", STABLE_NUMBERS.release, '{"id":0}', "id"],
    ["hello", STABLE_NUMBERS.hello, "[1]", "JSON object"],
    ["detach", STABLE_NUMBERS.detach, "{not json", "JSON object"],
  ])("a %s frame that breaks its shape is a failure naming the field", (name, kind, payload, named) => {
    expect(readControllerFrame(onlyFrame(handFrame(kind, payload)))).toMatchObject({
      ok: false,
      error: { frameKind: name, reason: expect.stringContaining(named) },
    });
  });

  test("a control payload that is not UTF-8 is refused", () => {
    const read = readControllerFrame(
      onlyFrame(handFrame(STABLE_NUMBERS.hello, Uint8Array.fromHex("7bff7d"))),
    );
    expect(read).toMatchObject({ ok: false, error: { reason: expect.stringContaining("UTF-8") } });
  });

  test("a bad spawn keeps its request number, so the holder can answer spawnFailed", () => {
    const empty =
      '{"request":9,"argv":[],"cwd":"/","env":{},"cols":80,"rows":24,"terminalName":"xterm","tag":null}';
    expect(readControllerFrame(onlyFrame(handFrame(STABLE_NUMBERS.spawn, empty)))).toEqual({
      ok: false,
      error: { frameKind: "spawn", reason: "argv names the program to start, and is empty", request: 9 },
    });
    const unreadable = readControllerFrame(onlyFrame(handFrame(STABLE_NUMBERS.spawn, '{"request":"9"}')));
    expect(unreadable).toMatchObject({ ok: false, error: { frameKind: "spawn", request: undefined } });
  });

  test("a byte-carrying frame too short for its terminal id, or with id 0, is refused", () => {
    expect(
      readControllerFrame(onlyFrame(handFrame(STABLE_NUMBERS.write, new Uint8Array(SHORT_OF_AN_ID)))).ok,
    ).toBe(false);
    expect(
      readHolderFrame(onlyFrame(handFrame(STABLE_NUMBERS.data, new Uint8Array(ZERO_ID_AND_TWO_BYTES)))).ok,
    ).toBe(false);
  });
});

test("wait observations refuse unbounded identities, malformed CPU samples and invalid PID correlation", () => {
  const request = { request: 1, id: 1, pid: 42, startIdentity: "123", holderInstance: "holder" };
  for (const invalid of [
    { pid: 0 },
    { startIdentity: "-1" },
    { startIdentity: "1".repeat(INVALID_START_LENGTH) },
    { holderInstance: "h".repeat(INVALID_INSTANCE_LENGTH) },
  ]) {
    const frame = onlyFrame(
      handFrame(HOLDER_FRAME_KIND.observeWait, JSON.stringify({ ...request, ...invalid })),
    );
    expect(readControllerFrame(frame).ok).toBe(false);
  }
  const positive = {
    ...request,
    sampledAt: 1,
    hasTerminalInputWait: true,
    cpuTicks: null,
    reason: "kernel input",
  };
  expect(
    readHolderFrame(onlyFrame(handFrame(HOLDER_FRAME_KIND.waitObserved, JSON.stringify(positive)))).ok,
  ).toBe(false);
});
