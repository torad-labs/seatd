import { expect, test } from "bun:test";
import { seatNamed } from "#kernel/_seat-names.ts";
import { exitsOnItsOwn, kindOf, newestOf, storedBy } from "./_declarations-world.ts";
import { createMemoryFeatures } from "./feature-ports.memory.ts";

test("a create-only collision preserves the declaration both before launch and after exit", async () => {
  const world = createMemoryFeatures();
  world.declarations.declare({ seat: "builder-a", provider: "claude", workDir: "/original", model: "first" });
  const collision = { seat: "builder-a", provider: "codex", workDir: "/replacement", ifAbsent: true };
  const before = storedBy(world, "builder-a");
  expect(kindOf(world.declarations.declare(collision))).toBe("declarationExists");
  expect(storedBy(world, "builder-a")).toEqual(before);

  expect((await world.drive(world.declarations.start({ seat: "builder-a" }))).ok).toBe(true);
  await exitsOnItsOwn(world, "builder-a");
  const stopped = storedBy(world, "builder-a");
  expect(world.seats.isAlive(seatNamed("builder-a"))).toBe(false);
  expect(kindOf(world.declarations.declare(collision))).toBe("declarationExists");
  expect(storedBy(world, "builder-a")).toEqual(stopped);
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

test("an ad-hoc seat blocks a create-only declaration both while awaiting admission and while running", async () => {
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
  const process = newestOf(world, "builder-a");
  const live = world.declarations.declare({
    seat: "builder-a",
    provider: "claude",
    workDir: "/replacement",
    ifAbsent: true,
  });
  expect(kindOf(live)).toBe("declarationExists");
  expect(world.declarationRows.get(seat)).toBeUndefined();
  expect(world.seats.isAlive(seat)).toBe(true);
  expect(process.hasExited).toBe(false);
});
