import { describe, expect, test } from "bun:test";
import { EXIT_CODE } from "../cli/exit-codes.policy.ts";
import { manualClock } from "./_wait-clock.ts";
import {
  HANG_GUARD_MS,
  matchedOf,
  runWaitAgainst,
  settledWithin,
  startWaitDaemon,
  untilBlocked,
  type WaitRig,
} from "./_wait-daemon.ts";

const EVENT_DELAY_MS = 25;
const TIMEOUT_TEST_MS = 35;
const QUIET_RECHECKS = 3;
const BURST_EVENTS = 200;
const BURST_ARRIVAL_MS = 50;

/** Until the daemon has received a status read, for a wait that may hold no timer. */
async function untilRead(rig: WaitRig): Promise<void> {
  while (rig.statusReads() === 0) {
    await Bun.sleep(1);
  }
}

describe("seatd wait event-driven blocking", () => {
  test("wakes on a seat event and returns the newly matched state and assistant reply", async () => {
    const rig = startWaitDaemon();
    try {
      const waitingPromise = runWaitAgainst(rig, { until: ["waiting", "idle"], timeoutMs: 2000 });
      setTimeout(() => {
        rig.setState("waiting", "Ready for approval on migration");
        rig.pushEvent("screen-hash-change");
      }, EVENT_DELAY_MS);
      const { code, out } = await waitingPromise;
      expect(code).toBe(EXIT_CODE.ok);
      expect(JSON.parse(out[0] ?? "{}")).toMatchObject({
        ok: true,
        command: "wait",
        result: {
          seat: "worker",
          matched: "waiting",
          status: { lastAssistant: { text: "Ready for approval on migration" } },
        },
      });
    } finally {
      rig.stop();
    }
  });

  test("returns exit code 5 with WAIT_TIMEOUT when timeout elapses while still working", async () => {
    const rig = startWaitDaemon();
    try {
      const { code, out } = await runWaitAgainst(rig, { until: ["idle"], timeoutMs: TIMEOUT_TEST_MS });
      expect(code).toBe(EXIT_CODE.deliveryFailed);
      expect(JSON.parse(out[0] ?? "{}")).toMatchObject({ ok: false, command: "wait", error: "WAIT_TIMEOUT" });
    } finally {
      rig.stop();
    }
  });
});

test("a stream ending between status reads reports the client's failure reason", async () => {
  const rig = startWaitDaemon();
  const time = manualClock();
  const waiting = runWaitAgainst(rig, { until: ["idle"], timeoutMs: undefined, clock: time.clock });
  try {
    await settledWithin(untilBlocked(rig, time, 1));
  } finally {
    rig.stop();
  }
  const result = await settledWithin(waiting);
  expect(result.code).toBe(EXIT_CODE.refused);
  expect(result.out.join(" ")).toContain("the daemon closed the connection");
});

