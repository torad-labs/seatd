import { expect, test } from "bun:test";
import { exitsOnItsOwn, kindOf, runningAdHoc, seatNamed, storedBy } from "./_declarations-world.ts";
import { createMemoryFeatures } from "./feature-ports.memory.ts";

test("an unstarted durable declaration rejects a create-only collision without changing it", () => {
  const world = createMemoryFeatures();
  world.declarations.declare({
    seat: "builder-a",
    provider: "claude",
    workDir: "/original",
    model: "first",
  });
  const before = storedBy(world, "builder-a");

  const result = world.declarations.declare({
    seat: "builder-a",
    provider: "codex",
    workDir: "/replacement",
    ifAbsent: true,
  });

  expect(kindOf(result)).toBe("declarationExists");
  expect(storedBy(world, "builder-a")).toEqual(before);
});

test("a stopped durable declaration rejects a create-only collision without changing it", async () => {
  const world = createMemoryFeatures();
  world.declarations.declare({ seat: "builder-a", provider: "claude", workDir: "/original" });
  await world.drive(world.declarations.start({ seat: "builder-a" }));
  await exitsOnItsOwn(world, "builder-a");
  const before = storedBy(world, "builder-a");

  const result = world.declarations.declare({
    seat: "builder-a",
    provider: "codex",
    workDir: "/replacement",
    ifAbsent: true,
  });

  expect(world.seats.isAlive(seatNamed("builder-a"))).toBe(false);
  expect(kindOf(result)).toBe("declarationExists");
  expect(storedBy(world, "builder-a")).toEqual(before);
});

test("a corrupt durable row rejects a create-only collision without repair or replacement", () => {
  const world = createMemoryFeatures();
  const seat = seatNamed("builder-a");
  world.declarationRows.damage(seat, "extra_args is not valid JSON");
  const before = world.declarationRows.get(seat);

  const result = world.declarations.declare({
    seat: "builder-a",
    provider: "claude",
    workDir: "/replacement",
    ifAbsent: true,
  });

  expect(kindOf(result)).toBe("declarationExists");
  expect(world.declarationRows.get(seat)).toEqual(before);
});

test("a live ad-hoc seat rejects a create-only declaration without adding a row or stopping it", async () => {
  const world = createMemoryFeatures();
  const process = await runningAdHoc(world, "builder-a");

  const result = world.declarations.declare({
    seat: "builder-a",
    provider: "claude",
    workDir: "/replacement",
    ifAbsent: true,
  });

  expect(kindOf(result)).toBe("declarationExists");
  expect(world.declarationRows.get(seatNamed("builder-a"))).toBeUndefined();
  expect(world.seats.isAlive(seatNamed("builder-a"))).toBe(true);
  expect(process.hasExited).toBe(false);
});

test("an ad-hoc spawn awaiting admission keeps its name from a create-only declaration", async () => {
  const world = createMemoryFeatures();
  const releaseScan = world.scopes.holdSurvivorScans();
  const seat = seatNamed("builder-a");
  const spawn = world.seats.spawn({
    seat,
    provider: "claude",
    workDir: undefined,
    episodeLabel: undefined,
    extraArgs: [],
    env: {},
    model: undefined,
    labels: {},
    requester: { kind: "host" },
  });

  try {
    const result = world.declarations.declare({
      seat: "builder-a",
      provider: "codex",
      workDir: "/replacement",
      ifAbsent: true,
    });

    expect(world.seats.isNameHeld(seat)).toBe(true);
    expect(kindOf(result)).toBe("declarationExists");
    expect(world.declarationRows.list()).toEqual([]);
  } finally {
    releaseScan();
  }

  expect((await world.drive(spawn)).ok).toBe(true);
});
