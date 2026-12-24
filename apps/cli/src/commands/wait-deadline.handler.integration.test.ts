import { expect, test } from "bun:test";
import { EXIT_CODE } from "../cli/exit-codes.policy.ts";
import { type ManualClock, manualClock } from "./_wait-clock.ts";
import {
  matchedOf,
  runWaitAgainst,
  settledWithin,
  startWaitDaemon,
  untilBlocked,
  type WaitRig,
} from "./_wait-daemon.ts";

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
const LATE_BY_MS = 1000;

function waitForIdle(rig: WaitRig, time: ManualClock): ReturnType<typeof runWaitAgainst> {
  rig.holdStatuses();
  return runWaitAgainst(rig, { until: ["idle"], timeoutMs: GENEROUS_TIMEOUT_MS, clock: time.clock });
}

/** Answer working before waking the subscription. Hold the next status until the test decides its timing. */
async function parkSecondReply(rig: WaitRig, time: ManualClock): Promise<void> {
  await untilBlocked(rig, time, 1);
  const listening = time.nextSleep();
  rig.releaseStatuses();
  await listening;
  rig.holdStatuses();
  rig.setState("idle");
  const coalescing = time.nextSleep();
  rig.pushEvent("output");
  await coalescing;
  await time.fireNextSleep();
  await untilBlocked(rig, time, 2);
}

function failureOf(out: readonly string[]): unknown {
  return JSON.parse(out[0] ?? "{}");
}

test("a slow subscribe or status exceeds the same wait deadline and cannot leave a reusable reply", async () => {
  for (const [stage, reads] of [
    ["subscribe", 0],
    ["status", 1],
  ] as const) {
    const rig = startWaitDaemon();
    rig.setState("idle");
    rig.setReplyDelay(stage, SLOW_REPLY_MS);
    try {
      const started = performance.now();
      const { code, out, isClientOpen } = await runWaitAgainst(rig, {
        until: ["idle"],
        timeoutMs: SHORT_TIMEOUT_MS,
      });
      expect(performance.now() - started, stage).toBeLessThan(TIMED_OUT_BY_MS);
      expect(code, stage).toBe(EXIT_CODE.deliveryFailed);
      expect(failureOf(out), stage).toMatchObject({ ok: false, command: "wait", error: "WAIT_TIMEOUT" });
      expect(rig.statusReads(), stage).toBe(reads);
      expect(isClientOpen, stage).toBe(false);
    } finally {
      rig.stop();
    }
  }
});

test("a quiet subscription times out at the deadline without taking another status", async () => {
  const rig = startWaitDaemon();
  const time = manualClock();
  try {
    const waiting = waitForIdle(rig, time);
    await settledWithin(untilBlocked(rig, time, 1));
    const listening = time.nextSleep();
    rig.releaseStatuses();
    await settledWithin(listening);
    time.advance(GENEROUS_TIMEOUT_MS);
    await time.fireNextSleep();
    const result = await settledWithin(waiting);
    expect(result.code).toBe(EXIT_CODE.deliveryFailed);
    expect(failureOf(result.out)).toMatchObject({ ok: false, error: "WAIT_TIMEOUT" });
    expect(rig.statusReads()).toBe(1);
  } finally {
    rig.stop();
  }
});

test("seatd wait deadline: a later status read is held to the deadline, and its late match is not taken", async () => {
  const rig = startWaitDaemon();
  const time = manualClock();
  try {
    const waiting = waitForIdle(rig, time);
    await settledWithin(parkSecondReply(rig, time));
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

test("a status arriving within the deadline counts on the first read and on recheck", async () => {
  for (const read of [1, 2]) {
    const rig = startWaitDaemon();
    const time = manualClock();
    try {
      const waiting = waitForIdle(rig, time);
      if (read === 2) {
        await settledWithin(parkSecondReply(rig, time));
      } else {
        await settledWithin(untilBlocked(rig, time, 1));
      }
      time.advance(ON_TIME_REPLY_MS);
      rig.setState("idle", "done");
      rig.releaseStatuses();
      const { code, out } = await settledWithin(waiting);
      expect(code, `read ${read}`).toBe(EXIT_CODE.ok);
      expect(matchedOf(out), `read ${read}`).toBe("idle");
      expect(rig.statusReads(), `read ${read}`).toBe(read);
    } finally {
      rig.stop();
    }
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
