import { describe, expect, test } from "bun:test";
import { pipeInputRefusal } from "#features/seats/seat-pipe-process.service.ts";
import { PIPE_START_TIMEOUT_MS } from "#features/seats/seat-pipes.service.ts";
import {
  CALLER_PID,
  CALLER_SECRET,
  episodeStartOf,
  HANDOVER_DEADLINE_MS,
  HOLDING,
  planned,
  RESTART,
  registerAgain,
  SEAT,
  scopeNamed,
  started,
} from "./_pipe-seat-world.ts";
import { createSeatWorld, exitsHeard, seatNamed, spawnRequest, until } from "./_seat-world.ts";
import { SCOPE_VARIABLE } from "./_seat-world-scopes.ts";

/*
 * Pipe seats (32-pipe-seats.md), over the real seat service wired as the daemon root wires it (`_seat-world.ts`):
 * a seat whose caller starts its process with its own input and output, which the daemon admits, scopes, lists,
 * ends and refuses to type into, and which a caller can register again after a restart of the daemon. How the daemon
 * follows the process's leader is in `seats-pipe-leader.test.ts`.
 */

const SCOPE_WRAPPER = ["seatd-memory-scope"];
const KEPT_TOKEN = "token-it-carries";
/** Claude Desktop's id for the Code session that started the seat's launcher. */
const DESKTOP_SESSION = "local_2c9c7404-6835-4311-8fff-b11ab2550f7c";
const DESKTOP_ADDRESS = seatNamed(DESKTOP_SESSION);
const LATER_PID = 7200;
const IDENTITY_AND_BUS = new Set([
  "SEATD_SEAT",
  "TORAD_SEAT",
  "SEATD_SEAT_TOKEN",
  "TORAD_SEAT_TOKEN",
  "SEATD_SEAT_MODEL",
  "TORAD_SEAT_MODEL",
  SCOPE_VARIABLE,
]);

describe("a pipe seat's plan", () => {
  test("starts the program in its scope's wrapper, and starts no terminal", async () => {
    const world = createSeatWorld({ isCapping: true });
    const { plan } = await planned(world);
    expect(plan.seat).toBe(SEAT);
    expect(plan.argv.slice(0, SCOPE_WRAPPER.length)).toEqual(SCOPE_WRAPPER);
    expect(plan.argv.at(-1)).toBe(world.seats.executableOf(SEAT));
    expect(world.launcher.processes).toHaveLength(0);
    expect(world.seats.isNameHeld(SEAT)).toBe(true);
  });

  test("sets the seat's identity and what its containment sets, and nothing of its caller's environment", async () => {
    const world = createSeatWorld({ isCapping: true });
    const { plan } = await planned(world);
    expect(Object.keys(plan.env).every((name) => IDENTITY_AND_BUS.has(name))).toBe(true);
    expect(plan.env.SEATD_SEAT).toBe(SEAT);
    expect(plan.env.SEATD_SEAT_TOKEN).toBe(plan.token);
    expect(Object.values(plan.env)).not.toContain(CALLER_SECRET);
  });
});

describe("a pipe seat's start", () => {
  test("brings it up live as a pipe seat once its caller reports the process", async () => {
    const world = createSeatWorld({ isCapping: true });
    const { plan, scope } = await started(world);
    expect(world.seats.list()).toMatchObject([
      { seat: SEAT, pid: CALLER_PID, scope, hasExited: false, isPipe: true },
    ]);
    expect(world.seats.isPipeSeat(SEAT)).toBe(true);
    expect(world.access.identify(plan.token)).toBe(SEAT);
  });

  test("leaves it refusing to be typed into", async () => {
    const world = createSeatWorld({ isCapping: true });
    await started(world);
    expect(() => world.seats.write(SEAT, new TextEncoder().encode("hi\r"))).toThrow(pipeInputRefusal(SEAT));
  });

  test("fails when its caller reports the process could not start, and frees the name and the scope", async () => {
    const world = createSeatWorld({ isCapping: true });
    const pipe = await planned(world);
    world.seats.pipes.report(SEAT, {
      token: pipe.plan.token,
      event: { kind: "failed", reason: "no systemd-run" },
    });
    expect(await pipe.spawning).toEqual({
      ok: false,
      error: { kind: "launchFailed", reason: "no systemd-run" },
    });
    await until(() => !world.seats.isNameHeld(SEAT) && world.scopes.stops.includes(pipe.scope));
    expect(world.access.identify(pipe.plan.token)).toBeUndefined();
  });

  test("fails when its caller never reports the process, once the start timeout passes", async () => {
    const world = createSeatWorld({ isCapping: true });
    const pipe = await planned(world);
    world.clock.advance(PIPE_START_TIMEOUT_MS);
    expect((await pipe.spawning).ok).toBe(false);
    await until(() => !world.seats.isNameHeld(SEAT));
    expect(world.access.identify(pipe.plan.token)).toBeUndefined();
  });

  test("takes no report under another token", async () => {
    const world = createSeatWorld({ isCapping: true });
    await planned(world);
    const report = world.seats.pipes.report(SEAT, {
      token: "not-its-token",
      event: { kind: "started", pid: CALLER_PID },
    });
    expect(report.ok).toBe(false);
    expect(world.seats.summary(SEAT)?.pid).toBeUndefined();
  });
});

