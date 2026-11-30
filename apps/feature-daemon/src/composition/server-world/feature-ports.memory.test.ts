import { describe, expect, test } from "bun:test";
import { createSocketLeaseMemory } from "@seatd/host/socket-lease.memory";
import {
  absolutePathOf,
  bootDaemon,
  bootReady,
  createHost,
  DEFAULT_PID,
  heartbeatsIn,
  LEFT_OPEN_AGE_MS,
  leaveOpenEpisode,
  messagesOf,
  QUIESCE_DEADLINE_MS,
  START_MS,
  settle,
  socketPath,
  startInBackground,
  until,
  WATCHDOG_MS,
} from "./_daemon-world.ts";

/** What the daemon recovers on a start is judged by the run before it: how long ago it ended, if it did. */
const PREVIOUS_RUN_ENDED_AGO_MS = 30_000;
const CLEAN_BOOT_PID = 777;
const WATCHDOG_BEATS = 3;

describe("daemon service: start", () => {
  test("a clean boot holds the lease, binds, records the run, writes the host token and tells the manager it is ready", async () => {
    const host = createHost();
    const booted = await bootReady(host, { pid: CLEAN_BOOT_PID });
    await settle();

    expect(booted.lease.isHeld(socketPath)).toBe(true);
    expect(booted.server.listeningOn()).toBe(socketPath);
    expect(host.runs.previous()).toMatchObject({
      pid: CLEAN_BOOT_PID,
      startedAt: START_MS,
      endedGracefullyAt: undefined,
    });
    const hostToken = booted.features.clientTokens.stored({ kind: "host" });
    expect(hostToken).toBeDefined();
    expect(booted.features.access.authenticate(hostToken ?? "")).toEqual({
      ok: true,
      value: { kind: "host" },
    });
    expect(messagesOf(booted.notifier)).toEqual(["ready"]);
  });

  test("READY=1 waits until the foreign scope scan has settled", async () => {
    const host = createHost();
    const booted = bootDaemon(host);
    const finishScan = booted.features.scopes.holdSurvivorScans();
    startInBackground(booted);
    await until(() => booted.daemon.state().kind === "recovered");
    await settle();
    expect(messagesOf(booted.notifier)).toEqual([]);

    finishScan();
    await until(() => booted.daemon.state().kind === "ready");
    await settle();
    expect(messagesOf(booted.notifier)).toEqual(["ready"]);
  });
});

describe("daemon service: a start that does not complete", () => {
  test("a live peer holding the lease ends the start with exit 1, before binding, recovering or readiness", async () => {
    const host = createHost();
    const lease = createSocketLeaseMemory();
    const peer = await lease.acquire(socketPath);
    expect(peer.ok).toBe(true);

    const booted = bootDaemon(host, { lease });
    const peersEpisode = leaveOpenEpisode(booted, "live-peer-seat");
    expect(await booted.start()).toBe(1);
    expect(booted.server.listeningOn()).toBeUndefined();
    expect(host.runs.previous()).toBeUndefined();
    expect(booted.features.endOf(peersEpisode)).toBeUndefined();
    expect(messagesOf(booted.notifier)).toEqual([]);
  });

  test("a bind that fails after the lease was taken gives the lease back and exits 1", async () => {
    const host = createHost();
    const booted = bootDaemon(host);
    booted.server.failListen("EADDRINUSE");
    expect(await booted.start()).toBe(1);
    expect(booted.lease.isHeld(socketPath)).toBe(false);
    expect(host.runs.previous()).toBeUndefined();
  });

  test("a host token that cannot be written crashes the start with exit 1 and no READY=1", async () => {
    const host = createHost();
    const booted = bootDaemon(host);
    booted.features.clientTokens.refuseWrites({
      step: "writeTemp",
      path: absolutePathOf("/home/seat/.torad/host.token"),
      reason: "EACCES",
    });
    expect(await booted.start()).toBe(1);
    expect(booted.daemon.state().kind).toBe("crashed");
    expect(messagesOf(booted.notifier)).toEqual([]);
  });
});

