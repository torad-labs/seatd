import { afterAll, describe, expect, test } from "bun:test";
import { createWorkspaceRepositoryMemory } from "#features/workspaces/workspace.repository.memory.ts";
import {
  type Daemon,
  daemonOver as daemonOn,
  declarationOf,
  declaredAfterRestart,
  LAUNCHED,
  processEnds,
  RENAMED,
  renamedRunning,
  renamesAfterRestart,
} from "./_seat-renames-disk.ts";
import { spawnRequest, until } from "./_seat-world.ts";
import { holdWriteLock, newSeatdFile, refuseWrites } from "./_seatd-file.ts";
import { createSeatRenames } from "./seat-renames.ts";

/*
 * A seat's rename over `seatd.db` on disk, when the disk refuses a write (33-session-names.md sections 3 to 5): a
 * rename is kept whole or not at all, in memory and on disk alike, so neither an answer nor the next daemon finds a
 * seat under two names, or under a name its store never kept. The seat service, the rename and the fold are wired as
 * the root wires them, the episodes, the journal, the stored renames and the declarations on one connection.
 */

/** How long a drain may take before a seat it waits on counts as unsettled. */
const DRAIN_DEADLINE_MS = 15_000;

const cleanup = new DisposableStack();
afterAll(() => {
  cleanup.dispose();
});

function daemonOver(path: string): Daemon {
  return daemonOn(path, cleanup);
}

describe("a declared seat that is not running, renamed while the disk refuses part of the move", () => {
  test("keeps its declaration under the old name alone, and a restart finds one seat", () => {
    const path = newSeatdFile(cleanup);
    const daemon = daemonOver(path);
    daemon.declarations.put(declarationOf(LAUNCHED));
    const renames = createSeatRenames({
      seats: daemon.world.seats,
      declarations: daemon.declarations,
      workspaces: createWorkspaceRepositoryMemory(),
      logger: daemon.world.logger,
      now: () => daemon.world.clock.now(),
    });

    {
      using _refused = refuseWrites(daemon.seatd, { statement: "DELETE", table: "seat_declarations" });
      expect(() => renames.rename(LAUNCHED, { to: RENAMED, cause: "caller" })).toThrow();
    }

    expect(daemon.seatd.database.inTransaction).toBe(false);
    expect(declaredAfterRestart(path)).toEqual([LAUNCHED]);
  });

  test("renamed again once the disk takes the write, is declared under the new name alone", async () => {
    const path = newSeatdFile(cleanup);
    const daemon = daemonOver(path);
    daemon.declarations.put(declarationOf(LAUNCHED));
    const renames = createSeatRenames({
      seats: daemon.world.seats,
      declarations: daemon.declarations,
      workspaces: createWorkspaceRepositoryMemory(),
      logger: daemon.world.logger,
      now: () => daemon.world.clock.now(),
    });
    {
      using _refused = refuseWrites(daemon.seatd, { statement: "DELETE", table: "seat_declarations" });
      expect(() => renames.rename(LAUNCHED, { to: RENAMED, cause: "caller" })).toThrow();
    }

    expect((await renames.rename(LAUNCHED, { to: RENAMED, cause: "caller" })).ok).toBe(true);
    expect(declaredAfterRestart(path)).toEqual([RENAMED]);
  });
});

describe("a running seat renamed while another process holds the database's write lock", () => {
  test("is refused, and keeps its old name in memory and on disk", async () => {
    const path = newSeatdFile(cleanup);
    const daemon = daemonOver(path);
    await daemon.world.spawned(spawnRequest("eli-1"));

    {
      using _locked = holdWriteLock(path);
      expect(() => daemon.world.seats.rename(LAUNCHED, RENAMED)).toThrow();
    }

    expect(daemon.world.seats.nameOf(LAUNCHED)).toBe(LAUNCHED);
    expect(daemon.world.seats.list().map((row) => row.name)).toEqual([LAUNCHED]);
    expect(daemon.world.seats.isNameHeld(RENAMED)).toBe(false);
    expect(daemon.world.journalKinds()).not.toContain("seat_renamed");
    expect(renamesAfterRestart(path)).toEqual([]);
  });

  test("renamed back to its launched name is refused, and keeps the name it was renamed to in memory and on disk", async () => {
    const path = newSeatdFile(cleanup);
    const daemon = daemonOver(path);
    await renamedRunning(daemon);

    {
      using _locked = holdWriteLock(path);
      expect(() => daemon.world.seats.rename(RENAMED, LAUNCHED)).toThrow();
    }

    expect(daemon.world.seats.nameOf(LAUNCHED)).toBe(RENAMED);
    expect(daemon.world.seats.seatOf(RENAMED)).toBe(LAUNCHED);
    expect(renamesAfterRestart(path)).toEqual([[LAUNCHED, RENAMED]]);
  });
});

describe("a renamed seat whose process ends while the disk refuses part of its fold", () => {
  test("a declaration move the disk refuses leaves the declaration, the episode and the stored rename as they were", async () => {
    const path = newSeatdFile(cleanup);
    const daemon = daemonOver(path);
    const episode = await renamedRunning(daemon);

    {
      using _refused = refuseWrites(daemon.seatd, { statement: "DELETE", table: "seat_declarations" });
      await processEnds(daemon);
    }

    expect(daemon.seatd.database.inTransaction).toBe(false);
    expect(declaredAfterRestart(path)).toEqual([LAUNCHED]);
    expect(daemon.world.episodes.get(episode)?.seat).toBe(LAUNCHED);
    expect(renamesAfterRestart(path)).toEqual([[LAUNCHED, RENAMED]]);
    expect(daemon.world.logger.lines().some((line) => line.level === "warn")).toBe(true);
  });

  test("the next daemon over the file folds it whole: declared and recorded under the new name", async () => {
    const path = newSeatdFile(cleanup);
    const first = daemonOver(path);
    const episode = await renamedRunning(first);
    {
      using _refused = refuseWrites(first.seatd, { statement: "DELETE", table: "seat_declarations" });
      await processEnds(first);
    }

    const next = daemonOver(path);
    await next.world.seats.takeOver();

    expect(declaredAfterRestart(path)).toEqual([RENAMED]);
    expect(next.world.episodes.get(episode)?.seat).toBe(RENAMED);
    expect(renamesAfterRestart(path)).toEqual([]);
  });

  test("a stored rename the disk will not remove still settles the seat for a drain waiting on it, and the fold waits for the next daemon", async () => {
    const path = newSeatdFile(cleanup);
    const daemon = daemonOver(path);
    await renamedRunning(daemon);

    {
      using _refused = refuseWrites(daemon.seatd, { statement: "DELETE", table: "seat_names" });
      let drained: { readonly unsettled: number } | undefined;
      const draining = daemon.world.seats.drain({ deadlineMs: DRAIN_DEADLINE_MS }).then((answer) => {
        drained = answer;
      });
      daemon.world.launcher.processes.at(-1)?.exit({ code: 0, signal: undefined });
      // The clock stands still, so a drain that answers did not wait out its deadline.
      await until(() => drained !== undefined);
      await draining;
      expect(drained).toEqual({ unsettled: 0 });
    }

    expect(daemon.world.seats.isAlive(LAUNCHED)).toBe(false);
    expect(declaredAfterRestart(path)).toEqual([LAUNCHED]);
    expect(renamesAfterRestart(path)).toEqual([[LAUNCHED, RENAMED]]);
    expect(daemon.world.logger.lines().some((line) => line.level === "warn")).toBe(true);
  });
});
