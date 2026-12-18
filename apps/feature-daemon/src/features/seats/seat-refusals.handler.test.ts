import { describe, expect, test } from "bun:test";
import { parseSeatName, type SeatName } from "#kernel/seat-name.ts";
import {
  initialGridOf,
  inputRefusedFailure,
  spawnFailureOf,
  unknownSignalFailure,
  workDirFailure,
  writeEncodingFailure,
} from "./seat-refusals.handler.ts";
import { signalNumberOf } from "./seat-signal.policy.ts";

/** The numbers Linux gives the signals these rows read (`signal(7)`). */
const LINUX_NUMBER = {
  hangup: 1,
  illegalInstruction: 4,
  abort: 6,
  busError: 7,
  floatingPoint: 8,
  kill: 9,
  segmentationFault: 11,
  brokenPipe: 13,
  terminate: 15,
  badSystemCall: 31,
};

/** The first and the last real-time signal: they have no name, and the launcher spells them `SIG<n>`. */
const FIRST_REAL_TIME_NUMBER = 34;
const LAST_REAL_TIME_NUMBER = 64;

function seatNamed(raw: string): SeatName {
  const parsed = parseSeatName(raw);
  if (!parsed.ok) {
    throw new Error(`test seat name ${raw} is not canonical`);
  }
  return parsed.value;
}

describe("spawn failures", () => {
  test("a shutdown spawn is a backend refusal", () => {
    expect(spawnFailureOf({ kind: "shuttingDown" })).toEqual({
      code: "BACKEND_DENIED",
      reason: "daemon shutting down",
    });
  });
  test("a duplicate spawn names the seat", () => {
    expect(spawnFailureOf({ kind: "alreadyLive", seat: seatNamed("operator") })).toEqual({
      code: "SPAWN_FAILED",
      reason: "seat already spawned: operator",
    });
  });
  test("a taken label names the label", () => {
    expect(spawnFailureOf({ kind: "labelTaken", label: "episode-7" })).toEqual({
      code: "SPAWN_FAILED",
      reason: "episode label already in use: episode-7",
    });
  });
  test("an exhausted capacity carries the detail", () => {
    expect(spawnFailureOf({ kind: "capacityExhausted", detail: "full" })).toEqual({
      code: "BACKEND_DENIED",
      reason: "full",
    });
  });
  test("a cap above the daemon's ceiling is denied with the reason that names the ceiling", () => {
    const reason = "memoryMax 2G is above this daemon's ceiling of 1G (SEATD_SEAT_MEMORY_MAX)";
    expect(spawnFailureOf({ kind: "capAboveCeiling", reason })).toEqual({ code: "BACKEND_DENIED", reason });
  });
  test("an untrusted provider carries the detail", () => {
    expect(spawnFailureOf({ kind: "providerUntrusted", detail: "nope" })).toEqual({
      code: "SPAWN_FAILED",
      reason: "nope",
    });
  });
  test("a failed launch carries the reason", () => {
    expect(spawnFailureOf({ kind: "launchFailed", reason: "boom" })).toEqual({
      code: "SPAWN_FAILED",
      reason: "boom",
    });
  });
  test("a name past the bound is a failed spawn that counts its bytes rather than echoing it", () => {
    expect(spawnFailureOf({ kind: "nameRefused", refusal: { kind: "tooLong", bytes: 300 } })).toEqual({
      code: "SPAWN_FAILED",
      reason: "seat name is 300 bytes, longer than the 64 a seat may have",
    });
  });
  test("a name holding a lone surrogate is a failed spawn that places it rather than echoing the name", () => {
    expect(spawnFailureOf({ kind: "nameRefused", refusal: { kind: "loneSurrogate", index: 4 } })).toEqual({
      code: "SPAWN_FAILED",
      reason: "seat name holds a lone UTF-16 surrogate at index 4, which a seat's environment cannot carry",
    });
  });
});

describe("argument failures", () => {
  test("a relative workDir is malformed", () => {
    expect(workDirFailure().code).toBe("MALFORMED");
  });
  test("an unknown signal names itself", () => {
    expect(unknownSignalFailure("SIGBOGUS")).toEqual({
      code: "MALFORMED",
      reason: "unknown signal: SIGBOGUS",
    });
  });
  test("bad base64 is malformed", () => {
    expect(writeEncodingFailure().code).toBe("MALFORMED");
  });
});

