import { expect, test } from "bun:test";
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

function refusal(reason: string): unknown {
  return { ok: false, error: { code: "MALFORMED", reason } };
}

const seat = "builder-a";

const exits: readonly Row[] = [
  {
    name: "a detailed exit that also carries a scoped field is malformed",
    frame: {
      type: "event",
      event: "exit",
      seat,
      end: "natural",
      pid: 7,
      labels: {},
      io: "pty",
    },
    expected: refusal("an exit frame carries both detailed and scoped fields"),
  },
  {
    name: "a detailed exit keeps its code and signal when present",
    frame: {
      type: "event",
      event: "exit",
      seat,
      end: "natural",
      pid: 7,
      labels: {},
      exitCode: 0,
      signal: null,
    },
    expected: event({ kind: "exit", seat, end: "natural", pid: 7, labels: {}, exitCode: 0 }),
  },
  {
    name: "a scoped exit carries the group, pid, io, activity, code, signal and seq",
    frame: {
      type: "event",
      event: "exit",
      seat,
      group: "workers",
      pid: 41_522,
      io: "pty",
      activity: "dead",
      exitCode: 0,
      signal: 15,
      seq: 12,
    },
    expected: event({
      kind: "exit",
      seat,
      group: "workers",
      pid: 41_522,
      io: "pty",
      activity: "dead",
      exitCode: 0,
      signal: 15,
      seq: 12,
    }),
  },
  {
    name: "a scoped exit whose group is not a string or null is malformed",
    frame: { type: "event", event: "exit", seat, group: 7, io: "pty" },
    expected: refusal("scoped group is not a string or null"),
  },
  {
    name: "a scoped exit whose io is not pty or pipe is malformed",
    frame: { type: "event", event: "exit", seat, io: "tube" },
    expected: refusal("scoped io is not pty or pipe"),
  },
  {
    name: "a scoped exit whose activity is not one of the four is malformed",
    frame: { type: "event", event: "exit", seat, activity: "busy" },
    expected: refusal("scoped activity is not working, idle, waiting or dead"),
  },
  {
    name: "a scoped exit whose pid is not a safe integer or null is malformed",
    frame: { type: "event", event: "exit", seat, io: "pty", pid: 1.5 },
    expected: refusal("scoped pid is not a safe integer or null"),
  },
  {
    name: "an exit frame with a pid and no scoped discriminator is a malformed detailed exit",
    frame: { type: "event", event: "exit", seat, pid: 7 },
    expected: refusal("detailed exit has no end"),
  },
  {
    name: "a scoped exit carries its pid with an io discriminator",
    frame: { type: "event", event: "exit", seat, io: "pipe", pid: 7, exitCode: 3 },
    expected: event({ kind: "exit", seat, io: "pipe", pid: 7, exitCode: 3 }),
  },
  {
    name: "a scoped exit whose seq is zero is malformed",
    frame: { type: "event", event: "exit", seat, seq: 0 },
    expected: refusal("scoped seq is not a positive safe integer"),
  },
  {
    name: "a scoped exit whose exitCode is not a safe integer or null is malformed",
    frame: { type: "event", event: "exit", seat, exitCode: "0" },
    expected: refusal("exitCode is not a safe integer or null"),
  },
  {
    name: "a scoped exit whose signal is not a safe integer or null is malformed",
    frame: { type: "event", event: "exit", seat, signal: "9" },
    expected: refusal("signal is not a safe integer or null"),
  },
  {
    name: "a scoped exit keeps pid null",
    frame: { type: "event", event: "exit", seat, io: "pipe", pid: null, activity: "dead" },
    expected: event({ kind: "exit", seat, io: "pipe", pid: null, activity: "dead" }),
  },
];

const live: readonly Row[] = [
  {
    name: "an output event with a well-formed group reads whole",
    frame: {
      type: "event",
      event: "output",
      seat,
      data: "x",
      group: "workers",
      io: "pipe",
      activity: "working",
      seq: 1,
    },
    expected: event({
      kind: "output",
      seat,
      chunk: "x",
      group: "workers",
      io: "pipe",
      activity: "working",
      seq: 1,
    }),
  },
  {
    name: "an output event whose io is unknown is malformed",
    frame: { type: "event", event: "output", seat, data: "x", io: "tunnel" },
    expected: refusal("scoped io is not pty or pipe"),
  },
  {
    name: "a spawned event whose group is not a string is malformed",
    frame: { type: "event", event: "spawned", seat, group: 42 },
    expected: refusal("scoped group is not a string or null"),
  },
  {
    name: "an activity event whose seq is negative is malformed",
    frame: { type: "event", event: "activity", seat, activity: "idle", seq: -2 },
    expected: refusal("scoped seq is not a positive safe integer"),
  },
  {
    name: "a diverged event whose activity is unknown is malformed",
    frame: { type: "event", event: "diverged", seat, activity: "sleeping" },
    expected: refusal("scoped activity is not working, idle, waiting or dead"),
  },
  {
    name: "a null group, a null pid and a positive seq are each well formed",
    frame: { type: "event", event: "output", seat, data: "x", group: null, pid: null, seq: 2 },
    expected: event({ kind: "output", seat, chunk: "x", group: null, pid: null, seq: 2 }),
  },
];

test("scoped and detailed exits require unambiguous discriminators and preserve exit evidence", () => {
  for (const row of exits) {
    expect<unknown>(readInboundFrame(row.frame), row.name).toEqual(row.expected);
  }
});

test("live event scope fields are typed, including nullable ids and positive sequence numbers", () => {
  for (const row of live) {
    expect<unknown>(readInboundFrame(row.frame), row.name).toEqual(row.expected);
  }
});
