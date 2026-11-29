import { describe, expect, test } from "bun:test";
import { helloCapabilities } from "./capabilities.ts";
import {
  MAX_PROC_START_LENGTH,
  parseSeatProcessCheck,
  readSeatProcessCheckResult,
  SEAT_PROCESS_CHECK_CAPABILITY,
} from "./verb-seat-process-check.ts";
import { VERB_CAPABILITIES, verbSpecOf } from "./verbs.ts";

const FRACTIONAL_PID = 1.5;
const VALID_REQUEST = { seat: "bridge-a", pid: 4242, procStart: "123456789" };
const VALID_REPLY = {
  seat: "bridge-a",
  pid: 4242,
  procStart: "123456789",
  state: "owned",
  isForeground: true,
} as const;

describe("seatProcessCheck", () => {
  test("is an ordinary seat query behind its own capability", () => {
    expect(verbSpecOf("seatProcessCheck")).toMatchObject({
      verbClass: "ordinary",
      targetArgument: "seat",
      capability: SEAT_PROCESS_CHECK_CAPABILITY,
    });
    expect(helloCapabilities(VERB_CAPABILITIES)).toContain(SEAT_PROCESS_CHECK_CAPABILITY);
  });

  test("accepts only a positive safe pid and a bounded positive Linux start-ticks string", () => {
    expect(parseSeatProcessCheck(VALID_REQUEST)).toEqual({ ok: true, value: VALID_REQUEST });
    for (const pid of [0, -1, FRACTIONAL_PID, Number.MAX_SAFE_INTEGER + 1, "4242", null]) {
      expect(parseSeatProcessCheck({ ...VALID_REQUEST, pid }).ok).toBe(false);
    }
    for (const procStart of [
      "",
      "0",
      "-1",
      "01",
      "1.5",
      "ticks",
      "1".repeat(MAX_PROC_START_LENGTH + 1),
      null,
    ]) {
      expect(parseSeatProcessCheck({ ...VALID_REQUEST, procStart }).ok).toBe(false);
    }
  });

  test("reads every result field and maps a future verdict to fail-closed unknown", () => {
    expect(readSeatProcessCheckResult(VALID_REPLY)).toEqual({ ok: true, value: VALID_REPLY });
    expect(readSeatProcessCheckResult({ ...VALID_REPLY, state: "future" })).toEqual({
      ok: true,
      value: { ...VALID_REPLY, state: "unknown" as const },
    });
    expect(readSeatProcessCheckResult({ ...VALID_REPLY, isForeground: null })).toEqual({
      ok: true,
      value: { ...VALID_REPLY, isForeground: undefined },
    });
    for (const key of Object.keys(VALID_REPLY)) {
      expect(
        readSeatProcessCheckResult(
          Object.fromEntries(Object.entries(VALID_REPLY).filter(([name]) => name !== key)),
        ).ok,
      ).toBe(false);
    }
  });
});
