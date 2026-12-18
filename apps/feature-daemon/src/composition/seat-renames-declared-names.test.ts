import { describe, expect, test } from "bun:test";
import { createDeclarationRepositoryMemory } from "#features/declarations/declaration.repository.memory.ts";
import type { StoredDeclaration } from "#features/declarations/declaration.types.ts";
import { createWorkspaceRepositoryMemory } from "#features/workspaces/workspace.repository.memory.ts";
import type { SeatName } from "#kernel/seat-name.ts";
import { createSeatWorld, type SeatWorld, seatNamed, spawnRequest } from "./_seat-world.ts";
import { createSeatRenames } from "./seat-renames.ts";

/*
 * A running seat renamed through the daemon's renaming (33-session-names.md sections 3 to 5), against the names the
 * daemon has declared: a name a declared seat holds is taken even while that seat does not run, and a seat may always
 * be called by the name it was launched under, whose declaration stays until its process ends.
 */

const LAUNCHED = seatNamed("eli-1");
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

/** `eli-1` running, and the declarations of `declared`, with the daemon's renaming over both. */
async function runningSeat(declared: readonly SeatName[]): Promise<{
  readonly world: SeatWorld;
  readonly declarations: ReturnType<typeof createDeclarationRepositoryMemory>;
  readonly renames: ReturnType<typeof createSeatRenames>;
}> {
  const world = createSeatWorld();
  await world.spawned(spawnRequest("eli-1"));
  const declarations = createDeclarationRepositoryMemory();
  for (const seat of declared) {
    declarations.put(declarationOf(seat));
  }
  const renames = createSeatRenames({
    seats: world.seats,
    declarations,
    workspaces: createWorkspaceRepositoryMemory(),
    logger: world.logger,
    now: () => NOW_MS,
  });
  return { world, declarations, renames };
}

describe("a running seat renamed through the daemon's renaming", () => {
  test("is refused the name of a declared seat that is not running, and keeps the name it had", async () => {
    const { world, declarations, renames } = await runningSeat([IDLE]);

    const refused = await renames.rename(LAUNCHED, { to: IDLE, cause: "caller" });

    expect(refused).toEqual({ ok: false, error: { kind: "nameTaken", name: IDLE } });
    expect(world.seats.nameOf(LAUNCHED)).toBe(LAUNCHED);
    expect(declarations.has(IDLE)).toBe(true);
  });

  test("may be renamed back to the name it was launched under, which is still declared while its process runs", async () => {
    const { world, renames } = await runningSeat([LAUNCHED]);
    expect((await renames.rename(LAUNCHED, { to: RENAMED, cause: "caller" })).ok).toBe(true);
    expect(world.seats.nameOf(LAUNCHED)).toBe(RENAMED);

    const back = await renames.rename(RENAMED, { to: LAUNCHED, cause: "caller" });

    expect(back.ok).toBe(true);
    expect(world.seats.nameOf(LAUNCHED)).toBe(LAUNCHED);
  });
});
