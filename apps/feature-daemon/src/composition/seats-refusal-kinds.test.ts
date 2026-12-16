import { describe, expect, test } from "bun:test";
import { SESSION_CAPABILITIES } from "#adapters/session-containment/seat-scopes.adapter.ts";
import { launchOf } from "#features/seats/seat-pipe-launch.handler.ts";
import { parseAbsolutePath } from "#kernel/absolute-path.ts";
import { CALLER_PID, SEAT, scopeNamed, started } from "./_pipe-seat-world.ts";
import { createSeatWorld, type SeatWorld, spawnRequest, until } from "./_seat-world.ts";
import { PROVIDER_TRUST } from "./_seat-world-parts.ts";
import { DRAIN_DEADLINE_MS, NATURAL_EXIT, OLD_SCOPE } from "./_seats-fixtures.ts";
import { harnessCatalogFrom } from "./harness-profile-config.ts";
import { createSeatControlBridge } from "./seat-control-bridge.ts";

/*
 * Which refusals the daemon's log tells, and what a line holds, over the real seat service wired as the daemon root
 * wires it (`_seat-world.ts`): the spawn's refusals and a pipe launcher's refused registration again are told; a name
 * or label already taken, which the caller is answered and a declared restart retries on purpose, is not; and nothing a
 * spawn asked to run is ever in a line.
 */

const REFUSED = "a spawn was refused";
const PIPE_SCOPE = scopeNamed("seatd-spawn-desk-1-0abc.scope");
const OTHER_SCOPE = scopeNamed("seatd-spawn-desk-2-0def.scope");
const ABOVE_EVERY_CEILING = 1_125_899_906_842_624;
const LONG_NAME_BYTES = 4;
const TOKEN = "carried-token";

function fieldsOf(world: SeatWorld): readonly unknown[] {
  return world.logger
    .lines()
    .filter((line) => line.message === REFUSED)
    .map((line) => line.fields);
}

function bridgeOf(world: SeatWorld): ReturnType<typeof createSeatControlBridge> {
  const catalog = harnessCatalogFrom(undefined);
  if (!catalog.ok) {
    throw new Error(catalog.error);
  }
  return createSeatControlBridge({
    seats: world.seats,
    config: { harnesses: catalog.value, trustSettings: PROVIDER_TRUST.settings, seatEnv: {} },
    files: PROVIDER_TRUST.files,
  });
}

function startOf(seat: typeof SEAT, provider: string): Parameters<ReturnType<typeof bridgeOf>["start"]>[0] {
  return {
    seat,
    provider,
    workDir: undefined,
    model: undefined,
    effort: undefined,
    extraArgs: undefined,
    resumeSessionId: undefined,
    endpoint: undefined,
    mode: "restart",
  };
}

describe("the refusals the log tells", () => {
  test("a provider that is not trusted, a name too long, and a cap the host cannot hold", async () => {
    const world = createSeatWorld({
      isCapping: true,
      capabilities: SESSION_CAPABILITIES,
      nameMaxBytes: LONG_NAME_BYTES,
    });
    await world.seats.spawn(spawnRequest("eli", { provider: "missing-program" }));
    await world.seats.spawn(spawnRequest("eli-long"));
    await world.seats.spawn(spawnRequest("eli", { limits: { tasksMax: 1 } }));
    expect(fieldsOf(world)).toEqual([
      { kind: "providerUntrusted", requester: "gym" },
      { kind: "nameRefused", requester: "gym" },
      { kind: "capNotHeld", requester: "gym" },
    ]);
  });

  test("a cap above the daemon's ceiling", async () => {
    const world = createSeatWorld({ isCapping: true });
    await world.seats.spawn(spawnRequest("eli-1", { limits: { memoryMax: ABOVE_EVERY_CEILING } }));
    expect(fieldsOf(world)).toEqual([{ kind: "capAboveCeiling", requester: "gym" }]);
  });

  test("a spawn while the daemon drains", async () => {
    const world = createSeatWorld();
    await world.seats.drain({ deadlineMs: DRAIN_DEADLINE_MS });
    await world.seats.spawn(spawnRequest("eli-1"));
    expect(fieldsOf(world)).toEqual([{ kind: "shuttingDown", requester: "gym" }]);
  });

  test("a declared start of a provider that is not trusted, as the host", async () => {
    const world = createSeatWorld();
    await bridgeOf(world).start(startOf(SEAT, "missing-program"));
    expect(fieldsOf(world)).toEqual([{ kind: "providerUntrusted", requester: "host" }]);
  });

  test("a pipe launcher's registration again whose token another seat holds, and whose process is not in its scope", async () => {
    const world = createSeatWorld({ isCapping: true });
    const other = await world.spawned(spawnRequest("other-1"));
    const adoption = { requester: { kind: "host" }, seat: SEAT, pid: CALLER_PID } as const;
    await world.seats.pipes.adopt({ ...adoption, scope: undefined, token: other.token });
    await world.seats.pipes.adopt({ ...adoption, scope: PIPE_SCOPE, token: TOKEN });
    expect(fieldsOf(world)).toEqual([
      { kind: "adoptInUse", requester: "host" },
      { kind: "adoptNoScope", requester: "host" },
    ]);
  });
});

