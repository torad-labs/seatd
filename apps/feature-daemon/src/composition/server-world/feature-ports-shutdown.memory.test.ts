import { describe, expect, test } from "bun:test";
import type { DaemonRun, DaemonRunId, DaemonRunRepository } from "#features/daemon/daemon-run.repository.ts";
import {
  bootDaemon,
  bootRunning,
  createHost,
  endByScopeStop,
  messagesOf,
  nextStartEndsLeftOpenEpisode,
  SHUTDOWN_DEADLINE_MS,
  START_MS,
  settle,
  socketPath,
  until,
} from "./_daemon-world.ts";

/** How long the drain runs before the seat's scope stops and the daemon can exit gracefully. */
const DRAIN_ELAPSED_MS = 2000;
/** The seat that settles does so this long into the drain. */
const SETTLING_SEAT_STOPS_AFTER_MS = 500;
/** How far the test turns the clock between looks at the drain while a stuck seat's stop is retried. */
const STUCK_RETRY_STEP_MS = 100;
const LATE_SCOPE_STOP_MS = 200;

/** The run markers on disk, except that writing the graceful mark fails like a full disk. */
function failingRunsOver(runs: DaemonRunRepository): DaemonRunRepository {
  return {
    start: (at: number, pid: number): DaemonRunId => runs.start(at, pid),
    previous: (): DaemonRun | undefined => runs.previous(),
    endGracefully: (): void => {
      throw new Error("disk full");
    },
    recordUserManagerStop: (id: DaemonRunId, at: number): void => runs.recordUserManagerStop(id, at),
  };
}

describe("daemon service: a graceful shutdown", () => {
  test("a drain within the deadline stamps the seats, marks the run graceful, closes, releases and exits 0", async () => {
    const host = createHost();
    const { booted, exit } = await bootRunning(host);
    const { spawned, process } = await booted.features.spawnSeat("live-seat");

    booted.signals.raise("SIGTERM");
    await until(() => !booted.server.isAdmittingSpawns());
    booted.signals.raise("SIGINT");
    await settle();
    expect(booted.daemon.state().kind).toBe("draining");
    expect(messagesOf(booted.notifier)).toContain("stopping");
    expect(booted.features.endOf(spawned.episode)).toBe("daemonShutdown");
    expect(booted.server.isClosed()).toBe(false);

    host.clock.advance(DRAIN_ELAPSED_MS);
    endByScopeStop(process);
    expect(await exit).toBe(0);
    expect(host.runs.previous()?.endedGracefullyAt).toBe(START_MS + DRAIN_ELAPSED_MS);
    expect(booted.server.isClosed()).toBe(true);
    expect(booted.lease.isHeld(socketPath)).toBe(false);
    expect(booted.features.seats.liveCount()).toBe(0);
  });

  test("the start after a graceful stop still ends an episode it finds open that no seat it took over holds", async () => {
    const host = createHost();
    const { booted: first, exit: firstExit } = await bootRunning(host);
    first.signals.raise("SIGTERM");
    expect(await firstExit).toBe(0);

    expect(await nextStartEndsLeftOpenEpisode(host, { lease: first.lease })).toBe("faultTruncated");
  });
});

describe("daemon service: a shutdown that reaches its deadline", () => {
  test("a drain past the deadline exits 0 at 15 s with no graceful mark, so the next start recovers", async () => {
    const host = createHost();
    const { booted, exit } = await bootRunning(host);
    // Its scope stops, but its process has not ended by the deadline.
    await booted.features.spawnSeat("wedged-seat");

    booted.signals.raise("SIGTERM");
    await until(() => booted.daemon.state().kind === "draining");
    await settle();
    host.clock.advance(SHUTDOWN_DEADLINE_MS - 1);
    await settle();
    expect(booted.daemon.state().kind).toBe("draining");

    host.clock.advance(1);
    expect(await exit).toBe(0);
    expect(host.runs.previous()?.endedGracefullyAt).toBeUndefined();

    expect(await nextStartEndsLeftOpenEpisode(host)).toBe("faultTruncated");
  });

  test("a server that never finishes closing still exits at the shutdown deadline", async () => {
    const host = createHost();
    const { booted, exit } = await bootRunning(host);
    booted.server.wedgeClose();

    let code: number | undefined;
    exit.then(
      (exitCode: number): void => {
        code = exitCode;
      },
      (failure: unknown): never => {
        throw failure;
      },
    );
    booted.signals.raise("SIGTERM");
    await until(() => host.runs.previous()?.endedGracefullyAt !== undefined);
    await settle();
    expect(code).toBeUndefined();

    host.clock.advance(SHUTDOWN_DEADLINE_MS);
    expect(await exit).toBe(0);
  });
});

