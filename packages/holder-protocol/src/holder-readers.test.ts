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
const KIND_COUNT = 256;
const SHORT_OF_AN_ID = 3;
const ZERO_ID_AND_TWO_BYTES = 6;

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

function fragmentedFrames(stream: Uint8Array): RawFrame[] {
  const decoder = createHolderFrameDecoder();
  const frames: RawFrame[] = [];
  for (let start = 0; start < stream.byteLength; start += CHUNK_BYTES) {
    const result = decoder.push(stream.subarray(start, start + CHUNK_BYTES));
    if (result.failure !== undefined) {
      throw new Error(`frame failed at byte ${start}: ${result.failure.kind}`);
    }
    frames.push(...result.frames);
  }
  const end = decoder.finish();
  if (!end.ok) {
    throw new Error(end.error.kind);
  }
  return frames;
}

describe("every holder frame kind round-trips", () => {
  test("the two directions exercise every assigned kind and keep its number", () => {
    const kinds = new Set<string>(
      [...CONTROLLER_FIXTURES, ...HOLDER_FIXTURES].map((message) => message.kind),
    );
    expect(kinds).toEqual(new Set(Object.keys(STABLE_NUMBERS)));
    expect<Readonly<Record<string, number>>>(HOLDER_FRAME_KIND).toEqual(STABLE_NUMBERS);
  });

  test("the controller stream keeps kind numbers, payloads and order across cuts", () => {
    const stream = concatBytes(
      CONTROLLER_FIXTURES.map((message) => wireOf(encodeControllerMessage(message))),
    );
    const frames = fragmentedFrames(stream);
    expect(frames.map((frame) => frame.kind)).toEqual(
      CONTROLLER_FIXTURES.map((message) => STABLE_NUMBERS[message.kind]),
    );
    expect(frames.map((frame) => readControllerFrame(frame))).toEqual(
      CONTROLLER_FIXTURES.map((message) => ({ ok: true, value: message })),
    );
  });

  test("the holder stream keeps kind numbers, payloads and order across cuts", () => {
    const stream = concatBytes(HOLDER_FIXTURES.map((message) => wireOf(encodeHolderMessage(message))));
    const frames = fragmentedFrames(stream);
    expect(frames.map((frame) => frame.kind)).toEqual(
      HOLDER_FIXTURES.map((message) => STABLE_NUMBERS[message.kind]),
    );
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
  test("both directions ignore every unassigned kind byte", () => {
    const known = new Set<number>(Object.values(STABLE_NUMBERS));
    const unused = Array.from({ length: KIND_COUNT }, (_, kind) => kind).filter((kind) => !known.has(kind));
    const frames = fragmentedFrames(concatBytes(unused.map((kind) => handFrame(kind, '{"id":1}'))));
    expect(frames.map((frame) => frame.kind)).toEqual(unused);
    for (const frame of frames) {
      expect(readControllerFrame(frame), String(frame.kind)).toEqual({ ok: true, value: undefined });
      expect(readHolderFrame(frame), String(frame.kind)).toEqual({ ok: true, value: undefined });
    }
  });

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
  test("malformed control payloads stay framed and report their own kind and field across cuts", () => {
    const invalid = [
      ["resize", '{"id":3,"cols":0,"rows":30}', "cols"],
      ["signal", '{"id":3,"signal":"SIGSEGV"}', "signal"],
      ["checkpoint", '{"id":3,"offset":1,"cols":1,"rows":1,"screen":"!!"}', "screen"],
      ["release", '{"id":0}', "id"],
      ["hello", "[1]", "JSON object"],
      ["detach", "{not json", "JSON object"],
      ["hello", Uint8Array.fromHex("7bff7d"), "UTF-8"],
    ] as const;
    const messages = invalid.map(([kind, payload]) => handFrame(STABLE_NUMBERS[kind], payload));
    const terminator = { kind: "detach" } as const;
    const stream = concatBytes([...messages, wireOf(encodeControllerMessage(terminator))]);
    const responses = fragmentedFrames(stream).map((frame) => readControllerFrame(frame));
    expect(responses.pop()).toEqual({ ok: true, value: terminator });
    expect(responses).toMatchObject(
      invalid.map(([frameKind, , field]) => ({
        ok: false,
        error: { frameKind, reason: expect.stringContaining(field) },
      })),
    );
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
