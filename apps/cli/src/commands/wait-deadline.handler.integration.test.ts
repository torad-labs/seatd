import { expect, test } from "bun:test";
import { EXIT_CODE } from "../cli/exit-codes.policy.ts";
import { manualClock } from "./_wait-clock.ts";
import { matchedOf, runWaitAgainst, settledWithin, startWaitDaemon, untilBlocked } from "./_wait-daemon.ts";

/*
 * `seatd wait --timeout` is one deadline for the whole command: the subscription and every status read are inside
 * it, a reply that comes after it is never taken, and the exchange it overtook is dropped so no later call reads
 * that reply.
 */

const SLOW_REPLY_MS = 180;
const SHORT_TIMEOUT_MS = 25;
const TIMED_OUT_BY_MS = 150;
const GENEROUS_TIMEOUT_MS = 2000;
const ON_TIME_REPLY_MS = 10;
const EVENT_DELAY_MS = 25;
const EVENT_ARRIVAL_MS = 50;
const LATE_BY_MS = 1000;

function failureOf(out: readonly string[]): unknown {
  return JSON.parse(out[0] ?? "{}");
}

test("seatd wait deadline: a status reply that comes after the deadline does not hold the wait past it", async () => {
  const rig = startWaitDaemon();
  rig.setState("idle");
  rig.setReplyDelay("status", SLOW_REPLY_MS);
  try {
    const started = performance.now();
    const { code, out } = await runWaitAgainst(rig, { until: ["idle"], timeoutMs: SHORT_TIMEOUT_MS });
    expect(performance.now() - started).toBeLessThan(TIMED_OUT_BY_MS);
    expect(code).toBe(EXIT_CODE.deliveryFailed);
    expect(failureOf(out)).toMatchObject({ ok: false, command: "wait", error: "WAIT_TIMEOUT" });
  } finally {
    rig.stop();
  }
});

test("seatd wait deadline: the subscription is inside the deadline too", async () => {
  const rig = startWaitDaemon();
  rig.setState("idle");
  rig.setReplyDelay("subscribe", SLOW_REPLY_MS);
  try {
    const started = performance.now();
    const { code, out } = await runWaitAgainst(rig, { until: ["idle"], timeoutMs: SHORT_TIMEOUT_MS });
    expect(performance.now() - started).toBeLessThan(TIMED_OUT_BY_MS);
    expect(code).toBe(EXIT_CODE.deliveryFailed);
    expect(failureOf(out)).toMatchObject({ ok: false, error: "WAIT_TIMEOUT" });
    expect(rig.statusReads()).toBe(0);
  } finally {
    rig.stop();
  }
});

test("seatd wait deadline: a later status read is held to the deadline, and its late match is not taken", async () => {
  const rig = startWaitDaemon();
  const time = manualClock();
  try {
    const waiting = runWaitAgainst(rig, {
      until: ["idle"],
      timeoutMs: SHORT_TIMEOUT_MS,
      clock: time.clock,
    });
    await untilBlocked(rig, time, 1);
    rig.holdStatuses();
    rig.setState("idle");
    rig.pushEvent("output");
    await Bun.sleep(EVENT_ARRIVAL_MS);
    // The burst window ends, and the status read it earns goes out and is parked; then the deadline ends the read.
    await time.fireNextSleep();
    await time.fireNextSleep();
    const result = await settledWithin(waiting);
    rig.releaseStatuses();
    expect(rig.statusReads()).toBe(2);
    expect(result.code).toBe(EXIT_CODE.deliveryFailed);
    expect(failureOf(result.out)).toMatchObject({ ok: false, error: "WAIT_TIMEOUT" });
  } finally {
    rig.stop();
  }
});

test("seatd wait deadline: a reply that is read after the deadline has passed is not taken as a match", async () => {
  const rig = startWaitDaemon();
  const time = manualClock();
  rig.setState("idle");
  rig.holdStatuses();
  try {
    const waiting = runWaitAgainst(rig, {
      until: ["idle"],
      timeoutMs: SHORT_TIMEOUT_MS,
      clock: time.clock,
    });
    while (rig.statusReads() < 1 || time.sleeping() < 1) {
      await Bun.sleep(1);
    }
    // The process was not scheduled while the deadline passed, so no timer has fired when the reply is read.
    time.advance(LATE_BY_MS);
    rig.releaseStatuses();
    const result = await settledWithin(waiting);
    expect(result.code).toBe(EXIT_CODE.deliveryFailed);
    expect(failureOf(result.out)).toMatchObject({ ok: false, error: "WAIT_TIMEOUT" });
  } finally {
    rig.stop();
  }
});

test("seatd wait deadline: the exchange the deadline overtook is abandoned, so its late reply has no one to be read by", async () => {
  const rig = startWaitDaemon();
  rig.setState("idle");
  rig.setReplyDelay("status", SLOW_REPLY_MS);
  try {
    const result = await runWaitAgainst(rig, { until: ["idle"], timeoutMs: SHORT_TIMEOUT_MS });
    expect(result.code).toBe(EXIT_CODE.deliveryFailed);
    expect(result.isClientOpen).toBe(false);
  } finally {
    rig.stop();
  }
});

test("seatd wait deadline: a status that answers in time is still taken, on the first read and on a later one", async () => {
  const rig = startWaitDaemon();
  rig.setReplyDelay("status", ON_TIME_REPLY_MS);
  try {
    setTimeout(() => {
      rig.setState("idle", "done");
      rig.pushEvent("output");
    }, EVENT_DELAY_MS);
    const { code, out } = await runWaitAgainst(rig, { until: ["idle"], timeoutMs: GENEROUS_TIMEOUT_MS });
    expect(code).toBe(EXIT_CODE.ok);
    expect(matchedOf(out)).toBe("idle");
    expect(rig.statusReads()).toBe(2);
  } finally {
    rig.stop();
  }
});

test("seatd wait deadline: a wait with no timeout is not bounded by any deadline", async () => {
  const rig = startWaitDaemon();
  rig.setState("idle");
  rig.setReplyDelay("status", SLOW_REPLY_MS);
  try {
    const { code, out } = await runWaitAgainst(rig, { until: ["idle"], timeoutMs: undefined });
    expect(code).toBe(EXIT_CODE.ok);
    expect(matchedOf(out)).toBe("idle");
  } finally {
    rig.stop();
  }
});
