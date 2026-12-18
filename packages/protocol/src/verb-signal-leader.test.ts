import { describe, expect, test } from "bun:test";
import { helloCapabilities } from "./capabilities.ts";
import type { JsonValue } from "./json-value.types.ts";
import {
  isLeaderSignal,
  LEADER_SIGNALS,
  parseSignalLeader,
  readSignalLeaderResult,
  SIGNAL_LEADER_CAPABILITY,
} from "./verb-signal-leader.ts";
import { VERB_CAPABILITIES, verbSpecOf } from "./verbs.ts";

const VALID_REQUEST = { seat: "worker-1", signal: "SIGTERM" } as const;
const VALID_REPLY = { seat: "worker-1", signal: "SIGTERM", delivery: "sent" } as const;
const SIGNAL_NUMBER = 15;

describe("signalLeader", () => {
  test("is a seat verb behind its own capability, closed to an attach principal", () => {
    expect(verbSpecOf("signalLeader")).toMatchObject({
      targetArgument: "seat",
      capability: SIGNAL_LEADER_CAPABILITY,
      access: { attach: "never" },
    });
    expect(helloCapabilities(VERB_CAPABILITIES)).toContain(SIGNAL_LEADER_CAPABILITY);
  });

  test("offers six signals by name, and none that freezes a seat, dumps core or resizes", () => {
    expect(LEADER_SIGNALS).toEqual(["SIGTERM", "SIGINT", "SIGHUP", "SIGUSR1", "SIGUSR2", "SIGKILL"]);
    for (const left of ["SIGSTOP", "SIGTSTP", "SIGCONT", "SIGQUIT", "SIGWINCH", "TERM", "sigterm"]) {
      expect(isLeaderSignal(left)).toBe(false);
    }
  });

  test("accepts a seat and an offered name, and refuses a number or any other name", () => {
    expect(parseSignalLeader(VALID_REQUEST)).toEqual({ ok: true, value: VALID_REQUEST });
    const refused: readonly JsonValue[] = [SIGNAL_NUMBER, "15", "SIGSTOP", "", null];
    for (const signal of refused) {
      expect(parseSignalLeader({ ...VALID_REQUEST, signal }).ok).toBe(false);
    }
    expect(parseSignalLeader({ signal: "SIGTERM" }).ok).toBe(false);
    expect(parseSignalLeader(undefined).ok).toBe(false);
  });

  test("reads each delivery, and reads a newer daemon's as unknown so it is never taken for a delivery", () => {
    for (const delivery of ["sent", "gone", "refused", "unknown"] as const) {
      expect(readSignalLeaderResult({ ...VALID_REPLY, delivery })).toEqual({
        ok: true,
        value: { ...VALID_REPLY, delivery },
      });
    }
    expect(readSignalLeaderResult({ ...VALID_REPLY, delivery: "queued" })).toEqual({
      ok: true,
      value: { ...VALID_REPLY, delivery: "unknown" },
    });
    expect(readSignalLeaderResult({ seat: "worker-1", signal: "SIGTERM" }).ok).toBe(false);
  });
});
