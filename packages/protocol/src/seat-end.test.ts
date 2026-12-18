import { describe, expect, test } from "bun:test";
import { buildErrorFrame } from "./frame-builders.ts";
import { guardFrame } from "./frame-guard.ts";
import { readResponseFrame } from "./inbound-frame.ts";
import type { JsonObject } from "./json-value.types.ts";
import { readSeatEnd, seatEndFields } from "./seat-end.ts";

const ENDED_AT_MS = 1_795_125_845_000;
const A_SIGNAL_NUMBER = 9;
const HALF_AN_EXIT_CODE = 2.5;

describe("how a refused seat ended, beside the sentence", () => {
  test("a refusal that says nothing of an end is the frame protocol 1 has always sent, byte for byte", () => {
    const frame = buildErrorFrame({ code: "UNKNOWN_SEAT", reason: "unknown seat: probe" });
    expect(JSON.stringify(frame)).toBe('{"ok":false,"error":"UNKNOWN_SEAT","reason":"unknown seat: probe"}');
    expect(JSON.stringify(buildErrorFrame({ code: "UNKNOWN_SEAT", reason: "r", ended: {} }))).toBe(
      '{"ok":false,"error":"UNKNOWN_SEAT","reason":"r"}',
    );
  });

  test("the fields the daemon knows follow the reason, and a reader gets them back", () => {
    const frame = buildErrorFrame({
      code: "UNKNOWN_SEAT",
      reason: "unknown seat: probe (exited, exit 2)",
      ended: { exitCode: 2, signal: undefined, end: "natural", endedAt: ENDED_AT_MS },
    });
    expect(JSON.stringify(frame)).toBe(
      `{"ok":false,"error":"UNKNOWN_SEAT","reason":"unknown seat: probe (exited, exit 2)","exitCode":2,"end":"natural","endedAt":${ENDED_AT_MS}}`,
    );
    const read = readResponseFrame(frame);
    expect(read).toEqual({
      ok: true,
      value: {
        ok: false,
        error: "UNKNOWN_SEAT",
        reason: "unknown seat: probe (exited, exit 2)",
        ended: { exitCode: 2, end: "natural", endedAt: ENDED_AT_MS },
      },
    });
  });

  test("a signal is named, and a seat that was killed has no exit code", () => {
    const fields = seatEndFields({ signal: "SIGTERM", end: "signaled" });
    expect(fields).toEqual({ signal: "SIGTERM", end: "signaled" });
    expect(readSeatEnd({ ok: false, error: "UNKNOWN_SEAT", reason: "r", end: "killed" })).toEqual({
      end: "killed",
    });
  });

  test("a frame from a daemon that does not send them, or sends the wrong type, reads as before", () => {
    const plain: JsonObject = { ok: false, error: "UNKNOWN_SEAT", reason: "unknown seat: probe" };
    expect(readSeatEnd(plain)).toBeUndefined();
    expect(
      readSeatEnd({ ...plain, exitCode: "2", signal: A_SIGNAL_NUMBER, end: [], endedAt: "soon" }),
    ).toBeUndefined();
    expect(readSeatEnd({ ...plain, exitCode: HALF_AN_EXIT_CODE })).toBeUndefined();
    expect(readResponseFrame({ ...plain, exitCode: "2" })).toEqual({
      ok: true,
      value: { ok: false, error: "UNKNOWN_SEAT", reason: "unknown seat: probe" },
    });
  });

  test("the frame guard passes a refusal with these fields on, as it passes any added key", () => {
    const frame = buildErrorFrame({ code: "UNKNOWN_SEAT", reason: "r", ended: { exitCode: 1 } });
    expect(guardFrame(frame).ok).toBe(true);
  });
});
