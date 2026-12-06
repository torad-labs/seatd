import { describe, expect, test } from "bun:test";
import type { SeatExit } from "./seat.types.ts";
import { classifySeatExit, type ExitClassification, exitOnThisHost } from "./seat-exit.policy.ts";
import { NO_CAP_HELD } from "./seat-scopes.memory.ts";

/** A process the host's SIGKILL ended, as a shell reports it. */
const SIGKILLED_EXIT: SeatExit = { code: 137, signal: "SIGKILL" };

interface Row {
  readonly name: string;
  readonly exit: SeatExit;
  readonly uptimeMs: number | undefined;
  readonly expected: ExitClassification;
}

// Ported from the classifier in legacy events/SeatExitTruncation.kt:64-81.
const rows: readonly Row[] = [
  {
    name: "exit 0 is natural at any age, even inside the launch window",
    exit: { code: 0, signal: undefined },
    uptimeMs: 10,
    expected: { reason: "natural", cause: undefined },
  },
  {
    name: "a nonzero exit after the launch window is natural, whatever the code",
    exit: { code: 3, signal: undefined },
    uptimeMs: 2000,
    expected: { reason: "natural", cause: undefined },
  },
  {
    name: "a nonzero exit inside the 2 s launch window is a launch failure",
    exit: { code: 217, signal: undefined },
    uptimeMs: 1999.7,
    expected: {
      reason: "spawnFailed",
      cause:
        "birth-death: nonzero exit inside the launch window (exitCode=217 uptimeMs=1999) — " +
        "scope-wrapper/provider launch-failure class",
    },
  },
  {
    name: "unknown uptime skips the launch window",
    exit: { code: 1, signal: undefined },
    uptimeMs: undefined,
    expected: { reason: "natural", cause: undefined },
  },
  {
    name: "a direct SIGKILL is a fault truncation",
    exit: { code: undefined, signal: "SIGKILL" },
    uptimeMs: 50_000,
    expected: {
      reason: "faultTruncated",
      cause:
        "sigkill: oom-kill suspected under seat memory caps; journal evidence unavailable — " +
        "failing toward fault_truncated; exitCode=none signal=SIGKILL",
    },
  },
  {
    name: "exit 137 with no signal is a masked SIGKILL, and wins over the launch window",
    exit: { code: 137, signal: undefined },
    uptimeMs: 10,
    expected: {
      reason: "faultTruncated",
      cause:
        "sigkill: oom-kill suspected under seat memory caps; journal evidence unavailable — " +
        "failing toward fault_truncated; exitCode=137 signal=none",
    },
  },
  {
    name: "any other signal is signaled",
    exit: { code: undefined, signal: "SIGTERM" },
    uptimeMs: 10,
    expected: { reason: "signaled", cause: undefined },
  },
];

describe("seat exit classification", () => {
  for (const row of rows) {
    test(`${row.name}`, () => {
      expect(classifySeatExit(row.exit, { uptimeMs: row.uptimeMs })).toEqual(row.expected);
    });
  }
});

describe("a SIGKILL where the host holds no memory cap", () => {
  test("is still a fault truncation, and its cause says no cap was held rather than suspecting one", () => {
    expect(classifySeatExit(SIGKILLED_EXIT, { uptimeMs: undefined, isMemoryCapHeld: false })).toEqual({
      reason: "faultTruncated",
      cause:
        "sigkill: no seat memory cap is held on this host; the host or another process ended it; journal evidence " +
        "unavailable — failing toward fault_truncated; exitCode=137 signal=SIGKILL",
    });
  });

  test("is told so by the host's capabilities, and only a process exit is", () => {
    const exited = exitOnThisHost({ kind: "processExited", at: 0, exit: SIGKILLED_EXIT }, NO_CAP_HELD);
    expect(exited).toEqual({ kind: "processExited", at: 0, exit: SIGKILLED_EXIT, isMemoryCapHeld: false });
    expect(exitOnThisHost({ kind: "killRequested" }, NO_CAP_HELD)).toEqual({
      kind: "killRequested",
    });
  });
});
