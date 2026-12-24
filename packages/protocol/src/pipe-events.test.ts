import { describe, expect, test } from "bun:test";
import {
  encodePipeEvent,
  PIPE_EVENT_CHUNK_BYTES,
  type PipeEvent,
  type PipeEventBody,
  PipeEventDecoder,
} from "./pipe-events.ts";

const RUN = "00000000-0000-4000-8000-000000000001";
const OTHER_RUN = "00000000-0000-4000-8000-000000000002";
const LINE_BYTES = 24_576;
const CHUNK_BYTES = 12_288;
const LINE_FEED = 0x0a;
const INVALID_UTF8_BYTE = 0xff;
const OPEN = 0x7b;
const CLOSE = 0x7d;
const FRACTION = 1.5;
const TERM = 15;
const PID = 4242;
const textEncoder = new TextEncoder();

function rawLine(fields: object): Uint8Array {
  return textEncoder.encode(`${JSON.stringify(fields)}\n`);
}

function without(fields: object, key: string): object {
  return Object.fromEntries(Object.entries(fields).filter(([name]) => name !== key));
}

function lineOf(event: PipeEvent): Uint8Array {
  const encoded = encodePipeEvent(event);
  if (!encoded.ok) {
    throw new Error(encoded.error.reason);
  }
  return encoded.value;
}

const bodies: readonly PipeEventBody[] = [
  { kind: "started", child: 1, pid: PID },
  { kind: "data", child: 1, stream: "stdout", base64: new Uint8Array(CHUNK_BYTES).toBase64() },
  { kind: "data", child: 1, stream: "stdin", base64: "AP8K" },
  { kind: "incomplete", child: 1, stream: "stderr" },
  { kind: "exited", child: 1, code: null, signal: "SIGTERM éß€" },
  { kind: "closed", code: 0 },
];
const whole = bodies.map((body, i): PipeEvent => ({ v: 1, run: RUN, seq: i + 1, at: 0, ...body }));
const [started, output, input, , exited, closed]: readonly PipeEvent[] = whole;
if (!(started && output && input && exited && closed)) {
  throw new Error("missing event fixture");
}

const ODD_CHUNK = 7;
const PAGE = 4096;
test("every read size delivers the same ordered prefix and the same incomplete close", () => {
  const wire = textEncoder.encode(whole.map((event) => new TextDecoder().decode(lineOf(event))).join(""));
  for (const size of [1, ODD_CHUNK, PAGE, Number.MAX_SAFE_INTEGER]) {
    const decoder = new PipeEventDecoder();
    const events: PipeEvent[] = [];
    for (let offset = 0; offset < wire.length; offset += size) {
      events.push(...decoder.push(wire.subarray(offset, offset + size)).events);
    }
    expect(events, String(size)).toEqual(whole);
    expect(decoder.finish()).toEqual({
      failure: undefined,
      isClosed: true,
      hasIncompleteStream: true,
      omittedPrefixCount: 0,
    });
  }
});

test("the encoder cannot add argv or environment to a line", () => {
  const crowded = { ...started, argv: ["demo"], env: { home: "private" } };
  expect(lineOf(crowded)).toEqual(rawLine(started));
});

test("a subscriber joining after eviction still sees the final events and the omitted count", () => {
  const decoder = new PipeEventDecoder();
  expect(decoder.push(lineOf(exited)).events).toEqual([exited]);
  expect(decoder.push(lineOf(closed)).events).toEqual([closed]);
  expect(decoder.finish()).toEqual({
    failure: undefined,
    isClosed: true,
    hasIncompleteStream: false,
    omittedPrefixCount: exited.seq - 1,
  });
});

test("bad ordering, a different run or data after close permanently stop delivery at the last good prefix", () => {
  const changes = [
    { name: "a second started at seq 1 again", first: started, next: started, kind: "sequence-gap" },
    { name: "started (seq 1) after output (seq 2)", first: output, next: started, kind: "sequence-gap" },
    {
      name: "closed (seq 6) straight after started (seq 1)",
      first: started,
      next: closed,
      kind: "sequence-gap",
    },
    {
      name: "closed at seq 7 after exited (seq 5), which skips seq 6",
      first: exited,
      next: { ...closed, seq: closed.seq + 1 },
      kind: "sequence-gap",
    },
    {
      name: "output of another run after started",
      first: started,
      next: { ...output, run: OTHER_RUN },
      kind: "run-changed",
    },
    { name: "output (seq 2) after closed (seq 6)", first: closed, next: output, kind: "after-closed" },
  ] as const;
  for (const { name, first, next, kind } of changes) {
    const decoder = new PipeEventDecoder();
    expect(decoder.push(lineOf(first)).events, name).toEqual([first]);
    const refused = decoder.push(lineOf(next));
    expect(refused.events, name).toEqual([]);
    expect(refused.failure?.kind, name).toBe(kind);
    expect(decoder.push(lineOf(output)), name).toEqual(refused);
    expect(decoder.finish().failure, name).toEqual(refused.failure);
  }
});

