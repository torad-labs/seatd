import { describe, expect, test } from "bun:test";
import { readInboundFrame } from "./inbound-frame.ts";

type Frame = Parameters<typeof readInboundFrame>[0];

interface Row {
  readonly name: string;
  readonly frame: Frame;
  readonly expected: unknown;
}

function event(value: unknown): unknown {
  return { ok: true, value: { kind: "event", event: value } };
}

function response(value: unknown): unknown {
  return { ok: true, value: { kind: "response", response: value } };
}

function refusal(reason: string): unknown {
  return { ok: false, error: { code: "MALFORMED", reason } };
}

const seat = "builder-a";
const A_NUMBER = 7;

const rows: readonly Row[] = [
  {
    name: "a completed viewport paint carries its input coordinates",
    frame: {
      type: "event",
      event: "output",
      seat,
      data: "paint",
      viewportInput: { col: 20, row: 30, mouseEncoding: "sgr" },
    },
    expected: event({
      kind: "output",
      seat,
      chunk: "paint",
      viewportInput: { col: 20, row: 30, mouseEncoding: "sgr" },
    }),
  },
  {
    name: "invalid optional paint coordinates are ignored without refusing terminal output",
    frame: {
      type: "event",
      event: "output",
      seat,
      data: "paint",
      viewportInput: { col: -1, row: 30, mouseEncoding: "future" },
    },
    expected: event({ kind: "output", seat, chunk: "paint" }),
  },
  {
    name: "a success reply",
    frame: { ok: true, result: { killed: true } },
    expected: response({ ok: true, result: { killed: true } }),
  },
  {
    name: "a success reply with no result reads as a null result",
    frame: { ok: true },
    expected: response({ ok: true, result: null }),
  },
  {
    name: "a refusal",
    frame: { ok: false, error: "UNKNOWN_SEAT", reason: "unknown seat builder-a" },
    expected: response({ ok: false, error: "UNKNOWN_SEAT", reason: "unknown seat builder-a" }),
  },
  {
    name: "a refusal with no reason reads as an empty reason",
    frame: { ok: false, error: "MALFORMED" },
    expected: response({ ok: false, error: "MALFORMED", reason: "" }),
  },
  {
    name: "a refusal carrying a code this build does not know reads as unknown, with its reason untouched",
    frame: { ok: false, error: "TIMEOUT", reason: "slow" },
    expected: response({ ok: false, error: "unknown", reason: "slow" }),
  },
  {
    name: "a refusal with a code no build knows and a field it does not know reads whole",
    frame: { ok: false, error: "RATE_LIMITED", reason: "slow down", retryAfterMs: 500 },
    expected: response({ ok: false, error: "unknown", reason: "slow down" }),
  },
  {
    name: "a refusal with no code is a frame this build cannot read",
    frame: { ok: false, reason: "slow" },
    expected: refusal("error frame carries no error code"),
  },
  {
    name: "a refusal whose code is not a string is a frame this build cannot read",
    frame: { ok: false, error: 408, reason: "slow" },
    expected: refusal("error frame carries no error code"),
  },
  {
    name: "a success reply with a field it does not know keeps its result whole",
    frame: { ok: true, result: { killed: true }, serverTime: 5 },
    expected: response({ ok: true, result: { killed: true } }),
  },
  {
    name: "a subscriber's output, which carries no bytes",
    frame: { type: "event", event: "output", seat },
    expected: event({ kind: "output", seat }),
  },
  {
    name: "an attach observer's output, which carries them",
    frame: { type: "event", event: "output", seat, data: "done\r\n" },
    expected: event({ kind: "output", seat, chunk: "done\r\n" }),
  },
  {
    name: "an attach observer's exit",
    frame: { type: "event", event: "exit", seat, exitCode: 0, signal: 0 },
    expected: event({ kind: "exit", seat, exitCode: 0, signal: 0 }),
  },
  {
    name: "a killed seat's exit",
    frame: { type: "event", event: "exit", seat, exitCode: 137, signal: 9 },
    expected: event({ kind: "exit", seat, exitCode: 137, signal: 9 }),
  },
  {
    name: "a subscriber's exit, which carries no code",
    frame: { type: "event", event: "exit", seat },
    expected: event({ kind: "exit", seat }),
  },
  {
    name: "a detailed subscriber's exit carries the end, the pid and the labels",
    frame: {
      type: "event",
      event: "exit",
      seat,
      end: "natural",
      pid: 41_522,
      labels: { episodeLabel: "ep-41" },
    },
    expected: event({ kind: "exit", seat, end: "natural", pid: 41_522, labels: { episodeLabel: "ep-41" } }),
  },
  {
    name: "a detailed exit's end and pid may be null",
    frame: { type: "event", event: "exit", seat, end: null, pid: null, labels: {} },
    expected: event({ kind: "exit", seat, end: null, pid: null, labels: {} }),
  },
  {
    name: "a detailed exit that left labels out to fit names them",
    frame: {
      type: "event",
      event: "exit",
      seat,
      end: "natural",
      pid: 41_522,
      labels: { run: "nightly" },
      omittedLabels: ["episodeLabel"],
    },
    expected: event({
      kind: "exit",
      seat,
      end: "natural",
      pid: 41_522,
      labels: { run: "nightly" },
      omittedLabels: ["episodeLabel"],
    }),
  },
  {
    name: "a detailed exit whose omittedLabels is not an array of strings is malformed",
    frame: {
      type: "event",
      event: "exit",
      seat,
      end: "natural",
      pid: 7,
      labels: {},
      omittedLabels: [A_NUMBER],
    },
    expected: refusal("detailed exit omittedLabels is not an array of strings"),
  },
  {
    name: "a detailed exit with no labels is malformed",
    frame: { type: "event", event: "exit", seat, end: "killed", pid: 7 },
    expected: refusal("detailed exit labels are not an object of strings"),
  },
  {
    name: "a detailed exit whose label is not a string is malformed",
    frame: { type: "event", event: "exit", seat, end: "killed", pid: 7, labels: { seed: 7 } },
    expected: refusal("detailed exit labels are not an object of strings"),
  },
  {
    name: "a detailed exit whose end is not a string is malformed",
    frame: { type: "event", event: "exit", seat, end: 3, pid: 7, labels: {} },
    expected: refusal("detailed exit has no end"),
  },
  {
    name: "a detailed exit whose pid is not a number is malformed",
    frame: { type: "event", event: "exit", seat, end: "killed", labels: {} },
    expected: refusal("detailed exit has no pid"),
  },
  {
    name: "a screen hash change, which is a notification",
    frame: { type: "event", event: "screen-hash-change", seat },
    expected: event({ kind: "screen-hash-change", seat }),
  },
  {
    name: "divergence",
    frame: { type: "event", event: "diverged", seat },
    expected: event({ kind: "diverged", seat }),
  },
  {
    name: "an event kind this build does not know is carried through, never refused",
    frame: { type: "event", event: "something-newer", seat },
    expected: event({ kind: "unrecognized", eventName: "something-newer", seat }),
  },
  {
    name: "the legacy's own fallback kind is carried through as unrecognized",
    frame: { type: "event", event: "unknown", seat },
    expected: event({ kind: "unrecognized", eventName: "unknown", seat }),
  },
  {
    name: "an event with no seat",
    frame: { type: "event", event: "output" },
    expected: refusal("event frame has no seat"),
  },
  {
    name: "an event with no kind",
    frame: { type: "event", seat },
    expected: refusal("event frame has no event kind"),
  },
  {
    name: "a frame that is neither a reply nor an event",
    frame: { verb: "write" },
    expected: refusal("frame is neither a reply nor an event"),
  },
  { name: "a frame that is not an object", frame: 7, expected: refusal("frame is not an object") },
  { name: "a null frame", frame: null, expected: refusal("frame is not an object") },
  { name: "an array frame", frame: [], expected: refusal("frame is not an object") },
];

describe("reading one frame off the stream", () => {
  test.each(rows)("$name", (row) => {
    expect<unknown>(readInboundFrame(row.frame)).toEqual(row.expected);
  });

  test("a type that is not the event marker is read as a reply", () => {
    expect<unknown>(readInboundFrame({ type: "output", ok: true, result: {} })).toEqual(
      response({ ok: true, result: {} }),
    );
  });
});
