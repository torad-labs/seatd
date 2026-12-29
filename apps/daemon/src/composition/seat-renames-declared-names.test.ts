import { describe, expect, test } from "bun:test";
import { createDeclarationRepositoryMemory } from "#features/declarations/declaration.repository.memory.ts";
import type { StoredDeclaration } from "#features/declarations/declaration.types.ts";
import { createWorkspaceRepositoryMemory } from "#features/workspaces/workspace.repository.memory.ts";
import { seatNamed } from "#kernel/_seat-names.ts";
import type { SeatName } from "#kernel/seat-name.ts";
import { createSeatWorld, type SeatWorld, spawnRequest, until } from "./_seat-world.ts";
import { NATURAL_EXIT } from "./_seats-fixtures.ts";
import { createSeatRenames } from "./seat-renames.ts";

/*
 * A running seat renamed through the daemon's renaming, against the names the daemon has declared: a name a declared
 * seat holds is taken even while that seat does not run, and a seat may always be called by the name it was launched
 * under, whose declaration stays until its process ends. A declared seat whose process exited is renamed in its
 * declaration, and one still starting once it runs.
 */

const LAUNCHED = seatNamed("lab-1");
const IDLE = seatNamed("idle");
const RENAMED = seatNamed("seatd-dev-composer");
const NOW_MS = 2000;
const DECLARED_AT = 1000;

function declarationOf(seat: SeatName): StoredDeclaration {
  return {
    seat,
    provider: "claude",
    workDir: "/work",
    model: undefined,
    effort: "high",
    extraArgs: [],
    harnessSessionId: undefined,
    endpoint: undefined,
    declaredAt: DECLARED_AT,
    updatedAt: DECLARED_AT,
  };
}

interface RenamingWorld {
  readonly world: SeatWorld;
  readonly declarations: ReturnType<typeof createDeclarationRepositoryMemory>;
  readonly renames: ReturnType<typeof createSeatRenames>;
}

/** A seat world and the declarations of `declared`, with the daemon's renaming over both. */
function renamingWorld(declared: readonly SeatName[]): RenamingWorld {
  const world = createSeatWorld();
  const declarations = createDeclarationRepositoryMemory();
  for (const seat of declared) {
    declarations.put(declarationOf(seat));
  }
  const renames = createSeatRenames({
    renamed: (): void => undefined,
    seats: world.seats,
    declarations,
    workspaces: createWorkspaceRepositoryMemory(),
    logger: world.logger,
    now: () => NOW_MS,
  });
  return { world, declarations, renames };
}

/** The renaming world with `lab-1` running. */
async function runningSeat(declared: readonly SeatName[]): Promise<RenamingWorld> {
  const made = renamingWorld(declared);
  await made.world.spawned(spawnRequest("lab-1"));
  return made;
}

describe("a running seat renamed through the daemon's renaming", () => {
  test("can reclaim its own declared name but never an idle neighbor's", async () => {
    const { world, declarations, renames } = await runningSeat([IDLE]);

    const refused = await renames.rename(LAUNCHED, { to: IDLE, cause: "caller" });

    expect(refused).toEqual({ ok: false, error: { kind: "nameTaken", name: IDLE } });
    expect(world.seats.nameOf(LAUNCHED)).toBe(LAUNCHED);
    expect(declarations.has(IDLE)).toBe(true);
    declarations.put(declarationOf(LAUNCHED));
    expect((await renames.rename(LAUNCHED, { to: RENAMED, cause: "caller" })).ok).toBe(true);
    expect(world.seats.nameOf(LAUNCHED)).toBe(RENAMED);

    const back = await renames.rename(RENAMED, { to: LAUNCHED, cause: "caller" });

    expect(back.ok).toBe(true);
    expect(world.seats.nameOf(LAUNCHED)).toBe(LAUNCHED);
  });
});

describe("a declared seat that is not running steadily", () => {
  test("is renamed after its process exited by itself, and a refused rename leaves its row", async () => {
    const { world, declarations, renames } = renamingWorld([LAUNCHED, IDLE]);
    const spawned = await world.spawned(spawnRequest("lab-1"));
    world.processOf(spawned).exit(NATURAL_EXIT);
    await until(() => !world.seats.isAlive(LAUNCHED));

    expect(await renames.rename(LAUNCHED, { to: IDLE, cause: "caller" })).toEqual({
      ok: false,
      error: { kind: "nameTaken", name: IDLE },
    });
    expect(world.seats.list().map((row) => row.seat)).toEqual([LAUNCHED]);

    expect((await renames.rename(LAUNCHED, { to: RENAMED, cause: "caller" })).ok).toBe(true);
    expect(declarations.has(RENAMED)).toBe(true);
    expect(declarations.has(LAUNCHED)).toBe(false);
    expect(world.seats.list()).toEqual([]);
  });

  test("is told its stored declaration is damaged when it is, and keeps its row", async () => {
    const { declarations, renames } = renamingWorld([LAUNCHED]);
    declarations.damage(LAUNCHED, "env is not valid JSON");

    expect(await renames.rename(LAUNCHED, { to: RENAMED, cause: "caller" })).toEqual({
      ok: false,
      error: {
        kind: "malformed",
        reason: "declaration for lab-1 is corrupt: env is not valid JSON; undeclare it to repair",
      },
    });
    expect(declarations.has(LAUNCHED)).toBe(true);
    expect(declarations.has(RENAMED)).toBe(false);
  });

  test("is renamed once it has started, when asked while it is starting", async () => {
    const { world, renames } = renamingWorld([LAUNCHED]);
    const launch = world.launcher.holdNextSpawn();
    const spawning = world.seats.spawn(spawnRequest("lab-1"));
    await until(() => world.seats.isAlive(LAUNCHED));
    const renaming = renames.rename(LAUNCHED, { to: RENAMED, cause: "caller" });
    launch.answer();

    expect((await spawning).ok).toBe(true);
    expect((await renaming).ok).toBe(true);
    expect(world.seats.nameOf(LAUNCHED)).toBe(RENAMED);
  });
});