test("no close, a partial line and a byte after the close in one read are distinct from a complete observation", () => {
  const decoder = new PipeEventDecoder();
  expect(decoder.finish().isClosed).toBe(false);
  decoder.push(lineOf(started));
  expect(decoder.finish().isClosed).toBe(false);
  decoder.push(lineOf(output).subarray(0, -1));
  expect(decoder.finish().failure?.kind).toBe("truncated");
  const trailing = new PipeEventDecoder().push(Uint8Array.of(...lineOf(closed), 0));
  expect(trailing.failure?.kind).toBe("after-closed");
});

test("pin the exact wire limit, including the newline, even across reader boundaries", () => {
  const exit = { ...exited, signal: "s" };
  const full = { ...exit, signal: "s".repeat(LINE_BYTES - lineOf(exit).length + 1) };
  const tooBig = { ...full, signal: `${full.signal}s` };
  expect(lineOf(full)).toHaveLength(LINE_BYTES);
  expect(new PipeEventDecoder().push(lineOf(full)).events).toEqual([full]);
  expect(encodePipeEvent(tooBig).ok).toBe(false);
  const decoder = new PipeEventDecoder();
  expect(decoder.push(rawLine(tooBig).subarray(0, -2)).failure).toBeUndefined();
  expect(decoder.push(Uint8Array.of(OPEN)).failure?.kind).toBe("oversize");
});

test("the data bound is independent of the line bound", () => {
  const over = { ...input, base64: new Uint8Array(CHUNK_BYTES + 1).toBase64() };
  expect(PIPE_EVENT_CHUNK_BYTES).toBe(CHUNK_BYTES);
  expect(encodePipeEvent(over).ok).toBe(false);
  expect(new PipeEventDecoder().push(rawLine(over)).failure?.kind).toBe("malformed");
});

const framing: readonly (readonly [string, Uint8Array])[] = [
  ["is not JSON", textEncoder.encode("{nope}\n")],
  ["is empty", Uint8Array.of(LINE_FEED)],
  ["is a JSON array", textEncoder.encode("[]\n")],
  ["is JSON null", textEncoder.encode("null\n")],
  ["is not UTF-8", Uint8Array.of(OPEN, INVALID_UTF8_BYTE, CLOSE, LINE_FEED)],
  ["starts with a byte order mark", textEncoder.encode("﻿{}\n")],
  ["ends in a carriage return", textEncoder.encode("{}\r\n")],
  ["is padded with a space", textEncoder.encode(" {}\n")],
];
const header: readonly (readonly [string, Uint8Array])[] = [
  ["is another version", rawLine({ ...started, v: 2 })],
  ["has an unknown kind", rawLine({ ...started, kind: "resized" })],
  ["has no kind", rawLine(without(started, "kind"))],
  ["carries an argv", rawLine({ ...started, argv: ["claude"] })],
  ["carries an env", rawLine({ ...started, env: { home: "/root" } })],
  ["lacks a pid", rawLine(without(started, "pid"))],
  ["has a pid of 0", rawLine({ ...started, pid: 0 })],
  ["has a seq of 0", rawLine({ ...started, seq: 0 })],
  ["has a fractional seq", rawLine({ ...started, seq: FRACTION })],
  ["has a seq that is a string", rawLine({ ...started, seq: "1" })],
  ["has a child of 0", rawLine({ ...started, child: 0 })],
  ["has a negative at", rawLine({ ...started, at: -1 })],
  ["has a run that is not a UUID", rawLine({ ...started, run: "run-1" })],
];
const streams: readonly (readonly [string, Uint8Array])[] = [
  ["has a data stream that is not a pipe", rawLine({ ...input, stream: "stdio" })],
  ["has empty data", rawLine({ ...input, base64: "" })],
  ["has data in the URL-safe alphabet", rawLine({ ...input, base64: "-_-_" })],
  ["has data without padding", rawLine({ ...input, base64: "QQ" })],
  ["has data with padding bits set", rawLine({ ...input, base64: "QR==" })],
  ["has data with a line break inside", rawLine({ ...input, base64: "QUJD\nQUJD" })],
];
const exit: readonly (readonly [string, Uint8Array])[] = [
  ["claims both signal and exit code", rawLine({ ...exited, code: 0 })],
  ["has neither signal nor exit code", rawLine({ ...exited, signal: null })],
  ["has an exit code that is a string", rawLine({ ...exited, code: "0" })],
  ["has an exit without a code", rawLine(without(exited, "code"))],
  ["has an exit signal that is a number", rawLine({ ...exited, signal: TERM })],
  ["has a closed code that is null", rawLine({ ...closed, code: null })],
  ["has a closed event that names a child", rawLine({ ...closed, child: 1 })],
];

describe("refused lines", () => {
  test("bad framing, envelope, stream encoding or exit terminates the decoder before delivery", () => {
    for (const [group, samples] of [
      ["framing", framing],
      ["envelope and process identity", header],
      ["stream encoding", streams],
      ["exit disposition", exit],
    ] as const) {
      for (const [label, line] of samples) {
        const result = new PipeEventDecoder().push(line);
        expect(result.events, `${group}: ${label}`).toEqual([]);
        expect(result.failure?.kind, `${group}: ${label}`).toBe("malformed");
      }
    }
  });
});

test("errors never quote process content", () => {
  const invalid = [rawLine({ ...started, run: "private" }), textEncoder.encode("{private}\n")];
  for (const line of invalid) {
    expect(JSON.stringify(new PipeEventDecoder().push(line).failure)).not.toContain("private");
  }
});