describe("a running pipe seat", () => {
  test("ends with the exit its caller reports, its scope is stopped, and it leaves the list", async () => {
    const world = createSeatWorld({ isCapping: true });
    const { plan, scope, spawned } = await started(world);
    const watched = world.watch(spawned.seat);
    world.seats.pipes.report(SEAT, {
      token: plan.token,
      event: { kind: "exited", exit: { code: 3, signal: undefined } },
    });
    await until(() => exitsHeard(watched).length === 1);
    expect(exitsHeard(watched)).toEqual([{ code: 3, signal: undefined }]);
    expect(world.scopes.stops).toContain(scope);
    // A Desktop session that ended leaves no dead row: nothing can start it again, and its caller has its exit.
    await until(() => world.seats.summary(SEAT) === undefined);
    expect(world.seats.list().map(({ seat }) => seat)).not.toContain(spawned.seat);
  });

  test("is stopped by a kill, which stops its scope", async () => {
    const world = createSeatWorld({ isCapping: true });
    const { scope } = await started(world);
    expect((await world.seats.kill(SEAT)).ok).toBe(true);
    expect(world.scopes.stops).toContain(scope);
  });

  test("is not started again by a respawn: its caller owns its process", async () => {
    const world = createSeatWorld({ isCapping: true });
    await started(world);
    const respawned = await world.seats.respawn(SEAT, {
      argv: undefined,
      workDir: undefined,
      env: undefined,
      unsetEnv: undefined,
      shouldRemainOnExit: undefined,
      outputLog: undefined,
      requester: spawnRequest(SEAT).requester,
    });
    expect(respawned).toEqual({ ok: false, error: { kind: "pipeSeat", seat: SEAT } });
    expect(world.seats.isAlive(SEAT)).toBe(true);
  });
});

describe("a pipe seat a Claude Desktop session started", () => {
  test("is listed and described with the session, and a verb that names the session reaches it", async () => {
    const world = createSeatWorld({ isCapping: true });
    await started(world, { hostSession: DESKTOP_SESSION });
    expect(world.seats.summary(SEAT)).toMatchObject({ seat: SEAT, hostSession: DESKTOP_SESSION });
    expect(await world.seats.info(SEAT)).toMatchObject({ seat: SEAT, hostSession: DESKTOP_SESSION });
    expect(world.seats.seatOf(DESKTOP_ADDRESS)).toBe(SEAT);
  });

  test("leaves the session naming no seat once it ends", async () => {
    const world = createSeatWorld({ isCapping: true });
    const { plan } = await started(world, { hostSession: DESKTOP_SESSION });
    world.seats.pipes.report(SEAT, {
      token: plan.token,
      event: { kind: "exited", exit: { code: 0, signal: undefined } },
    });
    await until(() => world.seats.summary(SEAT) === undefined);
    expect(world.seats.seatOf(DESKTOP_ADDRESS)).toBe(DESKTOP_ADDRESS);
  });

  test("whose launcher named no session has none, and no session reaches it", async () => {
    const world = createSeatWorld({ isCapping: true });
    await started(world);
    expect(world.seats.summary(SEAT)?.hostSession).toBeUndefined();
    expect(world.seats.seatOf(DESKTOP_ADDRESS)).toBe(DESKTOP_ADDRESS);
  });

  test("is reached by the session after the newer process Desktop started for it, while both run", async () => {
    const world = createSeatWorld({ isCapping: true });
    const later = seatNamed("desk-2");
    await started(world, { hostSession: DESKTOP_SESSION });
    await started(world, { seat: later, hostSession: DESKTOP_SESSION, pid: LATER_PID });
    expect(world.seats.seatOf(DESKTOP_ADDRESS)).toBe(later);
  });

  test("keeps the session when its launcher registers it again after a restart", async () => {
    const world = createSeatWorld({ isCapping: true });
    const scope = scopeNamed("seatd-spawn-desk-1-0abc.scope");
    world.scopes.seedSurvivor(scope);
    const adopted = await world.seats.pipes.adopt({
      requester: { kind: "host" },
      seat: SEAT,
      pid: CALLER_PID,
      scope,
      token: KEPT_TOKEN,
    });
    if (!adopted.ok) {
      throw new Error(adopted.error);
    }
    const external = { ...adopted.value.external, hostSession: DESKTOP_SESSION };
    expect((await world.seats.spawn(spawnRequest(SEAT), external)).ok).toBe(true);
    expect(world.seats.summary(SEAT)).toMatchObject({ hostSession: DESKTOP_SESSION });
    expect(world.seats.seatOf(DESKTOP_ADDRESS)).toBe(SEAT);
  });
});