describe("daemon service: recovery", () => {
  test("after a crashed previous run, every open episode is stamped faultTruncated", async () => {
    const host = createHost();
    host.runs.start(START_MS - LEFT_OPEN_AGE_MS, 1);
    const booted = bootDaemon(host);
    const first = leaveOpenEpisode(booted, "seat-a");
    const second = leaveOpenEpisode(booted, "seat-b");

    startInBackground(booted);
    await until(() => booted.daemon.state().kind === "ready");

    expect(booted.features.endOf(first)).toBe("faultTruncated");
    expect(booted.features.endOf(second)).toBe("faultTruncated");
    expect(host.runs.previous()?.pid).toBe(DEFAULT_PID);
  });

  test("after a graceful previous run, an episode no seat was taken over for is still stamped faultTruncated", async () => {
    const host = createHost();
    const previous = host.runs.start(START_MS - LEFT_OPEN_AGE_MS, 1);
    host.runs.endGracefully(previous, START_MS - PREVIOUS_RUN_ENDED_AGO_MS);
    const booted = bootDaemon(host);
    const open = leaveOpenEpisode(booted, "seat-a");

    startInBackground(booted);
    await until(() => booted.daemon.state().kind === "ready");

    expect(booted.features.endOf(open)).toBe("faultTruncated");
  });

  test("with no previous run on record, open episodes are recovered, as the legacy treats a journal with no marker", async () => {
    const host = createHost();
    const booted = bootDaemon(host);
    const open = leaveOpenEpisode(booted, "seat-a");
    startInBackground(booted);
    await until(() => booted.daemon.state().kind === "ready");
    expect(booted.features.endOf(open)).toBe("faultTruncated");
  });
});

describe("daemon service: watchdog beats", () => {
  test("a beat goes out each interval while the daemon serves", async () => {
    const host = createHost();
    const booted = await bootReady(host);
    await settle();

    host.clock.advance(WATCHDOG_MS - 1);
    await settle();
    expect(heartbeatsIn(messagesOf(booted.notifier))).toBe(0);

    for (let beat = 1; beat <= WATCHDOG_BEATS; beat += 1) {
      host.clock.advance(1);
      await until(() => heartbeatsIn(messagesOf(booted.notifier)) === beat);
      host.clock.advance(WATCHDOG_MS - 1);
    }
  });

  test("a transient notification failure does not disable future watchdog beats", async () => {
    const host = createHost();
    const booted = await bootReady(host);
    await settle();
    host.clock.advance(WATCHDOG_MS);
    await until(() => heartbeatsIn(messagesOf(booted.notifier)) === 1);

    booted.notifier.failHeartbeats("notification socket temporarily full");
    host.clock.advance(WATCHDOG_MS);
    await settle();
    booted.notifier.acceptHeartbeats();
    host.clock.advance(WATCHDOG_MS);
    await settle();

    expect(heartbeatsIn(messagesOf(booted.notifier))).toBe(2);
    expect(booted.daemon.state().kind).toBe("ready");
  });
});

describe("daemon service: no watchdog beats", () => {
  test("no beats when the service manager armed no watchdog", async () => {
    const host = createHost();
    const booted = await bootReady(host, { isWatchdogArmed: false });
    host.clock.advance(WATCHDOG_MS * 10);
    await settle();
    expect(messagesOf(booted.notifier)).toEqual(["ready"]);
  });

  test("a transient READY=1 failure still arms and retries watchdog heartbeats", async () => {
    const host = createHost();
    const booted = bootDaemon(host);
    booted.notifier.failReady("no service manager answered");
    startInBackground(booted);
    await until(() => booted.daemon.state().kind === "ready");
    await settle();
    host.clock.advance(WATCHDOG_MS);
    await until(() => heartbeatsIn(messagesOf(booted.notifier)) === 1);
    host.clock.advance(WATCHDOG_MS);
    await until(() => heartbeatsIn(messagesOf(booted.notifier)) === 2);
    expect(booted.daemon.state().kind).toBe("ready");
  });
});

describe("daemon service: quiesce", () => {
  test("refuses other verbs and answers once the in-flight verbs finish", async () => {
    const host = createHost();
    const booted = await bootReady(host);
    const finishVerb = booted.server.beginVerb();

    const answer = booted.daemon.quiesce();
    await settle();
    expect(booted.server.isRefusingVerbs()).toBe(true);

    finishVerb();
    expect(await answer).toEqual({ ok: true, value: { isForced: false } });
  });

  test("a verb that never finishes forces the answer at the 5 s deadline", async () => {
    const host = createHost();
    const booted = await bootReady(host);
    booted.server.beginVerb();

    const answer = booted.daemon.quiesce();
    await settle();
    host.clock.advance(QUIESCE_DEADLINE_MS);
    expect(await answer).toEqual({ ok: true, value: { isForced: true } });
  });

  test("is refused before the daemon is ready and once it is quiesced", async () => {
    const host = createHost();
    const booted = bootDaemon(host);
    const finishScan = booted.features.scopes.holdSurvivorScans();
    startInBackground(booted);
    await until(() => booted.daemon.state().kind === "recovered");
    expect(await booted.daemon.quiesce()).toEqual({ ok: false, error: { state: "recovered" } });

    finishScan();
    await until(() => booted.daemon.state().kind === "ready");
    expect((await booted.daemon.quiesce()).ok).toBe(true);
    expect(await booted.daemon.quiesce()).toEqual({ ok: false, error: { state: "quiesced" } });
  });
});
