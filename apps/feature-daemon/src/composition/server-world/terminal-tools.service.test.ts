import { expect, test } from "bun:test";
import { attachTokenFor } from "./_connection-world.ts";
import {
  connected,
  hostPeer,
  okResult,
  onlyResponse,
  settled,
  startedWorld,
  stringOf,
  untilUnread,
} from "./_daemon-server-world.ts";

// Terminal clients retain exact process identity and final output without owning lifecycle or PTY transport.
test("spawn options retain final screen evidence and seatInfo reports the exited process", async () => {
  const world = await startedWorld();
  try {
    const host = await hostPeer(world);
    host.messages();
    host.verb("spawn", { seat: "terminal-a", provider: "claude", remainOnExit: true });
    await untilUnread(host, 1);
    const spawned = okResult(onlyResponse(host.messages()));
    const [process] = world.features.launcher.processes;
    if (process === undefined) {
      throw new Error("The spawn started no process.");
    }
    process.emit(new TextEncoder().encode("final output"));
    process.exit({ code: 3, signal: undefined });
    await settled();
    host.verb("readStyledScreen", { seat: "terminal-a" });
    await untilUnread(host, 1);
    expect(okResult(onlyResponse(host.messages())).text).toContain("final output");
    host.verb("seatInfo", { seat: "terminal-a" });
    await untilUnread(host, 1);
    expect(okResult(onlyResponse(host.messages()))).toMatchObject({
      seat: "terminal-a",
      state: "exited",
      pid: null,
      exitCode: 3,
      remainsOnExit: true,
      viewers: 0,
      foreground: null,
    });
    expect(world.features.access.authenticate(stringOf(spawned.token)).ok).toBe(false);
  } finally {
    await world.server.close();
  }
});

test("respawn gives the same seat a new process and episode without changing literal arguments", async () => {
  const world = await startedWorld();
  try {
    const { spawned } = await world.features.spawnSeat("terminal-a", { episodeLabel: "original-episode" });
    const host = await hostPeer(world);
    host.messages();
    host.verb("respawn", { seat: "terminal-a", argv: ["claude", "--literal", "a; b"] });
    await untilUnread(host, 1);
    const replacement = okResult(onlyResponse(host.messages()));
    expect(replacement.seat).toBe("terminal-a");
    expect(replacement.pid).not.toBe(spawned.pid);
    expect(world.features.launcher.processes.at(-1)?.spec.args).toEqual(["--literal", "a; b"]);
    expect(world.features.seats.liveEpisode(spawned.seat)).toBeUndefined();
    expect(world.features.access.authenticate(spawned.token).ok).toBe(false);
    host.verb("logOutput", { seat: "terminal-a", path: null });
    await untilUnread(host, 1);
    expect(okResult(onlyResponse(host.messages()))).toEqual({ seat: "terminal-a", outputLog: null });
  } finally {
    await world.server.close();
  }
});

test("an attach token cannot respawn a process and an unknown seat never gains a fabricated identity", async () => {
  const world = await startedWorld();
  try {
    const { spawned } = await world.features.spawnSeat("terminal-a");
    const attached = await connected(world, attachTokenFor(world, spawned.seat));
    attached.messages();
    attached.verb("respawn", { seat: "terminal-a" });
    await untilUnread(attached, 1);
    expect(onlyResponse(attached.messages()).ok).toBe(false);
    expect((await world.features.seats.info(spawned.seat))?.pid).toBe(spawned.pid);
    const host = await hostPeer(world);
    host.messages();
    host.verb("seatInfo", { seat: "missing-seat" });
    await untilUnread(host, 1);
    expect(onlyResponse(host.messages())).toMatchObject({ ok: false, error: "UNKNOWN_SEAT" });
  } finally {
    await world.server.close();
  }
});

/** How long the reviewed seat ran before the host respawned it. */
const RESPAWN_AFTER_MS = 5000;

// A seat whose program draws nothing is told apart by what it runs and who started it (19-contracts.md section 3.1).
test("seatInfo and status say what a seat runs, where, which seat started it and since when, and a respawn changes them", async () => {
  const world = await startedWorld();
  try {
    const { spawned: lead } = await world.features.spawnSeat("lead-a");
    const asLead = await connected(world, lead.token);
    asLead.messages();
    const startedAt = world.clock.now();
    asLead.verb("spawn", {
      seat: "review-a",
      provider: "claude",
      workDir: "/srv/review",
      extraArgs: ["--print", "review the diff"],
    });
    await untilUnread(asLead, 1);
    okResult(onlyResponse(asLead.messages()));
    const executable = stringOf(world.features.launcher.processes.at(-1)?.spec.executable);
    const launch = {
      argv: [executable, "--print", "review the diff"],
      isArgvCut: false,
      workDir: "/srv/review",
      requester: "seat:lead-a",
      startedAt,
    };
    const host = await hostPeer(world);
    host.messages();
    host.verb("seatInfo", { seat: "review-a" });
    await untilUnread(host, 1);
    expect(okResult(onlyResponse(host.messages())).launch).toEqual(launch);
    host.verb("status", { seat: "review-a" });
    await untilUnread(host, 1);
    expect(okResult(onlyResponse(host.messages())).launch).toEqual(launch);
    world.clock.advance(RESPAWN_AFTER_MS);
    host.verb("respawn", { seat: "review-a", argv: ["claude", "--resume"] });
    await untilUnread(host, 1);
    okResult(onlyResponse(host.messages()));
    host.verb("seatInfo", { seat: "review-a" });
    await untilUnread(host, 1);
    expect(okResult(onlyResponse(host.messages())).launch).toEqual({
      argv: [executable, "--resume"],
      isArgvCut: false,
      workDir: "/srv/review",
      requester: "host",
      startedAt: startedAt + RESPAWN_AFTER_MS,
    });
  } finally {
    await world.server.close();
  }
});
