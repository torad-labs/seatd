import { describe, expect, test } from "bun:test";
import {
  encodePipeStreamV2Frame,
  MAX_PIPE_V2_LINE_BYTES,
  PipeStreamV2Decoder,
  parsePipeStreamV2Line,
} from "./pipe-stream.ts";
import type { PipeStreamV2Body, PipeStreamV2Frame } from "./pipe-stream.types.ts";

const SOURCE = "pipe-source-1";
const OTHER_SOURCE = "pipe-source-2";
const PID = 4321;
const PARENT_PID = 1000;
const MEMORY_BYTES = 1_048_576;
const CPU_USER = 2500;
const CPU_SYS = 500;
const TERMINAL_COLS = 112;
const TERMINAL_ROWS = 35;
const CHUNK_ODD = 13;
const CHUNK_PAGE = 4096;
const LINE_FEED = 0x0a;
const OPEN_BRACE = 0x7b;
const CLOSE_BRACE = 0x7d;
const TIMESTAMP_STEP = 10;
const INVALID_UTF8 = 0xff;
const LOST_BYTES = 17;
const textEncoder = new TextEncoder();

function lineOf(frame: PipeStreamV2Frame): Uint8Array {
  const encoded = encodePipeStreamV2Frame(frame);
  if (!encoded.ok) {
    throw new Error(encoded.error.reason);
  }
  return encoded.value;
}

function rawLine(value: object): Uint8Array {
  return textEncoder.encode(`${JSON.stringify(value)}\n`);
}

const bodies: readonly PipeStreamV2Body[] = [
  {
    kind: "catalog",
    catalogRev: 1,
    adapter: "raw",
    facts: { "turn.ended": { type: "object" } },
    actions: { "turn.cancel": { type: "object" } },
    interfaces: ["process@1"],
  },
  {
    kind: "process",
    event: "started",
    pid: PID,
    parentPid: PARENT_PID,
    command: "/bin/sh",
    cwd: "/tmp",
    coverage: "complete",
    terminal: { cols: TERMINAL_COLS, rows: TERMINAL_ROWS },
    use: { memoryBytes: MEMORY_BYTES, cpuUserUsec: CPU_USER, cpuSystemUsec: CPU_SYS },
  },
  {
    kind: "process",
    event: "started",
    pid: PID,
    parentPid: PARENT_PID,
    command: "/Applications/Example.app",
    coverage: "partial",
    window: { fps: 5, hasAccessibility: true },
  },
  { kind: "output", descriptor: "stdout", text: "hello\r\n" },
  { kind: "output", descriptor: "stderr", base64: "AP8K", partial: true },
  {
    kind: "fact",
    catalogRev: 1,
    generation: 1,
    fact: "turn.opened",
    evidence: "protocol",
    entity: "turn-1",
    entityKind: "turn",
    status: "opened",
    parents: ["act-1"],
    payload: { opener: "input-1" },
  },
  {
    kind: "action",
    catalogRev: 1,
    generation: 1,
    actionId: "act-1",
    action: "turn.send",
    sender: "coordinator",
    entity: "turn-1",
    args: { text: "go" },
  },
  {
    kind: "outcome",
    catalogRev: 1,
    generation: 1,
    actionId: "act-1",
    status: "accepted",
    payload: { queued: true },
  },
  {
    kind: "gap",
    reason: "torn-tail",
    stream: "journal",
    detail: "truncated partial frame",
    lostBytes: LOST_BYTES,
  },
  {
    kind: "process",
    event: "exited",
    pid: PID,
    parentPid: PARENT_PID,
    command: "/bin/sh",
    coverage: "sampled",
    code: 0,
    signal: null,
  },
  { kind: "closed", code: 0, isSealed: true },
];

const sequence: readonly PipeStreamV2Frame[] = bodies.map((body, index): PipeStreamV2Frame => {
  let child = 1;
  if (body.kind === "closed" || body.kind === "catalog") {
    child = 0;
  }
  return {
    v: 2,
    source: SOURCE,
    child,
    seq: index + 1,
    at: index * TIMESTAMP_STEP,
    ...body,
  };
});

test("chunk boundaries preserve all eight v2 frame kinds and the stream seal", () => {
  const wire = textEncoder.encode(sequence.map((frame) => new TextDecoder().decode(lineOf(frame))).join(""));
  for (const size of [1, CHUNK_ODD, CHUNK_PAGE, Number.MAX_SAFE_INTEGER]) {
    const decoder = new PipeStreamV2Decoder();
    const decoded: PipeStreamV2Frame[] = [];
    for (let offset = 0; offset < wire.byteLength; offset += size) {
      const step = decoder.push(wire.subarray(offset, offset + size));
      expect(step.failure).toBeUndefined();
      decoded.push(...step.frames);
    }
    expect(decoded, String(size)).toEqual([...sequence]);
    expect(decoder.finish()).toEqual({
      failure: undefined,
      isClosed: true,
      isSealed: true,
      hasGap: true,
      omittedPrefixCount: 0,
      lastSeq: sequence.length,
    });
  }
});