describe("daemon service: a shutdown with a seat that will not stop", () => {
  test("a seat whose scope will not stop goes stuck and ends the drain before the deadline, exits 0 and leaves the run unmarked, so the next start recovers", async () => {
    const host = createHost();
    const { booted, exit } = await bootRunning(host);
    const stuck = await booted.features.spawnSeat("stuck-seat");
    const settling = await booted.features.spawnSeat("settling-seat");
    booted.features.scopes.refuseStopsOf(stuck.spawned.seat);

    booted.signals.raise("SIGTERM");
    await until(() => booted.daemon.state().kind === "draining");
    await settle();
    host.clock.advance(SETTLING_SEAT_STOPS_AFTER_MS);
    endByScopeStop(settling.process);
    await settle();
    // The other seat has settled, and the stuck seat's stop is still being retried.
    expect(booted.daemon.state().kind).toBe("draining");

    // The seat service retries the refused stop on its clock until the last attempt fails and the
    // seat goes stuck. Nothing left can settle then, so the drain ends without waiting for 15 s.
    const lastMomentMs = START_MS + SHUTDOWN_DEADLINE_MS - 1;
    while (booted.daemon.state().kind === "draining" && host.clock.now() < lastMomentMs) {
      host.clock.advance(STUCK_RETRY_STEP_MS);
      await settle();
    }
    expect(await exit).toBe(0);
    expect(host.clock.now()).toBeLessThan(lastMomentMs);
    expect(host.runs.previous()?.endedGracefullyAt).toBeUndefined();
    expect(booted.server.isClosed()).toBe(true);
    expect(booted.lease.isHeld(socketPath)).toBe(false);
    expect(booted.features.endOf(stuck.spawned.episode)).toBe("daemonShutdown");
    expect(booted.features.endOf(settling.spawned.episode)).toBe("daemonShutdown");
    expect(booted.features.logger.lines()).toContainEqual(
      expect.objectContaining({ level: "warn", fields: { unsettled: 1 } }),
    );

    expect(await nextStartEndsLeftOpenEpisode(host, { lease: booted.lease })).toBe("faultTruncated");
  });
});

describe("daemon service: a shutdown whose last steps fail", () => {
  test("a server that fails to close is logged and does not stop the graceful exit", async () => {
    const host = createHost();
    const { booted, exit } = await bootRunning(host);
    booted.server.failClose("EBADF: bad file descriptor");

    booted.signals.raise("SIGTERM");

    expect(await exit).toBe(0);
    expect(booted.daemon.state().kind).toBe("stopped");
    expect(host.runs.previous()?.endedGracefullyAt).toBe(START_MS);
    expect(booted.lease.isHeld(socketPath)).toBe(false);
    const failures = booted.features.logger.lines().filter((line) => line.level === "error");
    expect(failures.map((line) => line.message)).toEqual(["server close failed during graceful shutdown"]);
    expect(failures[0]?.fields?.error).toBeInstanceOf(Error);
  });

  test("a signal before the lease is answered stops with exit 0 and gives back the lease once it comes", async () => {
    const host = createHost();
    const booted = bootDaemon(host);
    const exit = booted.start();
    booted.signals.raise("SIGTERM");
    expect(await exit).toBe(0);
    await settle();
    expect(booted.lease.isHeld(socketPath)).toBe(false);
    expect(booted.server.listeningOn()).toBeUndefined();
  });
});

describe("daemon service: a graceful mark that cannot be written", () => {
  test("a graceful-marker write that throws after drain exits 1 with no graceful mark", async () => {
    const host = createHost();
    const { booted, exit } = await bootRunning(host, { runs: failingRunsOver(host.runs) });
    const { process } = await booted.features.spawnSeat("live-seat");
    booted.signals.raise("SIGTERM");
    await until(() => booted.daemon.state().kind === "draining");
    await settle();
    host.clock.advance(LATE_SCOPE_STOP_MS);
    endByScopeStop(process);
    await settle();
    expect(await exit).toBe(1);
    expect(host.runs.previous()?.endedGracefullyAt).toBeUndefined();
    expect(booted.server.isClosed()).toBe(true);
    expect(booted.lease.isHeld(socketPath)).toBe(false);
    // A graceful marker was not written, so the next start recovers.
    expect(await nextStartEndsLeftOpenEpisode(host, { lease: booted.lease })).toBe("faultTruncated");
  });
});