test("a daemon offering activity wakes needs no periodic status reads", async () => {
  const rig = startWaitDaemon(undefined, true);
  const time = manualClock();
  try {
    rig.holdStatuses();
    const waiting = runWaitAgainst(rig, { until: ["idle"], timeoutMs: undefined, clock: time.clock });
    await untilRead(rig);
    // Sent ahead of the first status reply, so the wait finds it as soon as it turns to the stream.
    rig.pushEvent("activity");
    rig.releaseStatuses();
    rig.setState("idle");
    // The burst window the event opens.
    await time.fireNextSleep();
    expect(matchedOf((await settledWithin(waiting)).out)).toBe("idle");
    expect(rig.statusReads()).toBe(2);
    // That window was the only sleep: none was for a periodic status read.
    expect(time.started()).toBe(1);
  } finally {
    rig.stop();
  }
});
describe("seatd wait wakeups", () => {
  test("after quiet rechecks, the seat's exit still wakes the wait at once", async () => {
    const rig = startWaitDaemon();
    const time = manualClock();
    try {
      const waiting = runWaitAgainst(rig, {
        until: ["idle", "dead"],
        timeoutMs: undefined,
        clock: time.clock,
      });
      for (let tick = 1; tick <= QUIET_RECHECKS; tick += 1) {
        await untilBlocked(rig, time, tick);
        await time.fireNextSleep();
      }
      await untilBlocked(rig, time, QUIET_RECHECKS + 1);
      rig.setState("dead");
      rig.pushEvent("exit");
      // No sleep is fired from here on: only the exit event can wake the wait.
      const result = await settledWithin(waiting);
      expect(result.code).toBe(EXIT_CODE.ok);
      expect(matchedOf(result.out)).toBe("dead");
    } finally {
      rig.stop();
    }
  });

  test("a state that changes with no event, as a pipe seat's does, is found by the periodic recheck", async () => {
    const rig = startWaitDaemon();
    const time = manualClock();
    rig.setState("idle");
    try {
      const waiting = runWaitAgainst(rig, { until: ["working"], timeoutMs: undefined, clock: time.clock });
      await untilBlocked(rig, time, 1);
      rig.setState("working");
      await time.fireNextSleep();
      const result = await settledWithin(waiting);
      expect(matchedOf(result.out)).toBe("working");
    } finally {
      rig.stop();
    }
  });

  test("a burst of output earns one status read, not one per chunk", async () => {
    const rig = startWaitDaemon();
    const time = manualClock();
    try {
      const waiting = runWaitAgainst(rig, { until: ["idle"], timeoutMs: undefined, clock: time.clock });
      await untilBlocked(rig, time, 1);
      for (let index = 0; index < BURST_EVENTS; index += 1) {
        rig.pushEvent("output");
      }
      await Bun.sleep(BURST_ARRIVAL_MS);
      expect(rig.statusReads()).toBe(1);
      rig.setState("idle");
      await time.fireNextSleep();
      const result = await settledWithin(waiting);
      expect(matchedOf(result.out)).toBe("idle");
      expect(rig.statusReads()).toBe(2);
    } finally {
      rig.stop();
    }
  });
});

describe("seatd wait on a seat the daemon assessed as unknown", () => {
  /* Protocol 1 reports an unknown assessment as working, so the legacy word alone would match `--until working`. */
  test("does not match working while the evidence is unknown, and times out", async () => {
    const rig = startWaitDaemon();
    rig.setState("working");
    rig.setEvidence("unknown");
    try {
      const { code, out } = await runWaitAgainst(rig, { until: ["working"], timeoutMs: TIMEOUT_TEST_MS });
      expect(code).toBe(EXIT_CODE.deliveryFailed);
      expect(JSON.parse(out[0] ?? "{}")).toMatchObject({ ok: false, command: "wait", error: "WAIT_TIMEOUT" });
    } finally {
      rig.stop();
    }
  });

  test("matches working once the evidence says working", async () => {
    const rig = startWaitDaemon();
    const time = manualClock();
    rig.setState("working");
    rig.setEvidence("unknown");
    try {
      const waiting = runWaitAgainst(rig, { until: ["working"], timeoutMs: undefined, clock: time.clock });
      await untilBlocked(rig, time, 1);
      rig.setEvidence("working");
      await time.fireNextSleep();
      const result = await settledWithin(waiting);
      expect(matchedOf(result.out)).toBe("working");
    } finally {
      rig.stop();
    }
  });

  test("matches the evidence's state over the legacy word, as idle evidence beside a working word", async () => {
    const rig = startWaitDaemon();
    rig.setState("working");
    rig.setEvidence("idle");
    try {
      const { code, out } = await runWaitAgainst(rig, { until: ["idle"], timeoutMs: HANG_GUARD_MS });
      expect(code).toBe(EXIT_CODE.ok);
      expect(matchedOf(out)).toBe("idle");
    } finally {
      rig.stop();
    }
  });

  test("an older daemon with no evidence is read by its legacy word", async () => {
    const rig = startWaitDaemon();
    rig.setState("working");
    try {
      const { code, out } = await runWaitAgainst(rig, { until: ["working"], timeoutMs: HANG_GUARD_MS });
      expect(code).toBe(EXIT_CODE.ok);
      expect(matchedOf(out)).toBe("working");
    } finally {
      rig.stop();
    }
  });
});
