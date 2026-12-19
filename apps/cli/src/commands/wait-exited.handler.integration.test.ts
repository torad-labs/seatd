import { expect, test } from "bun:test";
import { EXIT_CODE } from "../cli/exit-codes.policy.ts";
import { HANG_GUARD_MS, runWaitAgainst, settledWithin, startWaitDaemon } from "./_wait-daemon.ts";

/*
 * `seatd wait` on seats that already exited or were reaped before its `status` read: tombstones return full status,
 * reaped seats return `status: null` with recorded `ended` fields, and unknown seats / live pipe seats / `--until`
 * without `dead` keep exiting 3 with `UNKNOWN_SEAT`.
 */

const ENDED_AT_MS = 1_795_125_845_000;
const EXIT_STATUS_TWO = 2;
const SLOW_REPLY_MS = 180;
const TIMEOUT_TEST_MS = 35;

test("returns matched dead with full status when subscribe refuses a tombstone seat", async () => {
  const rig = startWaitDaemon();
  rig.setState("dead");
  rig.setSubscribeRefusal({
    error: "UNKNOWN_SEAT",
    reason: "no screen for seat: worker (exited 1s ago, exit 0)",
    ended: { exitCode: 0, end: "natural", endedAt: ENDED_AT_MS },
  });
  try {
    const { code, out } = await runWaitAgainst(rig, { until: ["dead"], timeoutMs: HANG_GUARD_MS });
    expect(code).toBe(EXIT_CODE.ok);
    expect(JSON.parse(out[0] ?? "{}")).toMatchObject({
      ok: true,
      command: "wait",
      result: {
        seat: "worker",
        matched: "dead",
        status: { seat: "worker", process: { hasExited: true, exitCode: 0, signal: null } },
      },
    });
  } finally {
    rig.stop();
  }
});

test("returns matched dead with status null and recorded exit fields when a seat was reaped", async () => {
  const rig = startWaitDaemon();
  const refusal = {
    error: "UNKNOWN_SEAT",
    reason: "unknown seat: worker (exited 1s ago, exit 2)",
    ended: { exitCode: EXIT_STATUS_TWO, end: "natural", endedAt: ENDED_AT_MS },
  };
  rig.setSubscribeRefusal(refusal);
  rig.setStatusRefusal(refusal);
  try {
    const json = await runWaitAgainst(rig, { until: ["dead"], timeoutMs: HANG_GUARD_MS });
    expect(json.code).toBe(EXIT_CODE.ok);
    expect(JSON.parse(json.out[0] ?? "{}")).toEqual({
      ok: true,
      command: "wait",
      result: {
        seat: "worker",
        matched: "dead",
        status: null,
        exitCode: EXIT_STATUS_TWO,
        end: "natural",
        endedAt: ENDED_AT_MS,
      },
    });
    const human = await runWaitAgainst(rig, { until: ["dead"], timeoutMs: HANG_GUARD_MS, isJson: false });
    expect(human.code).toBe(EXIT_CODE.ok);
    expect(human.out.join("\n")).toContain("worker reached dead");
    expect(human.out.join("\n")).toContain("exit 2");
  } finally {
    rig.stop();
  }
});

test("returns matched dead with ended fields when a subscribed seat is reaped before its status read", async () => {
  const rig = startWaitDaemon();
  try {
    const waiting = runWaitAgainst(rig, { until: ["dead"], timeoutMs: undefined });
    while (rig.statusReads() < 1) {
      await Bun.sleep(1);
    }
    rig.setStatusRefusal({
      error: "UNKNOWN_SEAT",
      reason: "unknown seat: worker (exited 0s ago, killed)",
      ended: { end: "killed", endedAt: ENDED_AT_MS },
    });
    rig.pushEvent("exit");
    const result = await settledWithin(waiting);
    expect(result.code).toBe(EXIT_CODE.ok);
    expect(JSON.parse(result.out[0] ?? "{}")).toEqual({
      ok: true,
      command: "wait",
      result: { seat: "worker", matched: "dead", status: null, end: "killed", endedAt: ENDED_AT_MS },
    });
  } finally {
    rig.stop();
  }
});