test("closed wire field is `sealed` and maps cleanly to `isSealed`", () => {
  const closed: PipeStreamV2Frame = {
    v: 2,
    source: SOURCE,
    child: 0,
    seq: 1,
    at: 0,
    kind: "closed",
    code: 0,
    isSealed: false,
  };
  const encoded = new TextDecoder().decode(lineOf(closed));
  expect(JSON.parse(encoded)).toEqual({
    v: 2,
    source: SOURCE,
    child: 0,
    seq: 1,
    at: 0,
    kind: "closed",
    code: 0,
    sealed: false,
  });
  const parsed = parsePipeStreamV2Line(lineOf(closed).subarray(0, -1));
  expect(parsed).toEqual({ ok: true, value: closed });
});

test("refuses sequence gaps, source changes, and bytes after closed", () => {
  const [first, , third] = sequence;
  const closed = sequence.at(-1);
  if (!(first && third && closed)) {
    throw new Error("missing fixture");
  }
  const gapDecoder = new PipeStreamV2Decoder();
  gapDecoder.push(lineOf(first));
  expect(gapDecoder.push(lineOf(third)).failure?.kind).toBe("sequence-gap");

  const sourceDecoder = new PipeStreamV2Decoder();
  sourceDecoder.push(lineOf(first));
  expect(sourceDecoder.push(lineOf({ ...first, seq: 2, source: OTHER_SOURCE })).failure?.kind).toBe(
    "source-changed",
  );

  const afterClosed = new PipeStreamV2Decoder();
  afterClosed.push(lineOf(closed));
  expect(afterClosed.push(lineOf(first)).failure?.kind).toBe("after-closed");
});

test("enforces exact wire line limit and truncated finish", () => {
  const base: PipeStreamV2Frame = {
    v: 2,
    source: SOURCE,
    child: 1,
    seq: 1,
    at: 0,
    kind: "gap",
    reason: "dropped",
    detail: "x",
  };
  const overhead = lineOf(base).byteLength - 1;
  const exact: PipeStreamV2Frame = { ...base, detail: "x".repeat(MAX_PIPE_V2_LINE_BYTES - overhead) };
  const over: PipeStreamV2Frame = { ...base, detail: "x".repeat(MAX_PIPE_V2_LINE_BYTES - overhead + 1) };
  expect(lineOf(exact)).toHaveLength(MAX_PIPE_V2_LINE_BYTES);
  expect(new PipeStreamV2Decoder().push(lineOf(exact)).frames).toEqual([exact]);
  expect(encodePipeStreamV2Frame(over).ok).toBe(false);

  const truncated = new PipeStreamV2Decoder();
  truncated.push(lineOf(base).subarray(0, -1));
  expect(truncated.finish().failure?.kind).toBe("truncated");
});

const [, , validOutputFixture]: readonly PipeStreamV2Frame[] = sequence;
if (!validOutputFixture) {
  throw new Error("missing output fixture");
}

/** A process frame that is well formed but for `fields`. */
function processLine(fields: object): Uint8Array {
  const envelope = { v: 2, source: SOURCE, child: 1, seq: 1, at: 0, kind: "process" };
  return rawLine({ ...envelope, pid: 1, parentPid: null, command: "sh", coverage: "complete", ...fields });
}

const BAD_TERMINALS: readonly (object | string)[] = [
  { cols: 0, rows: TERMINAL_ROWS },
  { cols: TERMINAL_COLS },
  { cols: TERMINAL_COLS, rows: TERMINAL_ROWS, name: "x" },
  "80x24",
];

const BAD_WINDOWS: readonly (object | string)[] = [
  { fps: 0, hasAccessibility: true },
  { fps: 5 },
  { fps: 5, hasAccessibility: "yes" },
  { fps: 5, hasAccessibility: true, title: "x" },
  "5",
];

const malformedCases: readonly (readonly [string, Uint8Array])[] = [
  ["v1 frame", rawLine({ ...validOutputFixture, v: 1 })],
  ["unknown kind", rawLine({ ...validOutputFixture, kind: "bogus" })],
  ["extra field", rawLine({ ...validOutputFixture, argv: ["secret"] })],
  ["both text and base64", rawLine({ ...validOutputFixture, base64: "YQ==" })],
  [
    "neither text nor base64",
    rawLine({ v: 2, source: SOURCE, child: 1, seq: 1, at: 0, kind: "output", descriptor: "stdout" }),
  ],
  ["partial false instead of omitted", rawLine({ ...validOutputFixture, partial: false })],
  ["output with child 0", rawLine({ ...validOutputFixture, child: 0 })],
  ["invalid UTF-8 bytes", Uint8Array.of(OPEN_BRACE, INVALID_UTF8, CLOSE_BRACE, LINE_FEED)],
  ["process with both code and signal", processLine({ event: "exited", code: 0, signal: "SIGTERM" })],
  ["process started with exit code", processLine({ event: "started", code: 0 })],
  ...BAD_TERMINALS.map((terminal): readonly [string, Uint8Array] => [
    `process on a terminal that is ${JSON.stringify(terminal)}`,
    processLine({ event: "started", terminal }),
  ]),
  ...BAD_WINDOWS.map((window): readonly [string, Uint8Array] => [
    `process in a window that is ${JSON.stringify(window)}`,
    processLine({ event: "started", window }),
  ]),
];

describe("refused malformed v2 lines", () => {
  test("no malformed input may deliver a partial frame", () => {
    for (const [name, bytes] of malformedCases) {
      const result = new PipeStreamV2Decoder().push(bytes);
      expect(result.frames, name).toEqual([]);
      expect(result.failure?.kind, name).toBe("malformed");
    }
  });
});
