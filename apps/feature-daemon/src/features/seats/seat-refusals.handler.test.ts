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

/** signal(7) on x86-64 and arm64, in signal-number order. */
const LINUX_SIGNALS =
  "HUP INT QUIT ILL TRAP ABRT BUS FPE KILL USR1 SEGV USR2 " +
  "PIPE ALRM TERM STKFLT CHLD CONT STOP TSTP TTIN TTOU URG XCPU XFSZ VTALRM PROF WINCH IO PWR SYS";
/** The last real-time signal. Those have no name, and the launcher spells each `SIG<n>`. */
const LAST_SIGNAL = 64;

function seatNamed(raw: string): SeatName {
  const parsed = parseSeatName(raw);
  if (!parsed.ok) {
    throw new Error(`test seat name ${raw} is not canonical`);
  }
  return parsed.value;
}

test("spawn maps admission constraints to backend denial and invalid names or launches to precise spawn failures", () => {
  const ceiling = "memoryMax 2G is above this daemon's ceiling of 1G (SEATD_SEAT_MEMORY_MAX)";
  for (const [failure, code, reason] of [
    [{ kind: "capAboveCeiling", reason: ceiling }, "BACKEND_DENIED", ceiling],
    [{ kind: "shuttingDown" }, "BACKEND_DENIED", "daemon shutting down"],
    [{ kind: "capacityExhausted", detail: "full" }, "BACKEND_DENIED", "full"],
    [{ kind: "alreadyLive", seat: seatNamed("operator") }, "SPAWN_FAILED", "seat already spawned: operator"],
    [{ kind: "labelTaken", label: "episode-7" }, "SPAWN_FAILED", "episode label already in use: episode-7"],
    [{ kind: "providerUntrusted", detail: "nope" }, "SPAWN_FAILED", "nope"],
    [{ kind: "launchFailed", reason: "boom" }, "SPAWN_FAILED", "boom"],
    [
      { kind: "nameRefused", refusal: { kind: "tooLong", bytes: 300 } },
      "SPAWN_FAILED",
      "seat name is 300 bytes, longer than the 64 a seat may have",
    ],
    [
      { kind: "nameRefused", refusal: { kind: "loneSurrogate", index: 4 } },
      "SPAWN_FAILED",
      "seat name holds a lone UTF-16 surrogate at index 4, which a seat's environment cannot carry",
    ],
  ] as const) {
    expect(spawnFailureOf(failure), JSON.stringify(failure)).toEqual({ code, reason });
  }
});

describe("argument failures", () => {
  test("invalid work directories, signals and encodings are malformed", () => {
    expect(workDirFailure()).toEqual({ code: "MALFORMED", reason: "workDir must be an absolute path" });
    expect(unknownSignalFailure("SIGBOGUS")).toEqual({
      code: "MALFORMED",
      reason: "unknown signal: SIGBOGUS",
    });
    expect(writeEncodingFailure().code).toBe("MALFORMED");
  });
});

test("every signal reaches the wire as its Linux number, and anything else as zero", () => {
  const names = LINUX_SIGNALS.split(" ");
  expect(names.map((name) => signalNumberOf(`SIG${name}`))).toEqual(names.map((_, index) => index + 1));
  const numbers = Array.from({ length: LAST_SIGNAL }, (_, index) => index + 1);
  expect(numbers.map((number) => signalNumberOf(`SIG${number}`))).toEqual(numbers);
  for (const signal of ["SIGBOGUS", "SIG65", "SIG0", "SIG01", undefined]) {
    expect(signalNumberOf(signal), String(signal)).toBe(0);
  }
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
  test("an initial grid is optional but must supply both dimensions if present", () => {
    expect(initialGridOf(undefined)).toEqual({ ok: true, value: undefined });
    expect(initialGridOf({ cols: 100, rows: 30 })).toEqual({ ok: true, value: { cols: 100, rows: 30 } });
    const missing = "An initial grid needs both cols and rows.";
    for (const [raw, reason] of [
      [{ cols: 100, rows: undefined }, missing],
      [{ cols: undefined, rows: 30 }, missing],
      [{ cols: 1, rows: 24 }, "The initial grid is refused: cols is outOfRange."],
      [{ cols: 1000, rows: 500 }, "The initial grid is refused: the cell count is tooManyCells."],
    ] as const) {
      expect(initialGridOf(raw), JSON.stringify(raw)).toEqual({
        ok: false,
        error: { code: "MALFORMED", reason },
      });
    }
  });
});
