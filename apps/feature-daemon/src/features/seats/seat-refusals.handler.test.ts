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
  test("every Linux signal name, including crashes outside the verb's allowlist, has its wire number", () => {
    // signal(7) on x86-64 and arm64, in signal-number order.
    const names = [
      "HUP",
      "INT",
      "QUIT",
      "ILL",
      "TRAP",
      "ABRT",
      "BUS",
      "FPE",
      "KILL",
      "USR1",
      "SEGV",
      "USR2",
      "PIPE",
      "ALRM",
      "TERM",
      "STKFLT",
      "CHLD",
      "CONT",
      "STOP",
      "TSTP",
      "TTIN",
      "TTOU",
      "URG",
      "XCPU",
      "XFSZ",
      "VTALRM",
      "PROF",
      "WINCH",
      "IO",
      "PWR",
      "SYS",
    ];
    expect(names.map((name) => signalNumberOf(`SIG${name}`))).toEqual(names.map((_, index) => index + 1));
  });

  test("only canonical numbers 1 through 64 reach the wire; unknown and absent signals are zero", () => {
    const numbers = Array.from({ length: 64 }, (_, index) => index + 1);
    expect(numbers.map((number) => signalNumberOf(`SIG${number}`))).toEqual(numbers);
    expect(signalNumberOf("SIGBOGUS")).toBe(0);
    expect(signalNumberOf("SIG65")).toBe(0);
    expect(signalNumberOf("SIG0")).toBe(0);
    expect(signalNumberOf("SIG01")).toBe(0);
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