describe("wire encodings", () => {
  test("signals map to their Linux numbers", () => {
    expect(signalNumberOf("SIGKILL")).toBe(LINUX_NUMBER.kill);
    expect(signalNumberOf("SIGTERM")).toBe(LINUX_NUMBER.terminate);
    expect(signalNumberOf("SIGHUP")).toBe(LINUX_NUMBER.hangup);
  });
  test("a crash signal the signal verb never sends keeps its number", () => {
    expect(signalNumberOf("SIGSEGV")).toBe(LINUX_NUMBER.segmentationFault);
    expect(signalNumberOf("SIGABRT")).toBe(LINUX_NUMBER.abort);
    expect(signalNumberOf("SIGBUS")).toBe(LINUX_NUMBER.busError);
    expect(signalNumberOf("SIGILL")).toBe(LINUX_NUMBER.illegalInstruction);
    expect(signalNumberOf("SIGFPE")).toBe(LINUX_NUMBER.floatingPoint);
    expect(signalNumberOf("SIGPIPE")).toBe(LINUX_NUMBER.brokenPipe);
    expect(signalNumberOf("SIGSYS")).toBe(LINUX_NUMBER.badSystemCall);
  });
  test("a signal the launcher could only number keeps that number", () => {
    expect(signalNumberOf("SIG34")).toBe(FIRST_REAL_TIME_NUMBER);
    expect(signalNumberOf("SIG64")).toBe(LAST_REAL_TIME_NUMBER);
  });
  test("no signal, or a name no Linux signal has, is zero", () => {
    expect(signalNumberOf("SIGBOGUS")).toBe(0);
    expect(signalNumberOf("SIG65")).toBe(0);
    expect(signalNumberOf("SIG0")).toBe(0);
    expect(signalNumberOf(undefined)).toBe(0);
  });
});

describe("input the terminal did not take", () => {
  test("each reason is a refusal that says nothing was sent, never an unknown seat", () => {
    const seat = seatNamed("eli-1");

    expect(inputRefusedFailure(seat, "holderUnreachable")).toEqual({
      code: "BACKEND_DENIED",
      reason: "input to eli-1 was not sent: the terminal holder is unreachable",
    });
    expect(inputRefusedFailure(seat, "holderBacklogged").code).toBe("BACKEND_DENIED");
    expect(inputRefusedFailure(seat, "holderDetached").code).toBe("BACKEND_DENIED");
    expect(inputRefusedFailure(seat, "terminalClosed").code).toBe("BACKEND_DENIED");
    expect(inputRefusedFailure(seat, "tooLarge").code).toBe("MALFORMED");
    for (const reason of [
      "holderUnreachable",
      "holderBacklogged",
      "holderDetached",
      "terminalClosed",
      "tooLarge",
    ] as const) {
      expect(inputRefusedFailure(seat, reason).reason).toContain("was not sent");
    }
  });
});

describe("the grid a spawn asks to be born at", () => {
  test("none asked leaves the seat to the canonical grid", () => {
    expect(initialGridOf(undefined)).toEqual({ ok: true, value: undefined });
  });

  test("both axes, whole and in range, are the grid asked", () => {
    expect(initialGridOf({ cols: 100, rows: 30 })).toEqual({ ok: true, value: { cols: 100, rows: 30 } });
  });

  test("one axis without the other is refused, whichever it is", () => {
    for (const raw of [
      { cols: 100, rows: undefined },
      { cols: undefined, rows: 30 },
    ]) {
      expect(initialGridOf(raw)).toEqual({
        ok: false,
        error: { code: "MALFORMED", reason: "An initial grid needs both cols and rows." },
      });
    }
  });

  test("an axis the grid validator refuses is refused naming the axis and why", () => {
    expect(initialGridOf({ cols: 1, rows: 24 })).toEqual({
      ok: false,
      error: { code: "MALFORMED", reason: "The initial grid is refused: cols is outOfRange." },
    });
  });

  test("a grid of more cells than a screen may cost is refused naming the cell count", () => {
    expect(initialGridOf({ cols: 1000, rows: 500 })).toEqual({
      ok: false,
      error: { code: "MALFORMED", reason: "The initial grid is refused: the cell count is tooManyCells." },
    });
  });
});
