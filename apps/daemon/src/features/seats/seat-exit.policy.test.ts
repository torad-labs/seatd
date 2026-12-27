import { describe, expect, test } from "bun:test";
import type { SeatExit } from "./seat.types.ts";
import { classifySeatExit, exitOnThisHost } from "./seat-exit.policy.ts";
import { NO_CAP_HELD } from "./seat-scopes.memory.ts";

/** A process the host's SIGKILL ended, as a shell reports it. */
const SIGKILLED_EXIT: SeatExit = { code: 137, signal: "SIGKILL" };

// Ported from the classifier in legacy events/SeatExitTruncation.kt:64-81.
describe("seat exit classification", () => {
  test("a nonzero exit needs a known uptime strictly under two seconds to count as a failed launch", () => {
    const failed = { code: 217, signal: undefined };
    const natural = { reason: "natural", cause: undefined } as const;
    expect(classifySeatExit({ code: 1, signal: undefined }, { uptimeMs: undefined })).toEqual(natural);
    expect(classifySeatExit({ code: 3, signal: undefined }, { uptimeMs: 2000 })).toEqual(natural);
    expect(classifySeatExit(failed, { uptimeMs: 2000 })).toEqual(natural);
    expect(classifySeatExit({ code: 0, signal: undefined }, { uptimeMs: 1999.7 })).toEqual(natural);
    expect(classifySeatExit(failed, { uptimeMs: 1999.7 })).toEqual({
      reason: "spawnFailed",
      cause:
        "birth-death: nonzero exit inside the launch window (exitCode=217 uptimeMs=1999) — " +
        "scope-wrapper/provider launch-failure class",
    });
  });

  test("a direct SIGKILL is a fault truncation even without an exit code", () => {
    expect(classifySeatExit({ code: undefined, signal: "SIGKILL" }, { uptimeMs: 50_000 })).toEqual({
      reason: "faultTruncated",
      cause:
        "sigkill: oom-kill suspected under seat memory caps; journal evidence unavailable — " +
        "failing toward fault_truncated; exitCode=none signal=SIGKILL",
    });
  });

  test("exit 137 without a signal masks SIGKILL, overriding the launch window", () => {
    expect(classifySeatExit({ code: 137, signal: undefined }, { uptimeMs: 10 })).toEqual({
      reason: "faultTruncated",
      cause:
        "sigkill: oom-kill suspected under seat memory caps; journal evidence unavailable — " +
        "failing toward fault_truncated; exitCode=137 signal=none",
    });
    for (const code of [undefined, SIGKILLED_EXIT.code]) {
      expect(classifySeatExit({ code, signal: "SIGTERM" }, { uptimeMs: 10 })).toEqual({
        reason: "signaled",
        cause: undefined,
      });
    }
  });
});

test("only a process exit carries the host's memory-cap evidence into SIGKILL classification", () => {
  const exited = exitOnThisHost({ kind: "processExited", at: 0, exit: SIGKILLED_EXIT }, NO_CAP_HELD);
  expect(exited).toEqual({ kind: "processExited", at: 0, exit: SIGKILLED_EXIT, isMemoryCapHeld: false });
  if (exited.kind !== "processExited") {
    throw new Error("expected a process exit");
  }
  expect(
    classifySeatExit(exited.exit, { uptimeMs: undefined, isMemoryCapHeld: exited.isMemoryCapHeld }),
  ).toEqual({
    reason: "faultTruncated",
    cause:
      "sigkill: no seat memory cap is held on this host; the host or another process ended it; journal evidence " +
      "unavailable — failing toward fault_truncated; exitCode=137 signal=SIGKILL",
  });
  expect(exitOnThisHost({ kind: "killRequested" }, NO_CAP_HELD)).toEqual({
    kind: "killRequested",
  });
});