describe("a pipe seat registered again", () => {
  const scope = scopeNamed("seatd-spawn-desk-1-0abc.scope");

  test("keeps the scope it runs in and the token it carries, and prepares no new scope", async () => {
    const world = createSeatWorld({ isCapping: true });
    world.scopes.seedSurvivor(scope);
    const adopted = await world.seats.pipes.adopt({
      requester: { kind: "host" },
      seat: SEAT,
      pid: CALLER_PID,
      scope,
      token: KEPT_TOKEN,
    });
    if (!adopted.ok) {
      throw new Error(adopted.error);
    }
    const spawned = await world.seats.spawn(spawnRequest(SEAT), adopted.value.external);
    expect(spawned).toMatchObject({
      ok: true,
      value: { seat: SEAT, pid: CALLER_PID, token: KEPT_TOKEN },
    });
    expect((await adopted.value.planned).argv).not.toContain(SCOPE_WRAPPER[0]);
    expect(world.seats.summary(SEAT)).toMatchObject({ scope, isPipe: true });
    expect(world.access.identify(KEPT_TOKEN)).toBe(SEAT);
    expect(world.scopes.running).toEqual([scope]);
  });

  test("is refused when its process does not run in the scope it names", async () => {
    const world = createSeatWorld({ isCapping: true });
    const adopted = await world.seats.pipes.adopt({
      requester: { kind: "host" },
      seat: SEAT,
      pid: CALLER_PID,
      scope,
      token: KEPT_TOKEN,
    });
    expect(adopted.ok).toBe(false);
  });
});

describe("a pipe seat across a restart of the daemon", () => {
  test("opens its episode when its process began, not when the next daemon took it again", async () => {
    const first = createSeatWorld({ isCapping: true, holding: HOLDING });
    const seat = await started(first);
    const launched = episodeStartOf(first, seat.spawned);
    const again = await registerAgain(first, seat, RESTART);
    expect(episodeStartOf(again.next, again.spawned)).toBe(launched);
    expect(again.next.clock.now()).toBeGreaterThan(launched + RESTART.ranMs);
  });

  test("keeps its process's start through each restart after", async () => {
    const first = createSeatWorld({ isCapping: true, holding: HOLDING });
    const seat = await started(first);
    const launched = episodeStartOf(first, seat.spawned);
    const again = await registerAgain(first, seat, RESTART);
    const later = await registerAgain(again.next, seat, RESTART);
    expect(episodeStartOf(later.next, later.spawned)).toBe(launched);
  });

  test("a process its caller starts new opens its episode now, though the seat's last one had the same pid", async () => {
    const first = createSeatWorld({ isCapping: true, holding: HOLDING });
    await started(first);
    first.clock.advance(RESTART.ranMs);
    await first.seats.drain({ deadlineMs: HANDOVER_DEADLINE_MS });
    const next = createSeatWorld({ isCapping: true, stores: () => first.stores });
    next.clock.advance(RESTART.ranMs + RESTART.downMs);
    const fresh = await started(next);
    expect(episodeStartOf(next, fresh.spawned)).toBe(next.clock.now());
  });
});
