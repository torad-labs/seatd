import { expect, test } from "bun:test";
import { readEventFrame } from "./inbound-event-frame.ts";
import type { JsonValue } from "./json-value.types.ts";
import { buildSilenceEventFrame, MAX_SILENT_FOR_MS, MIN_SILENT_FOR_MS } from "./seat-silence.ts";
import { parseSubscribe } from "./verbs-streams.ts";

/** Ten minutes of silence, in milliseconds. */
const TEN_MINUTES_MS = 600_000;
/** A wall-clock time in milliseconds since the epoch. */
const LAST_OUTPUT_AT = 1_700_000_000_000;
const PROCESS_COUNT = 3;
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

test("only a whole threshold of at least one second opts a subscription into silence events", () => {
  expect(parseSubscribe({ seat: "w" })).toEqual({ ok: true, value: { seat: "w", isExitDetailed: false } });

  expect(parseSubscribe({ seat: "w", silentForMs: MIN_SILENT_FOR_MS })).toEqual({
    ok: true,
    value: { seat: "w", isExitDetailed: false, silentForMs: MIN_SILENT_FOR_MS },
  });
  expect(parseSubscribe({ seat: "w", silentForMs: MAX_SILENT_FOR_MS }).ok).toBe(true);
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

  // A seat that never printed, on a host that gave no sample of its processes.
  const unseen = { seat: "w", silentForMs: MIN_SILENT_FOR_MS, lastOutputAt: null };
  const unsampled = { ...unseen, processCount: null, cpuDeltaTicks: null };
  const bare = buildSilenceEventFrame({ kind: "silent", ...unseen });
  expect(bare).toEqual({ type: "event", event: "silent", ...unsampled });
  expect(readEventFrame(bare)).toEqual({ ok: true, value: { kind: "silent", ...unsampled } });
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