test("still exits 3 with UNKNOWN_SEAT for a seat that never ran", async () => {
  const rig = startWaitDaemon();
  const ghost = { error: "UNKNOWN_SEAT", reason: "unknown seat: worker" };
  rig.setSubscribeRefusal(ghost);
  rig.setStatusRefusal(ghost);
  try {
    const neverRan = await runWaitAgainst(rig, { until: ["dead"], timeoutMs: HANG_GUARD_MS });
    expect(neverRan.code).toBe(EXIT_CODE.unknown);
    expect(JSON.parse(neverRan.out[0] ?? "{}")).toMatchObject({ ok: false, error: "UNKNOWN_SEAT" });
  } finally {
    rig.stop();
  }
});

test("still exits 3 with the subscribe refusal for a live pipe seat", async () => {
  const rig = startWaitDaemon();
  const livePipe = {
    error: "UNKNOWN_SEAT",
    reason: "no screen for seat: worker (pipe seat is live and has no terminal screen; use status)",
  };
  rig.setState("working");
  rig.setSubscribeRefusal(livePipe);
  try {
    const pipe = await runWaitAgainst(rig, { until: ["dead"], timeoutMs: HANG_GUARD_MS });
    expect(pipe.code).toBe(EXIT_CODE.unknown);
    expect(JSON.parse(pipe.out[0] ?? "{}")).toMatchObject({
      ok: false,
      error: "UNKNOWN_SEAT",
      reason: livePipe.reason,
    });
  } finally {
    rig.stop();
  }
});

test("still exits 3 without reading status when dead is not requested", async () => {
  const rig = startWaitDaemon();
  rig.setState("dead");
  rig.setSubscribeRefusal({
    error: "UNKNOWN_SEAT",
    reason: "no screen for seat: worker (exited 1s ago, exit 0)",
    ended: { exitCode: 0, end: "natural", endedAt: ENDED_AT_MS },
  });
  try {
    const wantIdle = await runWaitAgainst(rig, { until: ["idle"], timeoutMs: HANG_GUARD_MS });
    expect(wantIdle.code).toBe(EXIT_CODE.unknown);
    expect(rig.statusReads()).toBe(0);
  } finally {
    rig.stop();
  }
});

test("bounds the fallback status read after UNKNOWN_SEAT by the wait deadline", async () => {
  const rig = startWaitDaemon();
  rig.setState("dead");
  rig.setSubscribeRefusal({ error: "UNKNOWN_SEAT", reason: "no screen for seat: worker" });
  rig.setReplyDelay("status", SLOW_REPLY_MS);
  try {
    const result = await runWaitAgainst(rig, { until: ["dead"], timeoutMs: TIMEOUT_TEST_MS });
    expect(result.code).toBe(EXIT_CODE.deliveryFailed);
    expect(JSON.parse(result.out[0] ?? "{}")).toMatchObject({ ok: false, error: "WAIT_TIMEOUT" });
    expect(result.isClientOpen).toBe(false);
  } finally {
    rig.stop();
  }
});

test("exits 3 on interruption-only ended stamps without exit code or signal during daemon handover", async () => {
  for (const end of ["faultTruncated", "daemonShutdown"] as const) {
    const rig = startWaitDaemon();
    const interruption = {
      error: "UNKNOWN_SEAT",
      reason: `unknown seat: worker (${end})`,
      ended: { end, endedAt: ENDED_AT_MS },
    };
    rig.setSubscribeRefusal(interruption);
    rig.setStatusRefusal(interruption);
    try {
      const result = await runWaitAgainst(rig, { until: ["dead"], timeoutMs: HANG_GUARD_MS });
      expect(result.code).toBe(EXIT_CODE.unknown);
      expect(JSON.parse(result.out[0] ?? "{}")).toMatchObject({ ok: false, error: "UNKNOWN_SEAT" });
    } finally {
      rig.stop();
    }
  }
});

test("exits 3 mid-wait when a subscribed seat's status reports an interruption-only ended stamp", async () => {
  const rig = startWaitDaemon();
  try {
    const waiting = runWaitAgainst(rig, { until: ["dead"], timeoutMs: undefined });
    while (rig.statusReads() < 1) {
      await Bun.sleep(1);
    }
    rig.setStatusRefusal({
      error: "UNKNOWN_SEAT",
      reason: "unknown seat: worker (faultTruncated)",
      ended: { end: "faultTruncated", endedAt: ENDED_AT_MS },
    });
    rig.pushEvent("exit");
    const result = await settledWithin(waiting);
    expect(result.code).toBe(EXIT_CODE.unknown);
    expect(JSON.parse(result.out[0] ?? "{}")).toMatchObject({ ok: false, error: "UNKNOWN_SEAT" });
  } finally {
    rig.stop();
  }
});
