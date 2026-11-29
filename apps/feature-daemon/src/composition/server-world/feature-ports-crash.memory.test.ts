import { describe, expect, test } from "bun:test";
import {
  absolutePathOf,
  bootDaemon,
  bootRunning,
  createHost,
  heartbeatsIn,
  messagesOf,
  SHUTDOWN_DEADLINE_MS,
  settle,
  until,
  WATCHDOG_MS,
} from "./_daemon-world.ts";

describe("daemon service: a crash that takes seats with it", () => {
  test("an uncaught error while serving stamps live seats faultTruncated, kills them and exits 1, unmarked", async () => {
    const host = createHost();
    const { booted, exit } = await bootRunning(host);
    const { spawned, process } = await booted.features.spawnSeat("live-seat");

    booted.signals.fail(new Error("boom"));
    expect(await exit).toBe(1);
    await settle();
    expect(booted.features.endOf(spawned.episode)).toBe("faultTruncated");
    expect(process.signals).toContain("SIGKILL");
    expect(process.hasExited).toBe(true);
    expect(booted.features.seats.liveCount()).toBe(0);
    expect(host.runs.previous()?.endedGracefullyAt).toBeUndefined();
  });

  test("a crash during the drain kills every seat and exits 1, keeping the drain's first stamp and no mark", async () => {
    const host = createHost();
    const { booted, exit } = await bootRunning(host);
    // Its scope stops, but its process has not ended when the crash comes.
    const { spawned, process } = await booted.features.spawnSeat("wedged-seat");
    booted.signals.raise("SIGTERM");
    await until(() => booted.daemon.state().kind === "draining");
    await settle();

    booted.signals.fail(new Error("journal write failed"));
    expect(await exit).toBe(1);
    await settle();
    expect(booted.daemon.state().kind).toBe("crashed");
    expect(booted.features.endOf(spawned.episode)).toBe("daemonShutdown");
    expect(process.signals).toContain("SIGKILL");
    expect(process.hasExited).toBe(true);
    expect(booted.features.seats.liveCount()).toBe(0);
    expect(host.runs.previous()?.endedGracefullyAt).toBeUndefined();

    host.clock.advance(SHUTDOWN_DEADLINE_MS);
    await settle();
    expect(host.runs.previous()?.endedGracefullyAt).toBeUndefined();
  });
});

describe("daemon service: what a crash logs and stops", () => {
  test("an uncaught error is logged as the error itself, so its stack reaches the log", async () => {
    const host = createHost();
    const { booted, exit } = await bootRunning(host);
    const uncaught = new TypeError("Cannot read properties of undefined");

    booted.signals.fail(uncaught);
    expect(await exit).toBe(1);

    const [line] = booted.features.logger.lines().filter((entry) => entry.level === "error");
    expect(line?.message).toBe("uncaught error");
    expect(line?.fields?.error).toBe(uncaught);
  });

  test("an effect that throws is logged as the error itself, so its stack reaches the log", async () => {
    const host = createHost();
    const booted = bootDaemon(host);
    booted.features.clientTokens.refuseWrites({
      step: "writeTemp",
      path: absolutePathOf("/home/seat/.torad/host.token"),
      reason: "EACCES",
    });

    expect(await booted.start()).toBe(1);

    const [line] = booted.features.logger.lines().filter((entry) => entry.message === "daemon effect failed");
    const logged = line?.fields?.error;
    expect(logged).toBeInstanceOf(Error);
    if (!(logged instanceof Error)) {
      throw new Error("the logged error is not an Error");
    }
    expect(logged.message).toBe("client token not written: /home/seat/.torad/host.token: EACCES");
    expect(logged.stack).toContain("client token not written");
  });

  test("a crash stops the heartbeats", async () => {
    const host = createHost();
    const { booted, exit } = await bootRunning(host);
    await settle();
    booted.signals.fail("a thrown string");
    expect(await exit).toBe(1);
    host.clock.advance(WATCHDOG_MS * 10);
    await settle();
    expect(heartbeatsIn(messagesOf(booted.notifier))).toBe(0);
  });
});