describe("a registration again the daemon answers", () => {
  test("of the process it still runs as the seat, under its token and in its scope, writes no line", async () => {
    const world = createSeatWorld({ isCapping: true });
    const seat = await started(world);
    const adopt = { pid: CALLER_PID, scope: seat.scope, token: seat.plan.token };
    const args = {
      seat: SEAT,
      provider: "/usr/bin/claude",
      workDir: "/srv/seatd",
      extraArgs: [],
      adopt,
      hostSession: undefined,
    };
    const answered = await launchOf(world.seats.pipes, args, { seat: SEAT, requester: { kind: "host" } });
    expect(answered.ok).toBe(true);
    expect(fieldsOf(world)).toEqual([]);
  });
});

describe("the occupancy a capacity refusal tells", () => {
  test("counts the survivors of an earlier run, which hold slots against the ceiling", async () => {
    const world = createSeatWorld({ isCapping: true, maxSeats: 2 });
    world.scopes.seedSurvivor(OLD_SCOPE);
    await world.spawned(spawnRequest("eli-1"));
    await world.seats.spawn(spawnRequest("eli-2"));
    expect(fieldsOf(world)).toEqual([{ kind: "capacityExhausted", requester: "gym", occupancy: "2/2" }]);
  });

  test("leaves out the scope a launch would take over, which holds its slot already", async () => {
    const world = createSeatWorld({ isCapping: true, maxSeats: 3 });
    await world.spawned(spawnRequest("eli-1"));
    await world.spawned(spawnRequest("eli-2"));
    world.scopes.seedSurvivor(PIPE_SCOPE);
    world.scopes.seedSurvivor(OTHER_SCOPE);
    await world.seats.scanForeignScopes();
    const adopted = await world.seats.pipes.adopt({
      requester: { kind: "host" },
      seat: SEAT,
      pid: CALLER_PID,
      scope: PIPE_SCOPE,
      token: TOKEN,
    });
    if (!adopted.ok) {
      throw new Error(adopted.error);
    }
    await world.seats.spawn(spawnRequest(SEAT), adopted.value.external);
    expect(fieldsOf(world)).toEqual([{ kind: "capacityExhausted", requester: "gym", occupancy: "3/3" }]);
  });

  test("says unknown while the scan of earlier scopes has not answered", async () => {
    const world = createSeatWorld({ isCapping: true, maxSeats: 2 });
    world.scopes.seedSurvivor(OLD_SCOPE);
    world.scopes.failNextScans(2);
    await world.seats.spawn(spawnRequest("eli-1"));
    expect(fieldsOf(world)).toEqual([{ kind: "capacityExhausted", requester: "gym", occupancy: "unknown" }]);
  });
});

describe("the conflicts the log does not tell", () => {
  test("a name that is held, and a label that is taken", async () => {
    const world = createSeatWorld();
    await world.spawned(spawnRequest("eli-1", { episodeLabel: "ep-1" }));
    await world.seats.spawn(spawnRequest("eli-1"));
    await world.seats.spawn(spawnRequest("eli-2", { episodeLabel: "ep-1" }));
    expect(fieldsOf(world)).toEqual([]);
  });

  test("a declared restart that finds the old seat still holding its name, and then succeeds", async () => {
    const world = createSeatWorld();
    const bridge = bridgeOf(world);
    const old = await world.spawned(spawnRequest(SEAT));
    const held = await bridge.start(startOf(SEAT, "claude"));
    world.processOf(old).exit(NATURAL_EXIT);
    await until(() => !bridge.isAlive(SEAT));
    const restarted = await bridge.start(startOf(SEAT, "claude"));
    expect(held).toMatchObject({ ok: false, error: { kind: "alreadyLive" } });
    expect(restarted.ok).toBe(true);
    expect(fieldsOf(world)).toEqual([]);
  });
});

describe("what a line holds", () => {
  test("never the command, its arguments, its environment or its working directory", async () => {
    const workDir = parseAbsolutePath("/srv/secret-directory");
    if (!workDir.ok) {
      throw new Error("bad directory");
    }
    const world = createSeatWorld();
    await world.seats.spawn(
      spawnRequest("eli-1", {
        provider: "missing-program",
        workDir: workDir.value,
        extraArgs: ["--secret-argument"],
        env: { secretVariable: "secret-value" },
      }),
    );
    expect(fieldsOf(world)).toHaveLength(1);
    const logged = JSON.stringify(world.logger.lines());
    for (const secret of ["secret", "missing-program", "srv"]) {
      expect(logged).not.toContain(secret);
    }
  });
});
