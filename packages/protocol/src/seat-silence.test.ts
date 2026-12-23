import { expect, test } from "bun:test";
import { helloCapabilities } from "./capabilities.ts";
import { readEventFrame } from "./inbound-event-frame.ts";
import type { JsonValue } from "./json-value.types.ts";
import {
  buildSilenceEventFrame,
  MAX_SILENT_FOR_MS,
  MIN_SILENT_FOR_MS,
  SILENT_FOR_CAPABILITY,
} from "./seat-silence.ts";
import {
  SUBSCRIBE_EVENTS_ASSESSED_CAPABILITY,
  SUBSCRIBE_EVENTS_FILTER_CAPABILITY,
} from "./subscribe-events-filter.ts";
import { MEMORY_WAIT_CAPABILITY } from "./verb-memory-wait.ts";
import { PIPE_CONTROL_EFFORT_CAPABILITY } from "./verb-pipe-control.ts";
import { CHILD_SEATS_CHANGED_CAPABILITY } from "./verb-pipe-input.ts";
import { PIPE_MODEL_SWITCHES_CAPABILITY } from "./verb-pipe-model-switches.ts";
import { VERB_CAPABILITIES } from "./verbs.ts";
import { ACTIVITY_WAIT_CAPABILITY, DELIVERY_WAIT_CAPABILITY } from "./verbs-messaging.ts";
import { parseSubscribe } from "./verbs-streams.ts";

/** Ten minutes of silence, in milliseconds. */
const TEN_MINUTES_MS = 600_000;
/** A wall-clock time in milliseconds since the epoch. */
const LAST_OUTPUT_AT = 1_700_000_000_000;
const PROCESS_COUNT = 3;
const RESUMED_AFTER_MS = 7000;
const RESUMED_AT = 5;
/** A threshold with a fraction of a millisecond. */
const FRACTIONAL_MS = 1000.5;
/** Thresholds the protocol refuses: under a second, zero, negative, fractional, past a timer's range, and not numbers. */
const MALFORMED_THRESHOLDS: readonly JsonValue[] = [
  MIN_SILENT_FOR_MS - 1,
  0,
  -1,
  FRACTIONAL_MS,
  MAX_SILENT_FOR_MS + 1,
  "10m",
  null,
  true,
];

test("the daemon's hello offers silent-for after the capabilities offered before it", () => {
  const hello = helloCapabilities(VERB_CAPABILITIES);
  expect(hello.slice(hello.indexOf(SILENT_FOR_CAPABILITY) + 1)).toEqual([
    CHILD_SEATS_CHANGED_CAPABILITY,
    SUBSCRIBE_EVENTS_FILTER_CAPABILITY,
    SUBSCRIBE_EVENTS_ASSESSED_CAPABILITY,
    PIPE_CONTROL_EFFORT_CAPABILITY,
    PIPE_MODEL_SWITCHES_CAPABILITY,
    ACTIVITY_WAIT_CAPABILITY,
    DELIVERY_WAIT_CAPABILITY,
    MEMORY_WAIT_CAPABILITY,
  ]);
});

test("a subscription without silentForMs reads as protocol 1 reads it", () => {
  expect(parseSubscribe({ seat: "w" })).toEqual({ ok: true, value: { seat: "w", isExitDetailed: false } });
});

test("a whole number of milliseconds from one second is the silence threshold", () => {
  expect(parseSubscribe({ seat: "w", silentForMs: MIN_SILENT_FOR_MS })).toEqual({
    ok: true,
    value: { seat: "w", isExitDetailed: false, silentForMs: MIN_SILENT_FOR_MS },
  });
  expect(parseSubscribe({ seat: "w", silentForMs: MAX_SILENT_FOR_MS }).ok).toBe(true);
});

test("any other silence threshold is malformed", () => {
  for (const silentForMs of MALFORMED_THRESHOLDS) {
    expect(parseSubscribe({ seat: "w", silentForMs }).ok).toBe(false);
  }
});

test("a silent event carries how long, the last output and the process evidence, and reads back as built", () => {
  const fields = {
    seat: "w",
    silentForMs: TEN_MINUTES_MS,
    lastOutputAt: LAST_OUTPUT_AT,
    processCount: PROCESS_COUNT,
    cpuDeltaTicks: 0,
  };
  const frame = buildSilenceEventFrame({ kind: "silent", ...fields });
  expect(frame).toEqual({ type: "event", event: "silent", ...fields });
  expect(readEventFrame(frame)).toEqual({ ok: true, value: { kind: "silent", ...fields } });
});

test("a silent seat that never printed, with no process sample, says so with nulls", () => {
  const frame = buildSilenceEventFrame({
    kind: "silent",
    seat: "w",
    silentForMs: MIN_SILENT_FOR_MS,
    lastOutputAt: null,
  });
  expect(readEventFrame(frame)).toEqual({
    ok: true,
    value: {
      kind: "silent",
      seat: "w",
      silentForMs: MIN_SILENT_FOR_MS,
      lastOutputAt: null,
      processCount: null,
      cpuDeltaTicks: null,
    },
  });
});

test("a resumed event carries how long the silence lasted and when output came back, and no evidence", () => {
  const fields = { seat: "w", silentForMs: RESUMED_AFTER_MS, lastOutputAt: RESUMED_AT };
  const frame = buildSilenceEventFrame({ kind: "resumed", ...fields });
  expect(frame).toEqual({ type: "event", event: "resumed", ...fields });
  expect(readEventFrame(frame)).toEqual({ ok: true, value: { kind: "resumed", ...fields } });
});

test("a silence field of the wrong type is a malformed frame, never a dropped one", () => {
  const base = {
    type: "event",
    event: "silent",
    seat: "w",
    silentForMs: MIN_SILENT_FOR_MS,
    lastOutputAt: null,
  };
  expect(readEventFrame({ ...base, silentForMs: "1s" }).ok).toBe(false);
  expect(readEventFrame({ ...base, lastOutputAt: "now" }).ok).toBe(false);
  expect(readEventFrame({ ...base, processCount: -1 }).ok).toBe(false);
  expect(readEventFrame({ ...base, cpuDeltaTicks: "0" }).ok).toBe(false);
});
